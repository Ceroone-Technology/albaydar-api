import { and, desc, eq, inArray, isNull, ne, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { CENTRO, env } from '../../config/env';
import {
  documentos,
  entrevistas,
  franjasAgenda,
  propuestaEntrevistadores,
  propuestasCita,
  solicitudes,
  tokensPublicos,
  type Entrevista,
  type PropuestaCita,
} from '../../db/schema';
import { db, type Tx } from '../../lib/db';
import { badRequest, conflict, gone, notFound } from '../../lib/errors';
import { hashToken } from '../../lib/crypto';
import { diaLargo, fechaHoraFrase, fechaLocal, franja, hora, horaLocalAUtc, sumarDias, sumarMin } from '../../lib/fechas';
import { enviarEvento } from '../../correo/enviar';
import { generarIcs } from '../../correo/ics';
import { boton } from '../../correo/plantillas';
import { agendaConfig } from '../ajustes/ajustes.service';
import { entrevistadorasDePropuestas, entrevistadorasParaCitar, unirNombres } from '../calendario/calendario.service';
import { disponibilidad, esSolape, ventanaParaElegir } from '../agenda/agenda.service';
import {
  calcularRevision,
  cambiarEstado,
  crearToken,
  datosCorreo,
  obtenerSolicitud,
  registrarEvento,
  revocarTokens,
  urlCita,
  type Actor,
} from '../solicitudes/comun';
import { ESTADOS_ENTREVISTA_PREVIA, ESTADOS_PUEDE_CITAR, ETIQUETA_ESTADO, ETIQUETA_FAMILIA_VIA } from '../solicitudes/dominio';

/**
 * Reglas de la citación (25/11/2026, B1: la familia elige; sustituye a las tres franjas):
 *  - Secretaría elige quién entrevista (las entrevistadoras, o el equipo directivo) y la duración,
 *    y envía el enlace. No marca fechas.
 *  - Desde su enlace, la familia ve los huecos libres de los próximos días (`diasParaElegir`):
 *    dentro de la jornada, con la sala libre y con TODAS las entrevistadoras libres en su Google
 *    Calendar. Nada queda reservado hasta que elige.
 *  - Al elegir se vuelve a comprobar todo (otra familia puede acabar de coger la hora) y la cita
 *    queda confirmada. La restricción de la agenda (una sola sala) es la garantía final.
 *  - La familia solo puede cambiar la fecha durante las 24 h siguientes a aceptarla.
 *  - La entrevista es siempre presencial, en la sala de Dirección.
 */
export const HORAS_PARA_CAMBIAR = 24;

// ── Utilidades ──────────────────────────────────────────────────────────────

const limiteCambio = (p: Pick<PropuestaCita, 'confirmadaEn'>) => (p.confirmadaEn ? new Date(p.confirmadaEn.getTime() + HORAS_PARA_CAMBIAR * 3_600_000) : null);

export function icsEntrevista(e: Entrevista, alumna: string, cancelar = false) {
  return generarIcs({
    uid: `entrevista-${e.id}`,
    inicio: e.inicio,
    fin: e.fin,
    titulo: `Entrevista de admisión · ${alumna} · Albaydar`,
    descripcion: `Entrevista presencial con el ${CENTRO.entrevista.con.toLowerCase()} del ${CENTRO.nombre}.`,
    lugar: `${e.lugar}, ${CENTRO.direccion}`,
    secuencia: e.secuenciaIcs,
    cancelar,
  });
}
const adjuntoIcs = (e: Entrevista, alumna: string, cancelar = false) => ({
  filename: 'entrevista-albaydar.ics',
  content: icsEntrevista(e, alumna, cancelar),
  contentType: `text/calendar; charset=utf-8; method=${cancelar ? 'CANCEL' : 'PUBLISH'}`,
});

async function entrevistaActivaDe(tx: Tx, propuestaId: string) {
  const [e] = await tx
    .select()
    .from(entrevistas)
    .where(and(eq(entrevistas.propuestaId, propuestaId), notInArray(entrevistas.estado, ['CANCELADA'])))
    .limit(1);
  return e ?? null;
}

/** Devuelve a la agenda las franjas de una propuesta (todas, o todas menos una). */
async function liberarFranjas(tx: Tx, propuestaId: string, excepto?: string) {
  await tx
    .update(franjasAgenda)
    .set({ estado: 'LIBERADA' })
    .where(
      and(
        eq(franjasAgenda.propuestaId, propuestaId),
        inArray(franjasAgenda.estado, ['RESERVADA', 'CONFIRMADA']),
        ...(excepto ? [ne(franjasAgenda.id, excepto)] : []),
      ),
    );
}

async function cancelarEntrevista(tx: Tx, e: Entrevista) {
  const [act] = await tx
    .update(entrevistas)
    .set({ estado: 'CANCELADA', secuenciaIcs: e.secuenciaIcs + 1 })
    .where(eq(entrevistas.id, e.id))
    .returning();
  if (e.franjaId) await tx.update(franjasAgenda).set({ estado: 'LIBERADA' }).where(eq(franjasAgenda.id, e.franjaId));
  return act!;
}

async function hayNotas(tx: Tx, solicitudId: string) {
  const [d] = await tx
    .select({ id: documentos.id })
    .from(documentos)
    .where(and(eq(documentos.solicitudId, solicitudId), eq(documentos.tipo, 'BOLETIN_NOTAS'), isNull(documentos.eliminadoEn)))
    .limit(1);
  return !!d;
}

/**
 * Anula las propuestas vigentes de una solicitud: cancela la entrevista que hubiera, devuelve
 * sus fechas a la agenda e invalida el enlace de la familia. La avisa quien llama, si toca.
 */
async function anularPropuestasVigentes(tx: Tx, solicitudId: string) {
  const anteriores = await tx
    .select()
    .from(propuestasCita)
    .where(and(eq(propuestasCita.solicitudId, solicitudId), inArray(propuestasCita.estado, ['PENDIENTE', 'CONFIRMADA', 'OTRA_FRANJA'])));
  let canceladaParaAvisar: Entrevista | null = null;
  for (const p of anteriores) {
    const e = await entrevistaActivaDe(tx, p.id);
    if (e) canceladaParaAvisar = await cancelarEntrevista(tx, e);
    await liberarFranjas(tx, p.id);
    await tx.update(propuestasCita).set({ estado: 'ANULADA' }).where(eq(propuestasCita.id, p.id));
  }
  await revocarTokens(tx, solicitudId, 'ELEGIR_CITA');
  return { anteriores, canceladaParaAvisar };
}

/** «el equipo directivo» o «Verónica Llamas y Marta Salamanca», para los correos. */
export async function conQuien(_tx: Tx, propuestaId: string) {
  const quienes = (await entrevistadorasDePropuestas([propuestaId])).get(propuestaId) ?? [];
  return quienes.length ? unirNombres(quienes.map((x) => x.nombre)) : `el ${CENTRO.entrevista.con.toLowerCase()}`;
}

export const AVISO_NOTAS_HTML =
  '<p><strong>Recuerden subir el boletín de notas del último curso</strong> desde su enlace antes de la entrevista.</p>';

// ── Secretaría: enviar el enlace para elegir fecha ─────────────────────────

/** «hasta el lunes 14 de diciembre»: hasta cuándo puede elegir la familia. */
const plazoTexto = (expiraEn: Date) => diaLargo(expiraEn).toLowerCase();

export async function proponer(
  solicitudId: string,
  o: { duracion?: number; mensaje?: string | null; entrevistadores?: string[] },
  usuarioId: string,
) {
  const cfg = await agendaConfig();
  const duracion = o.duracion ?? cfg.duracionPorDefecto;
  if (!cfg.duraciones.includes(duracion)) throw badRequest('DURACION_NO_VALIDA', `La entrevista dura ${cfg.duraciones.join(' o ')} minutos.`);

  // Fuera de la transacción (llama a Google): lo que verá la familia, para avisar a secretaría si
  // no le queda ningún hueco o no se pudo mirar algún calendario.
  const ents = await entrevistadorasParaCitar(o.entrevistadores ?? []);
  const v = ventanaParaElegir(cfg);
  const previa = await disponibilidad(v.desde, v.hasta, duracion, ents.map((e) => e.id));
  const huecosLibres = previa.dias.reduce((n, d) => n + d.libres, 0);
  const con = ents.length ? unirNombres(ents.map((e) => e.nombre)) : CENTRO.entrevista.con;

  return db.transaction(async (tx) => {
    const { s, via } = await obtenerSolicitud(tx, solicitudId, true);
    if (!ESTADOS_PUEDE_CITAR.includes(s.estado)) {
      throw conflict('ESTADO_NO_PERMITE', `No se puede citar una solicitud en estado “${ETIQUETA_ESTADO[s.estado]}”.`);
    }
    const revision = await calcularRevision(tx, s, via);
    if (!revision.puedeCitar) throw conflict('SOLICITUD_INCOMPLETA', 'Pide a la familia que la complete antes de citar a entrevista.', { faltan: revision.faltan });

    // "Volver a citar": se anula la anterior (y su cita, si la tenía).
    const { anteriores, canceladaParaAvisar } = await anularPropuestasVigentes(tx, solicitudId);

    const [p] = await tx
      .insert(propuestasCita)
      .values({ solicitudId, enviadaPorId: usuarioId, mensaje: o.mensaje ?? null, duracionMin: duracion, expiraEn: v.expiraEn })
      .returning();
    if (ents.length) await tx.insert(propuestaEntrevistadores).values(ents.map((e) => ({ propuestaId: p!.id, entrevistadorId: e.id })));

    const token = await crearToken(tx, { proposito: 'ELEGIR_CITA', solicitudId, propuestaId: p!.id, expiraEn: sumarDias(v.expiraEn, 1) });
    await tx.update(solicitudes).set({ revision, revisadaEn: new Date() }).where(eq(solicitudes.id, solicitudId));

    const actor: Actor = { tipo: 'usuario', usuarioId };
    const detalle = {
      propuestaId: p!.id,
      duracion,
      elegirHasta: v.expiraEn.toISOString(),
      huecosLibres,
      sustituye: anteriores.map((a) => a.id),
      ...(ents.length ? { entrevistadoras: ents.map((e) => e.nombre) } : {}),
    };
    if (s.estado === 'CITACION_ENVIADA') await registrarEvento(tx, solicitudId, actor, 'CITACION_ENVIADA', { detalle });
    else await cambiarEstado(tx, s, 'CITACION_ENVIADA', actor, 'CITACION_ENVIADA', detalle);

    const base = datosCorreo(s, via);
    if (canceladaParaAvisar) {
      await enviarEvento(tx, 'CITA_CANCELADA', {
        para: s.email,
        vars: { ...base, fecha_entrevista: diaLargo(canceladaParaAvisar.inicio), hora: hora(canceladaParaAvisar.inicio), motivo: 'Te enviamos un nuevo enlace para elegir fecha en otro correo.' },
        adjuntos: [adjuntoIcs(canceladaParaAvisar, base.alumna, true)],
        solicitudId,
      });
    }
    const enlace = urlCita(token);
    await enviarEvento(tx, 'CITACION_PROPUESTA', {
      para: s.email,
      vars: {
        ...base,
        plazo: plazoTexto(v.expiraEn),
        // Plantillas editadas antes del 25/11/2026: donde iba la lista de fechas, el plazo.
        fechas_propuestas: `<p>Pueden elegir el día y la hora hasta el <strong>${plazoTexto(v.expiraEn)}</strong>.</p>`,
        duracion,
        sala: CENTRO.entrevista.lugar,
        con: ents.length ? con : `el ${CENTRO.entrevista.con.toLowerCase()}`,
        mensaje: o.mensaje ?? '',
        enlace,
        boton: boton(enlace, 'Elegir día y hora'),
      },
      solicitudId,
    });

    return {
      propuestaId: p!.id,
      duracion,
      elegirHasta: p!.expiraEn,
      huecosLibres,
      entrevistadoras: ents.map((e) => ({ id: e.id, nombre: e.nombre })),
      /** Si no se pudo mirar algún calendario de Google: para que secretaría lo compruebe. */
      avisoCalendario: previa.calendario.aviso,
    };
  });
}

// ── Página pública "Albaydar Cita" ──────────────────────────────────────────

async function contextoToken(tx: Tx, token: string, bloquear = false) {
  const [t] = await tx.select().from(tokensPublicos).where(eq(tokensPublicos.tokenHash, hashToken(token))).limit(1);
  if (!t || t.proposito !== 'ELEGIR_CITA' || !t.propuestaId) throw notFound('Enlace no válido.', 'ENLACE_NO_VALIDO');
  if (t.revocadoEn) throw gone('PROPUESTA_SUSTITUIDA', 'Esta propuesta ha sido sustituida. Revisa el último correo que te hemos enviado.');
  if (t.expiraEn < new Date()) throw gone('ENLACE_CADUCADO', 'Este enlace ha caducado. Si necesitas una cita, contacta con secretaría.');
  const q = tx.select().from(propuestasCita).where(eq(propuestasCita.id, t.propuestaId));
  const [p] = bloquear ? await q.for('update') : await q;
  if (!p || p.estado === 'ANULADA') throw gone('PROPUESTA_SUSTITUIDA', 'Esta propuesta ha sido sustituida. Revisa el último correo que te hemos enviado.');
  const { s, via } = await obtenerSolicitud(tx, t.solicitudId, bloquear);
  return { t, p, s, via };
}

// La familia canceló: el enlace sigue enseñando la cita, pero ya no se puede elegir otra fecha.
const citaCanceladaPorFamilia = () =>
  conflict('CITA_CANCELADA', 'Has cancelado esta cita. Secretaría te escribirá con nuevas fechas.');

const cambioFueraDePlazo = () =>
  conflict(
    'CAMBIO_FUERA_DE_PLAZO',
    `Han pasado más de ${HORAS_PARA_CAMBIAR} horas desde que confirmaste la fecha. Para cambiarla, llama a secretaría (${CENTRO.telefono}).`,
  );

/** Estado de la página pública. Con la entrevista ya celebrada (o sin presentarse), eso manda sobre la propuesta. */
function estadoPagina(propuesta: string, entrevista: string | undefined) {
  if (entrevista === 'REALIZADA') return 'realizada';
  if (entrevista === 'NO_PRESENTADA') return 'no_presentada';
  if (propuesta === 'CONFIRMADA') return 'elegida';
  if (propuesta === 'OTRA_FRANJA') return 'alternativa';
  if (propuesta === 'CADUCADA') return 'caducada';
  if (propuesta === 'CANCELADA') return 'cancelada';
  return 'propuesta';
}

/** Estado de la página pública (mismo vocabulario que el mockup). */
export async function verCita(token: string) {
  const { t, p, s, via } = await contextoToken(db, token);
  await db.update(tokensPublicos).set({ ultimoUsoEn: new Date() }).where(eq(tokensPublicos.id, t.id));
  const entrevista = await entrevistaActivaDe(db, p.id);
  const [notas] = await db
    .select()
    .from(documentos)
    .where(and(eq(documentos.solicitudId, s.id), eq(documentos.tipo, 'BOLETIN_NOTAS'), isNull(documentos.eliminadoEn)))
    .orderBy(desc(documentos.createdAt))
    .limit(1);
  const ahora = new Date();
  const hasta = limiteCambio(p);
  const quienes = (await entrevistadorasDePropuestas([p.id])).get(p.id) ?? [];

  return {
    ref: s.codigo,
    alumno: `${s.alumnaNombre} ${s.alumnaApellidos}`.trim(),
    tutor: s.tutorNombre.split(/\s+/)[0],
    curso: `${ETIQUETA_FAMILIA_VIA[via.familia]} ${via.curso}º`,
    info: [
      { k: 'Tipo', v: CENTRO.entrevista.tipo },
      { k: 'Con', v: quienes.length ? unirNombres(quienes.map((x) => x.nombre)) : CENTRO.entrevista.con },
      { k: 'Lugar', v: `${CENTRO.entrevista.lugar} · ${CENTRO.direccion.split(' · ')[0]}` },
    ],
    /** propuesta | elegida | realizada | no_presentada | alternativa | caducada | cancelada */
    estado: estadoPagina(p.estado, entrevista?.estado),
    duracion: p.duracionMin,
    mensaje: p.mensaje,
    /** Hasta cuándo puede elegir (los huecos, en GET /citas/:token/huecos). */
    elegirHasta: p.expiraEn,
    elegida: entrevista ? { inicio: entrevista.inicio, fin: entrevista.fin, day: diaLargo(entrevista.inicio), time: franja(entrevista.inicio, entrevista.fin) } : null,
    alternativa: p.estado === 'OTRA_FRANJA' ? { franja: p.franjaSolicitada, prefiereLlamada: p.prefiereLlamada } : null,
    /** La familia solo puede cambiar durante las 24 h siguientes a aceptar. */
    puedeCambiar: p.estado !== 'CANCELADA' && (!hasta || (ahora < hasta && (!entrevista || entrevista.inicio > ahora))),
    /** Cancelar se puede hasta la hora de la cita, también pasadas las 24 h (el recordatorio del día antes lo ofrece). */
    puedeCancelar: p.estado === 'CONFIRMADA' && !!entrevista && entrevista.inicio > ahora,
    cambioHasta: hasta,
    notas: notas ? { nombre: notas.nombreOriginal, tamano: notas.tamano, subidoEn: notas.createdAt } : null,
    notasHasta: entrevista?.inicio ?? null,
  };
}

// Huecos de la familia: se calculan al momento (Google incluido). Una caché corta evita llamar a
// Google en cada vuelta a la página.
const cacheHuecos = new Map<string, { hasta: number; valor: Awaited<ReturnType<typeof calcularHuecos>> }>();
const SEGUNDOS_CACHE_HUECOS = 20;

async function calcularHuecos(p: PropuestaCita) {
  const cfg = await agendaConfig();
  const desde = ventanaParaElegir(cfg).desde;
  const hasta = fechaLocal(p.expiraEn);
  const ids = ((await entrevistadorasDePropuestas([p.id])).get(p.id) ?? []).map((x) => x.id);
  const d = desde <= hasta ? await disponibilidad(desde, hasta, p.duracionMin, ids, { excluirPropuestaId: p.id }) : null;
  return {
    duracion: p.duracionMin,
    elegirHasta: p.expiraEn,
    // Solo horas libres: la familia no ve nada de las agendas.
    dias: (d?.dias ?? [])
      .map((x) => ({ fecha: x.fecha, dia: x.dia, huecos: x.huecos.filter((h) => h.disponible).map((h) => ({ inicio: h.inicio, fin: h.fin, hora: h.hora })) }))
      .filter((x) => x.huecos.length),
  };
}

/** Los huecos libres para que la familia elija (también para cambiar dentro de las 24 h). */
export async function huecosFamilia(token: string) {
  const { p } = await contextoToken(db, token);
  if (p.estado === 'CANCELADA') throw citaCanceladaPorFamilia();
  if (p.estado === 'CADUCADA') throw gone('PROPUESTA_CADUCADA', `El plazo para elegir ha terminado. Llama a secretaría (${CENTRO.telefono}).`);
  // Si en esos segundos otra familia coge una hora, elegirla responde «ya no está libre».
  const guardado = env.NODE_ENV === 'test' ? undefined : cacheHuecos.get(p.id);
  if (guardado && guardado.hasta > Date.now()) return guardado.valor;
  const valor = await calcularHuecos(p);
  cacheHuecos.set(p.id, { hasta: Date.now() + SEGUNDOS_CACHE_HUECOS * 1000, valor });
  return valor;
}

const huecoNoDisponible = () => conflict('HUECO_NO_DISPONIBLE', 'Esa hora ya no está libre. Elige otra.');

/**
 * La familia elige (o, dentro de las 24 h, cambia) el día y la hora. La cita queda confirmada y
 * aparece en el calendario. Devuelve la cita completa (como GET /citas/:token) más `cambio`.
 */
export async function elegir(token: string, inicioIso: string) {
  // Antes de la transacción (llama a Google): ¿sigue libre esa hora para la sala y para todas?
  const { p } = await contextoToken(db, token);
  if (p.estado === 'CANCELADA') throw citaCanceladaPorFamilia();
  if (p.estado === 'CADUCADA') throw gone('PROPUESTA_CADUCADA', `El plazo para elegir ha terminado. Llama a secretaría (${CENTRO.telefono}).`);
  const inicio = new Date(inicioIso);
  if (Number.isNaN(inicio.getTime())) throw badRequest('FECHA_INVALIDA', 'Fecha y hora no válidas.');
  if (inicio <= new Date()) throw conflict('FECHA_PASADA', 'Esa hora ya ha pasado. Elige otra.');
  if (inicio > p.expiraEn) throw badRequest('FUERA_DE_PLAZO', 'Esa fecha queda fuera del plazo para elegir.');
  const ids = ((await entrevistadorasDePropuestas([p.id])).get(p.id) ?? []).map((x) => x.id);
  const dia = fechaLocal(inicio);
  const d = await disponibilidad(dia, dia, p.duracionMin, ids, { excluirPropuestaId: p.id });
  const hueco = d.dias[0]?.huecos.find((h) => h.inicio.getTime() === inicio.getTime());
  if (!hueco?.disponible) {
    cacheHuecos.delete(p.id);
    throw huecoNoDisponible();
  }
  const { cambio } = await elegirEnTx(token, hueco.inicio, hueco.fin, d.calendario.aviso);
  cacheHuecos.delete(p.id);
  return { ...(await verCita(token)), cambio };
}

async function elegirEnTx(token: string, inicio: Date, fin: Date, avisoCalendario: string | null) {
  return db.transaction(async (tx) => {
    const { t, p, s, via } = await contextoToken(tx, token, true);
    if (p.estado === 'CANCELADA') throw citaCanceladaPorFamilia();
    if (p.estado === 'CADUCADA') throw gone('PROPUESTA_CADUCADA', `El plazo para elegir ha terminado. Llama a secretaría (${CENTRO.telefono}).`);

    const actual = await entrevistaActivaDe(tx, p.id);
    if (actual && actual.inicio.getTime() === inicio.getTime()) return { cambio: false };
    const ahora = new Date();
    const hasta = limiteCambio(p);
    if (hasta && ahora > hasta) throw cambioFueraDePlazo();
    if (actual && actual.inicio <= ahora) throw cambioFueraDePlazo();

    // Su fecha anterior vuelve a la agenda; la nueva se apunta ya confirmada.
    await liberarFranjas(tx, p.id);
    let franjaId: string;
    try {
      const [f] = await tx
        .insert(franjasAgenda)
        .values({ inicio, fin, estado: 'CONFIRMADA', propuestaId: p.id, orden: 1 })
        .returning({ id: franjasAgenda.id });
      franjaId = f!.id;
    } catch (e) {
      if (esSolape(e)) throw huecoNoDisponible();
      throw e;
    }
    const elegida = { inicio, fin };

    let entrevista: Entrevista;
    const cambio = !!actual;
    if (actual) {
      [entrevista] = (await tx
        .update(entrevistas)
        .set({ franjaId, inicio: elegida.inicio, fin: elegida.fin, estado: 'REPROGRAMADA', secuenciaIcs: actual.secuenciaIcs + 1, recordatorioEnviadoEn: null })
        .where(eq(entrevistas.id, actual.id))
        .returning()) as [Entrevista];
    } else {
      [entrevista] = (await tx
        .insert(entrevistas)
        .values({ solicitudId: s.id, propuestaId: p.id, franjaId, inicio: elegida.inicio, fin: elegida.fin, lugar: CENTRO.entrevista.lugar })
        .returning()) as [Entrevista];
    }

    // El plazo de 24 h cuenta desde la PRIMERA vez que acepta (cambiar no lo amplía).
    const confirmadaEn = p.confirmadaEn ?? ahora;
    await tx
      .update(propuestasCita)
      .set({ estado: 'CONFIRMADA', respondidaEn: ahora, confirmadaEn, franjaSolicitada: null, prefiereLlamada: false })
      .where(eq(propuestasCita.id, p.id));
    // El enlace sigue valiendo para subir las notas hasta el día de la entrevista.
    await tx.update(tokensPublicos).set({ expiraEn: sumarDias(elegida.fin, 1), ultimoUsoEn: ahora }).where(eq(tokensPublicos.id, t.id));

    const detalle = { entrevistaId: entrevista.id, inicio: elegida.inicio.toISOString(), cambio, ...(avisoCalendario ? { avisoCalendario } : {}) };
    if (s.estado === 'ENTREVISTA_PROGRAMADA') await registrarEvento(tx, s.id, { tipo: 'familia' }, 'CITA_CAMBIADA', { detalle });
    else await cambiarEstado(tx, s, 'ENTREVISTA_PROGRAMADA', { tipo: 'familia' }, 'CITA_CONFIRMADA', detalle);

    const base = datosCorreo(s, via);
    const enlace = urlCita(token);
    const limite = new Date(confirmadaEn.getTime() + HORAS_PARA_CAMBIAR * 3_600_000);
    await enviarEvento(tx, cambio ? 'CITA_CAMBIADA' : 'CITA_CONFIRMADA', {
      para: s.email,
      vars: {
        ...base,
        fecha_entrevista: diaLargo(elegida.inicio),
        hora: hora(elegida.inicio),
        hora_fin: hora(elegida.fin),
        sala: CENTRO.entrevista.lugar,
        con: await conQuien(tx, p.id),
        cambio_hasta: fechaHoraFrase(limite),
        aviso_notas: (await hayNotas(tx, s.id)) ? '' : AVISO_NOTAS_HTML,
        enlace,
        boton: boton(enlace, 'Ver o cambiar la cita'),
      },
      adjuntos: [adjuntoIcs(entrevista, base.alumna)],
      solicitudId: s.id,
    });

    return { cambio };
  });
}

/** "Ninguna me encaja": libera las fechas reservadas y avisa a secretaría. Devuelve la cita completa. */
export async function pedirOtraFranja(token: string, franjaTexto: string | null, prefiereLlamada: boolean) {
  if (!franjaTexto?.trim() && !prefiereLlamada) throw badRequest('FALTA_DISPONIBILIDAD', 'Elige una fecha o dinos qué franja te vendría bien.');
  await db.transaction(async (tx) => {
    const { t, p, s, via } = await contextoToken(tx, token, true);
    if (p.estado === 'CANCELADA') throw citaCanceladaPorFamilia();
    const ahora = new Date();
    const hasta = limiteCambio(p);
    if (hasta && ahora > hasta) throw cambioFueraDePlazo();

    const actual = await entrevistaActivaDe(tx, p.id);
    const cancelada = actual ? await cancelarEntrevista(tx, actual) : null;
    await liberarFranjas(tx, p.id);
    await tx
      .update(propuestasCita)
      .set({ estado: 'OTRA_FRANJA', franjaSolicitada: franjaTexto?.trim() || null, prefiereLlamada, respondidaEn: ahora })
      .where(eq(propuestasCita.id, p.id));
    await tx.update(tokensPublicos).set({ ultimoUsoEn: ahora }).where(eq(tokensPublicos.id, t.id));
    await cambiarEstado(tx, s, 'OTRA_FRANJA_SOLICITADA', { tipo: 'familia' }, 'OTRA_FRANJA_SOLICITADA', {
      franja: franjaTexto,
      prefiereLlamada,
      cancelaEntrevista: actual?.id ?? null,
    });

    const base = datosCorreo(s, via);
    const urlSolicitud = `${env.PUBLIC_APP_URL}/admision?ref=${s.codigo}`;
    await enviarEvento(tx, 'AVISO_OTRA_FRANJA', {
      para: env.MAIL_SECRETARIA,
      vars: {
        ...base,
        tutor: s.tutorNombre,
        telefono: s.telefono,
        franja_solicitada: franjaTexto?.trim() || 'Sin indicar',
        prefiere_llamada: prefiereLlamada ? 'Sí' : 'No',
        enlace: urlSolicitud,
        boton: boton(urlSolicitud, 'Abrir la solicitud'),
      },
      solicitudId: s.id,
    });
    if (cancelada) {
      await enviarEvento(tx, 'CITA_CANCELADA', {
        para: s.email,
        vars: { ...base, fecha_entrevista: diaLargo(cancelada.inicio), hora: hora(cancelada.inicio), motivo: 'Has indicado que prefieres otra franja; te escribiremos con una nueva fecha.' },
        adjuntos: [adjuntoIcs(cancelada, base.alumna, true)],
        solicitudId: s.id,
      });
    }
  });
  return verCita(token);
}

/**
 * La familia cancela la cita desde su enlace (el del recordatorio del día antes): se libera la
 * hora, la solicitud vuelve a revisión para proponer otras fechas (paso 13 del diagrama) y
 * secretaría recibe el aviso en la bandeja y por correo. La familia recibe la anulación (.ics).
 */
export async function cancelarPorFamilia(token: string, motivo: string | null) {
  await db.transaction(async (tx) => {
    const { t, p, s, via } = await contextoToken(tx, token, true);
    if (p.estado === 'CANCELADA') throw citaCanceladaPorFamilia();
    const e = p.estado === 'CONFIRMADA' ? await entrevistaActivaDe(tx, p.id) : null;
    if (!e || !['PROGRAMADA', 'REPROGRAMADA'].includes(e.estado)) {
      throw conflict('SIN_CITA_CONFIRMADA', 'No hay ninguna cita confirmada que cancelar.');
    }
    const ahora = new Date();
    if (e.inicio <= ahora) throw gone('ENTREVISTA_PASADA', `La entrevista ya ha empezado o pasado. Llama a secretaría (${CENTRO.telefono}).`);

    const texto = motivo?.trim() || null;
    const cancelada = await cancelarEntrevista(tx, e);
    await liberarFranjas(tx, p.id);
    await tx.update(propuestasCita).set({ estado: 'CANCELADA', respondidaEn: ahora }).where(eq(propuestasCita.id, p.id));
    await tx.update(tokensPublicos).set({ ultimoUsoEn: ahora }).where(eq(tokensPublicos.id, t.id));
    // `inicio` en el detalle: el aviso de la bandeja dice qué cita era.
    const detalle = { entrevistaId: e.id, inicio: e.inicio.toISOString(), motivo: texto };
    if (s.estado === 'ENTREVISTA_PROGRAMADA') await cambiarEstado(tx, s, 'EN_REVISION', { tipo: 'familia' }, 'CITA_CANCELADA_FAMILIA', detalle);
    else await registrarEvento(tx, s.id, { tipo: 'familia' }, 'CITA_CANCELADA_FAMILIA', { detalle });

    const base = datosCorreo(s, via);
    const urlSolicitud = `${env.PUBLIC_APP_URL}/admision?ref=${s.codigo}`;
    await enviarEvento(tx, 'AVISO_CANCELACION_FAMILIA', {
      para: env.MAIL_SECRETARIA,
      vars: {
        ...base,
        tutor: s.tutorNombre,
        telefono: s.telefono,
        fecha_entrevista: diaLargo(e.inicio),
        hora: hora(e.inicio),
        motivo: texto ?? 'Sin indicar',
        enlace: urlSolicitud,
        boton: boton(urlSolicitud, 'Abrir la solicitud'),
      },
      solicitudId: s.id,
    });
    await enviarEvento(tx, 'CITA_CANCELADA', {
      para: s.email,
      vars: { ...base, fecha_entrevista: diaLargo(cancelada.inicio), hora: hora(cancelada.inicio), motivo: 'Has cancelado la entrevista desde tu enlace.' },
      adjuntos: [adjuntoIcs(cancelada, base.alumna, true)],
      solicitudId: s.id,
    });
  });
  return verCita(token);
}

/** .ics para "Añadir a mi calendario". */
export async function icsDeToken(token: string) {
  const { p, s } = await contextoToken(db, token);
  const e = await entrevistaActivaDe(db, p.id);
  if (!e) throw notFound('Aún no has elegido fecha.', 'SIN_CITA');
  return icsEntrevista(e, `${s.alumnaNombre} ${s.alumnaApellidos}`);
}

/** Para subir/quitar notas desde el enlace. */
export async function solicitudDeToken(token: string) {
  const { s, p } = await contextoToken(db, token);
  const e = await entrevistaActivaDe(db, p.id);
  if (e && e.fin < new Date()) throw gone('ENTREVISTA_PASADA', 'La entrevista ya se ha celebrado.');
  return s;
}

export { cancelarEntrevista, liberarFranjas, adjuntoIcs };

// ── Entrevista previa (paso 6 del diagrama) ─────────────────────────────────

/** Lugar con el que se guarda una entrevista hecha fuera de la plataforma: no ocupa la agenda. */
export const LUGAR_ENTREVISTA_PREVIA = 'Entrevista previa (registrada sin cita)';

export const entrevistaPreviaBody = z.object({
  /** Día en que se celebró (AAAA-MM-DD). Nunca futuro: si aún no se ha hecho, se cita. */
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha AAAA-MM-DD.'),
  /** Nota de la entrevista: no la ve la familia. */
  notas: z.string().trim().max(4000).optional().nullable(),
});

/**
 * «¿Ya tuvo entrevista? Sí»: se registra la entrevista ya celebrada, sin repetirla y sin
 * ocupar la agenda, y la solicitud pasa directa a «Evaluada · pendiente de decisión».
 * Si había fechas propuestas, se anulan y se liberan (sin correo: la familia ya fue entrevistada).
 */
export async function registrarEntrevistaPrevia(solicitudId: string, d: z.infer<typeof entrevistaPreviaBody>, usuarioId: string) {
  if (d.fecha > fechaLocal(new Date())) {
    throw badRequest('FECHA_FUTURA', 'La entrevista previa no puede tener fecha futura: si aún no se ha hecho, cita a la familia.');
  }
  const cfg = await agendaConfig();
  return db.transaction(async (tx) => {
    const { s, via } = await obtenerSolicitud(tx, solicitudId, true);
    if (!ESTADOS_ENTREVISTA_PREVIA.includes(s.estado)) {
      throw conflict('ESTADO_NO_PERMITE', `No se puede registrar una entrevista previa en una solicitud en estado “${ETIQUETA_ESTADO[s.estado]}”.`);
    }
    const revision = await calcularRevision(tx, s, via);
    if (!revision.puedeCitar) {
      throw conflict('SOLICITUD_INCOMPLETA', 'Completa los datos de la solicitud antes de registrar la entrevista.', { faltan: revision.faltan });
    }

    const { anteriores } = await anularPropuestasVigentes(tx, solicitudId);
    const inicio = horaLocalAUtc(d.fecha, '12:00');
    const [e] = await tx
      .insert(entrevistas)
      .values({
        solicitudId,
        inicio,
        fin: sumarMin(inicio, cfg.duracionPorDefecto),
        lugar: LUGAR_ENTREVISTA_PREVIA,
        estado: 'REALIZADA',
        notas: d.notas?.trim() || null,
      })
      .returning();
    await tx.update(solicitudes).set({ revision, revisadaEn: new Date() }).where(eq(solicitudes.id, solicitudId));
    await cambiarEstado(tx, s, 'ENTREVISTA_REALIZADA', { tipo: 'usuario', usuarioId }, 'ENTREVISTA_PREVIA', {
      entrevistaId: e!.id,
      fecha: d.fecha,
      sustituye: anteriores.map((a) => a.id),
    });

    return {
      estado: 'ENTREVISTA_REALIZADA' as const,
      estadoEtiqueta: ETIQUETA_ESTADO.ENTREVISTA_REALIZADA,
      entrevista: { id: e!.id, inicio: e!.inicio, fin: e!.fin, dia: diaLargo(e!.inicio), estado: e!.estado, lugar: e!.lugar, notas: e!.notas },
    };
  });
}
