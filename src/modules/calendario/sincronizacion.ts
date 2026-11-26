import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { CENTRO, env } from '../../config/env';
import {
  calendarioPendientes,
  ciclos,
  entrevistadores,
  eventosCalendario,
  franjasAgenda,
  propuestaEntrevistadores,
  propuestasCita,
  solicitudes,
  vias,
} from '../../db/schema';
import { db, pool } from '../../lib/db';
import { type ClienteGoogleCalendar, type EventoCalendario, GoogleCalendarError } from '../../lib/google-calendar';
import { logger } from '../../lib/logger';
import { clienteCalendario } from './calendario.service';

/**
 * Google Calendar (B1, 24/11/2026), entrega 3: los eventos en el calendario de cada entrevistadora.
 *
 * Lo que debe haber se deduce de la propia cita, sin depender de quién la cambió:
 *  - fecha propuesta (franja RESERVADA) → evento provisional en el calendario de cada entrevistadora;
 *  - fecha elegida (CONFIRMADA) → el evento pasa a definitivo;
 *  - fecha liberada (la familia eligió otra, cancelación, caducidad, nueva propuesta) → se borra.
 * Un disparador de la base de datos pone la propuesta en `calendario_pendientes` cada vez que
 * cambian sus franjas o sus entrevistadoras; esta tarea compara y aplica las diferencias.
 * Si Google falla, se reintenta más tarde (la cita sigue su curso: Google nunca la bloquea).
 */

/** Espera entre reintentos: 1, 2, 4… minutos, como mucho 6 horas. */
const esperaMin = (intentos: number) => Math.min(2 ** Math.max(0, intentos - 1), 360);

/** «Lucía G.»: lo justo para reconocerla, sin datos de la familia. */
export function nombreCorto(nombre: string, apellidos: string): string {
  const inicial = apellidos.trim().charAt(0);
  return `${nombre.trim().split(/\s+/)[0] ?? ''}${inicial ? ` ${inicial.toUpperCase()}.` : ''}`;
}

interface Deseado {
  franjaId: string;
  entrevistadorId: string;
  calendarioId: string;
  evento: EventoCalendario;
  firma: string;
}

const firmaDe = (calendarioId: string, e: EventoCalendario) =>
  createHash('sha256')
    .update(JSON.stringify([calendarioId, e.titulo, e.descripcion, e.lugar, e.inicio.toISOString(), e.fin.toISOString(), !!e.provisional]))
    .digest('hex')
    .slice(0, 32);

/** Lo que debería haber en Google para una propuesta. */
async function deseados(propuestaId: string): Promise<Deseado[] | null> {
  const [p] = await db
    .select({
      id: propuestasCita.id,
      codigo: solicitudes.codigo,
      nombre: solicitudes.alumnaNombre,
      apellidos: solicitudes.alumnaApellidos,
      via: vias.nombre,
      ciclo: ciclos.nombre,
    })
    .from(propuestasCita)
    .innerJoin(solicitudes, eq(solicitudes.id, propuestasCita.solicitudId))
    .innerJoin(vias, eq(vias.id, solicitudes.viaId))
    .leftJoin(ciclos, eq(ciclos.id, solicitudes.cicloId))
    .where(eq(propuestasCita.id, propuestaId));
  if (!p) return null;

  const ents = await db
    .select({ id: entrevistadores.id, calendarioId: entrevistadores.calendarioId })
    .from(propuestaEntrevistadores)
    .innerJoin(entrevistadores, eq(entrevistadores.id, propuestaEntrevistadores.entrevistadorId))
    .where(and(eq(propuestaEntrevistadores.propuestaId, propuestaId), isNotNull(entrevistadores.calendarioId)));
  const franjas = await db
    .select()
    .from(franjasAgenda)
    .where(and(eq(franjasAgenda.propuestaId, propuestaId), inArray(franjasAgenda.estado, ['RESERVADA', 'CONFIRMADA'])))
    .orderBy(asc(franjasAgenda.inicio));

  const alumna = nombreCorto(p.nombre, p.apellidos);
  const estudio = p.ciclo ? `${p.via} · ${p.ciclo}` : p.via;
  const enlace = `${env.PUBLIC_APP_URL}/admision?ref=${encodeURIComponent(p.codigo)}`;
  const out: Deseado[] = [];
  for (const f of franjas) {
    const provisional = f.estado === 'RESERVADA';
    const evento: EventoCalendario = {
      titulo: provisional ? `Propuesta de entrevista · ${alumna} · ${estudio}` : `Entrevista · ${alumna} · ${estudio}`,
      descripcion: provisional
        ? `Fecha propuesta a la familia, pendiente de que elija. Si elige otra, este evento se borra solo.\n\nSolicitud ${p.codigo}: ${enlace}`
        : `Entrevista de admisión confirmada por la familia.\n\nSolicitud ${p.codigo}: ${enlace}`,
      lugar: CENTRO.entrevista.lugar,
      inicio: f.inicio,
      fin: f.fin,
      provisional,
      privados: { propuestaId, franjaId: f.id },
    };
    for (const e of ents) out.push({ franjaId: f.id, entrevistadorId: e.id, calendarioId: e.calendarioId!, evento, firma: firmaDe(e.calendarioId!, evento) });
  }
  return out;
}

/**
 * Deja Google como debe estar para una propuesta. Lo que ya se hizo queda apuntado fila a fila:
 * si falla a medias, el reintento sigue donde se quedó. Un calendario sin acceso no frena a los
 * demás (queda en el registro); una caída de Google, sí (se reintenta todo más tarde).
 */
