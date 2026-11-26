import { readFileSync } from 'node:fs';
import { asc, eq, inArray } from 'drizzle-orm';
import { env } from '../../config/env';
import { entrevistadores, propuestaEntrevistadores, type Entrevistador } from '../../db/schema';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { db } from '../../lib/db';
import { ClienteGoogleCalendar, GoogleCalendarError, leerCredenciales, type AccesoCalendario, type Intervalo, type MotivoErrorGoogle } from '../../lib/google-calendar';
import { logger } from '../../lib/logger';
import { agendaConfig } from '../ajustes/ajustes.service';

/**
 * Google Calendar (B1, 24/11/2026). Entrega 1: la conexión y el calendario de cada entrevistadora.
 * Sin credenciales, todo sigue como antes: la plataforma no mira ningún calendario.
 */

let cliente: ClienteGoogleCalendar | null | undefined;
let errorConfiguracion: string | null = null;

function crearCliente(): ClienteGoogleCalendar | null {
  let texto = env.GOOGLE_CALENDAR_CREDENCIALES;
  if (!texto && env.GOOGLE_CALENDAR_CREDENCIALES_FICHERO) {
    try {
      texto = readFileSync(env.GOOGLE_CALENDAR_CREDENCIALES_FICHERO, 'utf8');
    } catch {
      errorConfiguracion = 'No se puede leer el fichero de credenciales de Google.';
      return null;
    }
  }
  // Un fichero vacío o «{}» (el de relleno del Docker local) es «sin Google Calendar».
  if (!texto?.trim() || /^\s*\{\s*\}\s*$/.test(texto)) return null;
  try {
    return new ClienteGoogleCalendar(leerCredenciales(texto), { delegacion: env.GOOGLE_CALENDAR_DELEGACION });
  } catch (e) {
    errorConfiguracion = (e as Error).message;
    return null;
  }
}

/** El cliente de Google, o null si no está configurado. */
export function clienteCalendario(): ClienteGoogleCalendar | null {
  if (cliente === undefined) {
    cliente = crearCliente();
    if (errorConfiguracion) logger.warn({ error: errorConfiguracion }, 'Google Calendar no está disponible');
    else if (cliente) logger.info({ cuenta: cliente.cuentaServicio, delegacion: cliente.delegacion }, 'Google Calendar conectado');
  }
  return cliente;
}

/** Solo para los tests: un cliente falso (o null para «sin Google»). */
export function establecerClienteCalendario(c: ClienteGoogleCalendar | null) {
  cliente = c;
  errorConfiguracion = null;
}

export function estadoCalendario() {
  const c = clienteCalendario();
  return {
    configurado: !!c,
    /** El correo con el que cada entrevistadora comparte su calendario. */
    cuentaServicio: c?.cuentaServicio ?? null,
    delegacion: c?.delegacion ?? false,
    error: errorConfiguracion,
  };
}

const TEXTO_ACCESO: Record<Exclude<AccesoCalendario, 'ESCRITURA'>, (cuenta: string, delegacion: boolean) => string> = {
  LECTURA: (cuenta) => `Solo puede ver el calendario: para anotar las citas, compártelo con ${cuenta} con «Hacer cambios en eventos».`,
  SOLO_OCUPADO: (cuenta) => `Solo ve libre/ocupado: para anotar las citas, compártelo con ${cuenta} con «Hacer cambios en eventos».`,
  SIN_ACCESO: (cuenta, delegacion) =>
    delegacion
      ? 'No se encuentra el calendario: comprueba que el correo es de una cuenta del Google Workspace del centro.'
      : `No hay acceso: comparte el calendario con ${cuenta} con el permiso «Hacer cambios en eventos».`,
};

/**
 * «Probar conexión»: qué puede hacer la plataforma con el calendario de la entrevistadora y
 * cuánto tiene ocupado en los próximos 7 días. Guarda el resultado para la lista.
 */
