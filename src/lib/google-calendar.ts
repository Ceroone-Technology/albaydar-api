import { createSign } from 'node:crypto';
import { horaLocalAUtc } from './fechas';

/**
 * Cliente mínimo de Google Calendar con una cuenta de servicio (B1, 24/11/2026). Sin librerías:
 * firma el JWT con node:crypto y llama a la API REST.
 *
 * Dos formas de llegar al calendario de una entrevistadora:
 *  - compartido: la entrevistadora comparte su calendario con el correo de la cuenta de servicio
 *    («Hacer cambios en eventos») y la cuenta de servicio entra como ella misma. Vale con Gmail.
 *  - delegación: en el Google Workspace del centro, el administrador autoriza a la cuenta de
 *    servicio y esta entra en nombre de cada entrevistadora (el ID del calendario es su correo).
 */

export interface CredencialesGoogle {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** Lo que la plataforma puede hacer con un calendario. */
export type AccesoCalendario = 'ESCRITURA' | 'LECTURA' | 'SOLO_OCUPADO' | 'SIN_ACCESO';

export type MotivoErrorGoogle =
  /** La clave no vale (borrada, caducada) o el Workspace no ha autorizado la delegación. */
  | 'CREDENCIALES'
  /** El calendario no existe o no está compartido con la cuenta de servicio. */
  | 'SIN_ACCESO'
  /** Google limita el ritmo: se reintenta más tarde. */
  | 'LIMITE'
  /** Google no responde o falla. */
  | 'NO_DISPONIBLE'
  | 'OTRO';

export class GoogleCalendarError extends Error {
  constructor(
    readonly motivo: MotivoErrorGoogle,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GoogleCalendarError';
  }
}

export interface Intervalo {
  inicio: Date;
  fin: Date;
}

export interface EventoCalendario {
  titulo: string;
  descripcion?: string;
  lugar?: string;
  inicio: Date;
  fin: Date;
  /** Visible en el calendario como «provisional» (franja propuesta sin confirmar). */
  provisional?: boolean;
  /** Datos propios (p. ej. el ID de la solicitud) para reconocer el evento. */
  privados?: Record<string, string>;
}

const API = 'https://www.googleapis.com/calendar/v3';
/** Marca de los eventos que pone la plataforma (extendedProperties.private): no cuentan como ocupado. */
export const MARCA_EVENTO = 'albaydar';

/** Sin mayúsculas ni tildes: «Disponible para Entrevistas» = «disponible para entrevistas». */
const normalizar = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Lo de un calendario entre dos fechas. `disponible` es null si no se pueden leer sus eventos. */
export interface AgendaGoogle {
  ocupado: Intervalo[];
  disponible: Intervalo[] | null;
  error?: MotivoErrorGoogle;
}
const ALCANCE = 'https://www.googleapis.com/auth/calendar';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** Lee las credenciales: el JSON de la clave, tal cual o en base64. */
export function leerCredenciales(texto: string): CredencialesGoogle {
  const limpio = texto.trim();
  let json: unknown;
  try {
    json = JSON.parse(limpio.startsWith('{') ? limpio : Buffer.from(limpio, 'base64').toString('utf8'));
  } catch {
    throw new Error('Las credenciales de Google no son un JSON válido (ni en base64).');
  }
  const c = json as Partial<CredencialesGoogle> & { type?: string };
  if (c.type && c.type !== 'service_account') throw new Error('Las credenciales de Google tienen que ser de una cuenta de servicio.');
  if (!c.client_email || !c.private_key) throw new Error('A las credenciales de Google les falta client_email o private_key.');
  return { client_email: c.client_email, private_key: c.private_key, token_uri: c.token_uri };
}

const b64url = (x: string | object) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');

export class ClienteGoogleCalendar {
  private readonly tokens = new Map<string, { token: string; caduca: number }>();

  constructor(
    private readonly cred: CredencialesGoogle,
    private readonly opciones: { delegacion: boolean; fetch?: typeof fetch; ahora?: () => number } = { delegacion: false },
  ) {}

  /** El correo con el que se comparte cada calendario. */
  get cuentaServicio(): string {
    return this.cred.client_email;
  }

  get delegacion(): boolean {
    return this.opciones.delegacion;
  }

  private get f(): typeof fetch {
    return this.opciones.fetch ?? fetch;
  }

  private ahora(): number {
    return this.opciones.ahora?.() ?? Date.now();
  }

  /** Con delegación se entra como la dueña del calendario (su correo); si no, como la cuenta de servicio. */
  private sujeto(calendarioId: string): string | undefined {
    return this.opciones.delegacion && calendarioId.includes('@') && !calendarioId.endsWith('calendar.google.com') ? calendarioId : undefined;
  }