export async function sincronizarPropuesta(c: ClienteGoogleCalendar, propuestaId: string): Promise<{ creados: number; actualizados: number; borrados: number; sinAcceso: number }> {
  const r = { creados: 0, actualizados: 0, borrados: 0, sinAcceso: 0 };
  const quiero = (await deseados(propuestaId)) ?? [];
  const tengo = await db.select().from(eventosCalendario).where(eq(eventosCalendario.propuestaId, propuestaId));
  const clave = (franjaId: string, entrevistadorId: string) => `${franjaId}|${entrevistadorId}`;
  const porClave = new Map(quiero.map((d) => [clave(d.franjaId, d.entrevistadorId), d]));
  const ahora = new Date();

  const conAcceso = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof GoogleCalendarError && err.motivo === 'SIN_ACCESO') {
        r.sinAcceso++;
        return;
      }
      throw err;
    }
  };

  for (const fila of tengo) {
    const d = porClave.get(clave(fila.franjaId, fila.entrevistadorId));
    if (d && d.calendarioId === fila.calendarioId) {
      porClave.delete(clave(fila.franjaId, fila.entrevistadorId));
      if (d.firma === fila.firma) continue;
      await conAcceso(async () => {
        await c.actualizarEvento(fila.calendarioId, fila.googleEventoId, d.evento);
        await db.update(eventosCalendario).set({ firma: d.firma }).where(eq(eventosCalendario.id, fila.id));
        r.actualizados++;
      });
    } else {
      // Ya no toca (o cambió de calendario: se borra del antiguo y se crea en el nuevo).
      await conAcceso(async () => {
        await c.borrarEvento(fila.calendarioId, fila.googleEventoId);
        r.borrados++;
      });
      await db.delete(eventosCalendario).where(eq(eventosCalendario.id, fila.id));
    }
  }
  for (const d of porClave.values()) {
    // No se crean citas que ya pasaron.
    if (d.evento.fin <= ahora) continue;
    await conAcceso(async () => {
      const { id } = await c.crearEvento(d.calendarioId, d.evento);
      await db
        .insert(eventosCalendario)
        .values({ propuestaId, franjaId: d.franjaId, entrevistadorId: d.entrevistadorId, calendarioId: d.calendarioId, googleEventoId: id, firma: d.firma });
      r.creados++;
    });
  }
  return r;
}

let enCurso: Promise<unknown> | null = null;

/**
 * Procesa la cola: cada propuesta pendiente se sincroniza; si va bien, sale de la cola (salvo que
 * haya vuelto a cambiar mientras tanto). Sin Google configurado, la cola se vacía sin más.
 */
export async function procesarCalendario(lote = 20): Promise<{ hechas: number; fallidas: number }> {
  // Una sola vuelta a la vez (la tarea periódica y el aviso tras citar), también con varias réplicas:
  // dos a la vez crearían el mismo evento dos veces.
  const conexion = await pool.connect();
  try {
    const { rows } = await conexion.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext('calendario')) as ok");
    if (!rows[0]?.ok) return { hechas: 0, fallidas: 0 };
    try {
      return await procesarCola(lote);
    } finally {
      await conexion.query("select pg_advisory_unlock(hashtext('calendario'))");
    }
  } finally {
    conexion.release();
  }
}

async function procesarCola(lote: number): Promise<{ hechas: number; fallidas: number }> {
  const c = clienteCalendario();
  if (!c) {
    await db.delete(calendarioPendientes);
    return { hechas: 0, fallidas: 0 };
  }
  // pedida_en como texto: JavaScript pierde los microsegundos y la comparación fallaría.
  const filas = await db
    .select({ propuestaId: calendarioPendientes.propuestaId, intentos: calendarioPendientes.intentos, pedidaEn: sql<string>`${calendarioPendientes.pedidaEn}::text` })
    .from(calendarioPendientes)
    .where(lte(calendarioPendientes.proximoIntento, new Date()))
    .orderBy(asc(calendarioPendientes.pedidaEn))
    .limit(lote);
  let hechas = 0;
  let fallidas = 0;
  for (const f of filas) {
    try {
      const r = await sincronizarPropuesta(c, f.propuestaId);
      if (r.creados || r.actualizados || r.borrados || r.sinAcceso) logger.info({ propuestaId: f.propuestaId, ...r }, 'Google Calendar sincronizado');
      await db.delete(calendarioPendientes).where(and(eq(calendarioPendientes.propuestaId, f.propuestaId), sql`${calendarioPendientes.pedidaEn}::text = ${f.pedidaEn}`));
      hechas++;
    } catch (err) {
      fallidas++;
      const intentos = f.intentos + 1;
      const mensaje = err instanceof Error ? err.message : String(err);
      logger.warn({ propuestaId: f.propuestaId, intentos, error: mensaje }, 'Google Calendar: se reintentará');
      await db
        .update(calendarioPendientes)
        .set({ intentos, ultimoError: mensaje.slice(0, 500), proximoIntento: sql`now() + make_interval(mins => ${esperaMin(intentos)})` })
        .where(and(eq(calendarioPendientes.propuestaId, f.propuestaId), sql`${calendarioPendientes.pedidaEn}::text = ${f.pedidaEn}`));
    }
  }
  return { hechas, fallidas };
}

/**
 * Tras citar, elegir o cancelar: que no espere a la próxima vuelta de la tarea. Si ya hay una
 * en marcha, la siguiente vuelta lo recoge.
 */
export function despertarCalendario(): void {
  if (env.NODE_ENV === 'test' || enCurso) return;
  enCurso = procesarCalendario()
    .catch((err: unknown) => logger.error({ err }, 'Fallo al sincronizar Google Calendar'))
    .finally(() => {
      enCurso = null;
    });
}
