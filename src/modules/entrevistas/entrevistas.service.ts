import { and, asc, eq, gte, ilike, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { CENTRO } from '../../config/env';
import {
  documentos,
  entrevistas,
  estadoEntrevistaEnum,
  familiaViaEnum,
  franjasAgenda,
  propuestasCita,
  solicitudes,
  vias,
} from '../../db/schema';
import { db } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { diaLargo, fechaLocal, franja, hora, horaLocalAUtc } from '../../lib/fechas';
import { enviarEvento } from '../../correo/enviar';
import { cambiarEstado, datosCorreo, obtenerSolicitud, registrarEvento, type Actor } from '../solicitudes/comun';
import { ETIQUETA_ESTADO_ENTREVISTA, ETIQUETA_FAMILIA_VIA } from '../solicitudes/dominio';
import { adjuntoIcs, cancelarEntrevista, liberarFranjas } from '../citacion/citacion.service';
import { combinarFicha, erroresFicha, faltanParaRealizada, fichaEntrada } from './ficha';
import { entrevistadorasDePropuestas } from '../calendario/calendario.service';

const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const lista = <T extends readonly [string, ...string[]]>(v: T) =>
  z
    .union([z.enum(v), z.array(z.enum(v))])
    .optional()
    .transform((x) => (x === undefined ? undefined : Array.isArray(x) ? x : [x]));

export const listarEntrevistasQuery = z.object({
  desde: fecha,
  hasta: fecha,
  estado: lista(estadoEntrevistaEnum.enumValues),
  familiaVia: lista(familiaViaEnum.enumValues),
  curso: z.coerce.number().int().min(1).max(2).optional(),
  q: z.string().trim().max(100).optional(),
  /** Incluir propuestas aún sin respuesta (se pintan como "Sin confirmar"). */
  incluirPendientes: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

export const actualizarEntrevistaBody = z
  .object({
    estado: z.enum(['REALIZADA', 'NO_PRESENTADA']).optional(),
    notas: z.string().trim().max(4000).nullable().optional(),
    /** Ficha de la entrevista (parcial: lo que no llega se conserva). */
    ficha: fichaEntrada.optional(),
  })
  .refine((o) => Object.keys(o).length > 0, 'Nada que actualizar.');

export const cancelarBody = z.object({
  motivo: z.string().trim().max(500).optional().nullable(),
  notificar: z.boolean().default(true),
});

/** Vista calendario semanal y vista lista (mismo endpoint; el front agrupa). */
export async function listar(q: z.infer<typeof listarEntrevistasQuery>) {
  const ini = horaLocalAUtc(q.desde, '00:00');
  const fin = horaLocalAUtc(q.hasta, '23:59');
  const c: SQL[] = [gte(entrevistas.inicio, ini), lt(entrevistas.inicio, fin)];
  c.push(q.estado?.length ? inArray(entrevistas.estado, q.estado) : sql`${entrevistas.estado} <> 'CANCELADA'`);
  const filtrosSolicitud: SQL[] = [];
  if (q.familiaVia?.length) filtrosSolicitud.push(inArray(vias.familia, q.familiaVia));
  if (q.curso) filtrosSolicitud.push(eq(vias.curso, q.curso));
  if (q.q) {
    const t = `%${q.q.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
    filtrosSolicitud.push(or(ilike(sql`${solicitudes.alumnaNombre} || ' ' || ${solicitudes.alumnaApellidos}`, t), ilike(solicitudes.tutorNombre, t), ilike(solicitudes.codigo, t))!);
  }

  const filas = await db
    .select({ e: entrevistas, s: solicitudes, via: vias })
    .from(entrevistas)
    .innerJoin(solicitudes, eq(solicitudes.id, entrevistas.solicitudId))
    .innerJoin(vias, eq(vias.id, solicitudes.viaId))
    .where(and(...c, ...filtrosSolicitud))
    .orderBy(asc(entrevistas.inicio));

  const ids = filas.map((f) => f.s.id);
  const conNotas = new Set(
    ids.length
      ? (
          await db
            .select({ id: documentos.solicitudId })
            .from(documentos)
            .where(and(inArray(documentos.solicitudId, ids), eq(documentos.tipo, 'BOLETIN_NOTAS'), isNull(documentos.eliminadoEn)))
        ).map((d) => d.id)
      : [],
  );

  // Quién entrevista (Google Calendar, B1): las de la propuesta; sin ellas, el equipo directivo.
  const propuestaIds = filas.map((f) => f.e.propuestaId).filter((x): x is string => !!x);
  const quienes = await entrevistadorasDePropuestas(propuestaIds);
  const con = (propuestaId: string | null) => {
    const lista = (propuestaId && quienes.get(propuestaId)) || [];
    return { entrevistadoras: lista, con: lista.length ? lista.map((x) => x.nombre).join(', ') : CENTRO.entrevista.con };
  };

  const items = filas.map(({ e, s, via }) => ({
    id: e.id,
    tipo: 'entrevista' as const,
    inicio: e.inicio,
    fin: e.fin,
    dia: diaLargo(e.inicio),
    franja: franja(e.inicio, e.fin),
    estado: e.estado,
    estadoEtiqueta: ETIQUETA_ESTADO_ENTREVISTA[e.estado],
    alumna: `${s.alumnaNombre} ${s.alumnaApellidos}`,
    familia: s.tutorNombre,
    telefono: s.telefono,
    via: ETIQUETA_FAMILIA_VIA[via.familia],
    curso: `${via.curso}º`,
    ...con(e.propuestaId),
    lugar: e.lugar,
    modalidad: e.modalidad,
    notasRecibidas: conNotas.has(s.id),
    notas: e.notas,
    ficha: e.ficha ?? null,
    // Para la ficha: la modalidad y la optativa solo se piden en Bachillerato.
    familiaVia: via.familia,
    cursoNumero: via.curso,
    solicitud: { id: s.id, codigo: s.codigo, estado: s.estado },
  }));

  // Huecos propuestos sin respuesta: se muestran en gris como "Sin confirmar".
  let pendientes: unknown[] = [];
  if (q.incluirPendientes && !q.estado?.length) {
    const ps = await db
      .select({ hueco: franjasAgenda, p: propuestasCita, s: solicitudes, via: vias })
      .from(franjasAgenda)
      .innerJoin(propuestasCita, eq(propuestasCita.id, franjasAgenda.propuestaId))
      .innerJoin(solicitudes, eq(solicitudes.id, propuestasCita.solicitudId))
      .innerJoin(vias, eq(vias.id, solicitudes.viaId))
      .where(and(eq(franjasAgenda.estado, 'RESERVADA'), eq(propuestasCita.estado, 'PENDIENTE'), gte(franjasAgenda.inicio, ini), lt(franjasAgenda.inicio, fin), ...filtrosSolicitud))
      .orderBy(asc(franjasAgenda.inicio));
    const quienesP = await entrevistadorasDePropuestas([...new Set(ps.map((x) => x.p.id))]);
    pendientes = ps.map(({ hueco, p, s, via }) => ({
      id: `${p.id}:${hueco.id}`,
      tipo: 'propuesta' as const,
      inicio: hueco.inicio,
      fin: hueco.fin,
      dia: diaLargo(hueco.inicio),
      franja: franja(hueco.inicio, hueco.fin),
      estado: 'SIN_CONFIRMAR',
      estadoEtiqueta: 'Sin confirmar · reservada',
      alumna: `${s.alumnaNombre} ${s.alumnaApellidos}`,
      familia: s.tutorNombre,
      via: ETIQUETA_FAMILIA_VIA[via.familia],
      curso: `${via.curso}º`,
      entrevistadoras: quienesP.get(p.id) ?? [],
      con: (quienesP.get(p.id) ?? []).map((x) => x.nombre).join(', ') || CENTRO.entrevista.con,
      lugar: CENTRO.entrevista.lugar,
      solicitud: { id: s.id, codigo: s.codigo, estado: s.estado },
    }));
  }
  return { items, pendientes };
}

/** Secretaría desde la plataforma o la entrevistadora desde el enlace de su correo. */
export async function actualizar(id: string, d: z.infer<typeof actualizarEntrevistaBody>, actor: Actor) {
  return db.transaction(async (tx) => {
    const [e] = await tx.select().from(entrevistas).where(eq(entrevistas.id, id)).for('update');
    if (!e) throw notFound('Entrevista no encontrada.');
    if (e.estado === 'CANCELADA') throw conflict('ENTREVISTA_CANCELADA', 'La entrevista está cancelada.');
    if (d.estado && e.inicio > new Date()) throw conflict('ENTREVISTA_FUTURA', 'No se puede marcar como celebrada una entrevista que aún no ha tenido lugar.');
    const { s, via } = await obtenerSolicitud(tx, e.solicitudId, true);

    const ficha = d.ficha ? combinarFicha(e.ficha, d.ficha) : e.ficha;
    if (d.ficha) {
      const errores = erroresFicha(ficha!, via.familia, fechaLocal(new Date()));
      if (errores.length) throw badRequest('DATOS_INVALIDOS', errores[0]!.mensaje, errores);
    }
    // Realizada (ahora, o ya lo era y se edita la ficha): valoración y entrevistados (05/11/2026).
    // Una realizada de antes de la ficha puede seguir editando solo la nota.
    const realizada = (d.estado ?? e.estado) === 'REALIZADA';
    if (realizada && (d.estado === 'REALIZADA' || d.ficha)) {
      const faltan = faltanParaRealizada(ficha);
      if (faltan.length) {
        throw badRequest('FICHA_INCOMPLETA', 'Para registrar la entrevista como realizada, indica en la ficha la valoración y a quién se entrevistó.', { faltan });
      }
    }

    const [act] = await tx
      .update(entrevistas)
      .set({
        ...(d.estado ? { estado: d.estado } : {}),
        ...(d.notas !== undefined ? { notas: d.notas } : {}),
        ...(d.ficha ? { ficha } : {}),
      })
      .where(eq(entrevistas.id, id))
      .returning();
    if (d.estado) {
      if (d.estado === 'REALIZADA' && s.estado === 'ENTREVISTA_PROGRAMADA') {
        await cambiarEstado(tx, s, 'ENTREVISTA_REALIZADA', actor, 'ENTREVISTA_REALIZADA', { entrevistaId: id });
      } else {
        await registrarEvento(tx, s.id, actor, d.estado === 'REALIZADA' ? 'ENTREVISTA_REALIZADA' : 'ENTREVISTA_NO_PRESENTADA', { detalle: { entrevistaId: id } });
      }
    }
    return act!;
  });
}

/** Cancela desde el centro: libera el hueco, anula la propuesta y devuelve la solicitud a revisión. */
export async function cancelar(id: string, d: z.infer<typeof cancelarBody>, usuarioId: string) {
  return db.transaction(async (tx) => {
    const [e] = await tx.select().from(entrevistas).where(eq(entrevistas.id, id)).for('update');
    if (!e) throw notFound('Entrevista no encontrada.');
    if (!['PROGRAMADA', 'REPROGRAMADA'].includes(e.estado)) throw conflict('NO_CANCELABLE', 'Solo se pueden cancelar entrevistas pendientes.');
    const { s, via } = await obtenerSolicitud(tx, e.solicitudId, true);

    const cancelada = await cancelarEntrevista(tx, e);
    if (d.motivo) await tx.update(entrevistas).set({ notas: d.motivo }).where(eq(entrevistas.id, id));
    if (e.propuestaId) {
      await liberarFranjas(tx, e.propuestaId);
      await tx.update(propuestasCita).set({ estado: 'ANULADA' }).where(eq(propuestasCita.id, e.propuestaId));
    }
    await tx.execute(sql`update tokens_publicos set revocado_en = now() where solicitud_id = ${s.id} and proposito = 'ELEGIR_CITA' and revocado_en is null`);

    const actor = { tipo: 'usuario' as const, usuarioId };
    if (s.estado === 'ENTREVISTA_PROGRAMADA') await cambiarEstado(tx, s, 'EN_REVISION', actor, 'ENTREVISTA_CANCELADA', { entrevistaId: id, motivo: d.motivo });
    else await registrarEvento(tx, s.id, actor, 'ENTREVISTA_CANCELADA', { detalle: { entrevistaId: id, motivo: d.motivo } });

    if (d.notificar) {
      const datos = datosCorreo(s, via);
      await enviarEvento(tx, 'CITA_CANCELADA', {
        para: s.email,
        vars: { ...datos, fecha_entrevista: diaLargo(e.inicio), hora: hora(e.inicio), motivo: d.motivo ?? '' },
        adjuntos: [adjuntoIcs(cancelada, datos.alumna, true)],
        solicitudId: s.id,
      });
    }
    return { ok: true };
  });
}
