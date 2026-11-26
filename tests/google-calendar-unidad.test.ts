/**
 * Google Calendar (B1): pruebas unitarias, sin base de datos ni Google. El cliente se prueba con
 * un `fetch` falso hecho a medida en cada caso; las reglas puras, directamente.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ClienteGoogleCalendar, GoogleCalendarError, MARCA_EVENTO, unirIntervalos } from '../src/lib/google-calendar';
import { motivoNoPuede, quienesNoPueden, unirNombres, type OcupadoEntrevistadora } from '../src/modules/calendario/calendario.service';
import { ventanaParaElegir } from '../src/modules/agenda/agenda.service';
import { nombreCorto } from '../src/modules/calendario/sincronizacion';
import { AGENDA_POR_DEFECTO } from '../src/modules/ajustes/ajustes.service';
import { horaLocalAUtc } from '../src/lib/fechas';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CRED = { client_email: 'sa@proyecto.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const d = (iso: string) => new Date(iso);
const madrid = (fecha: string, hora: string) => horaLocalAUtc(fecha, hora);

type Respuesta = { status: number; cuerpo?: unknown } | (() => never);
/**
 * fetch falso: el token siempre sale bien (salvo que se indique) y cada petición a la API se
 * resuelve con la primera regla cuyo patrón coincide. Apunta todas las llamadas.
 */
function falso(reglas: [RegExp, Respuesta | ((url: string, init?: RequestInit) => Respuesta)][], token: Respuesta = { status: 200, cuerpo: { access_token: 'tk', expires_in: 3600 } }) {
  const llamadas: { url: string; metodo: string; cuerpo?: unknown; sub?: string }[] = [];
  const responder = (r: Respuesta) => {
    if (typeof r === 'function') r();
    const x = r as { status: number; cuerpo?: unknown };
    return new Response(x.status === 204 ? null : JSON.stringify(x.cuerpo ?? {}), { status: x.status, headers: { 'content-type': 'application/json' } });
  };
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const metodo = init?.method ?? 'GET';
    if (u.includes('oauth2')) {
      const claim = JSON.parse(Buffer.from(new URLSearchParams(String(init!.body)).get('assertion')!.split('.')[1]!, 'base64url').toString());
      llamadas.push({ url: u, metodo, sub: claim.sub });
      return responder(token);
    }
    llamadas.push({ url: u, metodo, cuerpo: init?.body ? JSON.parse(String(init.body)) : undefined });
    for (const [patron, r] of reglas) if (patron.test(`${metodo} ${u}`)) return responder(typeof r === 'function' && r.length ? (r as (u: string, i?: RequestInit) => Respuesta)(u, init) : (r as Respuesta));
    return responder({ status: 500, cuerpo: { error: { message: `sin regla: ${metodo} ${u}` } } });
  }) as typeof fetch;
  return { f, llamadas, tokens: () => llamadas.filter((l) => l.url.includes('oauth2')) };
}
const cliente = (f: typeof fetch, opciones: Partial<{ delegacion: boolean; ahora: () => number }> = {}) =>
  new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: f, ...opciones });
const fallo = async (p: Promise<unknown>) => {
  const e = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(GoogleCalendarError);
  return e as GoogleCalendarError;
};

