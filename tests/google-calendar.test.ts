/**
 * Google Calendar (B1, 24/11/2026), entrega 1: el cliente (contra un Google falso) y
 * «Probar conexión» de una entrevistadora contra PostgreSQL real.
 */
import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, desc, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { crearApp } from '../src/app';
import { db, pool } from '../src/lib/db';
import { calendarioPendientes, correosSalientes, eventosCalendario, propuestasCita, usuarios, vias } from '../src/db/schema';
import { procesarCalendario } from '../src/modules/calendario/sincronizacion';
import { fechaLocal, horaLocalAUtc, sumarDias } from '../src/lib/fechas';
import { sembrarBase } from '../src/db/datos-base';
import { hashPassword } from '../src/modules/auth/auth.service';
import { invalidarCachePermisos } from '../src/modules/permisos/permisos.service';
import { ClienteGoogleCalendar, GoogleCalendarError, leerCredenciales } from '../src/lib/google-calendar';
import { establecerClienteCalendario } from '../src/modules/calendario/calendario.service';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CRED = {
  client_email: 'albaydar-calendario@proyecto.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};

/**
 * Google falso: calendarios con su permiso para la cuenta de servicio y lo ocupado.
 * Apunta cada petición para comprobar qué se pide.
 */
type CalFalso = { rol?: string; ocupado?: [string, string][]; disponible?: [string, string][] };
function googleFalso(calendarios: Record<string, CalFalso>, opciones: { tokenFalla?: string } = {}) {
  const llamadas: { metodo: string; url: string; cuerpo?: unknown; sub?: string }[] = [];
  const enLista = new Set<string>();
  /** Eventos creados por calendario (id → cuerpo). */
  const eventos = new Map<string, Map<string, Record<string, unknown>>>();
  let tokens = 0;
  let nEvento = 0;
  const respuesta = (status: number, cuerpo?: unknown) =>
    new Response(cuerpo === undefined ? null : JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json' } });
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const metodo = init?.method ?? 'GET';
    if (u.includes('oauth2')) {
      const assertion = new URLSearchParams(String(init!.body)).get('assertion')!;
      const claim = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString());
      llamadas.push({ metodo, url: u, sub: claim.sub });
      if (opciones.tokenFalla) return respuesta(400, { error: opciones.tokenFalla, error_description: 'Invalid JWT Signature.' });
      tokens++;
      return respuesta(200, { access_token: `t${tokens}`, expires_in: 3600 });
    }
    const cuerpo = init?.body ? JSON.parse(String(init.body)) : undefined;
    llamadas.push({ metodo, url: u, cuerpo });
    const sinError = (id: string) => calendarios[id]?.rol;
    let m = u.match(/calendarList\/([^?]+)$/);
    if (m && metodo === 'GET') {
      const id = decodeURIComponent(m[1]!);
      return enLista.has(id) ? respuesta(200, { id, accessRole: calendarios[id]!.rol, summary: id }) : respuesta(404, { error: { message: 'Not Found' } });
    }
    if (u.endsWith('/users/me/calendarList') && metodo === 'POST') {
      const id = (cuerpo as { id: string }).id;
      if (!sinError(id)) return respuesta(404, { error: { message: 'Not Found', errors: [{ reason: 'notFound' }] } });
      enLista.add(id);
      return respuesta(200, { id, accessRole: calendarios[id]!.rol, summary: id, timeZone: 'Europe/Madrid' });
    }
    if (u.endsWith('/freeBusy')) {
      const items = (cuerpo as { items: { id: string }[] }).items;
      return respuesta(200, {
        calendars: Object.fromEntries(
          items.map(({ id }) => [
            id,
            sinError(id)
              ? { busy: (calendarios[id]!.ocupado ?? []).map(([start, end]) => ({ start, end })) }
              : { busy: [], errors: [{ domain: 'global', reason: 'notFound' }] },
          ]),
        ),
      });
    }
    m = u.match(/calendars\/([^/]+)\/events(?:\/([^?]+))?/);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const rol = calendarios[id]?.rol;
      const delCal = eventos.get(id) ?? new Map<string, Record<string, unknown>>();
      eventos.set(id, delCal);
      if (metodo === 'GET' && !m[2]) {
        if (!['owner', 'writer', 'reader'].includes(rol ?? '')) return respuesta(403, { error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } });
        const propios = (calendarios[id]!.ocupado ?? []).map(([a, b]) => ({ summary: 'Clase', status: 'confirmed', start: { dateTime: a }, end: { dateTime: b } }));
        // Sus franjas para entrevistar, como las pondría ella: «Disponible», sin ocupar su calendario.
        const franjas = (calendarios[id]!.disponible ?? []).map(([a, b]) => ({ summary: 'Disponible para Entrevistas', status: 'confirmed', transparency: 'transparent', start: { dateTime: a }, end: { dateTime: b } }));
        return respuesta(200, { items: [...propios, ...franjas, ...delCal.values()] });
      }
      if (rol !== 'writer' && rol !== 'owner') {
        return respuesta(403, { error: { message: 'Forbidden', errors: [{ reason: 'requiredAccessLevel' }] } });
      }
      if (metodo === 'POST') {
        const nuevo = `evento${++nEvento}`;
        delCal.set(nuevo, { id: nuevo, ...(cuerpo as Record<string, unknown>) });
        return respuesta(200, { id: nuevo });
      }
      if (metodo === 'DELETE') {
        if (m[2] === 'borrado') return respuesta(410, { error: { message: 'Resource has been deleted' } });
        if (!delCal.delete(m[2]!)) return respuesta(404, { error: { message: 'Not Found' } });
        return new Response(null, { status: 204 });
      }
      if (metodo === 'PATCH') {
        if (!delCal.has(m[2]!)) return respuesta(404, { error: { message: 'Not Found' } });
        delCal.set(m[2]!, { ...delCal.get(m[2]!)!, ...(cuerpo as Record<string, unknown>) });
        return respuesta(200, { id: m[2] });
      }
      return respuesta(200, { id: m[2] });
    }
    return respuesta(500, { error: { message: `Ruta no simulada: ${metodo} ${u}` } });
  }) as typeof fetch;
  return { f, llamadas, eventos };
}