export async function probarCalendario(
  entrevistadorId: string,
): Promise<{ entrevistador: Entrevistador; ocupadosSemana: number | null; disponiblesSemana: number | null }> {
  const [e] = await db.select().from(entrevistadores).where(eq(entrevistadores.id, entrevistadorId));
  if (!e) throw notFound('Entrevistadora no encontrada.', 'ENTREVISTADOR_NO_ENCONTRADO');
  if (!e.calendarioId) throw badRequest('SIN_CALENDARIO', 'Indica primero el calendario de Google de esta entrevistadora.');
  const c = clienteCalendario();
  if (!c) throw conflict('CALENDARIO_NO_CONFIGURADO', 'Google Calendar no está configurado en el servidor.');

  let acceso: AccesoCalendario | 'ERROR';
  let error: string | null = null;
  let ocupadosSemana: number | null = null;
  let disponiblesSemana: number | null = null;
  try {
    const r = await c.acceso(e.calendarioId);
    acceso = r.acceso;
    if (acceso !== 'ESCRITURA') error = TEXTO_ACCESO[acceso](c.cuentaServicio, c.delegacion);
    if (acceso !== 'SIN_ACCESO') {
      const desde = new Date();
      const { tituloDisponibilidad } = await agendaConfig();
      const r7 = (await c.ocupado([e.calendarioId], desde, new Date(desde.getTime() + 7 * 86_400_000), { tituloDisponible: tituloDisponibilidad })).get(e.calendarioId);
      ocupadosSemana = r7?.ocupado.length ?? 0;
      // null: solo ve libre/ocupado, así que no puede leer sus franjas de disponibilidad.
      disponiblesSemana = r7?.disponible ? r7.disponible.length : null;
    }
  } catch (err) {
    if (!(err instanceof GoogleCalendarError)) throw err;
    acceso = err.motivo === 'SIN_ACCESO' ? 'SIN_ACCESO' : 'ERROR';
    error = err.motivo === 'SIN_ACCESO' ? TEXTO_ACCESO.SIN_ACCESO(c.cuentaServicio, c.delegacion) : err.message;
  }
  const [x] = await db
    .update(entrevistadores)
    .set({ calendarioAcceso: acceso, calendarioComprobadoEn: new Date(), calendarioError: error })
    .where(eq(entrevistadores.id, entrevistadorId))
    .returning();
  return { entrevistador: x!, ocupadosSemana, disponiblesSemana };
}

// ── Lo ocupado de las entrevistadoras (entrega 2: citar con disponibilidad) ──

/**
 * Las entrevistadoras elegidas al citar: tienen que existir y estar activas.
 * Devuelve sus filas en el orden de la lista de Configuración.
 */
export async function entrevistadorasParaCitar(ids: string[]): Promise<Entrevistador[]> {
  const unicos = [...new Set(ids)];
  if (!unicos.length) return [];
  const filas = await db.select().from(entrevistadores).where(inArray(entrevistadores.id, unicos)).orderBy(asc(entrevistadores.orden), asc(entrevistadores.nombre));
  const validas = filas.filter((e) => e.activo);
  if (validas.length !== unicos.length) {
    throw badRequest('ENTREVISTADORA_NO_VALIDA', 'Alguna de las entrevistadoras elegidas no existe o está desactivada. Recarga la página.');
  }
  return validas;
}

export type EstadoCalendarioEntrevistadora = 'ok' | 'sin_calendario' | 'error';

export interface OcupadoEntrevistadora {
  id: string;
  nombre: string;
  estado: EstadoCalendarioEntrevistadora;
  /** Por qué no se pudo mirar su calendario (para secretaría). */
  error: string | null;
  ocupado: Intervalo[];
  /**
   * Cuándo puede entrevistar: sus eventos «Disponible para entrevistas» (B1, 25/11/2026). Vacío
   * (sin calendario, sin esos eventos o sin poder leerlos): con ella no se ofrece ninguna hora.
   */
  disponible: Intervalo[];
}

const TEXTO_ERROR: Record<MotivoErrorGoogle, string> = {
  SIN_ACCESO: 'su calendario no está compartido con la plataforma',
  CREDENCIALES: 'Google no acepta la clave de la plataforma',
  LIMITE: 'Google está limitando las consultas',
  NO_DISPONIBLE: 'Google no responde',
  OTRO: 'no se pudo consultar su calendario',
};

/**
 * Lo ocupado y la disponibilidad en Google de cada entrevistadora entre dos momentos. Si Google
 * falla, no hay disponibilidad (no se ofrece ninguna hora con ella) y vuelve el aviso para
 * secretaría.
 */