// ─────────────────────────────────────────────────────────────────────────────
describe('unirIntervalos', () => {
  it('une los que se solapan o se tocan y ordena; deja aparte los separados', () => {
    const r = unirIntervalos([
      { inicio: d('2026-12-02T10:00:00Z'), fin: d('2026-12-02T12:00:00Z') },
      { inicio: d('2026-12-02T08:00:00Z'), fin: d('2026-12-02T09:00:00Z') },
      { inicio: d('2026-12-02T09:00:00Z'), fin: d('2026-12-02T10:30:00Z') }, // toca la primera y pisa la segunda
      { inicio: d('2026-12-02T15:00:00Z'), fin: d('2026-12-02T16:00:00Z') },
      { inicio: d('2026-12-02T15:15:00Z'), fin: d('2026-12-02T15:45:00Z') }, // dentro
    ]);
    expect(r).toEqual([
      { inicio: d('2026-12-02T08:00:00Z'), fin: d('2026-12-02T12:00:00Z') },
      { inicio: d('2026-12-02T15:00:00Z'), fin: d('2026-12-02T16:00:00Z') },
    ]);
  });

  it('sin intervalos, ninguno; no modifica los de entrada', () => {
    expect(unirIntervalos([])).toEqual([]);
    const a = { inicio: d('2026-12-02T08:00:00Z'), fin: d('2026-12-02T09:00:00Z') };
    unirIntervalos([a, { inicio: d('2026-12-02T08:30:00Z'), fin: d('2026-12-02T10:00:00Z') }]);
    expect(a.fin).toEqual(d('2026-12-02T09:00:00Z'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Cliente de Google Calendar: token y errores', () => {
  it('reutiliza el token hasta un minuto antes de que caduque y luego pide otro', async () => {
    let t = 1_000_000;
    const g = falso([[/GET .*calendarList/, { status: 200, cuerpo: { accessRole: 'owner' } }]]);
    const c = cliente(g.f, { ahora: () => t });
    await c.acceso('a@group.calendar.google.com');
    t += 3540_000 - 1; // 59 min menos 1 ms
    await c.acceso('a@group.calendar.google.com');
    expect(g.tokens()).toHaveLength(1);
    t += 2; // a menos de un minuto de caducar
    await c.acceso('a@group.calendar.google.com');
    expect(g.tokens()).toHaveLength(2);
  });

  it('con delegación entra como la dueña solo si el calendario es un correo; los «group» y sin delegación, como la cuenta de servicio', async () => {
    const reglas: [RegExp, Respuesta][] = [[/GET .*calendarList/, { status: 200, cuerpo: { accessRole: 'owner' } }]];
    const con = falso(reglas);
    await cliente(con.f, { delegacion: true }).acceso('rosa@albaydar.org');
    await cliente(con.f, { delegacion: true }).acceso('abc@group.calendar.google.com');
    expect(con.tokens().map((x) => x.sub)).toEqual(['rosa@albaydar.org', undefined]);
    const sin = falso(reglas);
    await cliente(sin.f).acceso('rosa@albaydar.org');
    expect(sin.tokens().map((x) => x.sub)).toEqual([undefined]);
  });

  it.each([
    [429, undefined, 'LIMITE'],
    [403, 'rateLimitExceeded', 'LIMITE'],
    [403, 'userRateLimitExceeded', 'LIMITE'],
    [403, 'quotaExceeded', 'LIMITE'],
    [403, 'forbidden', 'SIN_ACCESO'],
    [404, 'notFound', 'SIN_ACCESO'],
    [401, 'authError', 'CREDENCIALES'],
    [500, 'backendError', 'NO_DISPONIBLE'],
    [503, undefined, 'NO_DISPONIBLE'],
    [400, 'invalid', 'OTRO'],
  ])('respuesta %i (%s) → %s', async (status, razon, motivo) => {
    const g = falso([[/POST .*events/, { status, cuerpo: { error: { message: 'x', errors: razon ? [{ reason: razon }] : [] } } }]]);
    const e = await fallo(cliente(g.f).crearEvento('a@x.com', { titulo: 't', inicio: d('2026-12-02T09:00:00Z'), fin: d('2026-12-02T09:45:00Z') }));
    expect(e.motivo).toBe(motivo);
    expect(e.status).toBe(status);
  });

  it('sin red: «no disponible», tanto al pedir el token como al llamar a la API', async () => {
    const sinRed = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect((await fallo(cliente(sinRed).acceso('a@x.com'))).motivo).toBe('NO_DISPONIBLE');
    const g = falso([[/GET .*calendarList/, () => { throw new TypeError('fetch failed'); }]]);
    expect((await fallo(cliente(g.f).acceso('a@x.com'))).motivo).toBe('NO_DISPONIBLE');
  });

  it('el token: Google caído → no disponible; clave rechazada → credenciales; delegación sin autorizar → lo explica', async () => {
    const caido = falso([], { status: 503, cuerpo: {} });
    expect((await fallo(cliente(caido.f).acceso('a@x.com'))).motivo).toBe('NO_DISPONIBLE');
    const rechazada = falso([], { status: 400, cuerpo: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } });
    const e = await fallo(cliente(rechazada.f).acceso('a@x.com'));
    expect(e).toMatchObject({ motivo: 'CREDENCIALES' });
    expect(e.message).toContain('Invalid JWT Signature');
    const sinDelegar = falso([], { status: 401, cuerpo: { error: 'unauthorized_client' } });
    const e2 = await fallo(cliente(sinDelegar.f, { delegacion: true }).acceso('rosa@albaydar.org'));
    expect(e2.message).toContain('no ha autorizado la delegación');
  });

  it('una clave privada que no es una clave: credenciales, sin llamar a Google', async () => {
    const g = falso([]);
    const c = new ClienteGoogleCalendar({ client_email: 'x@y.com', private_key: 'no es una clave' }, { delegacion: false, fetch: g.f });
    expect((await fallo(c.acceso('a@x.com'))).motivo).toBe('CREDENCIALES');
    expect(g.llamadas).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Cliente de Google Calendar: acceso a un calendario', () => {
  it.each([
    ['owner', 'ESCRITURA'],
    ['writer', 'ESCRITURA'],
    ['reader', 'LECTURA'],
    ['freeBusyReader', 'SOLO_OCUPADO'],
    ['none', 'SIN_ACCESO'],
  ])('permiso %s → %s', async (rol, acceso) => {
    const g = falso([[/GET .*calendarList/, { status: 200, cuerpo: { accessRole: rol, summary: 'Cal', timeZone: 'Europe/Madrid' } }]]);
    expect(await cliente(g.f).acceso('a@x.com')).toMatchObject({ acceso });
  });

  it('si no está en su lista, lo añade para leer el permiso; si Google no lo encuentra, sin acceso', async () => {
    const g = falso([
      [/GET .*calendarList\/a%40x\.com/, { status: 404, cuerpo: { error: { message: 'Not Found' } } }],
      [/POST .*calendarList$/, (_u, init) => (JSON.parse(String(init!.body)).id === 'a@x.com' ? { status: 200, cuerpo: { accessRole: 'writer' } } : { status: 404, cuerpo: { error: { message: 'Not Found' } } })],
      [/GET .*calendarList\/b%40x\.com/, { status: 404, cuerpo: {} }],
    ]);
    expect((await cliente(g.f).acceso('a@x.com')).acceso).toBe('ESCRITURA');
    expect((await cliente(g.f).acceso('b@x.com')).acceso).toBe('SIN_ACCESO');
  });

  it('otros errores al leer el acceso no se esconden', async () => {
    const g = falso([[/GET .*calendarList/, { status: 500, cuerpo: {} }]]);
    expect((await fallo(cliente(g.f).acceso('a@x.com'))).motivo).toBe('NO_DISPONIBLE');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Cliente de Google Calendar: ocupado y disponibilidad', () => {
  const TITULO = 'Disponible para entrevistas';
  const ev = (o: Record<string, unknown>) => ({ status: 'confirmed', ...o });
  const desde = d('2026-11-30T00:00:00Z');
  const hasta = d('2026-12-05T00:00:00Z');

  it('separa sus franjas de disponibilidad (título sin mayúsculas ni tildes) de lo ocupado', async () => {
    const g = falso([
      [
        /GET .*\/events\?/,
        {
          status: 200,
          cuerpo: {
            items: [
              ev({ summary: 'DISPONIBLE PARA ENTREVISTAS', transparency: 'transparent', start: { dateTime: '2026-12-02T08:00:00Z' }, end: { dateTime: '2026-12-02T12:00:00Z' } }),
              ev({ summary: 'Disponible para entrevistas (tarde)', start: { dateTime: '2026-12-02T14:00:00Z' }, end: { dateTime: '2026-12-02T16:00:00Z' } }),
              ev({ summary: 'disponible para entrevístas', start: { dateTime: '2026-12-02T11:30:00Z' }, end: { dateTime: '2026-12-02T13:00:00Z' } }), // se une con la primera
              ev({ summary: 'Claustro', start: { dateTime: '2026-12-02T09:00:00Z' }, end: { dateTime: '2026-12-02T10:00:00Z' } }),
            ],
          },
        },
      ],
    ]);
    const r = (await cliente(g.f).ocupado(['a@x.com'], desde, hasta, { tituloDisponible: TITULO })).get('a@x.com')!;
    expect(r.ocupado).toEqual([{ inicio: d('2026-12-02T09:00:00Z'), fin: d('2026-12-02T10:00:00Z') }]);
    expect(r.disponible).toEqual([
      { inicio: d('2026-12-02T08:00:00Z'), fin: d('2026-12-02T13:00:00Z') },
      { inicio: d('2026-12-02T14:00:00Z'), fin: d('2026-12-02T16:00:00Z') },
    ]);
    // Pide los títulos (para reconocer las franjas) y los eventos repetidos ya desplegados.
    const q = new URL(g.llamadas.find((l) => l.url.includes('/events?'))!.url).searchParams;
    expect(q.get('singleEvents')).toBe('true');
    expect(q.get('fields')).toContain('summary');
    expect(q.get('timeMin')).toBe(desde.toISOString());
  });

  it('no cuentan como ocupado: cancelados, «Disponible», rechazados ni los que puso la plataforma', async () => {
    const g = falso([
      [
        /GET .*\/events\?/,
        {
          status: 200,
          cuerpo: {
            items: [
              ev({ summary: 'Cancelada', status: 'cancelled', start: { dateTime: '2026-12-01T08:00:00Z' }, end: { dateTime: '2026-12-01T09:00:00Z' } }),
              ev({ summary: 'Recordatorio', transparency: 'transparent', start: { dateTime: '2026-12-01T09:00:00Z' }, end: { dateTime: '2026-12-01T10:00:00Z' } }),
              ev({ summary: 'Rechazada', attendees: [{ self: true, responseStatus: 'declined' }], start: { dateTime: '2026-12-01T10:00:00Z' }, end: { dateTime: '2026-12-01T11:00:00Z' } }),
              ev({ summary: 'Entrevista · L. G.', extendedProperties: { private: { [MARCA_EVENTO]: '1' } }, start: { dateTime: '2026-12-01T11:00:00Z' }, end: { dateTime: '2026-12-01T12:00:00Z' } }),
              ev({ summary: 'Aceptada', attendees: [{ self: true, responseStatus: 'accepted' }], start: { dateTime: '2026-12-01T12:00:00Z' }, end: { dateTime: '2026-12-01T13:00:00Z' } }),
            ],
          },
        },
      ],
    ]);
    const r = (await cliente(g.f).ocupado(['a@x.com'], desde, hasta, { tituloDisponible: TITULO })).get('a@x.com')!;
    expect(r.ocupado).toEqual([{ inicio: d('2026-12-01T12:00:00Z'), fin: d('2026-12-01T13:00:00Z') }]);
    expect(r.disponible).toEqual([]);
  });

  it('un evento de día entero ocupa de 00:00 a 00:00 en hora de Madrid; uno sin horas válidas se ignora', async () => {
    const g = falso([
      [
        /GET .*\/events\?/,
        {
          status: 200,
          cuerpo: {
            items: [
              ev({ summary: 'Puente', start: { date: '2026-12-07' }, end: { date: '2026-12-08' } }),
              ev({ summary: 'Mal', start: { dateTime: '2026-12-01T12:00:00Z' }, end: { dateTime: '2026-12-01T12:00:00Z' } }),
              ev({ summary: 'Sin fechas' }),
            ],
          },
        },
      ],
    ]);
    const r = (await cliente(g.f).ocupado(['a@x.com'], desde, hasta)).get('a@x.com')!;
    expect(r.ocupado).toEqual([{ inicio: madrid('2026-12-07', '00:00'), fin: madrid('2026-12-08', '00:00') }]);
  });

  it('sin título de disponibilidad, nada es disponibilidad (todo lo que no es libre, ocupado)', async () => {
    const g = falso([[/GET .*\/events\?/, { status: 200, cuerpo: { items: [ev({ summary: 'Disponible para entrevistas', start: { dateTime: '2026-12-02T08:00:00Z' }, end: { dateTime: '2026-12-02T12:00:00Z' } })] } }]]);
    const r = (await cliente(g.f).ocupado(['a@x.com'], desde, hasta)).get('a@x.com')!;
    expect(r.ocupado).toHaveLength(1);
    expect(r.disponible).toEqual([]);
  });

  it('lee todas las páginas', async () => {
    const g = falso([
      [/GET .*pageToken=p2/, { status: 200, cuerpo: { items: [ev({ summary: 'B', start: { dateTime: '2026-12-02T10:00:00Z' }, end: { dateTime: '2026-12-02T11:00:00Z' } })] } }],
      [/GET .*\/events\?/, { status: 200, cuerpo: { nextPageToken: 'p2', items: [ev({ summary: 'A', start: { dateTime: '2026-12-02T08:00:00Z' }, end: { dateTime: '2026-12-02T09:00:00Z' } })] } }],
    ]);
    const r = (await cliente(g.f).ocupado(['a@x.com'], desde, hasta)).get('a@x.com')!;
    expect(r.ocupado.map((x) => x.inicio.toISOString())).toEqual(['2026-12-02T08:00:00.000Z', '2026-12-02T10:00:00.000Z']);
  });

  it('con solo libre/ocupado se usa freeBusy: hay ocupado, pero la disponibilidad no se puede saber (null)', async () => {
    const g = falso([
      [/GET .*\/events\?/, { status: 403, cuerpo: { error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } } }],
      [/POST .*freeBusy/, { status: 200, cuerpo: { calendars: { 'a@x.com': { busy: [{ start: '2026-12-02T09:00:00Z', end: '2026-12-02T10:00:00Z' }] }, 'b@x.com': { errors: [{ reason: 'notFound' }] } } } }],
    ]);
    const r = await cliente(g.f).ocupado(['a@x.com', 'b@x.com', 'a@x.com'], desde, hasta, { tituloDisponible: TITULO });
    expect(r.get('a@x.com')).toEqual({ ocupado: [{ inicio: d('2026-12-02T09:00:00Z'), fin: d('2026-12-02T10:00:00Z') }], disponible: null });
    expect(r.get('b@x.com')).toMatchObject({ disponible: null, error: 'SIN_ACCESO' });
    // Una sola llamada a freeBusy para los dos.
    expect(g.llamadas.filter((l) => l.url.endsWith('/freeBusy'))).toHaveLength(1);
  });

  it('sin calendarios, ninguna llamada', async () => {
    const g = falso([]);
    expect((await cliente(g.f).ocupado([], desde, hasta)).size).toBe(0);
    expect(g.llamadas).toHaveLength(0);
  });

  it('una caída de Google al leer un calendario se propaga (no se toma por «libre»)', async () => {
    const g = falso([[/GET .*\/events\?/, { status: 503, cuerpo: {} }]]);
    expect((await fallo(cliente(g.f).ocupado(['a@x.com'], desde, hasta))).motivo).toBe('NO_DISPONIBLE');
  });

  it('con delegación, un calendario que falla no tumba a los demás (sale con su error)', async () => {
    const g = falso([
      [/GET .*rosa%40albaydar\.org\/events/, { status: 200, cuerpo: { items: [] } }],
      [/GET .*luis%40albaydar\.org\/events/, { status: 401, cuerpo: { error: { message: 'x' } } }],
    ]);
    const r = await cliente(g.f, { delegacion: true }).ocupado(['rosa@albaydar.org', 'luis@albaydar.org'], desde, hasta);
    expect(r.get('rosa@albaydar.org')).toEqual({ ocupado: [], disponible: [] });
    expect(r.get('luis@albaydar.org')).toMatchObject({ error: 'CREDENCIALES', disponible: null });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Cliente de Google Calendar: eventos', () => {
  const e = { titulo: 'Entrevista · L. G.', descripcion: 'Solicitud B2027-0001', lugar: 'Sala de reuniones de Dirección', inicio: d('2026-12-02T09:00:00Z'), fin: d('2026-12-02T09:45:00Z') };

  it('crea sin avisos de Google, con la marca de la plataforma, el lugar y sus datos privados', async () => {
    const g = falso([[/POST .*\/events/, { status: 200, cuerpo: { id: 'ev1' } }]]);
    expect(await cliente(g.f).crearEvento('a@x.com', { ...e, privados: { propuestaId: 'p1' } })).toEqual({ id: 'ev1' });
    const alta = g.llamadas.find((l) => l.metodo === 'POST' && l.url.includes('/events'))!;
    expect(alta.url).toContain('/calendars/a%40x.com/events?sendUpdates=none');
    expect(alta.cuerpo).toMatchObject({
      summary: e.titulo, description: e.descripcion, location: e.lugar, status: 'confirmed', transparency: 'opaque',
      start: { dateTime: '2026-12-02T09:00:00.000Z' }, end: { dateTime: '2026-12-02T09:45:00.000Z' },
      extendedProperties: { private: { propuestaId: 'p1', [MARCA_EVENTO]: '1' } },
    });
    expect((alta.cuerpo as Record<string, unknown>).attendees).toBeUndefined();
  });

  it('provisional → «tentative»; actualizar va por PATCH, también sin avisos', async () => {
    const g = falso([
      [/POST .*\/events/, { status: 200, cuerpo: { id: 'ev1' } }],
      [/PATCH .*\/events\/ev1/, { status: 200, cuerpo: { id: 'ev1' } }],
    ]);
    await cliente(g.f).crearEvento('a@x.com', { ...e, provisional: true });
    expect(g.llamadas.at(-1)!.cuerpo).toMatchObject({ status: 'tentative' });
    await cliente(g.f).actualizarEvento('a@x.com', 'ev1', { ...e, titulo: 'Nuevo' });
    const p = g.llamadas.at(-1)!;
    expect(p).toMatchObject({ metodo: 'PATCH' });
    expect(p.url).toContain('/events/ev1?sendUpdates=none');
    expect(p.cuerpo).toMatchObject({ summary: 'Nuevo', status: 'confirmed' });
  });

  it('borrar: uno que ya no está (404) o ya borrado (410) no es un error; sin permiso (403), sí', async () => {
    const g = falso([
      [/DELETE .*\/events\/ok/, { status: 204 }],
      [/DELETE .*\/events\/no-esta/, { status: 404, cuerpo: {} }],
      [/DELETE .*\/events\/borrado/, { status: 410, cuerpo: {} }],
      [/DELETE .*\/events\/ajeno/, { status: 403, cuerpo: { error: { errors: [{ reason: 'forbidden' }] } } }],
    ]);
    const c = cliente(g.f);
    await c.borrarEvento('a@x.com', 'ok');
    await c.borrarEvento('a@x.com', 'no-esta');
    await c.borrarEvento('a@x.com', 'borrado');
    expect((await fallo(c.borrarEvento('a@x.com', 'ajeno'))).motivo).toBe('SIN_ACCESO');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Reglas: quién puede a una hora', () => {
  const ent = (o: Partial<OcupadoEntrevistadora>): OcupadoEntrevistadora => ({ id: 'e', nombre: 'Ana', estado: 'ok', error: null, ocupado: [], disponible: [], ...o });
  const franja = { inicio: d('2026-12-02T08:00:00Z'), fin: d('2026-12-02T12:00:00Z') };
  const h = (a: string, b: string) => [d(`2026-12-02T${a}:00Z`), d(`2026-12-02T${b}:00Z`)] as const;

  it('dentro de su franja y sin nada ocupado: puede', () => {
    expect(motivoNoPuede(ent({ disponible: [franja] }), ...h('09:00', '09:45'))).toBeNull();
    // Justo en los bordes de la franja, también.
    expect(motivoNoPuede(ent({ disponible: [franja] }), ...h('08:00', '08:45'))).toBeNull();
    expect(motivoNoPuede(ent({ disponible: [franja] }), ...h('11:15', '12:00'))).toBeNull();
  });

  it('si se sale de la franja, aunque sea un poco: fuera', () => {
    expect(motivoNoPuede(ent({ disponible: [franja] }), ...h('11:30', '12:15'))).toBe('fuera');
    expect(motivoNoPuede(ent({ disponible: [franja] }), ...h('07:30', '08:15'))).toBe('fuera');
    expect(motivoNoPuede(ent({ disponible: [] }), ...h('09:00', '09:45'))).toBe('fuera');
  });

  it('algo ocupado que la pisa (aunque sea un minuto): ocupada; uno que solo la toca, no', () => {
    const conClase = ent({ disponible: [franja], ocupado: [{ inicio: d('2026-12-02T10:00:00Z'), fin: d('2026-12-02T11:00:00Z') }] });
    expect(motivoNoPuede(conClase, ...h('09:30', '10:15'))).toBe('ocupada');
    expect(motivoNoPuede(conClase, ...h('09:15', '10:00'))).toBeNull();
    expect(motivoNoPuede(conClase, ...h('11:00', '11:45'))).toBeNull();
  });

  it('sin calendario o sin datos de Google: no se ofrece ninguna hora', () => {
    expect(motivoNoPuede(ent({ estado: 'sin_calendario' }), ...h('09:00', '09:45'))).toBe('sin_calendario');
    expect(motivoNoPuede(ent({ estado: 'error', disponible: [franja] }), ...h('09:00', '09:45'))).toBe('sin_datos');
  });

  it('quienesNoPueden agrupa por motivo', () => {
    const r = quienesNoPueden(
      [
        ent({ nombre: 'Vero', disponible: [franja] }),
        ent({ nombre: 'Marta', disponible: [] }),
        ent({ nombre: 'Paloma', estado: 'sin_calendario' }),
        ent({ nombre: 'Luisa', disponible: [franja], ocupado: [franja] }),
      ],
      ...h('09:00', '09:45'),
    );
    expect(r).toEqual({ ocupada: ['Luisa'], fuera: ['Marta'], sin_calendario: ['Paloma'], sin_datos: [] });
  });

  it('unirNombres', () => {
    expect(unirNombres([])).toBe('');
    expect(unirNombres(['Ana'])).toBe('Ana');
    expect(unirNombres(['Ana', 'Luis'])).toBe('Ana y Luis');
    expect(unirNombres(['Ana', 'Luis', 'Marta'])).toBe('Ana, Luis y Marta');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Reglas: plazo para elegir y nombres en el calendario', () => {
  it('desde mañana (nunca hoy) hasta «días para elegir» después de hoy, a las 23:59 de Madrid', () => {
    const ahora = madrid('2026-11-25', '10:00'); // miércoles
    const v = ventanaParaElegir({ ...AGENDA_POR_DEFECTO, diasParaElegir: 21 }, ahora);
    expect(v).toEqual({ desde: '2026-11-26', hasta: '2026-12-16', expiraEn: madrid('2026-12-16', '23:59') });
  });

  it('con el mismo día permitido y antelación de 2 h, empieza hoy; a última hora, mañana', () => {
    const cfg = { ...AGENDA_POR_DEFECTO, permitirMismoDia: true, antelacionMinHoras: 2, diasParaElegir: 7 };
    expect(ventanaParaElegir(cfg, madrid('2026-11-25', '10:00')).desde).toBe('2026-11-25');
    expect(ventanaParaElegir(cfg, madrid('2026-11-25', '23:00')).desde).toBe('2026-11-26');
    expect(ventanaParaElegir(cfg, madrid('2026-11-25', '10:00')).hasta).toBe('2026-12-02');
  });

  it('el plazo cuenta en hora de Madrid, aunque en UTC aún sea el día anterior', () => {
    // 00:30 del 26 en Madrid = 23:30 del 25 en UTC.
    const v = ventanaParaElegir({ ...AGENDA_POR_DEFECTO, diasParaElegir: 1 }, madrid('2026-11-26', '00:30'));
    expect(v).toMatchObject({ desde: '2026-11-27', hasta: '2026-11-27' });
  });

  it('nombreCorto: nombre y la inicial del primer apellido, sin datos de más', () => {
    expect(nombreCorto('Lucía', 'García Pérez')).toBe('Lucía G.');
    expect(nombreCorto('María José', 'álvarez')).toBe('María Á.');
    expect(nombreCorto('  Ana ', '')).toBe('Ana');
  });
});