describe('Cliente de Google Calendar', () => {
  it('lee las credenciales en JSON o en base64 y rechaza lo que no es una cuenta de servicio', () => {
    const json = JSON.stringify({ type: 'service_account', ...CRED });
    expect(leerCredenciales(json).client_email).toBe(CRED.client_email);
    expect(leerCredenciales(Buffer.from(json).toString('base64')).client_email).toBe(CRED.client_email);
    expect(() => leerCredenciales('no es json')).toThrow(/JSON/);
    expect(() => leerCredenciales(JSON.stringify({ type: 'authorized_user', ...CRED }))).toThrow(/cuenta de servicio/);
    expect(() => leerCredenciales('{"client_email":"x"}')).toThrow(/private_key/);
  });

  it('da el permiso de cada calendario y reutiliza el token', async () => {
    const g = googleFalso({ 'a@group.calendar.google.com': { rol: 'writer' }, 'b@group.calendar.google.com': { rol: 'freeBusyReader' } });
    const c = new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f });
    expect((await c.acceso('a@group.calendar.google.com')).acceso).toBe('ESCRITURA');
    expect((await c.acceso('a@group.calendar.google.com')).acceso).toBe('ESCRITURA'); // ya en la lista: sin volver a añadirlo
    expect((await c.acceso('b@group.calendar.google.com')).acceso).toBe('SOLO_OCUPADO');
    expect((await c.acceso('nadie@group.calendar.google.com')).acceso).toBe('SIN_ACCESO');
    expect(g.llamadas.filter((l) => l.url.includes('oauth2'))).toHaveLength(1);
    expect(g.llamadas.filter((l) => l.metodo === 'POST' && l.url.endsWith('calendarList'))).toHaveLength(3);
  });

  it('libre/ocupado de varios calendarios en una sola llamada; uno sin acceso no rompe los demás', async () => {
    const g = googleFalso({ 'a@x.com': { rol: 'writer', ocupado: [['2026-11-26T09:00:00Z', '2026-11-26T10:00:00Z']] }, 'b@x.com': { rol: 'reader' } });
    const c = new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f });
    const r = await c.ocupado(['a@x.com', 'b@x.com', 'c@x.com', 'a@x.com'], new Date('2026-11-26T00:00:00Z'), new Date('2026-11-27T00:00:00Z'));
    expect(r.get('a@x.com')!.ocupado).toEqual([{ inicio: new Date('2026-11-26T09:00:00Z'), fin: new Date('2026-11-26T10:00:00Z') }]);
    expect(r.get('b@x.com')).toEqual({ ocupado: [], disponible: [] });
    expect(r.get('c@x.com')!.error).toBe('SIN_ACCESO');
    expect(g.llamadas.filter((l) => l.url.endsWith('/freeBusy'))).toHaveLength(1);
  });

  it('con delegación entra en nombre de cada entrevistadora (su correo), una llamada por calendario', async () => {
    const g = googleFalso({ 'rosa@albaydar.org': { rol: 'owner' }, 'luis@albaydar.org': { rol: 'owner' } });
    const c = new ClienteGoogleCalendar(CRED, { delegacion: true, fetch: g.f });
    await c.ocupado(['rosa@albaydar.org', 'luis@albaydar.org'], new Date(), new Date(Date.now() + 86_400_000));
    expect(g.llamadas.filter((l) => l.url.includes('oauth2')).map((l) => l.sub).sort()).toEqual(['luis@albaydar.org', 'rosa@albaydar.org']);
    expect(g.llamadas.filter((l) => l.metodo === 'GET' && l.url.includes('/events?'))).toHaveLength(2);
  });

  it('crea eventos sin invitados ni avisos de Google; borrar uno que ya no está no es un error', async () => {
    const g = googleFalso({ 'a@x.com': { rol: 'writer' }, 'b@x.com': { rol: 'reader' } });
    const c = new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f });
    const inicio = new Date('2026-11-30T09:00:00Z');
    const { id } = await c.crearEvento('a@x.com', { titulo: 'Entrevista · L. García', inicio, fin: new Date(inicio.getTime() + 45 * 60_000), provisional: true, privados: { solicitudId: 's1' } });
    expect(id).toBe('evento1');
    const alta = g.llamadas.find((l) => l.metodo === 'POST' && l.url.includes('/events'))!;
    expect(alta.url).toContain('sendUpdates=none');
    expect(alta.cuerpo).toMatchObject({ status: 'tentative', extendedProperties: { private: { solicitudId: 's1', albaydar: '1' } } });
    expect((alta.cuerpo as Record<string, unknown>).attendees).toBeUndefined();
    // Lo que pone la plataforma no cuenta como ocupado (ya está en su agenda).
    const ocupado = await c.ocupado(['a@x.com'], new Date('2026-11-30T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
    expect(ocupado.get('a@x.com')).toEqual({ ocupado: [], disponible: [] });
    await c.borrarEvento('a@x.com', 'borrado');
    await expect(c.crearEvento('b@x.com', { titulo: 'x', inicio, fin: inicio })).rejects.toMatchObject({ motivo: 'SIN_ACCESO' });
  });

  it('una clave que Google no acepta es un error de credenciales', async () => {
    const g = googleFalso({}, { tokenFalla: 'invalid_grant' });
    const c = new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f });
    const err = await c.acceso('a@x.com').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleCalendarError);
    expect(err).toMatchObject({ motivo: 'CREDENCIALES' });
  });
});

