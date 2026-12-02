import { and, desc, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import type { z } from 'zod';
import { CENTRO, env } from '../../config/env';
import { boton } from '../../correo/plantillas';
import { enviarEvento } from '../../correo/enviar';
import { ciclos, documentos, enlacesEntrevistadora, entrevistadores, entrevistas, propuestaEntrevistadores } from '../../db/schema';
import { hashToken, nuevoToken } from '../../lib/crypto';
import { db } from '../../lib/db';
import { gone, notFound } from '../../lib/errors';
import { diaLargo, fechaLocal, franja, hora, sumarDias, sumarMin } from '../../lib/fechas';
import { logger } from '../../lib/logger';
import { almacen } from '../../lib/storage';
import { entrevistadorasDePropuestas, unirNombres } from '../calendario/calendario.service';
import { datosCorreo, obtenerSolicitud, registrarEvento } from '../solicitudes/comun';
import { ETIQUETA_FAMILIA_VIA } from '../solicitudes/dominio';
import { actualizar, type actualizarEntrevistaBody } from './entrevistas.service';

/**
 * Enlace de la entrevistadora (acordado con Luis Huapaya el 27/11/2026). 10 minutos antes de cada
 * cita, cada entrevistadora con correo recibe un enlace, sin login, para rellenar la ficha y
 * registrar el resultado o «No se presentó». Se avisa tan cerca de la cita porque se dan con
 * meses de antelación y un correo enviado al citar se perdería entre otros.
 */

/** Minutos antes de la cita en que sale el correo. */
export const MINUTOS_ANTES = 10;
/** Después de la cita, el enlace sigue valiendo para terminar la ficha. */
const DIAS_VALIDEZ = 7;

export const urlEntrevistadora = (token: string) => `${env.PUBLIC_APP_URL}/entrevista/${token}`;

/**
 * Citas que empiezan en 10 minutos o menos (o ya en curso) y entrevistadoras a las que aún no se
 * avisó para esa hora. Sin correo o desactivadas, no se las avisa. Si la tarea no corrió a tiempo
 * (la API estaba parada), el aviso sale igual mientras la cita no haya terminado.
 */
export async function avisosEntrevistadoras(ahora = new Date()) {
  const pendientes = await db
    .select({ e: entrevistas, ent: entrevistadores })
    .from(entrevistas)
    .innerJoin(propuestaEntrevistadores, eq(propuestaEntrevistadores.propuestaId, entrevistas.propuestaId))
    .innerJoin(entrevistadores, eq(entrevistadores.id, propuestaEntrevistadores.entrevistadorId))
    .leftJoin(
      enlacesEntrevistadora,
      and(
        eq(enlacesEntrevistadora.entrevistaId, entrevistas.id),
        eq(enlacesEntrevistadora.entrevistadorId, entrevistadores.id),
        eq(enlacesEntrevistadora.inicioAvisado, entrevistas.inicio),
      ),
    )
    .where(
      and(
        inArray(entrevistas.estado, ['PROGRAMADA', 'REPROGRAMADA']),
        lte(entrevistas.inicio, sumarMin(ahora, MINUTOS_ANTES)),
        gt(entrevistas.fin, ahora),
        eq(entrevistadores.activo, true),
        isNotNull(entrevistadores.email),
        isNull(enlacesEntrevistadora.id),
      ),
    );

  let enviados = 0;
  for (const { e, ent } of pendientes) {
    await db.transaction(async (tx) => {
      const token = nuevoToken();
      // Reclamar el aviso: si otra instancia ya lo hizo, no se duplica.
      const r = await tx
        .insert(enlacesEntrevistadora)
        .values({ entrevistaId: e.id, entrevistadorId: ent.id, inicioAvisado: e.inicio, tokenHash: hashToken(token), expiraEn: sumarDias(e.fin, DIAS_VALIDEZ) })
        .onConflictDoNothing()
        .returning({ id: enlacesEntrevistadora.id });
      if (!r.length) return;
      const { s, via } = await obtenerSolicitud(tx, e.solicitudId);
      const enlace = urlEntrevistadora(token);
      const quienes = (await entrevistadorasDePropuestas([e.propuestaId!])).get(e.propuestaId!) ?? [];
      const enviado = await enviarEvento(tx, 'FICHA_ENTREVISTADORA', {
        para: ent.email!,
        vars: {
          ...datosCorreo(s, via),
          entrevistadora: ent.nombre,
          familia: s.tutorNombre,
          telefono: s.telefono,
          fecha_entrevista: diaLargo(e.inicio),
          hora: hora(e.inicio),
          hora_fin: hora(e.fin),
          sala: e.lugar,
          con: unirNombres(quienes.map((x) => x.nombre)),
          enlace,
          boton: boton(enlace, 'Abrir la ficha de la entrevista'),
        },
        // Sin solicitudId: el historial de la solicitud enseña «Correos a la familia».
      });
      await registrarEvento(tx, s.id, { tipo: 'sistema' }, 'AVISO_ENTREVISTADORA', { detalle: { entrevistaId: e.id, entrevistadora: ent.nombre, enviado } });
      if (enviado) enviados++;
    });
  }
  if (enviados) logger.info({ enviados }, 'Avisos a entrevistadoras encolados');
  return enviados;
}

// ── Página pública de la entrevistadora (/entrevista/:token) ────────────────

async function contexto(token: string) {
  const [l] = await db
    .select({ l: enlacesEntrevistadora, ent: entrevistadores })
    .from(enlacesEntrevistadora)
    .innerJoin(entrevistadores, eq(entrevistadores.id, enlacesEntrevistadora.entrevistadorId))
    .where(eq(enlacesEntrevistadora.tokenHash, hashToken(token)))
    .limit(1);
  if (!l) throw notFound('Este enlace no es válido.', 'ENLACE_NO_VALIDO');
  if (l.l.expiraEn < new Date()) {
    throw gone('ENLACE_CADUCADO', `Este enlace ha caducado. Si falta algo en la ficha, pide a secretaría que lo complete (${CENTRO.telefono}).`);
  }
  const [e] = await db.select().from(entrevistas).where(eq(entrevistas.id, l.l.entrevistaId));
  if (!e) throw notFound('Este enlace no es válido.', 'ENLACE_NO_VALIDO');
  return { enlace: l.l, ent: l.ent, e };
}

/** Lo que ve la entrevistadora: la cita, la solicitud, la ficha y el boletín, si lo hay. */
export async function verEnlace(token: string) {
  const { enlace, ent, e } = await contexto(token);
  await db.update(enlacesEntrevistadora).set({ ultimoUsoEn: new Date() }).where(eq(enlacesEntrevistadora.id, enlace.id));
  const { s, via } = await obtenerSolicitud(db, e.solicitudId);
  const [ciclo] = s.cicloId ? await db.select({ nombre: ciclos.nombre }).from(ciclos).where(eq(ciclos.id, s.cicloId)) : [];
  const [boletin] = await db
    .select({ id: documentos.id, nombre: documentos.nombreOriginal })
    .from(documentos)
    .where(and(eq(documentos.solicitudId, s.id), eq(documentos.tipo, 'BOLETIN_NOTAS'), isNull(documentos.eliminadoEn)))
    .orderBy(desc(documentos.createdAt))
    .limit(1);
  const quienes = e.propuestaId ? ((await entrevistadorasDePropuestas([e.propuestaId])).get(e.propuestaId) ?? []) : [];
  const ahora = new Date();
  return {
    entrevistadora: ent.nombre,
    con: quienes.length ? unirNombres(quienes.map((x) => x.nombre)) : CENTRO.entrevista.con,
    entrevista: {
      inicio: e.inicio,
      fin: e.fin,
      dia: diaLargo(e.inicio),
      franja: franja(e.inicio, e.fin),
      lugar: e.lugar,
      estado: e.estado,
      notas: e.notas,
      ficha: e.ficha ?? null,
      // «Registrar resultado» y «No se presentó», solo desde la hora de la cita.
      empezada: e.inicio <= ahora,
    },
    solicitud: {
      codigo: s.codigo,
      alumna: `${s.alumnaNombre} ${s.alumnaApellidos}`.trim(),
      familia: s.tutorNombre,
      telefono: s.telefono,
      via: ETIQUETA_FAMILIA_VIA[via.familia],
      curso: `${via.curso}º`,
      ciclo: ciclo?.nombre ?? null,
      familiaVia: via.familia,
      cursoNumero: via.curso,
      centroProcedencia: s.centroProcedencia,
    },
    boletin: boletin ?? null,
    hoy: fechaLocal(ahora),
    centroTelefono: CENTRO.telefono,
  };
}

/** Guardar la ficha, la nota y el resultado: lo mismo que secretaría, a nombre de la entrevistadora. */
export async function actualizarDesdeEnlace(token: string, d: z.infer<typeof actualizarEntrevistaBody>) {
  const { enlace, ent, e } = await contexto(token);
  await actualizar(e.id, d, { tipo: 'entrevistadora', nombre: ent.nombre });
  await db.update(enlacesEntrevistadora).set({ ultimoUsoEn: new Date() }).where(eq(enlacesEntrevistadora.id, enlace.id));
  return verEnlace(token);
}

/** El boletín de notas que subió la familia, para verlo durante la entrevista. */
export async function boletinDesdeEnlace(token: string) {
  const { e } = await contexto(token);
  const [d] = await db
    .select()
    .from(documentos)
    .where(and(eq(documentos.solicitudId, e.solicitudId), eq(documentos.tipo, 'BOLETIN_NOTAS'), isNull(documentos.eliminadoEn)))
    .orderBy(desc(documentos.createdAt))
    .limit(1);
  if (!d) throw notFound('La familia no ha subido el boletín de notas.', 'SIN_BOLETIN');
  return { doc: d, datos: await almacen.leer(d.clave) };
}