  private async token(sujeto?: string): Promise<string> {
    const clave = sujeto ?? '';
    const guardado = this.tokens.get(clave);
    if (guardado && guardado.caduca - 60_000 > this.ahora()) return guardado.token;
    const iat = Math.floor(this.ahora() / 1000);
    const uri = this.cred.token_uri ?? TOKEN_URI;
    const cabecera = b64url({ alg: 'RS256', typ: 'JWT' });
    const cuerpo = b64url({ iss: this.cred.client_email, scope: ALCANCE, aud: uri, iat, exp: iat + 3600, ...(sujeto ? { sub: sujeto } : {}) });
    let firma: string;
    try {
      firma = createSign('RSA-SHA256').update(`${cabecera}.${cuerpo}`).sign(this.cred.private_key).toString('base64url');
    } catch {
      throw new GoogleCalendarError('CREDENCIALES', 'La clave privada de la cuenta de servicio no es válida.');
    }
    let r: Response;
    try {
      r = await this.f(uri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cabecera}.${cuerpo}.${firma}` }),
      });
    } catch {
      throw new GoogleCalendarError('NO_DISPONIBLE', 'No se pudo conectar con Google.');
    }
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!r.ok || !j.access_token) {
      if (r.status >= 500) throw new GoogleCalendarError('NO_DISPONIBLE', 'Google no responde ahora mismo.', r.status);
      const delegacion = sujeto && j.error === 'unauthorized_client';
      throw new GoogleCalendarError(
        'CREDENCIALES',
        delegacion
          ? 'El Google Workspace del centro no ha autorizado la delegación a la cuenta de servicio.'
          : `Google no acepta la clave de la cuenta de servicio (${j.error_description ?? j.error ?? r.status}).`,
        r.status,
      );
    }
    this.tokens.set(clave, { token: j.access_token, caduca: this.ahora() + (j.expires_in ?? 3600) * 1000 });
    return j.access_token;
  }

  private async peticion<T>(metodo: string, ruta: string, cuerpo?: unknown, sujeto?: string): Promise<T> {
    const token = await this.token(sujeto);
    let r: Response;
    try {
      r = await this.f(API + ruta, {
        method: metodo,
        headers: { authorization: `Bearer ${token}`, ...(cuerpo ? { 'content-type': 'application/json' } : {}) },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      });
    } catch {
      throw new GoogleCalendarError('NO_DISPONIBLE', 'No se pudo conectar con Google.');
    }
    if (r.status === 204) return undefined as T;
    const j = (await r.json().catch(() => ({}))) as { error?: { message?: string; errors?: { reason?: string }[] } };
    if (r.ok) return j as T;
    const razon = j.error?.errors?.[0]?.reason;
    const mensaje = j.error?.message ?? `Error ${r.status} de Google Calendar.`;
    if (r.status === 404 || (r.status === 403 && razon !== 'rateLimitExceeded' && razon !== 'userRateLimitExceeded' && razon !== 'quotaExceeded')) {
      throw new GoogleCalendarError('SIN_ACCESO', 'El calendario no existe o no está compartido con la cuenta de servicio.', r.status);
    }
    if (r.status === 429 || r.status === 403) throw new GoogleCalendarError('LIMITE', 'Google limita las peticiones: se reintentará.', r.status);
    if (r.status === 401) throw new GoogleCalendarError('CREDENCIALES', mensaje, r.status);
    if (r.status >= 500) throw new GoogleCalendarError('NO_DISPONIBLE', 'Google no responde ahora mismo.', r.status);
    throw new GoogleCalendarError('OTRO', mensaje, r.status);
  }

  private static ruta(calendarioId: string) {
    return `/calendars/${encodeURIComponent(calendarioId)}`;
  }

  /**
   * Qué puede hacer la plataforma con el calendario. Lo añade a la lista de la cuenta de servicio
   * (o de la entrevistadora, con delegación) para leer su permiso: Google no da otra forma.
   */
  async acceso(calendarioId: string): Promise<{ acceso: AccesoCalendario; nombre?: string; zonaHoraria?: string }> {
    const sujeto = this.sujeto(calendarioId);
    type Entrada = { accessRole?: string; summary?: string; timeZone?: string };
    let e: Entrada;
    try {
      e = await this.peticion<Entrada>('GET', `/users/me/calendarList/${encodeURIComponent(calendarioId)}`, undefined, sujeto);
    } catch (err) {
      if (!(err instanceof GoogleCalendarError) || err.motivo !== 'SIN_ACCESO') throw err;
      try {
        e = await this.peticion<Entrada>('POST', '/users/me/calendarList', { id: calendarioId }, sujeto);
      } catch (err2) {
        if (err2 instanceof GoogleCalendarError && err2.motivo === 'SIN_ACCESO') return { acceso: 'SIN_ACCESO' };
        throw err2;
      }
    }
    const acceso: AccesoCalendario =
      e.accessRole === 'owner' || e.accessRole === 'writer' ? 'ESCRITURA' : e.accessRole === 'reader' ? 'LECTURA' : e.accessRole === 'freeBusyReader' ? 'SOLO_OCUPADO' : 'SIN_ACCESO';
    return { acceso, nombre: e.summary, zonaHoraria: e.timeZone };
  }

  /**
   * Lo ocupado de varios calendarios entre dos fechas, sin los eventos que puso la plataforma
   * (esas citas ya están en su agenda; si no, al cambiar una propuesta chocaría consigo misma).
   * Con permiso de lectura se leen sus eventos; con solo libre/ocupado, freeBusy (ahí no se
   * pueden quitar los propios). Un calendario sin acceso no rompe los demás: sale con su error.
   */
  async ocupado(calendarios: string[], desde: Date, hasta: Date, opciones: { tituloDisponible?: string } = {}): Promise<Map<string, AgendaGoogle>> {
    const res = new Map<string, AgendaGoogle>();
    const unicos = [...new Set(calendarios)];
    if (!unicos.length) return res;
    const sinLectura: string[] = [];
    await Promise.all(
      unicos.map(async (id) => {
        try {
          res.set(id, await this.agendaPorEventos(id, desde, hasta, opciones.tituloDisponible));
        } catch (err) {
          if (err instanceof GoogleCalendarError && err.motivo === 'SIN_ACCESO') sinLectura.push(id);
          else if (this.opciones.delegacion && err instanceof GoogleCalendarError && err.motivo !== 'NO_DISPONIBLE') res.set(id, { ocupado: [], disponible: null, error: err.motivo });
          else throw err;
        }
      }),
    );
    if (!sinLectura.length) return res;
    // Con delegación, cada una con su propia identidad; sin ella, todas de una vez (máx. 50 por llamada).
    const grupos = this.opciones.delegacion ? sinLectura.map((c) => [c]) : trozos(sinLectura, 50);
    type Libre = { calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason?: string }[] }> };
    for (const grupo of grupos) {
      let r: Libre;
      try {
        r = await this.peticion<Libre>(
          'POST',
          '/freeBusy',
          { timeMin: desde.toISOString(), timeMax: hasta.toISOString(), items: grupo.map((id) => ({ id })) },
          this.sujeto(grupo[0]!),
        );
      } catch (err) {
        if (this.opciones.delegacion && err instanceof GoogleCalendarError && err.motivo !== 'NO_DISPONIBLE') {
          res.set(grupo[0]!, { ocupado: [], disponible: null, error: err.motivo });
          continue;
        }
        throw err;
      }
      for (const id of grupo) {
        const c = r.calendars?.[id];
        if (!c || c.errors?.length) {
          const razon = c?.errors?.[0]?.reason;
          res.set(id, { ocupado: [], disponible: null, error: razon === 'notFound' || !c ? 'SIN_ACCESO' : razon === 'backendError' ? 'NO_DISPONIBLE' : 'OTRO' });
        } else {
          // Solo libre/ocupado: no se ven los títulos, así que no se sabe su disponibilidad.
          res.set(id, { ocupado: (c.busy ?? []).map((b) => ({ inicio: new Date(b.start), fin: new Date(b.end) })), disponible: null });
        }
      }
    }
    return res;
  }

  /**
   * Sus eventos: los titulados como `tituloDisponible` son su disponibilidad para entrevistar; el
   * resto, ocupado (sin los cancelados, los marcados como «Disponible», los que ha rechazado ni
   * los de la plataforma). Los de día entero, de 00:00 a 00:00 en hora del centro.
   */
  private async agendaPorEventos(calendarioId: string, desde: Date, hasta: Date, tituloDisponible?: string): Promise<AgendaGoogle> {
    type Momento = { dateTime?: string; date?: string };
    type Ev = {
      summary?: string;
      status?: string;
      transparency?: string;
      start?: Momento;
      end?: Momento;
      attendees?: { self?: boolean; responseStatus?: string }[];
      extendedProperties?: { private?: Record<string, string> };
    };
    const momento = (m?: Momento) => (m?.dateTime ? new Date(m.dateTime) : m?.date ? horaLocalAUtc(m.date, '00:00') : null);
    const out: Intervalo[] = [];
    const disponible: Intervalo[] = [];
    const clave = tituloDisponible ? normalizar(tituloDisponible) : null;
    let pagina: string | undefined;
    for (let i = 0; i < 5; i++) {
      const q = new URLSearchParams({
        timeMin: desde.toISOString(),
        timeMax: hasta.toISOString(),
        singleEvents: 'true',
        maxResults: '250',
        fields: 'items(summary,status,transparency,start,end,attendees(self,responseStatus),extendedProperties(private)),nextPageToken',
      });
      if (pagina) q.set('pageToken', pagina);
      const r = await this.peticion<{ items?: Ev[]; nextPageToken?: string }>('GET', `${ClienteGoogleCalendar.ruta(calendarioId)}/events?${q}`, undefined, this.sujeto(calendarioId));
      for (const e of r.items ?? []) {
        if (e.status === 'cancelled') continue;
        if (clave && e.summary && normalizar(e.summary).includes(clave)) {
          const inicio = momento(e.start);
          const fin = momento(e.end);
          if (inicio && fin && fin > inicio) disponible.push({ inicio, fin });
          continue;
        }
        if (e.transparency === 'transparent') continue;
        if (e.extendedProperties?.private?.[MARCA_EVENTO]) continue;
        if (e.attendees?.some((a) => a.self && a.responseStatus === 'declined')) continue;
        const inicio = momento(e.start);
        const fin = momento(e.end);
        if (inicio && fin && fin > inicio) out.push({ inicio, fin });
      }
      if (!r.nextPageToken) break;
      pagina = r.nextPageToken;
    }
    const orden = (a: Intervalo, b: Intervalo) => a.inicio.getTime() - b.inicio.getTime();
    return { ocupado: out.sort(orden), disponible: unirIntervalos(disponible) };
  }

  private static cuerpoEvento(e: EventoCalendario) {
    return {
      summary: e.titulo,
      description: e.descripcion,
      location: e.lugar,
      start: { dateTime: e.inicio.toISOString() },
      end: { dateTime: e.fin.toISOString() },
      // Provisional: «tentative». Sigue ocupando el hueco (freeBusy lo cuenta), que es lo que queremos.
      status: e.provisional ? 'tentative' : 'confirmed',
      transparency: 'opaque',
      // Sin invitados: a la familia le llega el .ics de la plataforma.
      reminders: { useDefault: true },
      // La marca: así se reconocen al calcular lo ocupado (y se ve de dónde salen).
      extendedProperties: { private: { ...(e.privados ?? {}), [MARCA_EVENTO]: '1' } },
    };
  }

  async crearEvento(calendarioId: string, e: EventoCalendario): Promise<{ id: string }> {
    const r = await this.peticion<{ id: string }>('POST', `${ClienteGoogleCalendar.ruta(calendarioId)}/events?sendUpdates=none`, ClienteGoogleCalendar.cuerpoEvento(e), this.sujeto(calendarioId));
    return { id: r.id };
  }

  async actualizarEvento(calendarioId: string, eventoId: string, e: EventoCalendario): Promise<void> {
    await this.peticion(
      'PATCH',
      `${ClienteGoogleCalendar.ruta(calendarioId)}/events/${encodeURIComponent(eventoId)}?sendUpdates=none`,
      ClienteGoogleCalendar.cuerpoEvento(e),
      this.sujeto(calendarioId),
    );
  }

  /** Borrar uno que ya no está (o que borró a mano la entrevistadora) no es un error. */
  async borrarEvento(calendarioId: string, eventoId: string): Promise<void> {
    try {
      await this.peticion('DELETE', `${ClienteGoogleCalendar.ruta(calendarioId)}/events/${encodeURIComponent(eventoId)}?sendUpdates=none`, undefined, this.sujeto(calendarioId));
    } catch (err) {
      if (err instanceof GoogleCalendarError && err.motivo === 'SIN_ACCESO' && err.status !== 403) return;
      if (err instanceof GoogleCalendarError && err.status === 410) return;
      throw err;
    }
  }
}

/** Une los que se solapan o se tocan (dos franjas seguidas cuentan como una). */
export function unirIntervalos(xs: Intervalo[]): Intervalo[] {
  const ord = [...xs].sort((a, b) => a.inicio.getTime() - b.inicio.getTime());
  const out: Intervalo[] = [];
  for (const x of ord) {
    const ultimo = out[out.length - 1];
    if (ultimo && x.inicio <= ultimo.fin) {
      if (x.fin > ultimo.fin) ultimo.fin = x.fin;
    } else out.push({ inicio: x.inicio, fin: x.fin });
  }
  return out;
}

function trozos<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