describe('Calendario de las entrevistadoras (API)', () => {
  const app = crearApp();
  const ORIGIN = 'http://localhost:4200';
  const PASS = 'Albaydar-2026';
  const tokens: Record<string, string> = {};
  const auth = (quien: string) => ({ Authorization: `Bearer ${tokens[quien]}` });

  beforeAll(async () => {
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await migrate(db, { migrationsFolder: './drizzle' });
    await sembrarBase(db);
    invalidarCachePermisos();
    const h = await hashPassword(PASS);
    await db.insert(usuarios).values([
      { email: 'direccion@albaydar.org', nombre: 'Equipo directivo', roles: ['DIRECCION'], passwordHash: h },
      { email: 'administracion@albaydar.org', nombre: 'Administración', roles: ['ADMINISTRACION'], passwordHash: h },
    ]);
    for (const [quien, email] of [
      ['direccion', 'direccion@albaydar.org'],
      ['administracion', 'administracion@albaydar.org'],
    ] as const) {
      const r = await request(app).post('/api/auth/login').set('Origin', ORIGIN).send({ email, password: PASS });
      tokens[quien] = r.body.accessToken;
    }
  });

  afterAll(async () => {
    establecerClienteCalendario(null);
    await pool.end();
  });

  it('sin credenciales: no configurado, y «Probar conexión» lo dice', async () => {
    establecerClienteCalendario(null);
    const e = await request(app).get('/api/calendario/estado').set(auth('direccion'));
    expect(e.status).toBe(200);
    expect(e.body).toMatchObject({ configurado: false, cuentaServicio: null });
    const alta = await request(app).post('/api/catalogo/entrevistadores').set(auth('direccion')).send({ nombre: 'Rosa' });
    await request(app).patch(`/api/catalogo/entrevistadores/${alta.body.id}`).set(auth('direccion')).send({ calendarioId: 'rosa@gmail.com' });
    const p = await request(app).post(`/api/calendario/entrevistadores/${alta.body.id}/probar`).set(auth('direccion'));
    expect(p.status).toBe(409);
    expect(p.body.error.code).toBe('CALENDARIO_NO_CONFIGURADO');
  });

  it('guarda el calendario, lo comprueba y, si se cambia, olvida la comprobación', async () => {
    const g = googleFalso({
      'e1@group.calendar.google.com': { rol: 'writer', ocupado: [[new Date(Date.now() + 86_400_000).toISOString(), new Date(Date.now() + 90_000_000).toISOString()]] },
      'e2@group.calendar.google.com': { rol: 'reader' },
    });
    establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f }));
    const e = await request(app).get('/api/calendario/estado').set(auth('administracion'));
    expect(e.body).toMatchObject({ configurado: true, cuentaServicio: CRED.client_email, delegacion: false });

    const alta = await request(app).post('/api/catalogo/entrevistadores').set(auth('direccion')).send({ nombre: 'Luis' });
    const id = alta.body.id as string;
    const sinCal = await request(app).post(`/api/calendario/entrevistadores/${id}/probar`).set(auth('direccion'));
    expect(sinCal.body.error.code).toBe('SIN_CALENDARIO');

    const mal = await request(app).patch(`/api/catalogo/entrevistadores/${id}`).set(auth('direccion')).send({ calendarioId: 'no es un calendario' });
    expect(mal.status).toBe(400);

    await request(app).patch(`/api/catalogo/entrevistadores/${id}`).set(auth('direccion')).send({ calendarioId: 'e1@group.calendar.google.com' });
    const ok = await request(app).post(`/api/calendario/entrevistadores/${id}/probar`).set(auth('direccion'));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ocupadosSemana: 1, entrevistador: { calendarioAcceso: 'ESCRITURA', calendarioError: null } });
    expect(ok.body.entrevistador.calendarioComprobadoEn).toBeTruthy();

    // Administración ve el estado pero no prueba (no edita Configuración).
    const prohibido = await request(app).post(`/api/calendario/entrevistadores/${id}/probar`).set(auth('administracion'));
    expect(prohibido.status).toBe(403);

    // Mismo calendario: la comprobación sigue; otro: se olvida.
    const igual = await request(app).patch(`/api/catalogo/entrevistadores/${id}`).set(auth('direccion')).send({ nombre: 'Luis F.', calendarioId: 'e1@group.calendar.google.com' });
    expect(igual.body.calendarioAcceso).toBe('ESCRITURA');
    const otro = await request(app).patch(`/api/catalogo/entrevistadores/${id}`).set(auth('direccion')).send({ calendarioId: 'e2@group.calendar.google.com' });
    expect(otro.body).toMatchObject({ calendarioId: 'e2@group.calendar.google.com', calendarioAcceso: null, calendarioComprobadoEn: null });

    const lectura = await request(app).post(`/api/calendario/entrevistadores/${id}/probar`).set(auth('direccion'));
    expect(lectura.body.entrevistador.calendarioAcceso).toBe('LECTURA');
    expect(lectura.body.entrevistador.calendarioError).toContain(CRED.client_email);

    await request(app).patch(`/api/catalogo/entrevistadores/${id}`).set(auth('direccion')).send({ calendarioId: 'nadie@group.calendar.google.com' });
    const sin = await request(app).post(`/api/calendario/entrevistadores/${id}/probar`).set(auth('direccion'));
    expect(sin.body).toMatchObject({ ocupadosSemana: null, entrevistador: { calendarioAcceso: 'SIN_ACCESO' } });
    expect(sin.body.entrevistador.calendarioError).toContain('Hacer cambios en eventos');

    const quitar = await request(app).patch(`/api/catalogo/entrevistadores/${id}`).set(auth('direccion')).send({ calendarioId: '' });
    expect(quitar.body).toMatchObject({ calendarioId: null, calendarioAcceso: null });
  });

  // ── Entrega 2: citar con la disponibilidad de las entrevistadoras ─────────
  describe('Citar con Google Calendar', () => {
    const calendarios: Record<string, CalFalso> = {
      'vero@group.calendar.google.com': { rol: 'writer', ocupado: [] },
      'marta@group.calendar.google.com': { rol: 'writer', ocupado: [] },
    };
    let vero = '';
    let marta = '';
    let paloma = '';
    let inactiva = '';
    let solicitud = '';
    /** Lunes de la semana que viene (siempre futuro y laborable). */
    const lunes = (() => {
      let d = sumarDias(new Date(), 1);
      while (new Date(`${fechaLocal(d)}T12:00:00Z`).getUTCDay() !== 1) d = sumarDias(d, 1);
      return fechaLocal(d);
    })();
    const dia = (n: number) => fechaLocal(sumarDias(horaLocalAUtc(lunes, '12:00'), n));
    const iso = (fecha: string, h: string) => horaLocalAUtc(fecha, h).toISOString();
    const qs = (ids: string[]) => `entrevistadores=${ids.join(',')}`;
    /** Franjas «Disponible para entrevistas» de 08:00 a 18:00 los días indicados. */
    const jornadas = (...dias: number[]) => dias.map((n): [string, string] => [iso(dia(n), '08:00'), iso(dia(n), '18:00')]);

    beforeAll(async () => {
      establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: googleFalso(calendarios).f }));
      const alta = async (nombre: string, calendarioId?: string) => {
        const r = await request(app).post('/api/catalogo/entrevistadores').set(auth('direccion')).send({ nombre });
        if (calendarioId) await request(app).patch(`/api/catalogo/entrevistadores/${r.body.id}`).set(auth('direccion')).send({ calendarioId });
        return r.body.id as string;
      };
      vero = await alta('Verónica Llamas', 'vero@group.calendar.google.com');
      marta = await alta('Marta Salamanca', 'marta@group.calendar.google.com');
      paloma = await alta('Paloma Silla');
      // Verónica entrevista el lunes de 9 a 13 y el resto de la semana (y la siguiente) todo el día;
      // Marta, el lunes de 8 a 13, el martes de 15 a 18 y del miércoles al viernes todo el día.
      calendarios['vero@group.calendar.google.com']!.disponible = [[iso(dia(0), '09:00'), iso(dia(0), '13:00')], ...jornadas(1, 2, 3, 4, 7, 8, 9, 10, 11)];
      calendarios['marta@group.calendar.google.com']!.disponible = [
        [iso(dia(0), '08:00'), iso(dia(0), '13:00')],
        [iso(dia(1), '15:00'), iso(dia(1), '18:00')],
        ...jornadas(2, 3, 4),
      ];
      inactiva = await alta('Reyes Suárez');
      await request(app).patch(`/api/catalogo/entrevistadores/${inactiva}`).set(auth('direccion')).send({ activo: false });
      const [v] = await db.insert(vias).values({ familia: 'BACHILLERATO', curso: 1, nombre: '1º Bachillerato', cursoEscolar: '2027-2028', plazas: 6 }).returning();
      const r = await request(app)
        .post('/api/public/solicitudes')
        .send({ viaId: v!.id, alumnaNombre: 'Lucía', alumnaApellidos: 'García Pérez', tutorNombre: 'Ana Pérez', email: 'aperez@example.com', telefono: '+34 600 000 000', centroProcedencia: 'Colegio Portaceli', consentimientoPrivacidad: true });
      expect(r.status).toBe(201);
      solicitud = (await request(app).get('/api/solicitudes?q=Lucía').set(auth('direccion'))).body.items[0].id;
    });

    it('solo dentro de sus franjas «Disponible para entrevistas», sin lo ocupado; sin calendario, ninguna hora', async () => {
      calendarios['vero@group.calendar.google.com']!.ocupado = [[iso(lunes, '10:00'), iso(lunes, '11:00')]];
      const r = await request(app).get(`/api/agenda/disponibilidad?desde=${lunes}&hasta=${dia(4)}&duracion=45&${qs([vero])}`).set(auth('direccion'));
      expect(r.status).toBe(200);
      const huecos = r.body.dias[0].huecos as { hora: string; disponible: boolean; motivo: string | null; ocupadoPor: string[] }[];
      expect(huecos.find((h) => h.hora === '10:00')).toMatchObject({ disponible: false, motivo: 'Ocupado en el calendario de Verónica Llamas', ocupadoPor: ['Verónica Llamas'] });
      // 09:30 + 45 min acaba a las 10:15: también choca. 11:00 está libre.
      expect(huecos.find((h) => h.hora === '09:30')?.disponible).toBe(false);
      expect(huecos.find((h) => h.hora === '11:00')?.disponible).toBe(true);
      // Fuera de su franja del lunes (9 a 13): 08:00, 12:30 (acabaría a las 13:15) y la tarde.
      expect(huecos.find((h) => h.hora === '08:00')).toMatchObject({ disponible: false, motivo: 'Fuera de la disponibilidad de Verónica Llamas' });
      expect(huecos.find((h) => h.hora === '12:00')?.disponible).toBe(true);
      expect(huecos.find((h) => h.hora === '12:30')?.disponible).toBe(false);
      expect(huecos.find((h) => h.hora === '15:00')?.disponible).toBe(false);
      expect(r.body.calendario).toMatchObject({ consultado: true, aviso: null });
      expect(r.body.calendario.entrevistadoras[0]).toMatchObject({ estado: 'ok' });
      expect(r.body.calendario.entrevistadoras[0].franjasDisponibles).toBeGreaterThanOrEqual(5);

      // Con Paloma (sin calendario de Google), ninguna hora: no se sabe cuándo puede.
      const conPaloma = await request(app).get(`/api/agenda/disponibilidad?desde=${lunes}&hasta=${lunes}&duracion=45&${qs([vero, paloma])}`).set(auth('direccion'));
      expect(conPaloma.body.dias[0].libres).toBe(0);
      expect(conPaloma.body.dias[0].huecos.find((h: { hora: string }) => h.hora === '11:00').motivo).toBe('Sin calendario de Google: Paloma Silla');
      expect(conPaloma.body.calendario.entrevistadoras.map((e: { estado: string }) => e.estado)).toEqual(['ok', 'sin_calendario']);

      // Las dos: solo cuando las dos pueden (el martes, Marta solo por la tarde).
      const martes = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(1)}&hasta=${dia(1)}&duracion=45&${qs([vero, marta])}`).set(auth('direccion'));
      const libres = martes.body.dias[0].huecos.filter((h: { disponible: boolean }) => h.disponible).map((h: { hora: string }) => h.hora);
      expect(libres[0]).toBe('15:00');
      expect(martes.body.dias[0].huecos.find((h: { hora: string }) => h.hora === '10:00').motivo).toBe('Fuera de la disponibilidad de Marta Salamanca');

      const mala = await request(app).get(`/api/agenda/disponibilidad?desde=${lunes}&hasta=${lunes}&${qs([inactiva])}`).set(auth('direccion'));
      expect(mala.body.error.code).toBe('ENTREVISTADORA_NO_VALIDA');
    });

    it('«Disponibilidad»: lo ocupado de todas las activas y la jornada (sin las desactivadas)', async () => {
      calendarios['vero@group.calendar.google.com']!.ocupado = [[iso(lunes, '10:00'), iso(lunes, '11:00')]];
      const r = await request(app).get(`/api/calendario/ocupado?desde=${lunes}&hasta=${dia(4)}`).set(auth('direccion'));
      expect(r.status).toBe(200);
      expect(r.body.jornada).toMatchObject({ horaInicio: '08:00', horaFin: '18:00' });
      expect(r.body).toMatchObject({ configurado: true, consultado: true });
      // Las de las pruebas anteriores con un calendario no compartido salen en el aviso.
      expect(r.body.aviso).toContain('Rosa');
      const nombres = r.body.entrevistadoras.map((e: { nombre: string }) => e.nombre);
      expect(nombres).toContain('Verónica Llamas');
      expect(nombres).not.toContain('Reyes Suárez');
      const v = r.body.entrevistadoras.find((e: { nombre: string }) => e.nombre === 'Verónica Llamas');
      expect(v).toMatchObject({ estado: 'ok', ocupado: [{ inicio: iso(lunes, '10:00'), fin: iso(lunes, '11:00') }] });
      expect(v.disponible[0]).toEqual({ inicio: iso(lunes, '09:00'), fin: iso(lunes, '13:00') });
      expect(r.body.titulo).toBe('Disponible para entrevistas');
      expect(r.body.entrevistadoras.find((e: { nombre: string }) => e.nombre === 'Paloma Silla')).toMatchObject({ estado: 'sin_calendario', ocupado: [], disponible: [] });
      const largo = await request(app).get(`/api/calendario/ocupado?desde=${lunes}&hasta=${dia(60)}`).set(auth('direccion'));
      expect(largo.status).toBe(400);
    });

    /** El enlace de la familia, del último correo de citación (aquí no se envían de verdad). */
    const tokenFamilia = async () => {
      const [correo] = await db
        .select({ texto: correosSalientes.texto })
        .from(correosSalientes)
        .where(and(eq(correosSalientes.solicitudId, solicitud), eq(correosSalientes.plantilla, 'CITACION_PROPUESTA')))
        .orderBy(desc(correosSalientes.createdAt))
        .limit(1);
      return correo!.texto.match(/\/cita\/([A-Za-z0-9_-]{20,})/)![1]!;
    };
    const horasDe = async (token: string, fecha: string) =>
      ((await request(app).get(`/api/public/citas/${token}/huecos`)).body.dias as { fecha: string; huecos: { hora: string }[] }[])
        .find((d) => d.fecha === fecha)
        ?.huecos.map((h) => h.hora) ?? [];
    let token = '';

    it('panel «Citar»: cuántos huecos verá la familia, por día, con su calendario', async () => {
      calendarios['vero@group.calendar.google.com']!.ocupado = [[iso(lunes, '07:00'), iso(lunes, '19:00')]];
      const r = await request(app).get(`/api/agenda/ventana?duracion=45&${qs([vero])}`).set(auth('direccion'));
      expect(r.status).toBe(200);
      expect(r.body.dias.find((d: { fecha: string }) => d.fecha === lunes)).toMatchObject({ libres: 0 });
      expect(r.body.dias.find((d: { fecha: string }) => d.fecha === dia(1)).libres).toBeGreaterThan(10);
      expect(r.body.huecosLibres).toBe(r.body.dias.reduce((n: number, d: { libres: number }) => n + d.libres, 0));
      // Fuera de sus franjas (p. ej. dentro de tres semanas) no hay nada.
      expect(r.body.dias.filter((d: { libres: number }) => d.libres > 0).length).toBeLessThanOrEqual(9);
      // Con Paloma, sin calendario: ninguna.
      const conPaloma = await request(app).get(`/api/agenda/ventana?duracion=45&${qs([vero, paloma])}`).set(auth('direccion'));
      expect(conPaloma.body.huecosLibres).toBe(0);
    });

    it('citar guarda quién entrevista; la familia solo ve horas libres para todas', async () => {
      calendarios['vero@group.calendar.google.com']!.ocupado = [[iso(lunes, '10:00'), iso(lunes, '11:00')]];
      const ok = await request(app).post(`/api/solicitudes/${solicitud}/citar`).set(auth('direccion')).send({ duracion: 45, entrevistadores: [marta, vero] });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ avisoCalendario: null });
      expect(ok.body.entrevistadoras.map((e: { nombre: string }) => e.nombre)).toEqual(['Verónica Llamas', 'Marta Salamanca']);
      const ficha = await request(app).get(`/api/solicitudes/${solicitud}`).set(auth('direccion'));
      expect(ficha.body.propuesta.entrevistadoras.map((e: { nombre: string }) => e.nombre)).toEqual(['Verónica Llamas', 'Marta Salamanca']);
      const lista = await request(app).get('/api/solicitudes?q=Lucía').set(auth('direccion'));
      expect(lista.body.items[0].propuesta.entrevistadoras).toHaveLength(2);

      token = await tokenFamilia();
      const pagina = await request(app).get(`/api/public/citas/${token}`);
      expect(pagina.body.info.find((x: { k: string }) => x.k === 'Con').v).toBe('Verónica Llamas y Marta Salamanca');
      const horas = await horasDe(token, lunes);
      expect(horas).not.toContain('10:00'); // Verónica tiene clase
      expect(horas).not.toContain('09:30'); // acabaría a las 10:15
      expect(horas).not.toContain('08:30'); // Verónica empieza a las 9
      expect(horas).toContain('11:00');
      expect(horas).not.toContain('12:30'); // Marta acaba a las 13
      expect(await horasDe(token, dia(1))).toEqual(['15:00', '15:30', '16:00', '16:30', '17:00']); // Marta, solo por la tarde
      // Si le da a una hora ocupada (la página llevaba un rato abierta), se lo dice.
      const ocupada = await request(app).post(`/api/public/citas/${token}/elegir`).send({ inicio: iso(lunes, '10:00') });
      expect(ocupada.body.error.code).toBe('HUECO_NO_DISPONIBLE');
    });

    it('eventos en su calendario: definitivo al elegir, se mueve al cambiar y sale al cancelar', async () => {
      const g = googleFalso(calendarios);
      establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f }));
      await procesarCalendario();
      const deVero = () => [...(g.eventos.get('vero@group.calendar.google.com')?.values() ?? [])] as { summary: string; status: string; location: string; description: string; start: { dateTime: string } }[];
      // Hasta que la familia elige, nada en su calendario (ya no hay fechas provisionales).
      expect(deVero()).toHaveLength(0);

      expect((await request(app).post(`/api/public/citas/${token}/elegir`).send({ inicio: iso(lunes, '11:00') })).status).toBe(200);
      await procesarCalendario();
      expect(deVero()).toHaveLength(1);
      expect(g.eventos.get('marta@group.calendar.google.com')?.size).toBe(1);
      expect(deVero()[0]).toMatchObject({ status: 'confirmed', summary: 'Entrevista · Lucía G. · 1º Bachillerato', location: 'Sala de reuniones de Dirección' });
      expect(deVero()[0]!.description).toContain('/admision?ref=');
      expect(await db.select().from(calendarioPendientes)).toHaveLength(0);
      // Volver a pasar no repite nada.
      await procesarCalendario();
      expect(deVero()).toHaveLength(1);

      // Su propia cita no le cuenta como ocupada (es de la plataforma): al cambiar, sigue ofreciéndose.
      expect(await horasDe(token, lunes)).toContain('11:00');

      // Entrevistas: la cita dice quién entrevista.
      const semana = await request(app).get(`/api/entrevistas?desde=${lunes}&hasta=${dia(4)}`).set(auth('direccion'));
      const laCita = semana.body.items.find((x: { solicitud: { id: string } }) => x.solicitud.id === solicitud);
      expect(laCita).toMatchObject({ con: 'Verónica Llamas, Marta Salamanca' });
      expect(laCita.entrevistadoras.map((x: { nombre: string }) => x.nombre)).toEqual(['Verónica Llamas', 'Marta Salamanca']);

      // Cambia de hora dentro de las 24 h: el evento pasa a la nueva.
      expect((await request(app).post(`/api/public/citas/${token}/elegir`).send({ inicio: iso(dia(1), '16:00') })).body.cambio).toBe(true);
      await procesarCalendario();
      expect(deVero()).toHaveLength(1);
      expect(deVero()[0]!.start.dateTime).toBe(iso(dia(1), '16:00'));

      // Cambia el calendario de Verónica: la cita pasa al nuevo.
      calendarios['vero2@group.calendar.google.com'] = { rol: 'writer', ocupado: [] };
      await request(app).patch(`/api/catalogo/entrevistadores/${vero}`).set(auth('direccion')).send({ calendarioId: 'vero2@group.calendar.google.com' });
      await procesarCalendario();
      expect(deVero()).toHaveLength(0);
      expect(g.eventos.get('vero2@group.calendar.google.com')?.size).toBe(1);
      await request(app).patch(`/api/catalogo/entrevistadores/${vero}`).set(auth('direccion')).send({ calendarioId: 'vero@group.calendar.google.com' });
      await procesarCalendario();
      expect(deVero()).toHaveLength(1);

      // La familia cancela: el evento sale de su calendario.
      expect((await request(app).post(`/api/public/citas/${token}/cancelar`).send({ motivo: 'Enfermedad' })).status).toBe(200);
      await procesarCalendario();
      expect(deVero()).toHaveLength(0);
      expect(await db.select().from(eventosCalendario)).toHaveLength(0);
    });

    it('si Google no responde, la familia no ve horas (no se sabe cuándo pueden) y secretaría recibe el aviso', async () => {
      const caido = (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: caido }));
      const d = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(2)}&hasta=${dia(2)}&duracion=45&${qs([vero])}`).set(auth('direccion'));
      expect(d.body.calendario.consultado).toBe(false);
      expect(d.body.calendario.aviso).toContain('la familia no verá horas');
      expect(d.body.calendario.entrevistadoras[0]).toMatchObject({ estado: 'error', error: 'Google no responde' });
      expect(d.body.dias[0].libres).toBe(0);

      const r = await request(app).post(`/api/solicitudes/${solicitud}/citar`).set(auth('direccion')).send({ duracion: 45, entrevistadores: [vero] });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ huecosLibres: 0 });
      expect(r.body.avisoCalendario).toContain('No se pudo consultar Google Calendar');
      const t = await tokenFamilia();
      expect(await horasDe(t, dia(3))).toEqual([]);
      expect((await request(app).post(`/api/public/citas/${t}/elegir`).send({ inicio: iso(dia(3), '09:00') })).body.error.code).toBe('HUECO_NO_DISPONIBLE');
    });

    it('si Google falla al anotar la cita, queda en la cola y se reintenta más tarde', async () => {
      // Google responde al elegir…
      establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: googleFalso(calendarios).f }));
      const t = await tokenFamilia();
      expect((await request(app).post(`/api/public/citas/${t}/elegir`).send({ inicio: iso(dia(3), '09:00') })).status).toBe(200);
      const [p] = await db.select().from(propuestasCita).where(eq(propuestasCita.solicitudId, solicitud)).orderBy(desc(propuestasCita.createdAt)).limit(1);
      // …pero se cae antes de anotarla.
      const caido = (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: caido }));
      expect(await procesarCalendario()).toMatchObject({ fallidas: 1 });
      const [pendiente] = await db.select().from(calendarioPendientes).where(eq(calendarioPendientes.propuestaId, p!.id));
      expect(pendiente).toMatchObject({ intentos: 1 });
      expect(pendiente!.proximoIntento.getTime()).toBeGreaterThan(Date.now());
      // Mientras espera, la tarea no lo vuelve a intentar.
      expect(await procesarCalendario()).toMatchObject({ hechas: 0, fallidas: 0 });
    });
  });

  it('si Google no acepta la clave, queda como error con el motivo', async () => {
    const g = googleFalso({}, { tokenFalla: 'invalid_grant' });
    establecerClienteCalendario(new ClienteGoogleCalendar(CRED, { delegacion: false, fetch: g.f }));
    const alta = await request(app).post('/api/catalogo/entrevistadores').set(auth('direccion')).send({ nombre: 'Marta' });
    await request(app).patch(`/api/catalogo/entrevistadores/${alta.body.id}`).set(auth('direccion')).send({ calendarioId: 'marta@gmail.com' });
    const p = await request(app).post(`/api/calendario/entrevistadores/${alta.body.id}/probar`).set(auth('direccion'));
    expect(p.status).toBe(200);
    expect(p.body.entrevistador).toMatchObject({ calendarioAcceso: 'ERROR' });
    expect(p.body.entrevistador.calendarioError).toContain('no acepta la clave');
  });
});