export async function ocupadoEntrevistadoras(
  ents: Entrevistador[],
  desde: Date,
  hasta: Date,
): Promise<{ consultado: boolean; aviso: string | null; entrevistadoras: OcupadoEntrevistadora[] }> {
  const base = ents.map(
    (e): OcupadoEntrevistadora => ({ id: e.id, nombre: e.nombre, estado: e.calendarioId ? 'ok' : 'sin_calendario', error: null, ocupado: [], disponible: [] }),
  );
  const c = clienteCalendario();
  const conCalendario = ents.filter((e) => e.calendarioId);
  if (!c || !conCalendario.length) return { consultado: false, aviso: null, entrevistadoras: base };
  const { tituloDisponibilidad } = await agendaConfig();
  try {
    const r = await c.ocupado(
      conCalendario.map((e) => e.calendarioId!),
      desde,
      hasta,
      { tituloDisponible: tituloDisponibilidad },
    );
    for (const o of base) {
      const e = ents.find((x) => x.id === o.id)!;
      if (!e.calendarioId) continue;
      const cal = r.get(e.calendarioId);
      if (!cal || cal.error) {
        o.estado = 'error';
        o.error = TEXTO_ERROR[cal?.error ?? 'OTRO'];
      } else if (cal.disponible === null) {
        // Solo libre/ocupado: no se pueden leer sus franjas «Disponible para entrevistas».
        o.estado = 'error';
        o.error = 'la plataforma solo ve libre/ocupado: comparte el calendario con «Hacer cambios en eventos»';
        o.ocupado = cal.ocupado;
      } else {
        o.ocupado = cal.ocupado;
        o.disponible = cal.disponible;
      }
    }
    const fallan = base.filter((o) => o.estado === 'error');
    return {
      consultado: true,
      aviso: fallan.length ? `No se pudo mirar el calendario de ${unirNombres(fallan.map((o) => o.nombre))}: con ella no se ofrece ninguna hora.` : null,
      entrevistadoras: base,
    };
  } catch (err) {
    if (!(err instanceof GoogleCalendarError)) throw err;
    logger.warn({ motivo: err.motivo, error: err.message }, 'Google Calendar: no se pudo consultar lo ocupado');
    for (const o of base) if (o.estado === 'ok') Object.assign(o, { estado: 'error', error: TEXTO_ERROR[err.motivo] });
    return {
      consultado: false,
      aviso: `No se pudo consultar Google Calendar (${TEXTO_ERROR[err.motivo]}): mientras tanto, la familia no verá horas con estas entrevistadoras.`,
      entrevistadoras: base,
    };
  }
}

/**
 * Por qué una entrevistadora no puede a esa hora (null: puede). Tiene que estar entera dentro de
 * una de sus franjas «Disponible para entrevistas» y sin nada ocupado.
 */
export function motivoNoPuede(e: OcupadoEntrevistadora, inicio: Date, fin: Date): 'sin_calendario' | 'sin_datos' | 'ocupada' | 'fuera' | null {
  if (e.estado === 'sin_calendario') return 'sin_calendario';
  if (e.estado === 'error') return 'sin_datos';
  if (e.ocupado.some((o) => o.inicio < fin && o.fin > inicio)) return 'ocupada';
  if (!e.disponible.some((d) => d.inicio <= inicio && d.fin >= fin)) return 'fuera';
  return null;
}

/** Quiénes de ellas no pueden a esa hora, por motivo (para explicarlo en la agenda). */
export function quienesNoPueden(ents: OcupadoEntrevistadora[], inicio: Date, fin: Date) {
  const r = { ocupada: [] as string[], fuera: [] as string[], sin_calendario: [] as string[], sin_datos: [] as string[] };
  for (const e of ents) {
    const m = motivoNoPuede(e, inicio, fin);
    if (m) r[m].push(e.nombre);
  }
  return r;
}

/** «Ana», «Ana y Luis», «Ana, Luis y Marta». */
export function unirNombres(nombres: string[]): string {
  return nombres.length <= 1 ? (nombres[0] ?? '') : `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`;
}

/** Quién hace la entrevista de cada propuesta (vacío: «Equipo directivo»). */
export async function entrevistadorasDePropuestas(propuestaIds: string[]): Promise<Map<string, { id: string; nombre: string }[]>> {
  const res = new Map<string, { id: string; nombre: string }[]>();
  if (!propuestaIds.length) return res;
  const filas = await db
    .select({ propuestaId: propuestaEntrevistadores.propuestaId, id: entrevistadores.id, nombre: entrevistadores.nombre })
    .from(propuestaEntrevistadores)
    .innerJoin(entrevistadores, eq(entrevistadores.id, propuestaEntrevistadores.entrevistadorId))
    .where(inArray(propuestaEntrevistadores.propuestaId, propuestaIds))
    .orderBy(asc(entrevistadores.orden), asc(entrevistadores.nombre));
  for (const f of filas) res.set(f.propuestaId, [...(res.get(f.propuestaId) ?? []), { id: f.id, nombre: f.nombre }]);
  return res;
}

/**
 * «Disponibilidad» de Entrevistas (entrega 4): la disponibilidad y lo ocupado en Google de todas
 * las entrevistadoras activas entre dos días. Solo horas: sin títulos ni detalles de sus eventos.
 */
export async function ocupadoDeTodas(desde: Date, hasta: Date) {
  const ents = await db
    .select()
    .from(entrevistadores)
    .where(eq(entrevistadores.activo, true))
    .orderBy(asc(entrevistadores.orden), asc(entrevistadores.nombre));
  const r = await ocupadoEntrevistadoras(ents, desde, hasta);
  return {
    configurado: !!clienteCalendario(),
    consultado: r.consultado,
    aviso: r.aviso,
    titulo: (await agendaConfig()).tituloDisponibilidad,
    entrevistadoras: r.entrevistadoras,
  };
}
