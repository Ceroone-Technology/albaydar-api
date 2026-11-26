/**
 * Recorre por HTTP el flujo de admisión contra PostgreSQL real, con un SMTP falso.
 *
 *  roles y permisos → solicitud web → alta telefónica incompleta → pedir que complete →
 *  agenda por jornada → citar (enlace para elegir) → la familia elige día y hora →
 *  cambio dentro de 24 h / bloqueado después → notas → recordatorios con plantillas HTML →
 *  ninguna me encaja → nuevas fechas → plantillas editables (CRUD, borrador, prueba, histórico)
 */
import { readFile, rm } from 'node:fs/promises';
import type { Transporter } from 'nodemailer';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { crearApp } from '../src/app';
import { db, pool } from '../src/lib/db';
import { ajustes, ciclos, correosSalientes, entrevistas, franjasAgenda, plantillasCorreo, propuestasCita, reservas, solicitudes, usuarios, vias } from '../src/db/schema';
import { EVENTOS } from '../src/correo/eventos';
import { recordatoriosPago, vencerReservas } from '../src/modules/reservas/reservas.service';
import { sembrarBase } from '../src/db/datos-base';
import { AGENDA_POR_DEFECTO } from '../src/modules/ajustes/ajustes.service';
import { encolarCorreo, procesarOutbox, setTransporter } from '../src/correo/outbox';
import { recordatoriosEntrevista, recordatoriosPropuesta } from '../src/jobs/recordatorios';
import { hashPassword } from '../src/modules/auth/auth.service';
import { invalidarCachePermisos } from '../src/modules/permisos/permisos.service';
import { fechaLocal, horaLocalAUtc, sumarDias } from '../src/lib/fechas';

const app = crearApp();
const ORIGIN = 'http://localhost:4200';
const PASS = 'Albaydar-2026';
type Mail = { to: string; replyTo: string; subject: string; text: string; html: string; attachments: { filename: string; content: Buffer }[] };
const buzon: Mail[] = [];

const enviarCorreos = () => procesarOutbox(100);
const ultimoPara = (to: string) => [...buzon].reverse().find((m) => m.to === to)!;
const tokenDe = (texto: string, ruta: string) => {
  const m = texto.match(new RegExp(`${ruta}/([A-Za-z0-9_-]{20,})`));
  if (!m) throw new Error(`No hay enlace ${ruta} en el correo`);
  return m[1]!;
};

const tokens: Record<string, string> = {};
const auth = (quien = 'secretaria') => ({ Authorization: `Bearer ${tokens[quien]}` });
async function login(quien: string, email: string) {
  const r = await request(app).post('/api/auth/login').send({ email, password: PASS });
  expect(r.status).toBe(200);
  tokens[quien] = r.body.accessToken;
  return r.body.usuario;
}

let viaBach = '';
/** Lunes de la semana que viene (siempre en el futuro y en día laborable). */
const lunes = (() => {
  let d = sumarDias(new Date(), 1);
  while (new Date(`${fechaLocal(d)}T12:00:00Z`).getUTCDay() !== 1) d = sumarDias(d, 1);
  return fechaLocal(d);
})();
const dia = (n: number) => fechaLocal(sumarDias(horaLocalAUtc(lunes, '12:00'), n));
const iso = (fecha: string, h: string) => horaLocalAUtc(fecha, h).toISOString();
/** La familia elige día y hora desde su enlace (B1, 25/11/2026: ya no hay tres franjas). */
const elegirHora = (token: string, inicio: string) => request(app).post(`/api/public/citas/${token}/elegir`).send({ inicio });
const huecosDe = async (token: string) =>
  (await request(app).get(`/api/public/citas/${token}/huecos`)).body as { duracion: number; elegirHasta: string; dias: { fecha: string; huecos: { inicio: string; hora: string }[] }[] };

beforeAll(async () => {
  await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
  await migrate(db, { migrationsFolder: './drizzle' });
  await sembrarBase(db);
  // Las pruebas citan hasta casi 4 semanas por delante: plazo para elegir de 5 semanas.
  await db.update(ajustes).set({ valor: { ...AGENDA_POR_DEFECTO, diasParaElegir: 35 } }).where(eq(ajustes.clave, 'agenda'));
  invalidarCachePermisos();
  const h = await hashPassword(PASS);
  await db.insert(usuarios).values([
    { email: 'direccion@albaydar.org', nombre: 'Equipo directivo', roles: ['DIRECCION'], passwordHash: h },
    { email: 'maria.reyes@albaydar.org', nombre: 'María Reyes', roles: ['SECRETARIA'], passwordHash: h },
    { email: 'juan.diaz@albaydar.org', nombre: 'Juan Díaz', roles: ['SECRETARIA'], passwordHash: h },
    { email: 'administracion@albaydar.org', nombre: 'Administración', roles: ['ADMINISTRACION'], passwordHash: h },
    { email: 'comercial@albaydar.org', nombre: 'Promoción', roles: ['COMERCIAL'], passwordHash: h },
  ]);
  const [v] = await db.insert(vias).values({ familia: 'BACHILLERATO', curso: 1, nombre: '1º Bachillerato', cursoEscolar: '2027-2028', plazas: 6 }).returning();
  viaBach = v!.id;

  setTransporter({
    sendMail: async (m: Record<string, unknown>) => {
      buzon.push({
        to: String(m.to),
        replyTo: String(m.replyTo),
        subject: String(m.subject),
        text: String(m.text),
        html: String(m.html),
        attachments: ((m.attachments as { filename: string; content: Buffer }[]) ?? []).map((a) => ({ filename: a.filename, content: a.content })),
      });
      return { messageId: String(buzon.length) };
    },
    verify: async () => true,
  } as unknown as Transporter);
});

afterAll(async () => {
  setTransporter(null);
  await rm('./storage/test-uploads', { recursive: true, force: true });
  await pool.end();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Autenticación', () => {
  let cookie = '';

  it('rechaza credenciales incorrectas sin decir si el correo existe', async () => {
    const r = await request(app).post('/api/auth/login').send({ email: 'maria.reyes@albaydar.org', password: 'mal' });
    expect(r.body.error.code).toBe('CREDENCIALES_INVALIDAS');
    const r2 = await request(app).post('/api/auth/login').send({ email: 'nadie@albaydar.org', password: 'mal' });
    expect(r2.body.error.code).toBe('CREDENCIALES_INVALIDAS');
  });

  it('login devuelve token, cookie httpOnly y los permisos para el menú', async () => {
    const r = await request(app).post('/api/auth/login').send({ email: 'Maria.Reyes@albaydar.org', password: PASS });
    expect(r.body.usuario).toMatchObject({ roles: ['SECRETARIA'], superadmin: false });
    expect(r.body.usuario.permisos).toContain('solicitudes.editar');
    expect(r.body.usuario.permisos).toContain('evaluacion.ver');
    expect(r.body.usuario.permisos).not.toContain('evaluacion.editar');
    expect(r.body.usuario.permisos).not.toContain('cobros.ver');
    tokens.secretaria = r.body.accessToken;
    cookie = r.headers['set-cookie']![0]!;
    expect(cookie).toMatch(/alb_rt=.*HttpOnly/);
  });

  it('refresh rota el token y detecta su reutilización', async () => {
    const r1 = await request(app).post('/api/auth/refresh').set('Origin', ORIGIN).set('Cookie', cookie);
    expect(r1.status).toBe(200);
    const r2 = await request(app).post('/api/auth/refresh').set('Origin', ORIGIN).set('Cookie', cookie);
    expect(r2.body.error.code).toBe('SESION_REVOCADA');
  });

  it('los inicios de sesión correctos no gastan el límite por IP (personal del centro tras la misma IP)', async () => {
    for (let i = 0; i < 25; i++) {
      const r = await request(app).post('/api/auth/login').send({ email: 'juan.diaz@albaydar.org', password: 'Albaydar-2026' });
      expect(r.status).toBe(200);
    }
  });

  it('inicia sesión con los cinco perfiles', async () => {
    await login('secretaria', 'maria.reyes@albaydar.org');
    await login('secretaria2', 'juan.diaz@albaydar.org');
    const d = await login('direccion', 'direccion@albaydar.org');
    expect(d.superadmin).toBe(true);
    await login('administracion', 'administracion@albaydar.org');
    await login('comercial', 'comercial@albaydar.org');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Usuarios, roles y permisos', () => {
  it('Secretaría y Comercial no pueden gestionar usuarios', async () => {
    expect((await request(app).get('/api/usuarios').set(auth('secretaria'))).status).toBe(403);
    expect((await request(app).get('/api/usuarios').set(auth('comercial'))).status).toBe(403);
  });

  it('Administración (configuracion.ver) lee el horario de la agenda, pero no lo cambia', async () => {
    const r = await request(app).get('/api/agenda/configuracion').set(auth('administracion'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ horaInicio: '08:00', permitirMismoDia: false });
    expect((await request(app).put('/api/agenda/configuracion').set(auth('administracion')).send(r.body)).status).toBe(403);
  });

  it('Dirección registra un usuario con rol y lo puede editar', async () => {
    const r = await request(app).post('/api/usuarios').set(auth('direccion')).send({ email: 'Nuevo@albaydar.org', nombre: 'Nueva Persona', roles: ['comercial'], password: 'OtraClave-2026' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ email: 'nuevo@albaydar.org', roles: ['COMERCIAL'], activo: true });
    const e = await request(app).patch(`/api/usuarios/${r.body.id}`).set(auth('direccion')).send({ roles: ['SECRETARIA', 'COMERCIAL'] });
    expect(e.body.roles).toEqual(['SECRETARIA', 'COMERCIAL']);
    const borrar = await request(app).delete(`/api/usuarios/${r.body.id}`).set(auth('direccion'));
    expect(borrar.body.eliminado).toBe(true);
  });

  it('rechaza roles inexistentes y correos repetidos', async () => {
    const r = await request(app).post('/api/usuarios').set(auth('direccion')).send({ email: 'x@albaydar.org', nombre: 'X', roles: ['SOPORTE'], password: 'OtraClave-2026' });
    expect(r.body.error.code).toBe('ROL_DESCONOCIDO');
    const r2 = await request(app).post('/api/usuarios').set(auth('direccion')).send({ email: 'maria.reyes@albaydar.org', nombre: 'X', roles: ['SECRETARIA'], password: 'OtraClave-2026' });
    expect(r2.body.error.code).toBe('EMAIL_EN_USO');
  });

  it('el CORS deja al front usar PUT (agenda, reserva y permisos de un rol)', async () => {
    const r = await request(app)
      .options('/api/reservas/configuracion')
      .set('Origin', 'http://localhost:4200')
      .set('Access-Control-Request-Method', 'PUT');
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-methods']).toContain('PUT');
  });

  it('no deja quitar el último superadministrador', async () => {
    const [d] = await db.select().from(usuarios).where(eq(usuarios.email, 'direccion@albaydar.org'));
    const r = await request(app).patch(`/api/usuarios/${d!.id}`).set(auth('direccion')).send({ roles: ['SECRETARIA'] });
    expect(r.body.error.code).toBe('ULTIMO_SUPERADMIN');
  });

  it('la matriz tiene los cuatro roles acordados y Dirección la puede cambiar en caliente', async () => {
    const m = await request(app).get('/api/roles/matriz').set(auth('direccion'));
    expect(m.body.roles.map((r: { codigo: string }) => r.codigo)).toEqual(['DIRECCION', 'SECRETARIA', 'ADMINISTRACION', 'COMERCIAL']);
    expect(m.body.modulos.find((x: { id: string }) => x.id === 'solicitudes').porRol.COMERCIAL).toEqual({ ver: true, editar: true });

    expect((await request(app).get('/api/comunicaciones/plantillas').set(auth('comercial'))).status).toBe(403);
    const c = await request(app).patch('/api/roles/COMERCIAL/modulos').set(auth('direccion')).send({ modulo: 'comunicaciones', ver: true, editar: false });
    expect(c.body.modulos.find((x: { id: string }) => x.id === 'comunicaciones').porRol.COMERCIAL).toEqual({ ver: true, editar: false });
    // Sin volver a iniciar sesión:
    expect((await request(app).get('/api/comunicaciones/plantillas').set(auth('comercial'))).status).toBe(200);
    expect((await request(app).patch('/api/roles/DIRECCION/modulos').set(auth('direccion')).send({ modulo: 'cobros', ver: false, editar: false })).body.error.code).toBe('ROL_SUPERADMIN');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Admisión y citación', () => {
  let lucia = '';
  let paula = '';
  let tokenCita = '';
  let codigoLucia = '';

  it('el formulario web exige todos los campos menos la modalidad', async () => {
    const base = { viaId: viaBach, alumnaNombre: 'Paula', alumnaApellidos: 'Gil Romero', tutorNombre: 'Marta Romero Vela', email: 'mromero@example.com', telefono: '+34 687 330 128', consentimientoPrivacidad: true };
    const sinCentro = await request(app).post('/api/public/solicitudes').send(base);
    expect(sinCentro.status).toBe(400);
    expect(sinCentro.body.error.details.map((d: { campo: string }) => d.campo)).toContain('centroProcedencia');
    const ok = await request(app).post('/api/public/solicitudes').send({ ...base, centroProcedencia: 'Colegio Portaceli' });
    expect(ok.status).toBe(201);
    await enviarCorreos();
    const acuse = ultimoPara('mromero@example.com');
    expect(acuse.subject).toContain(ok.body.codigo);
    expect(acuse.html).toContain('cropped-logo-final.png'); // diseño común
    paula = (await request(app).get('/api/solicitudes?q=Paula').set(auth())).body.items[0].id;
  });

  it('alta telefónica sin centro → incompleta → pedir que complete → la familia completa', async () => {
    const r = await request(app).post('/api/solicitudes').set(auth()).send({
      viaId: viaBach, alumnaNombre: 'Lucía', alumnaApellidos: 'Márquez Peña', tutorNombre: 'Elena Peña Ríos',
      email: 'epena@example.com', telefono: '+34 622 418 903', canal: 'TELEFONO', consentimientoPrivacidad: true,
    });
    expect(r.status).toBe(201);
    lucia = r.body.id;
    codigoLucia = r.body.codigo;
    const rev = await request(app).post(`/api/solicitudes/${lucia}/revisar`).set(auth());
    expect(rev.body.faltan).toEqual(['Centro de procedencia']);
    expect((await request(app).post(`/api/solicitudes/${lucia}/citar`).set(auth()).send({ duracion: 60 })).body.error.code).toBe('SOLICITUD_INCOMPLETA');

    await request(app).post(`/api/solicitudes/${lucia}/pedir-completar`).set(auth()).send({ mensaje: 'Indícanos el centro actual.' });
    await enviarCorreos();
    const m = ultimoPara('epena@example.com');
    expect(m.html).toContain('<li style="margin:5px 0">Centro de procedencia</li>');
    expect(m.html).toContain('Indícanos el centro actual.');
    const t = tokenDe(m.text, '/solicitud/completar');
    const c = await request(app).patch(`/api/public/solicitudes/completar/${t}`).send({ centroProcedencia: 'IES Martínez Montañés' });
    expect(c.body.completa).toBe(true);
  });

  it('la agenda va de lunes a viernes de 8:00 a 18:00, en tramos de 30, 45 o 60 minutos (A4)', async () => {
    const r = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(0)}&hasta=${dia(6)}&duracion=60`).set(auth());
    expect(r.body.dias.map((d: { fecha: string }) => d.fecha)).toEqual([dia(0), dia(1), dia(2), dia(3), dia(4)]); // sin fin de semana
    const lun = r.body.dias[0];
    expect(lun.huecos[0].franja).toBe('08:00 – 09:00');
    expect(lun.huecos[lun.huecos.length - 1].franja).toBe('17:00 – 18:00');
    const media = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(0)}&hasta=${dia(0)}&duracion=30`).set(auth());
    expect(media.body.dias[0].huecos[0].franja).toBe('08:00 – 08:30');
    expect((await request(app).get(`/api/agenda/disponibilidad?desde=${dia(0)}&hasta=${dia(0)}&duracion=20`).set(auth())).body.error.code).toBe('DURACION_NO_VALIDA');
  });

  it('citar: solo con una duración de la agenda', async () => {
    const r = await request(app).post(`/api/solicitudes/${lucia}/citar`).set(auth()).send({ duracion: 20 });
    expect(r.body.error.code).toBe('DURACION_NO_VALIDA');
  });

  it('citar envía el enlace para elegir día y hora: no se reserva nada', async () => {
    const r = await request(app).post(`/api/solicitudes/${lucia}/citar`).set(auth()).send({ duracion: 60 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ duracion: 60, entrevistadoras: [], avisoCalendario: null });
    expect(r.body.huecosLibres).toBeGreaterThan(20);
    expect(new Date(r.body.elegirHasta).getTime()).toBeGreaterThan(horaLocalAUtc(dia(4), '23:00').getTime());
    // La agenda sigue libre hasta que la familia elija.
    const disp = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(1)}&hasta=${dia(1)}&duracion=45`).set(auth());
    expect(disp.body.dias[0].huecos.every((h: { disponible: boolean }) => h.disponible)).toBe(true);

    await enviarCorreos();
    const m = ultimoPara('epena@example.com');
    expect(m.subject).toBe(`Elijan la fecha de la entrevista de admisión de Lucía Márquez Peña · ${codigoLucia}`);
    expect(m.html).toContain('Estimada familia:');
    expect(m.html).toContain('entre los huecos libres, hasta el');
    expect(m.html).toContain('con el equipo directivo');
    tokenCita = tokenDe(m.text, '/cita');
  });

  it('la familia ve solo huecos libres: dentro de la jornada, nunca hoy y sin nada de las agendas', async () => {
    const h = await huecosDe(tokenCita);
    expect(h.duracion).toBe(60);
    expect(h.dias.length).toBeGreaterThan(5);
    expect(h.dias.map((d) => d.fecha)).not.toContain(fechaLocal(new Date()));
    const lunesH = h.dias.find((d) => d.fecha === dia(0))!;
    expect(lunesH.huecos[0]!.hora).toBe('08:00');
    expect(lunesH.huecos[lunesH.huecos.length - 1]!.hora).toBe('17:00'); // 60 min: la última empieza a las 17:00
    expect(h.dias.map((d) => d.fecha)).not.toContain(dia(5)); // sábado
    expect(Object.keys(lunesH.huecos[0]!).sort()).toEqual(['fin', 'hora', 'inicio']);
  });

  it('la página de cita muestra el mockup (Presencial · Equipo directivo · Sala de Dirección)', async () => {
    const r = await request(app).get(`/api/public/citas/${tokenCita}`);
    expect(r.body).toMatchObject({ ref: codigoLucia, tutor: 'Elena', curso: 'Bachillerato 1º', estado: 'propuesta', duracion: 60, puedeCambiar: true, cambioHasta: null });
    expect(r.body.info).toEqual([
      { k: 'Tipo', v: 'Presencial' },
      { k: 'Con', v: 'Equipo directivo' },
      { k: 'Lugar', v: 'Sala de reuniones de Dirección · Avda. de la Palmera, 36' },
    ]);
    expect(r.body.elegirHasta).toBeTruthy();
    expect(r.body.slots).toBeUndefined();
  });

  it('dos familias eligen la misma hora a la vez: solo una lo consigue', async () => {
    const alta = (nombre: string, apellidos: string, email: string, tel: string) =>
      request(app).post('/api/solicitudes').set(auth()).send({
        viaId: viaBach, alumnaNombre: nombre, alumnaApellidos: apellidos, tutorNombre: `Familia ${apellidos}`, email,
        telefono: tel, centroProcedencia: 'IES Murillo', canal: 'PRESENCIAL', consentimientoPrivacidad: true,
      });
    const carmen = await alta('Carmen', 'Vega Salas', 'rsalas@example.com', '+34 600 111 222');
    const ines = await alta('Inés', 'Mora Gil', 'imora@example.com', '+34 600 111 333');
    await request(app).post(`/api/solicitudes/${carmen.body.id}/citar`).set(auth('secretaria')).send({ duracion: 45 });
    await request(app).post(`/api/solicitudes/${ines.body.id}/citar`).set(auth('secretaria2')).send({ duracion: 45 });
    await enviarCorreos();
    const [a, b] = await Promise.all([
      elegirHora(tokenDe(ultimoPara('rsalas@example.com').text, '/cita'), iso(dia(3), '10:00')),
      elegirHora(tokenDe(ultimoPara('imora@example.com').text, '/cita'), iso(dia(3), '10:00')),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((x) => x.status === 409)!.body.error.code).toBe('HUECO_NO_DISPONIBLE');
    // Ya no se le ofrece a nadie más.
    expect((await huecosDe(tokenCita)).dias.find((d) => d.fecha === dia(3))!.huecos.map((x) => x.hora)).not.toContain('10:00');
  });

  it('elegir: solo una hora libre del plazo, dentro de la jornada', async () => {
    expect((await elegirHora(tokenCita, iso(dia(3), '10:00'))).body.error.code).toBe('HUECO_NO_DISPONIBLE'); // la cogió otra familia
    expect((await elegirHora(tokenCita, iso(dia(0), '17:30'))).body.error.code).toBe('HUECO_NO_DISPONIBLE'); // acabaría a las 18:30
    expect((await elegirHora(tokenCita, iso(dia(5), '10:00'))).body.error.code).toBe('HUECO_NO_DISPONIBLE'); // sábado
    expect((await elegirHora(tokenCita, iso(dia(0), '10:10'))).body.error.code).toBe('HUECO_NO_DISPONIBLE'); // fuera del paso de 30 min
    expect((await elegirHora(tokenCita, iso(dia(60), '10:00'))).body.error.code).toBe('FUERA_DE_PLAZO');
  });

  it('la familia elige: la cita se confirma y llega la plantilla con .ics', async () => {
    const r = await elegirHora(tokenCita, iso(dia(1), '12:00'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ cambio: false, estado: 'elegida' });

    const pId = (await db.select().from(propuestasCita).where(eq(propuestasCita.solicitudId, lucia)))[0]!.id;
    const fs = await db.select().from(franjasAgenda).where(eq(franjasAgenda.propuestaId, pId));
    expect(fs.map((f) => [f.estado, f.inicio.toISOString()])).toEqual([['CONFIRMADA', iso(dia(1), '12:00')]]);
    const disp = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(1)}&hasta=${dia(1)}&duracion=60`).set(auth());
    expect(disp.body.dias[0].huecos.find((h: { hora: string }) => h.hora === '12:00').disponible).toBe(false);

    await enviarCorreos();
    const m = ultimoPara('epena@example.com');
    expect(m.subject).toMatch(/^Entrevista de admisión · Lucía Márquez Peña · /);
    expect(m.html).toContain('Rogamos traigan el DNI'); // texto de la plantilla del mockup
    expect(m.html).toContain('Recuerden subir el boletín de notas');
    expect(m.html).toContain('Presencial, con el equipo directivo');
    expect(m.attachments[0]!.filename).toBe('entrevista-albaydar.ics');

    const det = await request(app).get(`/api/solicitudes/${lucia}`).set(auth());
    expect(det.body.estado).toBe('ENTREVISTA_PROGRAMADA');
    const cal = await request(app).get(`/api/entrevistas?desde=${dia(0)}&hasta=${dia(4)}`).set(auth());
    expect(cal.body.items.find((e: { solicitud: { id: string } }) => e.solicitud.id === lucia)).toMatchObject({ estadoEtiqueta: 'Confirmada', con: 'Equipo directivo' });
  });

  it('dentro de las 24 h puede cambiar a otra hora libre (su hora vuelve a la agenda)', async () => {
    const pagina = await request(app).get(`/api/public/citas/${tokenCita}`);
    expect(pagina.body).toMatchObject({ estado: 'elegida', puedeCambiar: true });
    // Su propia hora no le cuenta como ocupada al cambiar.
    expect((await huecosDe(tokenCita)).dias.find((d) => d.fecha === dia(1))!.huecos.map((x) => x.hora)).toContain('12:00');
    const r = await elegirHora(tokenCita, iso(dia(2), '16:00'));
    expect(r.body.cambio).toBe(true);
    const [e] = await db.select().from(entrevistas).where(eq(entrevistas.solicitudId, lucia));
    expect(e).toMatchObject({ estado: 'REPROGRAMADA', secuenciaIcs: 1 });
    const disp = await request(app).get(`/api/agenda/disponibilidad?desde=${dia(1)}&hasta=${dia(1)}&duracion=60`).set(auth());
    expect(disp.body.dias[0].huecos.find((h: { hora: string }) => h.hora === '12:00').disponible).toBe(true);
    await enviarCorreos();
    expect(ultimoPara('epena@example.com').subject).toMatch(/^Nueva fecha de entrevista/);
  });

  it('pasadas 24 h desde que aceptó, ya no puede cambiar ni pedir otra franja', async () => {
    await db.update(propuestasCita).set({ confirmadaEn: sumarDias(new Date(), -1.05) }).where(eq(propuestasCita.solicitudId, lucia));
    const pagina = await request(app).get(`/api/public/citas/${tokenCita}`);
    expect(pagina.body.puedeCambiar).toBe(false);
    const r = await elegirHora(tokenCita, iso(dia(1), '09:00'));
    expect(r.body.error.code).toBe('CAMBIO_FUERA_DE_PLAZO');
    const o = await request(app).post(`/api/public/citas/${tokenCita}/otra-franja`).send({ franja: 'Otro día', prefiereLlamada: false });
    expect(o.body.error.code).toBe('CAMBIO_FUERA_DE_PLAZO');
    await db.update(propuestasCita).set({ confirmadaEn: new Date() }).where(eq(propuestasCita.solicitudId, lucia));
  });

  it('sube el boletín de notas (solo PDF o imagen)', async () => {
    expect((await request(app).post(`/api/public/citas/${tokenCita}/notas`).attach('archivo', Buffer.from('MZ\x90\x00'), 'virus.pdf')).status).toBe(400);
    expect((await request(app).post(`/api/public/citas/${tokenCita}/notas`).attach('archivo', Buffer.from('%PDF-1.7\n%prueba\n'), 'boletin-notas.pdf')).status).toBe(201);
    expect((await request(app).get(`/api/public/citas/${tokenCita}`)).body.notas.nombre).toBe('boletin-notas.pdf');
  });

  it('recordatorio del día antes con la plantilla HTML (y sin aviso de notas)', async () => {
    const [e] = await db.select().from(entrevistas).where(eq(entrevistas.solicitudId, lucia));
    const ahora = sumarDias(e!.inicio, -1);
    expect(await recordatoriosEntrevista(ahora)).toBe(1);
    expect(await recordatoriosEntrevista(ahora)).toBe(0);
    await enviarCorreos();
    const m = ultimoPara('epena@example.com');
    expect(m.subject).toBe('Mañana: entrevista de admisión de Lucía Márquez Peña a las 16:00');
    expect(m.html).not.toContain('Recuerden subir el boletín');
  });

  it('"No encuentro hueco": libera la fecha, anula en el calendario y avisa a secretaría', async () => {
    const r = await request(app).post(`/api/public/citas/${tokenCita}/otra-franja`).send({ franja: 'Martes o jueves a partir de las 17:00', prefiereLlamada: true });
    expect(r.body.estado).toBe('alternativa');
    const activas = await db.select().from(franjasAgenda).where(and(sql`${franjasAgenda.estado} <> 'LIBERADA'`, eq(franjasAgenda.propuestaId, (await db.select().from(propuestasCita).where(eq(propuestasCita.solicitudId, lucia)))[0]!.id)));
    expect(activas).toHaveLength(0);
    await enviarCorreos();
    expect(ultimoPara('secretaria@albaydar.org').html).toContain('Martes o jueves a partir de las 17:00');
    expect(ultimoPara('epena@example.com').attachments[0]!.content.toString()).toContain('METHOD:CANCEL');
  });

  it('volver a citar invalida el enlace anterior', async () => {
    const r = await request(app).post(`/api/solicitudes/${lucia}/citar`).set(auth()).send({ duracion: 45 });
    expect(r.status).toBe(201);
    expect((await request(app).get(`/api/public/citas/${tokenCita}`)).body.error.code).toBe('PROPUESTA_SUSTITUIDA');
    await enviarCorreos();
    tokenCita = tokenDe(ultimoPara('epena@example.com').text, '/cita');
  });

  it('sin respuesta en 3 días: un único recordatorio con plantilla HTML', async () => {
    await db.update(propuestasCita).set({ createdAt: sumarDias(new Date(), -4) }).where(eq(propuestasCita.estado, 'PENDIENTE'));
    expect(await recordatoriosPropuesta()).toBeGreaterThanOrEqual(1);
    expect(await recordatoriosPropuesta()).toBe(0);
    await enviarCorreos();
    const m = ultimoPara('epena@example.com');
    expect(m.subject).toBe('Recordatorio: falta elegir la fecha de la entrevista de Lucía Márquez Peña');
    expect(m.html).toContain('todavía no la han elegido');
    expect(m.html).toContain('hasta el');
    expect((await request(app).get(`/api/public/citas/${tokenDe(m.text, '/cita')}`)).status).toBe(200);
  });

  it('solo Dirección registra la decisión de admisión', async () => {
    const [e] = await db.select().from(entrevistas).where(eq(entrevistas.solicitudId, paula));
    expect(e).toBeUndefined();
    const r = await request(app).patch(`/api/solicitudes/${paula}/estado`).set(auth()).send({ estado: 'ADMITIDA' });
    expect(r.status).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Plantillas de correo (Comunicaciones)', () => {
  let idPropuesta = '';
  let idRecordatorio = '';

  it('lista una plantilla por evento: con la matrícula construida, ya no queda ninguna de una fase futura', async () => {
    const r = await request(app).get('/api/comunicaciones/plantillas').set(auth());
    const porEvento = Object.fromEntries(r.body.items.map((p: { evento: string; estado: string }) => [p.evento, p.estado]));
    expect(porEvento).toMatchObject({
      CITA_CONFIRMADA: 'ACTIVADA', CITACION_RECORDATORIO: 'ACTIVADA', ENTREVISTA_RECORDATORIO: 'ACTIVADA',
      ADMITIDA: 'ACTIVADA', EN_ESPERA: 'ACTIVADA', NO_ADMITIDA: 'ACTIVADA', RECORDATORIO_PAGO: 'ACTIVADA', RESERVA_VENCIDA: 'ACTIVADA',
      MATRICULA_CONFIRMADA: 'ACTIVADA', MATRICULA_RECIBIDA: 'ACTIVADA', MATRICULA_DEVUELTA: 'ACTIVADA',
    });
    idPropuesta = r.body.items.find((p: { evento: string }) => p.evento === 'CITACION_PROPUESTA').id;
    idRecordatorio = r.body.items.find((p: { evento: string }) => p.evento === 'CITACION_RECORDATORIO').id;
    const ev = await request(app).get('/api/comunicaciones/eventos').set(auth());
    expect(ev.body.items.find((e: { clave: string }) => e.clave === 'CITA_CONFIRMADA').variables.map((x: { nombre: string }) => x.nombre)).toEqual(
      expect.arrayContaining(['alumna', 'fecha_entrevista', 'hora', 'sala', 'boton']),
    );
  });

  it('valida variables y elimina código peligroso al guardar', async () => {
    const mala = await request(app).patch(`/api/comunicaciones/plantillas/${idPropuesta}`).set(auth()).send({ asunto: 'Hola {{alumno}}' });
    expect(mala.body.error).toMatchObject({ code: 'VARIABLES_DESCONOCIDAS' });
    const r = await request(app)
      .patch(`/api/comunicaciones/plantillas/${idPropuesta}`)
      .set(auth())
      .send({ asunto: '{{alumna}}: elige tu entrevista', cuerpoHtml: '<p onclick="x()">Hola {{tutor}}</p><script>alert(1)</script>{{fechas_propuestas}}<p><a href="{{enlace}}">Elegir</a></p>' });
    expect(r.status).toBe(200);
    expect(r.body.cuerpoHtml).not.toContain('script');
    expect(r.body.cuerpoHtml).not.toContain('onclick');
    expect(r.body.cuerpoHtml).toContain('href="{{enlace}}"');
  });

  it('vista previa con datos de ejemplo', async () => {
    const r = await request(app).post('/api/comunicaciones/plantillas/previsualizar').set(auth()).send({ evento: 'CITA_CONFIRMADA', asunto: 'Cita {{fecha_entrevista}}', cuerpoHtml: '<p>{{alumna}} a las {{hora}}</p>' });
    expect(r.body.asunto).toBe('Cita Martes 3 de noviembre');
    expect(r.body.html).toContain('Lucía Márquez Peña a las 10:00');
  });

  it('el siguiente correo del flujo usa la plantilla editada', async () => {
    const s = (await request(app).get('/api/solicitudes?q=Carmen').set(auth())).body.items[0];
    const r = await request(app).post(`/api/solicitudes/${s.id}/citar`).set(auth()).send({ duracion: 45 });
    expect(r.status).toBe(201);
    await enviarCorreos();
    const m = ultimoPara('rsalas@example.com');
    expect(m.subject).toBe('Carmen Vega Salas: elige tu entrevista');
    expect(m.html).toMatch(/<a href="http:\/\/localhost:4200\/cita\/[A-Za-z0-9_-]+">Elegir<\/a>/);
  });

  it('en borrador, el recordatorio no se envía; un correo imprescindible sí (con la predeterminada)', async () => {
    await request(app).patch(`/api/comunicaciones/plantillas/${idRecordatorio}`).set(auth()).send({ estado: 'BORRADOR' });
    await db.update(propuestasCita).set({ createdAt: sumarDias(new Date(), -4), recordatorioEnviadoEn: null }).where(eq(propuestasCita.estado, 'PENDIENTE'));
    expect(await recordatoriosPropuesta()).toBe(0);

    const del = await request(app).delete(`/api/comunicaciones/plantillas/${idPropuesta}`).set(auth());
    expect(del.body.aviso).toMatch(/imprescindible/);
    const s = (await request(app).get('/api/solicitudes?q=Carmen').set(auth())).body.items[0];
    await request(app).post(`/api/solicitudes/${s.id}/citar`).set(auth()).send({ duracion: 45 });
    await enviarCorreos();
    expect(ultimoPara('rsalas@example.com').subject).toMatch(/^Elijan la fecha de la entrevista de admisión de Carmen/);
  });

  it('crear una plantilla activada pasa la anterior del evento a borrador', async () => {
    const r = await request(app).post('/api/comunicaciones/plantillas').set(auth()).send({ evento: 'SOLICITUD_RECIBIDA', nombre: 'Acuse v2', asunto: 'Gracias, {{tutor}}', cuerpoHtml: '<p>Recibido: {{codigo}}</p>', estado: 'ACTIVADA' });
    expect(r.body.estado).toBe('ACTIVADA');
    const lista = (await request(app).get('/api/comunicaciones/plantillas').set(auth())).body.items.filter((p: { evento: string }) => p.evento === 'SOLICITUD_RECIBIDA');
    expect(lista.map((p: { estado: string }) => p.estado).sort()).toEqual(['ACTIVADA', 'BORRADOR']);
  });

  it('al arrancar, las plantillas que nadie ha editado pasan a la predeterminada actual; las editadas no', async () => {
    // Texto antiguo de la semilla (sin actualizadoPorId) frente a una editada desde Comunicaciones.
    await db.update(plantillasCorreo).set({ asunto: 'Asunto antiguo {{alumna}}' }).where(eq(plantillasCorreo.evento, 'NO_ADMITIDA'));
    await sembrarBase(db);
    const porEvento = (evento: string) => db.select().from(plantillasCorreo).where(eq(plantillasCorreo.evento, evento));
    const [noAdmitida] = await porEvento('NO_ADMITIDA');
    expect(noAdmitida!.asunto).toBe(EVENTOS.find((e) => e.clave === 'NO_ADMITIDA')!.predeterminada.asunto);
    expect(noAdmitida!.estado).toBe('ACTIVADA');
    const [recordatorio] = await porEvento('CITACION_RECORDATORIO');
    expect(recordatorio!.estado).toBe('BORRADOR'); // la pasó a borrador secretaría
  });

  it('"Enviar prueba" y el histórico de envíos', async () => {
    const r = await request(app).post(`/api/comunicaciones/plantillas/${idRecordatorio}/prueba`).set(auth()).send({});
    expect(r.body.para).toBe('maria.reyes@albaydar.org');
    await enviarCorreos();
    expect(ultimoPara('maria.reyes@albaydar.org').subject).toMatch(/^\[Prueba\] Recordatorio/);
    const h = await request(app).get('/api/comunicaciones/envios?pageSize=5').set(auth());
    expect(h.body.total).toBeGreaterThan(10);
    expect(h.body.items[0]).toMatchObject({ evento: 'PRUEBA', estado: 'ENVIADO' });
    const res = await request(app).get('/api/comunicaciones/envios/resumen').set(auth());
    expect(res.body.porcentajeEntrega).toBe(100);
    const pend = await db.select().from(correosSalientes).where(eq(correosSalientes.estado, 'PENDIENTE'));
    expect(pend).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Contrato con el front: bandeja, kanban y avisos', () => {
  let ana = '';
  let elena = '';
  let tokenAna = '';
  const pdf = Buffer.from('%PDF-1.7\n%prueba\n');

  it('una ruta inexistente responde 404 (no 401, que cerraría la sesión)', async () => {
    expect((await request(app).post(`/api/public/citas/${'x'.repeat(40)}/reopen`)).status).toBe(404);
    expect((await request(app).get('/api/no-existe')).status).toBe(404);
    expect((await request(app).get('/api/solicitudes')).status).toBe(401);
  });

  it('el formulario público acepta "Asignada por la Junta (SNEC)"', async () => {
    const r = await request(app).post('/api/public/solicitudes').send({
      viaId: viaBach, alumnaNombre: 'Ana', alumnaApellidos: 'Ruiz Campos', centroProcedencia: 'IES Bécquer', tutorNombre: 'Pilar Campos Ortega',
      email: 'pcampos@example.com', telefono: '+34 655 210 334', consentimientoPrivacidad: true, asignadaSnec: true, website: '',
    });
    expect(r.status).toBe(201);
    const [item] = (await request(app).get('/api/solicitudes?q=Ana Ruiz').set(auth())).body.items;
    ana = item.id;
    expect(item).toMatchObject({ asignadaSnec: true, origen: 'Asignada por la Junta (SNEC)', propuesta: null, entrevista: null, notasSubidas: false });
    expect(item.revision.checks.find((c: { id: string }) => c.id === 'snec').resultado).toBe('aviso');
    expect(item.siguientes).toContainEqual({ estado: 'CITACION_ENVIADA', columna: 'entrevista', accion: 'CITAR_A_ENTREVISTA' });
  });

  it('bandeja: cada solicitud trae sus comprobaciones y la propuesta vigente', async () => {
    await request(app).post(`/api/solicitudes/${ana}/citar`).set(auth()).send({ duracion: 45 });
    const bandeja = await request(app).get('/api/solicitudes?vista=bandeja&pageSize=200').set(auth());
    expect(bandeja.body.items.every((i: { revision: unknown }) => i.revision !== null)).toBe(true);
    const item = bandeja.body.items.find((i: { id: string }) => i.id === ana);
    expect(item.propuesta).toMatchObject({ estado: 'PENDIENTE', duracion: 45 });
    // Sin fechas reservadas: la familia elige (B1, 25/11/2026).
    expect(item.propuesta.fechas).toEqual([]);
    expect(item.propuesta.reservadasHasta).toBeTruthy();
    await enviarCorreos();
    tokenAna = tokenDe(ultimoPara('pcampos@example.com').text, '/cita');
  });

  it('elegir devuelve la cita completa, como GET /citas/:token', async () => {
    const pagina = await request(app).get(`/api/public/citas/${tokenAna}`);
    const r = await elegirHora(tokenAna, iso(dia(7), '10:00'));
    expect(r.body).toMatchObject({ ref: pagina.body.ref, estado: 'elegida', cambio: false, puedeCambiar: true });
    expect(r.body.elegida.time).toBe('10:00 – 10:45');
  });

  it('kanban: "Entrevista sin notas", con fecha de la entrevista, total y coincidencias', async () => {
    const k = await request(app).get('/api/solicitudes/pipeline?notasPendientes=true').set(auth());
    const tarjetas = k.body.columnas.flatMap((c: { items: unknown[] }) => c.items);
    const tarjeta = tarjetas.find((i: { id: string }) => i.id === ana);
    expect(tarjeta).toMatchObject({ estado: 'ENTREVISTA_PROGRAMADA', notasSubidas: false, entrevista: { franja: '10:00 – 10:45', estadoEtiqueta: 'Confirmada' } });
    expect(tarjetas.every((i: { estado: string }) => i.estado === 'ENTREVISTA_PROGRAMADA')).toBe(true);
    expect(k.body.coinciden).toBe(tarjetas.length);
    expect(k.body.total).toBeGreaterThanOrEqual(k.body.coinciden);

    await request(app).post(`/api/public/citas/${tokenAna}/notas`).attach('archivo', pdf, 'boletin.pdf');
    const k2 = await request(app).get('/api/solicitudes/pipeline?notasPendientes=true').set(auth());
    expect(k2.body.columnas.flatMap((c: { items: { id: string }[] }) => c.items).map((i: { id: string }) => i.id)).not.toContain(ana);
  });

  it('kanban: "Familia ya vinculada" usa la misma regla que la revisión', async () => {
    const r = await request(app).post('/api/solicitudes').set(auth()).send({
      viaId: viaBach, alumnaNombre: 'Elena', alumnaApellidos: 'Ruiz Campos', tutorNombre: 'Pilar Campos Ortega', email: '',
      telefono: '+34 655 210 334', centroProcedencia: 'IES Bécquer', canal: 'HERMANA_EN_EL_CENTRO', consentimientoPrivacidad: true,
    });
    elena = r.body.id;
    const k = await request(app).get('/api/solicitudes/pipeline?familiaVinculada=true').set(auth());
    const ids = k.body.columnas.flatMap((c: { items: { id: string }[] }) => c.items).map((i: { id: string }) => i.id);
    expect(ids).toEqual(expect.arrayContaining([ana, elena]));
    const ficha = await request(app).get(`/api/solicitudes/${elena}`).set(auth());
    expect(ficha.body.revision.checks.find((c: { id: string }) => c.id === 'familia').resultado).toBe('aviso');

    // Dos altas telefónicas sin correo no son la misma familia.
    const sinCorreo = (nombre: string, tel: string) =>
      request(app).post('/api/solicitudes').set(auth()).send({
        viaId: viaBach, alumnaNombre: nombre, alumnaApellidos: 'Prueba Sin Correo', tutorNombre: 'Tutor', email: '', telefono: tel,
        centroProcedencia: 'IES Murillo', canal: 'TELEFONO', consentimientoPrivacidad: true,
      });
    const a = await sinCorreo('Irene', '+34 600 000 001');
    await sinCorreo('Rocío', '+34 600 000 002');
    const fa = await request(app).get(`/api/solicitudes/${a.body.id}`).set(auth());
    expect(fa.body.revision.checks.find((c: { id: string }) => c.id === 'familia').resultado).toBe('ok');
  });

  it('las transiciones de cada tarjeta dependen de los permisos del usuario', async () => {
    await db.update(solicitudes).set({ estado: 'ENTREVISTA_REALIZADA' }).where(eq(solicitudes.id, elena));
    const sec = await request(app).get(`/api/solicitudes/${elena}`).set(auth('secretaria'));
    expect(sec.body.siguientes).toEqual([]);
    const dir = await request(app).get(`/api/solicitudes/${elena}`).set(auth('direccion'));
    expect(dir.body.siguientes.map((s: { estado: string }) => s.estado)).toEqual(['ADMITIDA', 'EN_ESPERA', 'NO_ADMITIDA']);
  });

  it('aviso "la familia ya eligió": una vez por usuario', async () => {
    const r = await request(app).get('/api/solicitudes/respuestas-familia').set(auth('secretaria'));
    const aviso = r.body.items.find((i: { solicitud: { id: string } }) => i.solicitud.id === ana);
    expect(aviso).toMatchObject({ tipo: 'CITA_CONFIRMADA', solicitud: { alumna: 'Ana Ruiz Campos' }, cita: { franja: '10:00 – 10:45' } });

    const visto = await request(app)
      .post('/api/solicitudes/respuestas-familia/visto')
      .set(auth('secretaria'))
      .send({ eventoIds: [aviso.eventoId, '00000000-0000-4000-8000-000000000000'] });
    expect(visto.status).toBe(204);
    const despues = await request(app).get('/api/solicitudes/respuestas-familia').set(auth('secretaria'));
    expect(despues.body.items.map((i: { eventoId: string }) => i.eventoId)).not.toContain(aviso.eventoId);
    // Otra secretaria todavía no lo ha visto.
    const otra = await request(app).get('/api/solicitudes/respuestas-familia').set(auth('secretaria2'));
    expect(otra.body.items.map((i: { eventoId: string }) => i.eventoId)).toContain(aviso.eventoId);
  });

  it('entrevistas: cada ítem trae su nota', async () => {
    const cal = await request(app).get(`/api/entrevistas?desde=${dia(7)}&hasta=${dia(8)}`).set(auth());
    const e = cal.body.items.find((i: { solicitud: { id: string } }) => i.solicitud.id === ana);
    expect(e.notas).toBeNull();
    await request(app).patch(`/api/entrevistas/${e.id}`).set(auth()).send({ notas: 'Interesada en el bachillerato de Ciencias.' });
    const cal2 = await request(app).get(`/api/entrevistas?desde=${dia(7)}&hasta=${dia(8)}`).set(auth());
    expect(cal2.body.items.find((i: { id: string }) => i.id === e.id).notas).toBe('Interesada en el bachillerato de Ciencias.');
  });

  it('responsables: solo quien puede gestionar solicitudes', async () => {
    const r = await request(app).get('/api/usuarios/responsables').set(auth());
    const nombres = r.body.items.map((u: { nombre: string }) => u.nombre);
    expect(nombres).toEqual(expect.arrayContaining(['María Reyes', 'Juan Díaz', 'Equipo directivo', 'Promoción']));
    expect(nombres).not.toContain('Administración');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Fase 03: decisión de admisión, reserva de plaza y cobros', () => {
  const IBAN = 'ES91 2100 0418 4502 0005 1332';
  let sara = { id: '', email: '' };
  let lucas = { id: '', email: '' };
  let primerCobro = '';
  let telefono = 0;

  /** Solicitud con la entrevista ya hecha, lista para decidir (alta interna: no gasta el límite del formulario público). */
  async function evaluada(nombre: string) {
    const email = `${nombre.toLowerCase()}.f3@example.com`;
    const r = await request(app)
      .post('/api/solicitudes')
      .set(auth())
      .send({
        viaId: viaBach, alumnaNombre: nombre, alumnaApellidos: 'Fase Tres', tutorNombre: `Familia de ${nombre}`, email,
        telefono: `+34 611 300 ${String(++telefono).padStart(3, '0')}`, centroProcedencia: 'IES Bécquer', canal: 'PRESENCIAL', consentimientoPrivacidad: true,
      });
    await db.update(solicitudes).set({ estado: 'ENTREVISTA_REALIZADA' }).where(eq(solicitudes.id, r.body.id));
    return { id: r.body.id as string, email };
  }
  const decidir = (id: string, body: Record<string, unknown>, quien = 'direccion') => request(app).post(`/api/solicitudes/${id}/decision`).set(auth(quien)).send(body);
  const cobrar = (body: Record<string, unknown>, quien = 'administracion') => request(app).post('/api/cobros').set(auth(quien)).send(body);
  const ficha = async (id: string) => (await request(app).get(`/api/solicitudes/${id}`).set(auth('direccion'))).body;

  it('las decisiones no se hacen arrastrando la tarjeta: van por "Registrar decisión"', async () => {
    sara = await evaluada('Sara');
    const r = await request(app).patch(`/api/solicitudes/${sara.id}/estado`).set(auth('direccion')).send({ estado: 'ADMITIDA' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'ACCION_REQUERIDA', details: { accion: 'DECIDIR' } });
    expect((await decidir(sara.id, { decision: 'ADMITIDA' }, 'secretaria')).status).toBe(403);
  });

  it('admitir crea la reserva de 300 € a 15 días y envía el IBAN a la familia', async () => {
    const r = await decidir(sara.id, { decision: 'ADMITIDA', notificar: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ estado: 'ADMITIDA', notificada: true });
    expect(r.body.reserva).toMatchObject({ importe: 30000, pendiente: 30000, estado: 'PENDIENTE', diasRestantes: 15, fechaLimite: fechaLocal(sumarDias(new Date(), 15)) });
    await enviarCorreos();
    const m = ultimoPara(sara.email);
    expect(m.subject).toMatch(/^Plaza admitida para Sara Fase Tres · reserva antes del /);
    expect(m.html).toContain(IBAN);
    expect(m.html).toContain('300,00');
    expect(m.html).toContain('transferencia o en efectivo');
    const f = await ficha(sara.id);
    expect(f.reserva).toMatchObject({ estado: 'PENDIENTE', importe: 30000 });
    expect(f.siguientes).toContainEqual({ estado: 'PLAZA_RESERVADA', columna: 'reserva', accion: 'REGISTRAR_COBRO' });
  });

  it('cobro parcial: la reserva sigue pendiente y no se puede cobrar más de lo que falta', async () => {
    expect((await cobrar({ solicitudId: sara.id, importe: 10000, metodo: 'EFECTIVO' }, 'secretaria')).status).toBe(403);
    const r = await cobrar({ solicitudId: sara.id, importe: 10000, metodo: 'EFECTIVO' });
    expect(r.status).toBe(201);
    expect(r.body.cobro).toMatchObject({ importe: 10000, metodo: 'EFECTIVO', conceptoEtiqueta: 'Reserva de plaza', registradoPor: { nombre: 'Administración' } });
    expect(r.body.cobro.reciboNumero).toMatch(/^R-\d{4}-0001$/);
    expect(r.body.reserva).toMatchObject({ estado: 'PENDIENTE', pagado: 10000, pendiente: 20000 });
    primerCobro = r.body.cobro.id;
    expect((await ficha(sara.id)).estado).toBe('ADMITIDA');
    // Justificante a la familia: el recibo y lo que falta.
    expect(r.body.notificado).toBe(true);
    await enviarCorreos();
    const justificante = ultimoPara(sara.email);
    expect(justificante.subject).toBe(`Pago recibido · Sara Fase Tres · recibo ${r.body.cobro.reciboNumero}`);
    expect(justificante.html).toMatch(/Quedan 200,00.€ por pagar antes del/);
    const demasiado = await cobrar({ solicitudId: sara.id, importe: 25000, metodo: 'TRANSFERENCIA' });
    expect(demasiado.body.error).toMatchObject({ code: 'IMPORTE_SUPERIOR_AL_PENDIENTE', details: { pendiente: 20000 } });
  });

  it('al completar el pago la plaza queda reservada', async () => {
    const r = await cobrar({ solicitudId: sara.id, importe: 20000, metodo: 'TRANSFERENCIA', observaciones: 'Transferencia del 20/10' });
    expect(r.body.reserva).toMatchObject({ estado: 'PAGADA', pendiente: 0 });
    expect(r.body.cobro.reciboNumero).toMatch(/^R-\d{4}-0002$/);
    await enviarCorreos();
    expect(ultimoPara(sara.email).html).toContain('Con este pago, la plaza de Sara Fase Tres queda reservada.');
    expect((await ficha(sara.id)).estado).toBe('PLAZA_RESERVADA');
    const pagos = await request(app).get(`/api/cobros?solicitudId=${sara.id}`).set(auth('administracion'));
    expect(pagos.body).toMatchObject({ total: 2, suma: 30000 });
  });

  it('anular un cobro reabre la reserva y la plaza vuelve a "Admitida"', async () => {
    const segundo = (await request(app).get(`/api/cobros?solicitudId=${sara.id}`).set(auth('administracion'))).body.items.find((c: { id: string }) => c.id !== primerCobro);
    expect((await request(app).post(`/api/cobros/${segundo.id}/anular`).set(auth('administracion')).send({})).status).toBe(400); // sin motivo
    const r = await request(app).post(`/api/cobros/${segundo.id}/anular`).set(auth('administracion')).send({ motivo: 'Transferencia devuelta por el banco' });
    expect(r.body.cobro.anulado).toMatchObject({ motivo: 'Transferencia devuelta por el banco', por: 'Administración' });
    expect(r.body.reserva).toMatchObject({ estado: 'PENDIENTE', pagado: 10000 });
    expect((await ficha(sara.id)).estado).toBe('ADMITIDA');
    expect((await request(app).post(`/api/cobros/${segundo.id}/anular`).set(auth('administracion')).send({ motivo: 'otra vez' })).body.error.code).toBe('COBRO_YA_ANULADO');
    expect((await request(app).get(`/api/cobros?solicitudId=${sara.id}`).set(auth('administracion'))).body.suma).toBe(10000);
  });

  it('cambiar la decisión de una admitida con cobros exige anularlos antes', async () => {
    const r = await decidir(sara.id, { decision: 'EN_ESPERA' });
    expect(r.body.error.code).toBe('RESERVA_CON_COBROS');
  });

  it('recordatorio de pago a 3 días del plazo, una sola vez', async () => {
    lucas = await evaluada('Lucas');
    await decidir(lucas.id, { decision: 'ADMITIDA', notificar: false });
    await db.update(reservas).set({ fechaLimite: fechaLocal(sumarDias(new Date(), 2)) }).where(eq(reservas.solicitudId, lucas.id));
    const mediodia = horaLocalAUtc(fechaLocal(new Date()), '12:00');
    expect(await recordatoriosPago(mediodia)).toBeGreaterThanOrEqual(1);
    expect(await recordatoriosPago(mediodia)).toBe(0);
    await enviarCorreos();
    const m = ultimoPara(lucas.email);
    expect(m.subject).toBe('Recordatorio: la reserva de plaza de Lucas Fase Tres');
    expect(m.html).toContain(IBAN);
    expect((await request(app).get('/api/reservas?porVencer=true').set(auth('administracion'))).body.items.map((x: { solicitud: { id: string } }) => x.solicitud.id)).toContain(lucas.id);
  });

  it('pasado el plazo: reserva vencida, aviso a secretaría y administración, y aún se puede pagar', async () => {
    await db.update(reservas).set({ fechaLimite: fechaLocal(sumarDias(new Date(), -1)) }).where(eq(reservas.solicitudId, lucas.id));
    expect(await vencerReservas()).toBe(1);
    await enviarCorreos();
    expect(ultimoPara('secretaria@albaydar.org').subject).toBe(`Reserva vencida sin pagar · Lucas Fase Tres · ${(await ficha(lucas.id)).codigo}`);
    expect(ultimoPara('administracion@albaydar.org').subject).toMatch(/^Reserva vencida sin pagar · Lucas/);
    const k = await request(app).get('/api/solicitudes/pipeline?reservaPorVencer=true').set(auth('direccion'));
    const tarjeta = k.body.columnas.flatMap((c: { items: { id: string }[] }) => c.items).find((i: { id: string }) => i.id === lucas.id);
    expect(tarjeta.reserva).toMatchObject({ estado: 'VENCIDA', diasRestantes: -1 });
    // La plaza no se libera sola: si la familia paga tarde, se registra igual.
    // Sin notificar: no sale el justificante.
    const r = await cobrar({ solicitudId: lucas.id, importe: 30000, metodo: 'TRANSFERENCIA', notificar: false });
    expect(r.body.reserva.estado).toBe('PAGADA');
    expect(r.body.notificado).toBe(false);
    await enviarCorreos();
    expect(ultimoPara(lucas.email).subject).not.toMatch(/^Pago recibido/);
    expect((await ficha(lucas.id)).estado).toBe('PLAZA_RESERVADA');
  });

  it('lista de espera: posición por vía y correo con la posición', async () => {
    const primera = await evaluada('Irene');
    const segunda = await evaluada('Berta');
    expect((await decidir(primera.id, { decision: 'EN_ESPERA' })).body.posicionEspera).toBe(1);
    const r = await decidir(segunda.id, { decision: 'EN_ESPERA', motivo: 'El grupo está completo.' });
    expect(r.body).toMatchObject({ estado: 'EN_ESPERA', posicionEspera: 2, notificada: true });
    await enviarCorreos();
    const m = ultimoPara(segunda.email);
    expect(m.html).toContain('posición <strong>2</strong>');
    expect(m.html).toContain('El grupo está completo.');
    // Se libera una plaza: la primera pasa a admitida y la segunda sube al puesto 1.
    const admitida = await decidir(primera.id, { decision: 'ADMITIDA', notificar: false });
    expect(admitida.body.reserva.estado).toBe('PENDIENTE');
    expect((await ficha(segunda.id)).posicionEspera).toBe(1);
    // Descartar una admitida sin cobros anula su reserva.
    await request(app).patch(`/api/solicitudes/${primera.id}/estado`).set(auth('direccion')).send({ estado: 'DESCARTADA' });
    const anuladas = await request(app).get('/api/reservas?estado=ANULADA').set(auth('administracion'));
    expect(anuladas.body.items.map((x: { solicitud: { id: string } }) => x.solicitud.id)).toContain(primera.id);
  });

  it('no admitida: correo con el motivo', async () => {
    const carlos = await evaluada('Carla');
    const r = await decidir(carlos.id, { decision: 'NO_ADMITIDA', motivo: 'No quedan plazas en la vía solicitada.' });
    expect(r.body).toMatchObject({ estado: 'NO_ADMITIDA', reserva: null, notificada: true });
    await enviarCorreos();
    const m = ultimoPara(carlos.email);
    expect(m.subject).toBe(`Resolución de la solicitud de Carla Fase Tres · ${(await ficha(carlos.id)).codigo}`);
    expect(m.html).toContain('No quedan plazas en la vía solicitada.');
  });

  it('configuración de la reserva: IBAN validado e importe por vía', async () => {
    const cfg = await request(app).get('/api/reservas/configuracion').set(auth('administracion'));
    expect(cfg.body).toMatchObject({ importe: 30000, iban: 'ES9121000418450200051332', plazoDias: 15, metodos: ['TRANSFERENCIA', 'EFECTIVO'] });
    expect((await request(app).put('/api/reservas/configuracion').set(auth('administracion')).send(cfg.body)).status).toBe(403);
    const mal = await request(app).put('/api/reservas/configuracion').set(auth('direccion')).send({ ...cfg.body, iban: 'ES92 2100 0418 4502 0005 1332' });
    expect(mal.body.error.details[0]).toMatchObject({ campo: 'iban' });
    const ok = await request(app).put('/api/reservas/configuracion').set(auth('direccion')).send({ ...cfg.body, importesPorVia: { BACHILLERATO: 25000 } });
    expect(ok.status).toBe(200);
    const dani = await evaluada('Daniela');
    expect((await decidir(dani.id, { decision: 'ADMITIDA', notificar: false })).body.reserva.importe).toBe(25000);
  });

  // ── Lo que pidió el front al conectar la fase 03 ──
  let nora = { id: '', email: '' };
  let reservaNora = '';

  it('vista previa de la decisión con los datos reales de la familia, sin cambiar nada', async () => {
    nora = await evaluada('Nora');
    const previa = (body: Record<string, unknown>, quien = 'direccion') => request(app).post(`/api/solicitudes/${nora.id}/decision/previsualizar`).set(auth(quien)).send(body);
    const r = await previa({ decision: 'ADMITIDA' });
    expect(r.body).toMatchObject({ para: nora.email, seEnviaria: true });
    expect(r.body.asunto).toMatch(/^Plaza admitida para Nora Fase Tres · reserva antes del /);
    expect(r.body.html).toContain(IBAN);
    expect(r.body.html).toContain('250,00'); // importe de su vía (excepción configurada arriba)
    const espera = await previa({ decision: 'EN_ESPERA', motivo: 'Grupo completo.' }, 'secretaria'); // Secretaría ve Evaluación
    expect(espera.body.html).toContain('posición <strong>2</strong>'); // Berta ya está la 1.ª
    // Comercial ve Evaluación (ajuste A2) pero no decide.
    expect((await previa({ decision: 'ADMITIDA' }, 'comercial')).status).toBe(200);
    expect((await request(app).post(`/api/solicitudes/${nora.id}/decision`).set(auth('comercial')).send({ decision: 'ADMITIDA', notificar: false })).status).toBe(403);
    expect((await previa({ decision: 'ADMITIDA' }, 'administracion')).status).toBe(403);
    // Nada ha cambiado.
    expect(await ficha(nora.id)).toMatchObject({ estado: 'ENTREVISTA_REALIZADA', reserva: null });
    const recibida = (await request(app).post('/api/solicitudes').set(auth()).send({
      viaId: viaBach, alumnaNombre: 'Sin', alumnaApellidos: 'Entrevista', tutorNombre: 'Tutor', email: 'sin.entrevista@example.com',
      telefono: '+34 611 399 999', centroProcedencia: 'IES Bécquer', canal: 'PRESENCIAL', consentimientoPrivacidad: true,
    })).body;
    expect((await request(app).post(`/api/solicitudes/${recibida.id}/decision/previsualizar`).set(auth('direccion')).send({ decision: 'ADMITIDA' })).body.error.code).toBe('TRANSICION_NO_PERMITIDA');
  });

  it('"Recordar": envía ya el recordatorio, no se repite en una hora y el automático ya no sale', async () => {
    reservaNora = (await decidir(nora.id, { decision: 'ADMITIDA', notificar: false })).body.reserva.id;
    const r = await request(app).post(`/api/reservas/${reservaNora}/recordar`).set(auth('secretaria'));
    expect(r.status).toBe(200);
    expect(r.body.recordatorioEnviadoEn).not.toBeNull();
    await enviarCorreos();
    expect(ultimoPara(nora.email).subject).toBe('Recordatorio: la reserva de plaza de Nora Fase Tres');
    expect((await request(app).post(`/api/reservas/${reservaNora}/recordar`).set(auth('administracion'))).body.error.code).toBe('RECORDATORIO_RECIENTE');
    await db.update(reservas).set({ fechaLimite: fechaLocal(sumarDias(new Date(), 2)) }).where(eq(reservas.id, reservaNora));
    expect(await recordatoriosPago(horaLocalAUtc(fechaLocal(new Date()), '12:00'))).toBe(0);
  });

  it('resumen de Cobros: cobrado, pendiente y pagos parciales', async () => {
    // Cobrado: Sara 100 € (el cobro de 200 € está anulado) + Lucas 300 €. Pendiente: Sara 200 €, Daniela 250 €, Nora 250 €.
    const r = await request(app).get('/api/cobros/resumen').set(auth('administracion'));
    expect(r.body).toMatchObject({ cobrado: 40000, pendiente: 70000, reservasPendientes: 3, parcial: { familias: 1, cobrado: 10000, pendiente: 20000 } });
    expect(r.body.cobradoTexto).toBe('400,00 €');
    expect((await request(app).get('/api/cobros/resumen').set(auth('secretaria'))).status).toBe(403);
  });

  it('recibo imprimible: escapa lo que escribe el usuario y marca los anulados', async () => {
    const pago = await cobrar({ solicitudId: nora.id, importe: 25000, metodo: 'EFECTIVO', observaciones: '<script>alert(1)</script>' });
    const r = await request(app).get(`/api/cobros/${pago.body.cobro.id}/recibo`).set(auth('administracion'));
    expect(r.headers['content-type']).toMatch(/^text\/html/);
    expect(r.text).toContain(pago.body.cobro.reciboNumero);
    expect(r.text).toContain('250,00');
    expect(r.text).toContain('exenta de IVA');
    expect(r.text).toContain('&lt;script&gt;');
    expect(r.text).not.toContain('<script>');
    const anulado = (await request(app).get(`/api/cobros?solicitudId=${sara.id}`).set(auth('administracion'))).body.items.find((c: { anulado: unknown }) => c.anulado);
    expect((await request(app).get(`/api/cobros/${anulado.id}/recibo`).set(auth('administracion'))).text).toContain('RECIBO ANULADO');
    expect((await request(app).get(`/api/cobros/${anulado.id}/recibo`).set(auth('secretaria'))).status).toBe(403);
  });

  it('la ficha y el listado traen la nota de la entrevista', async () => {
    const [item] = (await request(app).get('/api/solicitudes?q=Ana Ruiz').set(auth())).body.items;
    expect(item.entrevista.notas).toBe('Interesada en el bachillerato de Ciencias.');
    expect((await ficha(item.id)).entrevista.notas).toBe('Interesada en el bachillerato de Ciencias.');
  });

  it('migración 0004: las admitidas sin reserva reciben la suya (sin correo) y ya se les puede cobrar', async () => {
    const olga = await evaluada('Olga');
    await db.update(solicitudes).set({ estado: 'ADMITIDA' }).where(eq(solicitudes.id, olga.id)); // como con el PATCH antiguo
    expect((await ficha(olga.id)).siguientes.map((s: { estado: string }) => s.estado)).not.toContain('PLAZA_RESERVADA');
    await enviarCorreos(); // lo que dejaron en cola los tests anteriores (p. ej. justificantes de pago)
    const correosAntes = buzon.length;
    await db.execute(sql.raw(await readFile('./drizzle/0004_reservas_admitidas_antiguas.sql', 'utf8')));
    const f = await ficha(olga.id);
    expect(f.reserva).toMatchObject({ estado: 'PENDIENTE', importe: 25000, diasRestantes: 15 });
    expect(f.siguientes).toContainEqual({ estado: 'PLAZA_RESERVADA', columna: 'reserva', accion: 'REGISTRAR_COBRO' });
    expect(f.eventos.map((e: { tipo: string }) => e.tipo)).toContain('RESERVA_CREADA');
    await enviarCorreos();
    expect(buzon.length).toBe(correosAntes);
    // Es idempotente: volver a ejecutarla no crea otra.
    await db.execute(sql.raw(await readFile('./drizzle/0004_reservas_admitidas_antiguas.sql', 'utf8')));
    expect((await db.select().from(reservas).where(eq(reservas.solicitudId, olga.id))).length).toBe(1);
  });

  it('admitir con un plazo más corto: entre mañana y el plazo general; el correo dice los días reales', async () => {
    const pilar = await evaluada('Pilar');
    const hoy = fechaLocal(new Date());
    const en = (n: number) => fechaLocal(sumarDias(new Date(), n));
    for (const fecha of [hoy, en(16)]) {
      const r = await decidir(pilar.id, { decision: 'ADMITIDA', fechaLimite: fecha });
      expect(r.body.error.code).toBe('FECHA_LIMITE_FUERA_DE_PLAZO');
    }
    expect((await ficha(pilar.id)).estado).toBe('ENTREVISTA_REALIZADA'); // nada a medias

    const previa = await request(app).post(`/api/solicitudes/${pilar.id}/decision/previsualizar`).set(auth('direccion')).send({ decision: 'ADMITIDA', fechaLimite: en(5) });
    expect(previa.body.html).toContain('(5 días naturales)');

    const r = await decidir(pilar.id, { decision: 'ADMITIDA', fechaLimite: en(5) });
    expect(r.status).toBe(200);
    expect(r.body.reserva).toMatchObject({ fechaLimite: en(5), diasRestantes: 5 });
    await enviarCorreos();
    expect(ultimoPara(pilar.email).html).toContain('(5 días naturales)');
  });

  it('cambiar el plazo de una reserva: acortar, ampliar una vencida (vuelve a pendiente), límites y aviso', async () => {
    const rocio = await evaluada('Rocio');
    const reservaId = (await decidir(rocio.id, { decision: 'ADMITIDA', notificar: false })).body.reserva.id as string;
    const plazo = (body: Record<string, unknown>, quien = 'direccion') => request(app).patch(`/api/reservas/${reservaId}/plazo`).set(auth(quien)).send(body);
    const en = (n: number) => fechaLocal(sumarDias(new Date(), n));

    expect((await plazo({ fechaLimite: en(-1) })).body.error.code).toBe('FECHA_LIMITE_PASADA');
    expect((await plazo({ fechaLimite: en(91) })).body.error.code).toBe('FECHA_LIMITE_FUERA_DE_PLAZO');
    expect((await plazo({ fechaLimite: en(15) })).body.error.code).toBe('MISMA_FECHA_LIMITE');
    expect((await plazo({ fechaLimite: en(5) }, 'comercial')).status).toBe(403);

    // Acortar (pocas plazas), sin avisar.
    const corto = await plazo({ fechaLimite: en(7), motivo: 'Quedan pocas plazas', notificar: false });
    expect(corto.body).toMatchObject({ estado: 'PENDIENTE', fechaLimite: en(7), diasRestantes: 7, notificada: false });

    // Vence… y se amplía por fuerza mayor, avisando: vuelve a pendiente y la familia recibe la nueva fecha.
    await db.update(reservas).set({ fechaLimite: en(-2) }).where(eq(reservas.id, reservaId));
    await vencerReservas();
    expect((await ficha(rocio.id)).reserva.estado).toBe('VENCIDA');
    const largo = await plazo({ fechaLimite: en(2), motivo: 'Fuerza mayor: hospitalización' });
    expect(largo.body).toMatchObject({ estado: 'PENDIENTE', fechaLimite: en(2), notificada: true });
    await enviarCorreos();
    expect(ultimoPara(rocio.email).subject).toMatch(/^Recordatorio: la reserva de plaza de Rocio/);
    // A 2 días, el aviso hace de recordatorio: el automático no repite.
    expect(await recordatoriosPago()).toBe(0);

    const f = await ficha(rocio.id);
    const cambios = f.eventos.filter((e: { tipo: string }) => e.tipo === 'PLAZO_RESERVA_CAMBIADO');
    expect(cambios).toHaveLength(2);
    expect(cambios.map((e: { detalle: { motivo: string } }) => e.detalle.motivo).sort()).toEqual(['Fuerza mayor: hospitalización', 'Quedan pocas plazas']);
  });

  it('liberar la plaza de una reserva sin pagar (A5): con cobros no; descarta, avisa y dice cuántas esperan', async () => {
    const lidia = await evaluada('Lidia');
    const reservaId = (await decidir(lidia.id, { decision: 'ADMITIDA', notificar: false })).body.reserva.id as string;
    const espera = await evaluada('Esther');
    await decidir(espera.id, { decision: 'EN_ESPERA', notificar: false });
    const liberar = (body: Record<string, unknown>, quien = 'secretaria') => request(app).post(`/api/reservas/${reservaId}/liberar`).set(auth(quien)).send(body);

    expect((await liberar({ motivo: 'No ha pagado' }, 'administracion')).status).toBe(403);
    expect((await liberar({ motivo: '  ' })).body.error.code).toBe('DATOS_INVALIDOS');

    // Con un cobro parcial no se libera: primero se anula el cobro.
    const cobro = (await cobrar({ solicitudId: lidia.id, importe: 5000, metodo: 'EFECTIVO', notificar: false })).body.cobro.id as string;
    expect((await liberar({ motivo: 'No ha pagado' })).body.error.code).toBe('RESERVA_CON_COBROS');
    await request(app).post(`/api/cobros/${cobro}/anular`).set(auth('administracion')).send({ motivo: 'Cobro de prueba' });

    // Vencida: secretaría la libera y avisa a la familia.
    await db.update(reservas).set({ fechaLimite: fechaLocal(sumarDias(new Date(), -1)) }).where(eq(reservas.id, reservaId));
    await vencerReservas();
    const r = await liberar({ motivo: 'No ha pagado en plazo y no contesta' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ estado: 'DESCARTADA', notificada: true });
    expect(r.body.enEspera).toBeGreaterThanOrEqual(1);

    const f = await ficha(lidia.id);
    expect(f.estado).toBe('DESCARTADA');
    expect(f.reserva).toBeNull();
    const ev = f.eventos.find((e: { tipo: string }) => e.tipo === 'PLAZA_LIBERADA');
    expect(ev).toMatchObject({ deEstado: 'ADMITIDA', aEstado: 'DESCARTADA', detalle: { motivo: 'No ha pagado en plazo y no contesta' } });
    await enviarCorreos();
    const aviso = ultimoPara(lidia.email);
    expect(aviso.subject).toBe(`Reserva de plaza sin completar · Lidia Fase Tres · ${f.codigo}`);
    expect(aviso.html).not.toContain('no contesta'); // el motivo es interno

    // Ya no hay nada que liberar; la solicitud se puede reabrir.
    expect((await liberar({ motivo: 'otra vez' })).body.error.code).toBe('RESERVA_NO_PENDIENTE');
    const reabrir = await request(app).patch(`/api/solicitudes/${lidia.id}/estado`).set(auth()).send({ estado: 'EN_REVISION' });
    expect(reabrir.status).toBe(200);
  });

  it('comprobante del pago: se adjunta (PDF o imagen), se sustituye, se descarga y queda en el historial', async () => {
    const carla = await evaluada('Carla');
    await decidir(carla.id, { decision: 'ADMITIDA', notificar: false });
    // Lo que falte de la reserva (otro caso de este bloque puede haber cambiado el importe).
    const { pendiente } = (await ficha(carla.id)).reserva;
    const cobro = (await cobrar({ solicitudId: carla.id, importe: pendiente, metodo: 'TRANSFERENCIA', notificar: false })).body.cobro;
    expect(cobro.comprobante).toBeNull();
    const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const PDF = Buffer.from('%PDF-1.4\n%prueba\n');
    const adjuntar = (datos: Buffer, nombre: string, quien = 'administracion', id = cobro.id) =>
      request(app).post(`/api/cobros/${id}/comprobante`).set(auth(quien)).attach('archivo', datos, nombre);

    expect((await adjuntar(Buffer.from('no soy una imagen'), 'captura.png')).body.error.code).toBe('TIPO_NO_PERMITIDO');
    expect((await adjuntar(PNG, 'captura.png', 'secretaria')).status).toBe(403);
    const primero = await adjuntar(PNG, 'captura.png');
    expect(primero.status).toBe(201);
    expect(primero.body.comprobante).toMatchObject({ nombre: 'captura.png', mime: 'image/png' });
    const segundo = await adjuntar(PDF, 'transferencia.pdf');
    expect(segundo.body.comprobante).toMatchObject({ nombre: 'transferencia.pdf', mime: 'application/pdf' });

    const d = await request(app).get(`/api/cobros/${cobro.id}/comprobante`).set(auth('direccion')).buffer(true).parse((res, cb) => {
      const trozos: Buffer[] = [];
      res.on('data', (c: Buffer) => trozos.push(c));
      res.on('end', () => cb(null, Buffer.concat(trozos)));
    });
    expect(d.headers['content-type']).toMatch(/^application\/pdf/);
    expect(Buffer.compare(d.body as Buffer, PDF)).toBe(0);
    const lista = (await request(app).get(`/api/cobros?solicitudId=${carla.id}`).set(auth('administracion'))).body.items;
    expect(lista[0].comprobante.nombre).toBe('transferencia.pdf');
    const csv = (await request(app).get(`/api/cobros/exportar?solicitudId=${carla.id}`).set(auth('administracion'))).text.replace(/^﻿/, '').trimEnd().split('\r\n');
    expect(csv[1]!.split(';')[csv[0]!.split(';').indexOf('Comprobante')]).toBe('transferencia.pdf');
    expect((await ficha(carla.id)).eventos.filter((e: { tipo: string }) => e.tipo === 'COMPROBANTE_ADJUNTO')).toHaveLength(2);

    // En un cobro anulado ya no se adjunta.
    expect((await request(app).post(`/api/cobros/${cobro.id}/anular`).set(auth('administracion')).send({ motivo: 'Prueba' })).status).toBe(200);
    expect((await adjuntar(PNG, 'otra.png')).body.error.code).toBe('COBRO_ANULADO');
  });
});

describe('Entrevistadoras y varios responsables (16/11/2026)', () => {
  it('la lista de entrevistadoras se gestiona en Configuración y una solicitud tiene varios responsables', async () => {
    const nueva = (nombre: string, quien = 'direccion') => request(app).post('/api/catalogo/entrevistadores').set(auth(quien)).send({ nombre, email: '' });
    expect((await nueva('Sin Permiso', 'secretaria')).status).toBe(403);
    const veronica = (await nueva('Verónica Prueba')).body;
    const rosa = (await nueva('Rosa Prueba')).body;
    expect(veronica).toMatchObject({ nombre: 'Verónica Prueba', email: null, activo: true });
    expect(rosa.orden).toBeGreaterThan(veronica.orden);

    const posibles = (await request(app).get('/api/usuarios/responsables').set(auth())).body.items as { id: string; tipo: string }[];
    expect(posibles.filter((p) => p.tipo === 'entrevistador').map((p) => p.id)).toEqual(expect.arrayContaining([veronica.id, rosa.id]));
    const personal = posibles.find((p) => p.tipo === 'usuario')!;

    const alta = await request(app).post('/api/solicitudes').set(auth()).send({
      viaId: viaBach, alumnaNombre: 'Varios', alumnaApellidos: 'Responsables Prueba', tutorNombre: 'Tutora Varios', centroProcedencia: 'IES Uno',
      email: 'varios.responsables@example.com', telefono: '+34 600 800 900', canal: 'TELEFONO', consentimientoPrivacidad: true,
    });
    // De partida, quien da el alta.
    expect((await request(app).get(`/api/solicitudes/${alta.body.id}`).set(auth())).body.responsables).toHaveLength(1);

    const patch = (responsables: unknown) => request(app).patch(`/api/solicitudes/${alta.body.id}`).set(auth()).send({ responsables });
    expect((await patch([{ tipo: 'usuario', id: personal.id }, { tipo: 'entrevistador', id: veronica.id }, { tipo: 'entrevistador', id: rosa.id }])).status).toBe(200);
    const ficha = (await request(app).get(`/api/solicitudes/${alta.body.id}`).set(auth())).body;
    expect(ficha.responsables.map((r: { tipo: string; nombre: string }) => `${r.tipo}:${r.nombre}`)).toEqual([
      `usuario:${(await db.select({ nombre: usuarios.nombre }).from(usuarios).where(eq(usuarios.id, personal.id)))[0]!.nombre}`,
      'entrevistador:Verónica Prueba',
      'entrevistador:Rosa Prueba',
    ]);
    expect(ficha.eventos.find((e: { tipo: string }) => e.tipo === 'GESTION_ACTUALIZADA').detalle.responsablesNuevos).toContain('Rosa Prueba');

    // El filtro por responsable vale para personal y entrevistadoras.
    const porRosa = (await request(app).get(`/api/solicitudes?responsableId=${rosa.id}`).set(auth())).body.items.map((s: { id: string }) => s.id);
    expect(porRosa).toEqual([alta.body.id]);
    const csv = (await request(app).get('/api/solicitudes/exportar?q=Responsables%20Prueba').set(auth())).text.replace(/^﻿/, '').trimEnd().split('\r\n');
    expect(csv[1]!.split(';')[csv[0]!.split(';').indexOf('Responsable')]).toMatch(/Verónica Prueba, Rosa Prueba$/);

    // Desactivada: deja de ofrecerse y no se puede asignar; quien ya la tenía la conserva.
    expect((await request(app).patch(`/api/catalogo/entrevistadores/${rosa.id}`).set(auth('direccion')).send({ activo: false })).body.activo).toBe(false);
    expect((await request(app).get('/api/usuarios/responsables').set(auth())).body.items.map((p: { id: string }) => p.id)).not.toContain(rosa.id);
    expect((await patch([{ tipo: 'entrevistador', id: rosa.id }])).body.error.code).toBe('RESPONSABLE_NO_VALIDO');
    expect((await request(app).get(`/api/solicitudes/${alta.body.id}`).set(auth())).body.responsables).toHaveLength(3);
  });
});

describe('Curso escolar siguiente (17/11/2026)', () => {
  it('abrir el curso siguiente copia vías y plazas fuera del formulario; activarlo retira el anterior', async () => {
    const activasAntes = (await db.select({ id: vias.id }).from(vias).where(eq(vias.activa, true))).map((x) => x.id);
    // Una vía de ciclos de un curso propio, con plazas por ciclo.
    const base = (await request(app).post('/api/catalogo/vias').set(auth('direccion')).send({
      familia: 'CICLOS_PRIVADOS_GS', curso: 2, nombre: 'GS privado 2º', cursoEscolar: '2040-2041', plazas: 0, activa: false,
    })).body;
    const [marketing] = await db.select().from(ciclos).where(eq(ciclos.nombre, 'Marketing y Publicidad'));
    await request(app).patch(`/api/catalogo/vias/${base.id}/ciclos/${marketing!.id}`).set(auth('direccion')).send({ plazas: 25 });

    const abrir = (quien = 'direccion') => request(app).post('/api/catalogo/cursos-escolares/siguiente').set(auth(quien)).send({ desde: '2040-2041' });
    expect((await abrir('secretaria')).status).toBe(403);
    const r = await abrir();
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ desde: '2040-2041', cursoEscolar: '2041-2042', vias: 1 });
    expect((await abrir()).body.error.code).toBe('CURSO_YA_ABIERTO');

    const nueva = ((await request(app).get('/api/catalogo/vias').set(auth())).body.items as { cursoEscolar: string; activa: boolean; plazas: number; ciclos: { nombre: string; plazas: number }[]; id: string }[])
      .find((x) => x.cursoEscolar === '2041-2042')!;
    expect(nueva).toMatchObject({ activa: false, plazas: 25 });
    expect(nueva.ciclos.find((c) => c.nombre === 'Marketing y Publicidad')!.plazas).toBe(25);

    // Al ponerla en el formulario, las de los demás cursos salen de él: un solo curso a la vez.
    const activar = await request(app).patch(`/api/catalogo/vias/${nueva.id}`).set(auth('direccion')).send({ activa: true });
    expect(activar.body.otrosCursosRetirados).toBe(activasAntes.length);
    const publico = (await request(app).get('/api/public/vias')).body;
    expect(publico.cursoEscolar).toBe('2041-2042');

    // Se deja el formulario como estaba para el resto de pruebas.
    await db.update(vias).set({ activa: false }).where(eq(vias.id, nueva.id));
    for (const id of activasAntes) await db.update(vias).set({ activa: true }).where(eq(vias.id, id));
  });
});

describe('Cola de correos', () => {
  it('envía en el orden en que se encolaron, también dentro de una misma transacción', async () => {
    await enviarCorreos();
    const para = 'orden.cola@example.com';
    const asuntos = Array.from({ length: 15 }, (_, i) => `Correo ${String(i + 1).padStart(2, '0')}`);
    await db.transaction(async (tx) => {
      for (const asunto of asuntos) {
        await encolarCorreo(tx, { plantilla: 'PRUEBA', para, correo: { asunto, html: `<p>${asunto}</p>`, texto: asunto } });
      }
    });
    await enviarCorreos();
    expect(buzon.filter((m) => m.to === para).map((m) => m.subject)).toEqual(asuntos);
  });

  it('respeta la hora programada aunque se encolaran en otro orden', async () => {
    await enviarCorreos();
    const para = 'orden.programado@example.com';
    const base = Date.now() - 60_000;
    // Se encolan del último al primero: el orden físico de las filas es el inverso al de envío.
    for (let i = 15; i >= 1; i--) {
      const asunto = `Programado ${String(i).padStart(2, '0')}`;
      await db.transaction((tx) =>
        encolarCorreo(tx, { plantilla: 'PRUEBA', para, correo: { asunto, html: `<p>${asunto}</p>`, texto: asunto }, programadoPara: new Date(base + i * 1000) }),
      );
    }
    await enviarCorreos();
    expect(buzon.filter((m) => m.to === para).map((m) => m.subject)).toEqual(
      Array.from({ length: 15 }, (_, i) => `Programado ${String(i + 1).padStart(2, '0')}`),
    );
  });
});

describe('Código de la solicitud por tipo (reunión del 21/10/2026)', () => {
  const alta = async (viaId: string, nombre: string) => {
    // Las vías de ciclos piden ciclo (A6): el primero de su familia.
    const [via] = await db.select().from(vias).where(eq(vias.id, viaId));
    const [ciclo] = await db.select().from(ciclos).where(eq(ciclos.familia, via!.familia)).limit(1);
    return request(app).post('/api/solicitudes').set(auth()).send({
      viaId, cicloId: ciclo?.id, alumnaNombre: nombre, alumnaApellidos: 'Código Prueba', tutorNombre: 'Tutora Prueba',
      email: `${nombre.toLowerCase()}@example.com`, telefono: '+34 600 000 000', canal: 'TELEFONO', consentimientoPrivacidad: true,
    });
  };

  it('series B, CC y CP con el año de inicio de los estudios, cada una con su contador (A1)', async () => {
    const [gm] = await db.insert(vias).values({ familia: 'CICLOS_CONCERTADOS_GM', curso: 1, nombre: 'GM concertado 1º', cursoEscolar: '2027-2028', plazas: 20 }).returning();
    const [gsp] = await db.insert(vias).values({ familia: 'CICLOS_PRIVADOS_GS', curso: 1, nombre: 'GS privado 1º', cursoEscolar: '2027-2028', plazas: 20 }).returning();

    // El año es el de inicio de los estudios (curso 2027-2028), no el de la solicitud.
    const ciclo = await alta(gm!.id, 'Ciclo');
    expect(ciclo.status).toBe(201);
    expect(ciclo.body.codigo).toBe('CC2027-0001');
    expect((await alta(gm!.id, 'Ciclodos')).body.codigo).toBe('CC2027-0002');
    expect((await alta(gsp!.id, 'Privada')).body.codigo).toBe('CP2027-0001');

    // Bachillerato sigue su propia serie, con el año de su vía; sin guion entre serie y año.
    const [vb] = await db.select({ cursoEscolar: vias.cursoEscolar }).from(vias).where(eq(vias.id, viaBach));
    const bach = (await alta(viaBach, 'Bachi')).body.codigo as string;
    expect(bach).toMatch(new RegExp(`^B${vb!.cursoEscolar.slice(0, 4)}-\\d{4}$`));
  });
});

describe('Ciclo de la solicitud (A6, entrega 1)', () => {
  const cicloDe = async (nombre: string) => (await db.select().from(ciclos).where(eq(ciclos.nombre, nombre)))[0]!;
  const datos = (viaId: string, nombre: string, extra: Record<string, unknown> = {}) => ({
    viaId, alumnaNombre: nombre, alumnaApellidos: 'Ciclo Prueba', tutorNombre: `Tutora de ${nombre}`, centroProcedencia: 'IES Ciclos',
    email: `${nombre.toLowerCase()}.ciclo@example.com`, telefono: '+34 600 600 600', consentimientoPrivacidad: true, ...extra,
  });

  it('el formulario público ofrece los ciclos de cada familia y Bachillerato no lleva', async () => {
    const r = await request(app).get('/api/public/vias');
    const familias = Object.fromEntries((r.body.familias as { familia: string; ciclos: { nombre: string }[] }[]).map((f) => [f.familia, f.ciclos.map((c) => c.nombre)]));
    expect(familias['BACHILLERATO']).toEqual([]);
    const todos = (await request(app).get('/api/catalogo/ciclos').set(auth())).body.items as { nombre: string; familia: string }[];
    expect(todos.map((c) => c.nombre).sort()).toEqual([
      'Actividades Comerciales', 'Administración y Finanzas', 'Asistencia a la Dirección', 'Comercio Internacional',
      'Educación Infantil', 'Gestión Administrativa', 'Integración Social', 'Marketing y Publicidad',
    ]);
    expect(todos.filter((c) => c.familia === 'CICLOS_PRIVADOS_GS').map((c) => c.nombre)).toEqual(['Integración Social', 'Marketing y Publicidad']);
  });

  it('obligatorio en las vías de ciclos y de su misma familia; se filtra, se exporta y se corrige desde la ficha', async () => {
    await db.insert(vias).values({ familia: 'CICLOS_PRIVADOS_GS', curso: 1, nombre: 'GS privado 1º', cursoEscolar: '2027-2028', plazas: 20 }).onConflictDoNothing();
    const [gsp] = await db.select().from(vias).where(and(eq(vias.familia, 'CICLOS_PRIVADOS_GS'), eq(vias.curso, 1), eq(vias.cursoEscolar, '2027-2028')));
    const marketing = await cicloDe('Marketing y Publicidad');
    const integracion = await cicloDe('Integración Social');
    const infantil = await cicloDe('Educación Infantil'); // GS concertado: otra familia

    const sin = await request(app).post('/api/solicitudes').set(auth()).send(datos(gsp!.id, 'Sinciclo'));
    expect(sin.body.error.code).toBe('CICLO_OBLIGATORIO');
    const otra = await request(app).post('/api/solicitudes').set(auth()).send(datos(gsp!.id, 'Otrafamilia', { cicloId: infantil.id }));
    expect(otra.body.error.code).toBe('CICLO_NO_VALIDO');
    const bach = await request(app).post('/api/solicitudes').set(auth()).send(datos(viaBach, 'Bachciclo', { cicloId: marketing.id }));
    expect(bach.body.error.code).toBe('CICLO_NO_VALIDO');

    const ok = await request(app).post('/api/solicitudes').set(auth()).send(datos(gsp!.id, 'Conciclo', { cicloId: marketing.id }));
    expect(ok.status).toBe(201);
    expect((await request(app).get(`/api/solicitudes/${ok.body.id}`).set(auth())).body.ciclo).toEqual({ id: marketing.id, nombre: 'Marketing y Publicidad' });

    const filtrada = (await request(app).get(`/api/solicitudes?ciclo=${marketing.id}`).set(auth())).body.items as { id: string; ciclo: { nombre: string } }[];
    expect(filtrada.map((s) => s.id)).toContain(ok.body.id);
    expect(filtrada.every((s) => s.ciclo.nombre === 'Marketing y Publicidad')).toBe(true);
    expect((await request(app).get(`/api/solicitudes?ciclo=${integracion.id}`).set(auth())).body.items.map((s: { id: string }) => s.id)).not.toContain(ok.body.id);

    const csv = (await request(app).get(`/api/solicitudes/exportar?q=Conciclo`).set(auth())).text.replace(/^﻿/, '').trimEnd().split('\r\n');
    const cab = csv[0]!.split(';');
    expect(csv[1]!.split(';')[cab.indexOf('Ciclo')]).toBe('Marketing y Publicidad');

    // Secretaría lo corrige (o lo pone en una solicitud antigua), siempre dentro de la familia,
    // sin tocar lo demás de la gestión (las observaciones internas se quedan).
    expect((await request(app).patch(`/api/solicitudes/${ok.body.id}`).set(auth()).send({ observacionesInternas: 'Llamó para preguntar por las prácticas.' })).status).toBe(200);
    const [otro] = await db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.activo, true)).limit(1);
    expect((await request(app).patch(`/api/solicitudes/${ok.body.id}`).set(auth()).send({ responsableId: otro!.id })).status).toBe(200);
    expect((await request(app).patch(`/api/solicitudes/${ok.body.id}`).set(auth()).send({ cicloId: infantil.id })).body.error.code).toBe('CICLO_NO_VALIDO');
    expect((await request(app).patch(`/api/solicitudes/${ok.body.id}`).set(auth()).send({ cicloId: null })).body.error.code).toBe('CICLO_OBLIGATORIO');
    expect((await request(app).patch(`/api/solicitudes/${ok.body.id}`).set(auth()).send({ cicloId: integracion.id })).status).toBe(200);
    const det = (await request(app).get(`/api/solicitudes/${ok.body.id}`).set(auth())).body;
    expect(det.ciclo.nombre).toBe('Integración Social');
    expect(det.observacionesInternas).toBe('Llamó para preguntar por las prácticas.');
    expect(det.eventos.find((e: { tipo: string }) => e.tipo === 'GESTION_ACTUALIZADA').detalle).toMatchObject({ campos: ['cicloId'], cicloAnterior: marketing.id, cicloNuevo: integracion.id });
  });
});

describe('Plazas por ciclo (A6, entrega 2)', () => {
  it('cada ciclo con sus plazas: la vía es la suma y la revisión, la lista de espera y «Liberar plaza» van por ciclo', async () => {
    const cicloDe = async (nombre: string) => (await db.select().from(ciclos).where(eq(ciclos.nombre, nombre)))[0]!;
    const marketing = await cicloDe('Marketing y Publicidad');
    const integracion = await cicloDe('Integración Social');

    // Una vía de ciclos nueva nace con una fila a 0 por ciclo: las plazas de la vía son su suma.
    const nueva = await request(app).post('/api/catalogo/vias').set(auth('direccion')).send({
      familia: 'CICLOS_PRIVADOS_GS', curso: 1, nombre: 'GS privado 1º (2030)', cursoEscolar: '2030-2031', plazas: 99,
    });
    expect(nueva.status).toBe(201);
    expect(nueva.body.plazas).toBe(0);
    const viaId = nueva.body.id as string;
    const plazas = (cicloId: string, n: number) => request(app).patch(`/api/catalogo/vias/${viaId}/ciclos/${cicloId}`).set(auth('direccion')).send({ plazas: n });
    expect((await request(app).patch(`/api/catalogo/vias/${viaId}`).set(auth('direccion')).send({ plazas: 5 })).body.error.code).toBe('PLAZAS_POR_CICLO');
    expect((await plazas(marketing.id, 1)).body).toMatchObject({ plazas: 1, via: { plazas: 1 } });
    expect((await plazas(integracion.id, 2)).body).toMatchObject({ plazas: 2, via: { plazas: 3 } });
    expect((await request(app).patch(`/api/catalogo/vias/${viaId}/ciclos/${marketing.id}`).set(auth()).send({ plazas: 9 })).status).toBe(403);

    let telefono = 0;
    const alta = async (nombre: string, cicloId: string) =>
      (await request(app).post('/api/solicitudes').set(auth()).send({
        viaId, cicloId, alumnaNombre: nombre, alumnaApellidos: 'Plazas Ciclo', tutorNombre: `Tutora de ${nombre}`, centroProcedencia: 'IES Plazas',
        email: `${nombre.toLowerCase()}.plazas@example.com`, telefono: `+34 622 700 ${String(++telefono).padStart(3, '0')}`, consentimientoPrivacidad: true,
      })).body.id as string;
    const decidir = async (id: string, decision: string) => {
      await db.update(solicitudes).set({ estado: 'ENTREVISTA_REALIZADA' }).where(eq(solicitudes.id, id));
      expect((await request(app).post(`/api/solicitudes/${id}/decision`).set(auth('direccion')).send({ decision, notificar: false })).status).toBe(200);
    };
    const ficha = async (id: string) => (await request(app).get(`/api/solicitudes/${id}`).set(auth())).body;
    const plazasDe = (f: { revision: { checks: { id: string; texto: string }[] } }) => f.revision.checks.find((c) => c.id === 'plazas')!.texto;

    const admitida = await alta('Plazauno', marketing.id);
    await decidir(admitida, 'ADMITIDA');
    const otraMarketing = await alta('Plazados', marketing.id);
    const deIntegracion = await alta('Plazatres', integracion.id);
    expect(plazasDe(await ficha(otraMarketing))).toBe('GS privado 1º (2030) · Marketing y Publicidad: sin plazas libres · la solicitud iría a lista de espera');
    expect(plazasDe(await ficha(deIntegracion))).toBe('GS privado 1º (2030) · Integración Social: 2 plazas libres');

    const item = ((await request(app).get('/api/catalogo/vias').set(auth())).body.items as { id: string }[]).find((x) => x.id === viaId);
    expect(item).toMatchObject({
      plazas: 3, ocupadas: 1, libres: 2, plazasPorCiclo: true,
      ciclos: [
        { nombre: 'Integración Social', plazas: 2, ocupadas: 0, libres: 2 },
        { nombre: 'Marketing y Publicidad', plazas: 1, ocupadas: 1, libres: 0 },
      ],
    });

    // Cada ciclo tiene su lista de espera.
    await decidir(otraMarketing, 'EN_ESPERA');
    await decidir(deIntegracion, 'EN_ESPERA');
    expect((await ficha(otraMarketing)).posicionEspera).toBe(1);
    expect((await ficha(deIntegracion)).posicionEspera).toBe(1);

    // Al liberar la plaza de Marketing, el aviso cuenta solo la lista de Marketing.
    const reservaId = (await ficha(admitida)).reserva.id as string;
    const liberada = await request(app).post(`/api/reservas/${reservaId}/liberar`).set(auth()).send({ motivo: 'Prueba de plazas por ciclo.', notificar: false });
    expect(liberada.body).toMatchObject({ estado: 'DESCARTADA', enEspera: 1, via: 'GS privado 1º (2030) · Marketing y Publicidad' });
  });
});

describe('Entrevista previa: «¿Ya tuvo entrevista? Sí» (paso 6 del diagrama)', () => {
  let telefono = 0;
  const alta = async (nombre: string, extra: Record<string, unknown> = {}) =>
    (
      await request(app)
        .post('/api/solicitudes')
        .set(auth())
        .send({
          viaId: viaBach, alumnaNombre: nombre, alumnaApellidos: 'Entrevista Previa', tutorNombre: `Familia de ${nombre}`,
          email: `${nombre.toLowerCase()}.previa@example.com`, telefono: `+34 611 400 ${String(++telefono).padStart(3, '0')}`,
          centroProcedencia: 'IES Previa', canal: 'PRESENCIAL', consentimientoPrivacidad: true, ...extra,
        })
    ).body.id as string;
  const previa = (id: string, body: Record<string, unknown>) =>
    request(app).post(`/api/solicitudes/${id}/entrevista-previa`).set(auth()).send(body);
  const ficha = async (id: string) => (await request(app).get(`/api/solicitudes/${id}`).set(auth('direccion'))).body;
  const ayer = fechaLocal(sumarDias(new Date(), -1));

  it('se registra sin cita y la solicitud pasa directa a decisión', async () => {
    const id = await alta('Previa');
    expect((await ficha(id)).siguientes).toContainEqual({ estado: 'ENTREVISTA_REALIZADA', columna: 'evaluada', accion: 'REGISTRAR_ENTREVISTA_PREVIA' });

    const r = await previa(id, { fecha: ayer, notas: 'Entrevistada en las jornadas de puertas abiertas.' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ estado: 'ENTREVISTA_REALIZADA', entrevista: { estado: 'REALIZADA', notas: 'Entrevistada en las jornadas de puertas abiertas.' } });

    const f = await ficha(id);
    expect(f.estado).toBe('ENTREVISTA_REALIZADA');
    expect(f.eventos.map((e: { tipo: string }) => e.tipo)).toContain('ENTREVISTA_PREVIA');
    expect(f.siguientes.map((s: { accion?: string }) => s.accion)).toContain('DECIDIR');

    // En el calendario consta como realizada, sin ocupar la agenda.
    const cal = (await request(app).get(`/api/entrevistas?desde=${ayer}&hasta=${ayer}`).set(auth())).body;
    expect(cal.items.find((e: { solicitud: { id: string } }) => e.solicitud.id === id)).toMatchObject({
      estado: 'REALIZADA',
      lugar: 'Entrevista previa (registrada sin cita)',
    });
  });

  it('anula el enlace para elegir fecha que se le había enviado', async () => {
    const id = await alta('Propuesta');
    expect((await request(app).post(`/api/solicitudes/${id}/citar`).set(auth()).send({ duracion: 45 })).status).toBe(201);
    expect((await previa(id, { fecha: ayer })).status).toBe(201);
    const [p] = await db.select().from(propuestasCita).where(eq(propuestasCita.solicitudId, id));
    expect(p!.estado).toBe('ANULADA');
  });

  it('nunca con fecha futura, ni incompleta, ni con la entrevista ya programada', async () => {
    const id = await alta('Futura');
    expect((await previa(id, { fecha: fechaLocal(sumarDias(new Date(), 2)) })).body.error.code).toBe('FECHA_FUTURA');

    const incompleta = await alta('Incompleta', { centroProcedencia: undefined });
    expect((await previa(incompleta, { fecha: ayer })).body.error.code).toBe('SOLICITUD_INCOMPLETA');

    await db.update(solicitudes).set({ estado: 'ENTREVISTA_PROGRAMADA' }).where(eq(solicitudes.id, id));
    expect((await previa(id, { fecha: ayer })).body.error.code).toBe('ESTADO_NO_PERMITE');
  });
});

describe('La familia cancela su cita desde el enlace (reunión del 21/10/2026)', () => {
  let telefono = 0;
  const email = (nombre: string) => `${nombre.toLowerCase()}.cancela@example.com`;
  /** Solicitud con la cita ya elegida por la familia: devuelve su id y el token del enlace. */
  async function conCita(nombre: string, dias: number) {
    const id = (
      await request(app)
        .post('/api/solicitudes')
        .set(auth())
        .send({
          viaId: viaBach, alumnaNombre: nombre, alumnaApellidos: 'Cancela Cita', tutorNombre: `Familia de ${nombre}`, email: email(nombre),
          telefono: `+34 611 500 ${String(++telefono).padStart(3, '0')}`, centroProcedencia: 'IES Cancela', canal: 'PRESENCIAL', consentimientoPrivacidad: true,
        })
    ).body.id as string;
    const cita = await request(app).post(`/api/solicitudes/${id}/citar`).set(auth()).send({ duracion: 45 });
    expect(cita.status).toBe(201);
    await enviarCorreos();
    const token = tokenDe(ultimoPara(email(nombre)).text, '/cita');
    expect((await elegirHora(token, iso(dia(dias), '09:00'))).status).toBe(200);
    return { id, token };
  }

  it('tras la entrevista, la página de la cita dice «realizada» o «no presentada» y ya no deja cancelar', async () => {
    for (const [nombre, estado, pagina, dias] of [['Ines', 'REALIZADA', 'realizada', 16], ['Olivia', 'NO_PRESENTADA', 'no_presentada', 17]] as const) {
      const { id, token } = await conCita(nombre, dias);
      const [e] = await db.select().from(entrevistas).where(eq(entrevistas.solicitudId, id));
      await db.update(entrevistas).set({ inicio: sumarDias(new Date(), -1), fin: sumarDias(new Date(), -0.9) }).where(eq(entrevistas.id, e!.id));
      const ficha = { valoracion: 'FAVORABLE', entrevistados: ['MADRE', 'ALUMNA'] };
      expect((await request(app).patch(`/api/entrevistas/${e!.id}`).set(auth()).send({ estado, ...(estado === 'REALIZADA' ? { ficha } : {}) })).status).toBe(200);
      const r = await request(app).get(`/api/public/citas/${token}`);
      expect(r.body).toMatchObject({ estado: pagina, puedeCancelar: false, puedeCambiar: false });
    }
  });

  it('ficha de la entrevista: realizada exige valoración y entrevistados; se combina y se devuelve con la entrevista', async () => {
    const { id } = await conCita('Paloma', 18);
    const [e] = await db.select().from(entrevistas).where(eq(entrevistas.solicitudId, id));
    await db.update(entrevistas).set({ inicio: sumarDias(new Date(), -1), fin: sumarDias(new Date(), -0.9) }).where(eq(entrevistas.id, e!.id));
    const patch = (body: object) => request(app).patch(`/api/entrevistas/${e!.id}`).set(auth()).send(body);

    // Sin ficha (o incompleta), no se da por realizada y la solicitud no cambia.
    const sin = await patch({ estado: 'REALIZADA', notas: 'Muy motivada.' });
    expect(sin.status).toBe(400);
    expect(sin.body.error).toMatchObject({ code: 'FICHA_INCOMPLETA', details: { faltan: ['valoracion', 'entrevistados'] } });
    expect((await request(app).get(`/api/solicitudes/${id}`).set(auth())).body.estado).toBe('ENTREVISTA_PROGRAMADA');

    // Antes de la entrevista se puede ir rellenando; lo que no llega se conserva.
    expect((await patch({ ficha: { otroCentro: true, otroCentroNombre: 'IES Murillo', notaMedia: 8.456, modalidad: 'CIENCIAS_TECNOLOGIA', optativa: 'BIOLOGIA' } })).status).toBe(200);
    const mala = await patch({ ficha: { optativa: 'LATIN' } });
    expect(mala.body.error).toMatchObject({ code: 'DATOS_INVALIDOS', message: 'Esa optativa no corresponde a la modalidad elegida.' });

    const ok = await patch({ estado: 'REALIZADA', ficha: { valoracion: 'CON_RESERVAS', entrevistados: ['ALUMNA', 'MADRE', 'MADRE'], realizadaPor: 'Rosa Jurado' } });
    expect(ok.status).toBe(200);
    expect(ok.body.ficha).toMatchObject({
      otroCentro: true, otroCentroNombre: 'IES Murillo', notaMedia: 8.46, modalidad: 'CIENCIAS_TECNOLOGIA', optativa: 'BIOLOGIA',
      valoracion: 'CON_RESERVAS', entrevistados: ['MADRE', 'ALUMNA'], realizadaPor: 'Rosa Jurado', motivoEleccion: null,
    });
    // Ya realizada, no se puede vaciar lo mínimo.
    expect((await patch({ ficha: { entrevistados: [] } })).body.error.code).toBe('FICHA_INCOMPLETA');

    const sol = (await request(app).get(`/api/solicitudes/${id}`).set(auth())).body;
    expect(sol.estado).toBe('ENTREVISTA_REALIZADA');
    expect(sol.entrevista.ficha).toMatchObject({ valoracion: 'CON_RESERVAS', notaMedia: 8.46 });
    const ayer = fechaLocal(sumarDias(new Date(), -1));
    const cal = (await request(app).get(`/api/entrevistas?desde=${ayer}&hasta=${ayer}`).set(auth())).body;
    expect(cal.items.find((i: { id: string }) => i.id === e!.id)).toMatchObject({ familiaVia: 'BACHILLERATO', cursoNumero: 1, ficha: { valoracion: 'CON_RESERVAS' } });
  });

  it('libera la hora, vuelve a revisión y avisa a secretaría', async () => {
    const { id, token } = await conCita('Irene', 11);
    expect((await request(app).get(`/api/public/citas/${token}`)).body).toMatchObject({ estado: 'elegida', puedeCancelar: true });
    await enviarCorreos();

    const r = await request(app).post(`/api/public/citas/${token}/cancelar`).send({ motivo: 'Coincide con un viaje familiar.' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ estado: 'cancelada', puedeCancelar: false, puedeCambiar: false });

    // La solicitud vuelve a la bandeja para proponer otras fechas y la hora queda libre.
    const ficha = (await request(app).get(`/api/solicitudes/${id}`).set(auth())).body;
    expect(ficha.estado).toBe('EN_REVISION');
    expect(ficha.eventos.map((e: { tipo: string }) => e.tipo)).toContain('CITA_CANCELADA_FAMILIA');
    const disp = (await request(app).get(`/api/agenda/disponibilidad?desde=${dia(11)}&hasta=${dia(11)}&duracion=45`).set(auth())).body;
    expect(disp.dias[0].huecos.find((h: { hora: string }) => h.hora === '09:00')).toMatchObject({ disponible: true });

    // Aviso en la bandeja, con la cita que era.
    const avisos = (await request(app).get('/api/solicitudes/respuestas-familia').set(auth())).body.items;
    expect(avisos.find((a: { solicitud: { id: string } }) => a.solicitud.id === id)).toMatchObject({
      tipo: 'CITA_CANCELADA_FAMILIA',
      solicitud: { estado: 'EN_REVISION' },
      cita: { franja: '09:00 – 09:45' },
    });

    // Correo a secretaría con el motivo, y a la familia con la anulación para su calendario.
    await enviarCorreos();
    const aviso = ultimoPara('secretaria@albaydar.org');
    expect(aviso.subject).toMatch(/^La familia de Irene Cancela Cita cancela la entrevista · /);
    expect(aviso.text).toContain('Coincide con un viaje familiar.');
    const familia = ultimoPara(email('Irene'));
    expect(familia.subject).toMatch(/^Entrevista anulada: /);
    expect(familia.attachments.some((a) => a.filename.endsWith('.ics'))).toBe(true);
    // Si la familia responde a cualquier correo, le llega a secretaría.
    expect(familia.replyTo).toBe('secretaria@albaydar.org');
  });

  it('después de cancelar no se puede volver a elegir ni a cancelar', async () => {
    const { token } = await conCita('Julia', 14); // lunes
    expect((await request(app).post(`/api/public/citas/${token}/cancelar`).send({})).status).toBe(200);
    const pagina = await request(app).get(`/api/public/citas/${token}`);
    expect(pagina.status).toBe(200);
    expect((await elegirHora(token, iso(dia(14), '11:00'))).body.error.code).toBe('CITA_CANCELADA');
    expect((await request(app).get(`/api/public/citas/${token}/huecos`)).body.error.code).toBe('CITA_CANCELADA');
    expect((await request(app).post(`/api/public/citas/${token}/otra-franja`).send({ franja: 'Por la tarde' })).body.error.code).toBe('CITA_CANCELADA');
    expect((await request(app).post(`/api/public/citas/${token}/cancelar`).send({})).body.error.code).toBe('CITA_CANCELADA');
  });

  it('sin fecha elegida no hay nada que cancelar', async () => {
    const id = (
      await request(app)
        .post('/api/solicitudes')
        .set(auth())
        .send({
          viaId: viaBach, alumnaNombre: 'Karen', alumnaApellidos: 'Cancela Cita', tutorNombre: 'Familia de Karen', email: email('Karen'),
          telefono: '+34 611 500 900', centroProcedencia: 'IES Cancela', canal: 'PRESENCIAL', consentimientoPrivacidad: true,
        })
    ).body.id as string;
    await request(app).post(`/api/solicitudes/${id}/citar`).set(auth()).send({ duracion: 45 });
    await enviarCorreos();
    const token = tokenDe(ultimoPara(email('Karen')).text, '/cita');
    expect((await request(app).get(`/api/public/citas/${token}`)).body.puedeCancelar).toBe(false);
    expect((await request(app).post(`/api/public/citas/${token}/cancelar`).send({})).body.error.code).toBe('SIN_CITA_CONFIRMADA');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Exportaciones CSV', () => {
  const csv = (r: { text: string }) => r.text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');

  it('solicitudes: mismos filtros que la lista, sin paginar, como descarga para Excel', async () => {
    const r = await request(app).get('/api/solicitudes/exportar?vista=todas&pageSize=1').set(auth());
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="solicitudes-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(r.text.startsWith('\uFEFF')).toBe(true);
    const lineas = csv(r);
    expect(lineas[0]!.split(';').slice(0, 4)).toEqual(['Código', 'Fecha de solicitud', 'Estado', 'Alumna']);
    const total = (await request(app).get('/api/solicitudes?vista=todas&pageSize=1').set(auth())).body.total;
    expect(lineas.length - 1).toBe(total); // pageSize no limita la exportación
    // La ficha de la entrevista viaja en la fila (Paloma, del bloque anterior).
    expect(lineas.find((l) => l.includes('Paloma'))).toMatch(/;Con reservas;.*;Madre, Alumna;Rosa Jurado;8,46;Ciencias y Tecnología;Biología;Sí · IES Murillo;/);

    const filtrada = csv(await request(app).get('/api/solicitudes/exportar?q=Paloma').set(auth()));
    expect(filtrada).toHaveLength(2);
  });

  it('entrevistas, reservas y cobros', async () => {
    const ent = csv(await request(app).get(`/api/entrevistas/exportar?desde=${dia(-30)}&hasta=${dia(30)}`).set(auth()));
    expect(ent[0]).toMatch(/^Fecha;Hora;Estado;Código;Alumna;/);
    expect(ent.some((l) => l.includes('Paloma') && l.includes('Con reservas'))).toBe(true);

    const res = csv(await request(app).get('/api/reservas/exportar').set(auth('administracion')));
    expect(res[0]).toMatch(/^Código;Alumna;Etapa;Tutor\/a;Correo;Teléfono;Estado;/);
    expect(res.length).toBeGreaterThan(1);

    const cob = await request(app).get('/api/cobros/exportar').set(auth('administracion'));
    const filas = csv(cob);
    expect(filas[0]).toMatch(/^Recibo;Fecha;Código;Alumna;Etapa;Concepto;Forma de pago;Importe \(€\);Importe anulado \(€\);Estado;/);
    expect(filas.slice(1).every((l) => /^R-\d{4}-\d{4};\d{2}\/\d{2}\/\d{4};/.test(l))).toBe(true);
  });

  it('con los permisos de su listado', async () => {
    // Comercial ve Cobros (ajuste A2), así que también lo exporta; no registra cobros.
    expect((await request(app).get('/api/cobros/exportar').set(auth('comercial'))).status).toBe(200);
    expect((await request(app).post('/api/cobros').set(auth('comercial')).send({})).status).toBe(403);
    expect((await request(app).get('/api/cobros/exportar').set(auth('secretaria'))).status).toBe(403);
  });
});


// ─────────────────────────────────────────────────────────────────────────────
describe('Alumnado: expedientes, familias e historial', () => {
  let tel = 0;
  const telefono = () => `+34 611 700 ${String(++tel).padStart(3, '0')}`;
  const alumnado = (query = '', quien = 'secretaria') => request(app).get(`/api/alumnado${query}`).set(auth(quien));
  const fichaAlumna = async (id: string) => (await request(app).get(`/api/alumnado/${id}`).set(auth())).body;

  /** Solicitud admitida con su reserva pendiente. */
  async function admitida(nombre: string, tutorTelefono = telefono()) {
    const email = `${nombre.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')}.alumnado@example.com`;
    const r = await request(app).post('/api/solicitudes').set(auth()).send({
      viaId: viaBach, alumnaNombre: nombre, alumnaApellidos: 'Expediente Prueba', tutorNombre: `Tutora de ${nombre}`, email: email.toUpperCase(),
      telefono: tutorTelefono, centroProcedencia: 'IES Bécquer', modalidadInteres: 'Ciencias', canal: 'PRESENCIAL', consentimientoPrivacidad: true,
    });
    await db.update(solicitudes).set({ estado: 'ENTREVISTA_REALIZADA' }).where(eq(solicitudes.id, r.body.id));
    expect((await request(app).post(`/api/solicitudes/${r.body.id}/decision`).set(auth('direccion')).send({ decision: 'ADMITIDA' })).status).toBe(200);
    return { id: r.body.id as string, codigo: r.body.codigo as string, email };
  }
  /** Paga lo que falte (otro bloque cambió el importe de la reserva de esta vía). */
  const pagar = async (solicitudId: string) => {
    const { pendiente } = (await request(app).get(`/api/solicitudes/${solicitudId}`).set(auth('direccion'))).body.reserva;
    return request(app).post('/api/cobros').set(auth('administracion')).send({ solicitudId, importe: pendiente, metodo: 'TRANSFERENCIA', notificar: false });
  };

  const valida = {
    nombre: 'Julia', apellidos: 'Herrera Cifuentes', documento: '49.218.735-t', fechaNacimiento: '2010-06-02',
    familia: 'BACHILLERATO', curso: 1, cursoEscolar: '2026-2027', estado: 'MATRICULADA',
    contactos: [
      { parentesco: 'Madre', nombre: 'Lucía Cifuentes Mora', telefono: '+34 699 100 200', email: ' LCifuentes@Example.com ' },
      { parentesco: 'Padre', nombre: 'Andrés Herrera Gil', telefono: '+34 699 100 201', email: '' },
    ],
  };
  let julia = '';

  it('pagar la reserva crea el expediente en «Reserva confirmada», con la tutora como contacto principal', async () => {
    const s = await admitida('Carmen');
    expect((await alumnado('?q=carmen expediente')).body.total).toBe(0); // admitida, aún sin pagar
    expect((await pagar(s.id)).body.reserva.estado).toBe('PAGADA');

    const l = await alumnado('?q=Carmen Expediente');
    expect(l.body.total).toBe(1);
    const a = l.body.items[0];
    expect(a.expediente).toMatch(/^EXP-\d{4}-\d{4}$/);
    expect(a).toMatchObject({
      nombreCompleto: 'Carmen Expediente Prueba', estado: 'RESERVA', estadoEtiqueta: 'Reserva confirmada', estadoTono: 'blue',
      origen: 'ADMISION', familia: 'BACHILLERATO', curso: 1, cursoEtiqueta: 'Bachillerato 1º', cursoEscolar: '2027-2028',
      estudios: 'Ciencias', documento: null, baja: null, solicitud: { id: s.id, codigo: s.codigo },
    });
    expect(a.contactos).toEqual([expect.objectContaining({ parentesco: 'Madre, padre o tutor', nombre: 'Tutora de Carmen', email: s.email, principal: true })]);

    // El historial junta la solicitud, los correos a la familia, el cobro y el alta.
    const f = await fichaAlumna(a.id);
    const tipos = f.historial.map((h: { tipo: string }) => h.tipo);
    expect(tipos).toEqual(expect.arrayContaining(['REGISTRO', 'CORREO', 'COBRO']));
    expect(f.historial.find((h: { tipo: string }) => h.tipo === 'COBRO').titulo).toMatch(/^Reserva de plaza · \d+,00.€$/);
    expect(f.historial.at(-1).titulo).toBe('Solicitud recibida');
    expect(f.historial.find((h: { titulo: string }) => h.titulo === 'Alta del expediente').descripcion).toBe(`Plaza reservada · solicitud ${s.codigo}`);
  });

  it('anular el cobro retira el expediente: se borra si nadie lo tocó; con una nota, pasa a baja y vuelve al pagar', async () => {
    const anularUltimo = async (solicitudId: string) => {
      const c = (await request(app).get(`/api/cobros?solicitudId=${solicitudId}&incluirAnulados=false`).set(auth('administracion'))).body.items[0];
      return request(app).post(`/api/cobros/${c.id}/anular`).set(auth('administracion')).send({ motivo: 'Transferencia devuelta' });
    };

    const sin = await admitida('Rocío');
    await pagar(sin.id);
    expect((await alumnado('?q=rocio expediente')).body.total).toBe(1); // sin tilde también la encuentra
    await anularUltimo(sin.id);
    expect((await alumnado('?q=rocio expediente')).body.total).toBe(0);

    const con = await admitida('Inés');
    await pagar(con.id);
    const id = (await alumnado('?q=Inés Expediente')).body.items[0].id;
    expect((await request(app).post(`/api/alumnado/${id}/notas`).set(auth()).send({ texto: 'La familia llamó para preguntar por el uniforme.' })).status).toBe(201);
    await anularUltimo(con.id);
    let f = await fichaAlumna(id);
    expect(f).toMatchObject({ estado: 'BAJA', baja: { motivo: 'Reserva anulada: se anuló el cobro que la confirmaba' } });

    await pagar(con.id);
    f = await fichaAlumna(id);
    expect(f).toMatchObject({ estado: 'RESERVA', baja: null });
    expect(f.historial[0].titulo).toBe('Expediente reactivado');
    expect((await alumnado('?q=Inés Expediente')).body.total).toBe(1); // el mismo expediente, no otro
  });

  it('alta manual: valida DNI/NIE, fecha y contactos; normaliza el documento y los correos', async () => {
    const alta = (body: Record<string, unknown>, quien = 'secretaria') => request(app).post('/api/alumnado').set(auth(quien)).send(body);
    const mal = await alta({ ...valida, documento: '49218735A' });
    expect(mal.status).toBe(400);
    expect(mal.body.error.code).toBe('DATOS_INVALIDOS');
    expect((await alta({ ...valida, fechaNacimiento: '2099-01-01' })).status).toBe(400);
    expect((await alta({ ...valida, cursoEscolar: '2026-2028' })).status).toBe(400);
    expect((await alta({ ...valida, contactos: valida.contactos.map((c) => ({ ...c, principal: true })) })).body.error.code).toBe('VARIOS_CONTACTOS_PRINCIPALES');
    expect((await alta(valida, 'administracion')).status).toBe(403); // Administración solo ve

    const r = await alta(valida);
    expect(r.status).toBe(201);
    julia = r.body.id;
    expect(r.body).toMatchObject({ documento: '49218735T', origen: 'MANUAL', estadoEtiqueta: 'Matriculada', fechaAlta: fechaLocal(new Date()) });
    expect(r.body.contactos.map((c: { email: string | null; principal: boolean }) => [c.email, c.principal])).toEqual([
      ['lcifuentes@example.com', true],
      [null, false],
    ]);
    expect(r.body.historial[0]).toMatchObject({ tipo: 'REGISTRO', titulo: 'Alta del expediente', descripcion: 'Alta manual · Matriculada', autor: 'María Reyes' });

    const dup = await alta({ ...valida, nombre: 'Otra', documento: '49218735T' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DOCUMENTO_DUPLICADO', details: { expediente: r.body.expediente } });
  });

  it('editar: datos, contactos y estado quedan en el historial sin copiar los datos personales', async () => {
    const editar = (body: Record<string, unknown>) => request(app).patch(`/api/alumnado/${julia}`).set(auth()).send(body);
    expect((await editar({ expediente: 'EXP-9999-0001' })).status).toBe(400); // el expediente no se edita
    const r = await editar({
      domicilio: 'C/ Feria 12, 41003 Sevilla', estado: 'EN_PROCESO', resultadoCurso: 'PROMOCIONA',
      contactos: [{ parentesco: 'Padre', nombre: 'Andrés Herrera Gil', telefono: '+34 699 100 201' }],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ domicilio: 'C/ Feria 12, 41003 Sevilla', estado: 'EN_PROCESO', resultadoCurso: 'PROMOCIONA', resultadoCursoEtiqueta: 'Promociona' });
    // En 1º no se titula (A7).
    expect((await editar({ resultadoCurso: 'TITULA' })).body.error.code).toBe('RESULTADO_NO_VALIDO');
    expect(r.body.contactos).toEqual([expect.objectContaining({ nombre: 'Andrés Herrera Gil', principal: true })]);
    const titulos = r.body.historial.slice(0, 2).map((h: { descripcion: string }) => h.descripcion);
    expect(titulos).toEqual(expect.arrayContaining(['De «Matriculada» a «En proceso»', 'Cambia: domicilio, resultado del curso, contactos de la familia']));
    expect(JSON.stringify(r.body.historial)).not.toContain('Feria');
    // Sin cambios reales, no se apunta nada.
    const n = r.body.historial.length;
    expect((await editar({ domicilio: 'C/ Feria 12, 41003 Sevilla' })).body.historial).toHaveLength(n);
  });

  it('baja con motivo y reactivación', async () => {
    const baja = (body: Record<string, unknown>) => request(app).post(`/api/alumnado/${julia}/baja`).set(auth()).send(body);
    expect((await baja({})).status).toBe(400);
    expect((await baja({ motivo: 'Traslado', fecha: fechaLocal(sumarDias(new Date(), 2)) })).body.error.code).toBe('FECHA_FUTURA');
    const r = await baja({ motivo: 'Traslado a otro centro' });
    expect(r.body).toMatchObject({ estado: 'BAJA', estadoEtiqueta: 'Baja', baja: { fecha: fechaLocal(new Date()), motivo: 'Traslado a otro centro' } });
    expect((await baja({ motivo: 'Otra vez' })).body.error.code).toBe('YA_DE_BAJA');
    const vuelta = await request(app).patch(`/api/alumnado/${julia}`).set(auth()).send({ estado: 'MATRICULADA' });
    expect(vuelta.body).toMatchObject({ estado: 'MATRICULADA', baja: null });
    expect(vuelta.body.historial[0]).toMatchObject({ titulo: 'Expediente reactivado', descripcion: 'Vuelve a «Matriculada»' });
  });

  it('listado: búsqueda sin tildes por nombre, DNI o expediente, filtros y permisos', async () => {
    const porDni = await alumnado('?q=49218735t');
    expect(porDni.body.items.map((a: { id: string }) => a.id)).toEqual([julia]);
    const exp = porDni.body.items[0].expediente as string;
    expect((await alumnado(`?q=${exp.toLowerCase()}`)).body.total).toBe(1);
    expect((await alumnado('?q=herrera cifuentes')).body.total).toBe(1);
    expect((await alumnado('?q=Julia, Herrera')).body.total).toBe(0);
    expect((await alumnado('?q=Herrera Cifuentes, Julia')).body.total).toBe(1);

    const filtrado = await alumnado('?cursoEscolar=2026-2027&familia=BACHILLERATO&curso=1&resultadoCurso=PROMOCIONA&estado=MATRICULADA');
    expect(filtrado.body.items.map((a: { id: string }) => a.id)).toEqual([julia]);
    const reservas = await alumnado('?estado=RESERVA&pageSize=200');
    expect(reservas.body.items.every((a: { estado: string }) => a.estado === 'RESERVA')).toBe(true);

    expect((await alumnado('', 'comercial')).status).toBe(200); // Comercial ve el alumnado…
    expect((await request(app).post(`/api/alumnado/${julia}/notas`).set(auth('comercial')).send({ texto: 'x' })).status).toBe(403); // …pero no lo edita
    expect((await request(app).get('/api/alumnado/00000000-0000-0000-0000-000000000000').set(auth())).body.error.code).toBe('ALUMNA_NO_ENCONTRADA');
  });

  it('exportación CSV con los mismos filtros', async () => {
    const r = await request(app).get('/api/alumnado/exportar?q=Herrera Cifuentes').set(auth());
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="alumnado-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lineas = r.text.replace(/^﻿/, '').trim().split('\r\n');
    expect(lineas[0]).toMatch(/^Expediente;Apellidos;Nombre;DNI\/NIE;Fecha de nacimiento;Etapa;Curso;Curso escolar;/);
    expect(lineas).toHaveLength(2);
    expect(lineas[1]).toMatch(/^EXP-\d{4}-\d{4};Herrera Cifuentes;Julia;49218735T;02\/06\/2010;Bachillerato;1º;2026-2027;/);
  });

  it('migración 0008: las plazas reservadas antes del módulo reciben su expediente, numerado tras los existentes', async () => {
    const s = await admitida('Olvido');
    // Como antes del módulo: plaza reservada sin expediente.
    await db.update(solicitudes).set({ estado: 'PLAZA_RESERVADA' }).where(eq(solicitudes.id, s.id));
    const ultimo = (await alumnado('?pageSize=200')).body.items.map((a: { expediente: string }) => a.expediente).sort().at(-1) as string;
    await db.execute(sql.raw(await readFile('./drizzle/0008_alumnas_reservas_antiguas.sql', 'utf8')));
    const l = await alumnado('?q=Olvido Expediente');
    expect(l.body.total).toBe(1);
    const a = l.body.items[0];
    expect(a).toMatchObject({ estado: 'RESERVA', origen: 'ADMISION', solicitud: { id: s.id }, contactos: [expect.objectContaining({ email: s.email, principal: true })] });
    expect(Number(a.expediente.slice(-4))).toBe(Number(ultimo.slice(-4)) + 1);
    // Idempotente, y la secuencia sigue: el siguiente alta no repite número.
    await db.execute(sql.raw(await readFile('./drizzle/0008_alumnas_reservas_antiguas.sql', 'utf8')));
    expect((await alumnado('?q=Olvido Expediente')).body.total).toBe(1);
    const otra = await request(app).post('/api/alumnado').set(auth()).send({ ...valida, documento: '12345678Z', nombre: 'Siguiente' });
    expect(Number(otra.body.expediente.slice(-4))).toBe(Number(a.expediente.slice(-4)) + 1);
  });

  it('«Familia ya vinculada» avisa si un contacto de una alumna del centro presenta otra solicitud', async () => {
    const r = await request(app).post('/api/solicitudes').set(auth()).send({
      viaId: viaBach, alumnaNombre: 'Sofía', alumnaApellidos: 'Herrera Gil', tutorNombre: 'Andrés Herrera Gil', email: 'aherrera@example.com',
      telefono: '+34 699 100 201', centroProcedencia: 'IES Murillo', canal: 'TELEFONO', consentimientoPrivacidad: true,
    });
    const f = (await request(app).get(`/api/solicitudes/${r.body.id}`).set(auth())).body;
    const familia = f.revision.checks.find((c: { id: string }) => c.id === 'familia');
    expect(familia.resultado).toBe('aviso');
    expect(familia.texto).toMatch(/alumna del centro Julia Herrera Cifuentes \(EXP-\d{4}-\d{4}\)/);
    const k = await request(app).get('/api/solicitudes/pipeline?familiaVinculada=true').set(auth());
    expect(k.body.columnas.flatMap((c: { items: { id: string }[] }) => c.items).map((i: { id: string }) => i.id)).toContain(r.body.id);

    // La alumna que nació de una solicitud no la marca a ella misma.
    const carmen = (await alumnado('?q=Carmen Expediente')).body.items[0];
    const fc = (await request(app).get(`/api/solicitudes/${carmen.solicitud.id}`).set(auth())).body;
    expect(fc.revision.checks.find((c: { id: string }) => c.id === 'familia').texto).not.toContain('alumna del centro');
  });
});

describe('CRM básico: interesados (18/11/2026)', () => {
  it('alta con bienvenida, duplicados, llamadas, cualificación, perdido con motivo y paso a solicitud', async () => {
    const crm = (quien = 'comercial') => ({ ...auth(quien) });
    // Permisos de partida: Comercial y Secretaría sí; Administración no.
    expect((await request(app).get('/api/interesados').set(auth('administracion'))).status).toBe(403);
    expect((await request(app).get('/api/interesados').set(auth('secretaria'))).status).toBe(200);

    const [gs] = await db.select().from(ciclos).where(eq(ciclos.familia, 'CICLOS_PRIVADOS_GS'));
    const alta = await request(app).post('/api/interesados').set(crm()).send({
      nombre: 'Irene Lead Prueba', telefono: '600 111 222', email: 'irene.lead@example.com',
      familia: 'CICLOS_PRIVADOS_GS', cicloId: gs!.id, origen: 'REDES', campana: 'meta-nov', consentimientoComunicaciones: true,
    });
    expect(alta.status).toBe(201);
    expect(alta.body).toMatchObject({ estado: 'NUEVO', bienvenidaEnviada: true, proximaAccion: 'Llamar antes de 24 h', asesor: { nombre: 'Promoción' } });
    expect(alta.body.estudio).toBe(`Ciclos Privados (GS) · ${gs!.nombre}`);
    await enviarCorreos();
    expect(ultimoPara('irene.lead@example.com').subject).toBe('Irene, te llamamos en menos de 24 horas');
    const id = alta.body.id as string;

    // Duplicado por correo o teléfono (salvo forzar); sin teléfono ni correo, no.
    const dup = await request(app).post('/api/interesados').set(crm()).send({ nombre: 'Otra', telefono: '600 111 222', origen: 'WEB' });
    expect(dup.body.error).toMatchObject({ code: 'INTERESADO_DUPLICADO', details: { id } });
    expect((await request(app).post('/api/interesados').set(crm()).send({ nombre: 'Sin datos', origen: 'WEB' })).status).toBe(400);
    // El ciclo tiene que ser del estudio elegido.
    const [gm] = await db.select().from(ciclos).where(eq(ciclos.familia, 'CICLOS_CONCERTADOS_GM'));
    expect((await request(app).patch(`/api/interesados/${id}`).set(crm()).send({ cicloId: gm!.id })).body.error.code).toBe('CICLO_NO_VALIDO');

    // No contesta: suma intento y sigue nuevo; contesta: pasa a contactado.
    let f = (await request(app).post(`/api/interesados/${id}/seguimiento`).set(crm()).send({ tipo: 'LLAMADA', resultado: 'NO_CONTESTA', proximaAccionEl: '2030-01-10' })).body;
    expect(f).toMatchObject({ estado: 'NUEVO', intentos: 1, proximaAccionEl: '2030-01-10', vencida: false });
    f = (await request(app).post(`/api/interesados/${id}/seguimiento`).set(crm()).send({ tipo: 'LLAMADA', resultado: 'CONTESTA', texto: 'Le interesa mucho' })).body;
    expect(f.estado).toBe('CONTACTADO');
    f = (await request(app).patch(`/api/interesados/${id}`).set(crm()).send({ puntuacion: 'A', esMenor: true, tutorNombre: 'Madre de Irene', localidad: 'Dos Hermanas' })).body;
    expect(f).toMatchObject({ puntuacion: 'A', esMenor: true, consentimientoComunicaciones: true });

    // Perdido exige motivo; se puede reabrir.
    expect((await request(app).patch(`/api/interesados/${id}`).set(crm()).send({ estado: 'PERDIDO' })).body.error.code).toBe('MOTIVO_OBLIGATORIO');
    f = (await request(app).patch(`/api/interesados/${id}`).set(crm()).send({ estado: 'PERDIDO', motivoPerdida: 'PRECIO' })).body;
    expect(f).toMatchObject({ estado: 'PERDIDO', motivoPerdida: 'PRECIO', vencida: false });
    f = (await request(app).patch(`/api/interesados/${id}`).set(crm()).send({ estado: 'CONTACTADO' })).body;
    expect(f).toMatchObject({ estado: 'CONTACTADO', motivoPerdida: null });

    // Listado con totales por estado.
    const lista = (await request(app).get('/api/interesados?q=Irene').set(crm())).body;
    expect(lista.total).toBe(1);
    expect(lista.porEstado.CONTACTADO).toBeGreaterThanOrEqual(1);

    // Pasa a solicitud: la solicitud queda enlazada y no se puede repetir.
    const [via] = await db.insert(vias).values({ familia: 'CICLOS_PRIVADOS_GS', curso: 1, nombre: 'GS privado 1º (CRM)', cursoEscolar: '2039-2040', plazas: 0 }).returning();
    const sol = {
      viaId: via!.id, cicloId: gs!.id, alumnaNombre: 'Irene', alumnaApellidos: 'Lead Prueba', centroProcedencia: 'IES Prueba',
      tutorNombre: 'Madre de Irene', email: 'irene.lead@example.com', telefono: '600111222', canal: 'TELEFONO', consentimientoPrivacidad: true, interesadoId: id,
    };
    const s = await request(app).post('/api/solicitudes').set(crm()).send(sol);
    expect(s.status).toBe(201);
    f = (await request(app).get(`/api/interesados/${id}`).set(crm())).body;
    expect(f).toMatchObject({ estado: 'SOLICITUD', solicitud: { id: s.body.id, codigo: s.body.codigo } });
    expect(f.historial.map((h: { tipo: string }) => h.tipo)).toEqual(expect.arrayContaining(['ALTA', 'CORREO', 'LLAMADA', 'EDICION', 'ESTADO', 'SOLICITUD']));
    const otra = await request(app).post('/api/solicitudes').set(crm()).send({ ...sol, alumnaApellidos: 'Lead Prueba Dos' });
    expect(otra.body.error.code).toBe('INTERESADO_CONVERTIDO');
    // La segunda no se creó (misma transacción).
    expect((await db.select().from(solicitudes).where(eq(solicitudes.alumnaApellidos, 'Lead Prueba Dos'))).length).toBe(0);
    expect((await request(app).patch(`/api/interesados/${id}`).set(crm()).send({ notas: 'x' })).body.error.code).toBe('INTERESADO_CONVERTIDO');
  });
});

describe('Formulario público «Pide información» (19/11/2026)', () => {
  it('alta sin asesor con bienvenida y el origen del enlace; repetido no duplica; validación y trampa', async () => {
    const [gs] = await db.select().from(ciclos).where(eq(ciclos.familia, 'CICLOS_PRIVADOS_GS'));
    const base = { nombre: 'Lucía Web Prueba', email: 'lucia.web@example.com', telefono: '611 222 333', familia: 'CICLOS_PRIVADOS_GS', cicloId: gs!.id, consentimiento: true };
    const r = await request(app).post('/api/public/interesados').set('Origin', ORIGIN).send({ ...base, origen: 'REDES' });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ recibido: true });
    await enviarCorreos();
    expect(ultimoPara('lucia.web@example.com').html).toContain('el equipo de admisión');

    const sin = (await request(app).get('/api/interesados?asesorId=sin&q=Lucía Web').set(auth('comercial'))).body;
    expect(sin.items).toHaveLength(1);
    const lead = sin.items[0];
    expect(lead).toMatchObject({ estado: 'NUEVO', origen: 'REDES', campana: null, asesor: null, consentimientoComunicaciones: true, proximaAccion: 'Llamar antes de 24 h' });

    // Repetido (mismo teléfono): no se duplica, se apunta en su historial y vuelve a tocar llamarle.
    expect((await request(app).post('/api/public/interesados').set('Origin', ORIGIN).send({ ...base, email: 'otro.correo@example.com' })).status).toBe(201);
    expect((await request(app).get('/api/interesados?q=Lucía Web').set(auth('comercial'))).body.items).toHaveLength(1);
    const ficha = (await request(app).get(`/api/interesados/${lead.id}`).set(auth('comercial'))).body;
    expect(ficha.proximaAccion).toBe('Volvió a pedir información: llamar');
    expect(ficha.historial[0]).toMatchObject({ tipo: 'NOTA', texto: 'Volvió a pedir información desde el formulario web', autor: null });

    // Sin consentimiento, sin ciclo en ciclos o con el ciclo de otra etapa: 400.
    const mal = (body: object) => request(app).post('/api/public/interesados').set('Origin', ORIGIN).send({ ...base, email: 'x@example.com', telefono: '622 000 111', ...body });
    expect((await mal({ consentimiento: false })).status).toBe(400);
    expect((await mal({ cicloId: null })).status).toBe(400);
    const [gm] = await db.select().from(ciclos).where(eq(ciclos.familia, 'CICLOS_CONCERTADOS_GM'));
    expect((await mal({ cicloId: gm!.id })).body.error.code).toBe('CICLO_NO_VALIDO');
    // Bachillerato no lleva ciclo; la trampa rellena no guarda nada.
    expect((await mal({ familia: 'BACHILLERATO', cicloId: null, nombre: 'Robot', website: 'http://spam' })).status).toBe(201);
    expect((await request(app).get('/api/interesados?q=Robot').set(auth('comercial'))).body.items).toHaveLength(0);
  });
});

describe('Indicadores (reunión del 18/11/2026)', () => {
  it('solo Dirección y Administración; ocupación, captación, solicitudes e ingresos del curso', async () => {
    expect((await request(app).get('/api/indicadores').set(auth('secretaria'))).status).toBe(403);
    expect((await request(app).get('/api/indicadores').set(auth('comercial'))).status).toBe(403);
    expect((await request(app).get('/api/indicadores').set(auth('administracion'))).status).toBe(200);
    expect((await request(app).get('/api/indicadores?cursoEscolar=2027').set(auth('direccion'))).status).toBe(400);

    const r = await request(app).get('/api/indicadores').set(auth('direccion'));
    expect(r.status).toBe(200);
    const [via] = await db.select().from(vias).where(eq(vias.id, viaBach));
    // Sin curso: el del formulario público.
    expect(r.body.cursoEscolar).toBe(via!.cursoEscolar);
    expect(r.body.cursosEscolares).toContain(via!.cursoEscolar);

    // Las cifras cuadran con la base.
    const delCurso = await db.select({ estado: solicitudes.estado, viaId: solicitudes.viaId }).from(solicitudes).innerJoin(vias, eq(vias.id, solicitudes.viaId)).where(eq(vias.cursoEscolar, via!.cursoEscolar));
    expect(r.body.solicitudes.total).toBe(delCurso.length);
    const columnas = Object.values(r.body.solicitudes.porColumna as Record<string, number>).reduce((t, n) => t + n, 0);
    expect(columnas + r.body.solicitudes.noAdmitidas + r.body.solicitudes.descartadas).toBe(delCurso.length);
    const bach = r.body.ocupacion.find((o: { viaId: string }) => o.viaId === viaBach);
    expect(bach).toMatchObject({ familia: 'BACHILLERATO', plazas: via!.plazas });
    expect(bach.ocupadas).toBe(delCurso.filter((s) => s.viaId === viaBach && ['ADMITIDA', 'PLAZA_RESERVADA', 'MATRICULADA'].includes(s.estado)).length);
    // Captación: los interesados del CRM de este archivo entran en la campaña de su curso.
    expect(r.body.captacion.total).toBeGreaterThan(0);
    expect(r.body.captacion.porOrigen.reduce((t: number, o: { total: number }) => t + o.total, 0)).toBe(r.body.captacion.total);
    // Ingresos: lo cobrado por vía suma el total.
    expect(r.body.ingresos.porVia.reduce((t: number, x: { cobrado: number }) => t + x.cobrado, 0)).toBe(r.body.ingresos.cobrado);
    expect(r.body.ingresos.porMes.reduce((t: number, x: { cobrado: number }) => t + x.cobrado, 0)).toBe(r.body.ingresos.cobrado);
  });
});

describe('Notificaciones masivas (20/11/2026)', () => {
  it('destinatarios por curso, un correo por dirección, histórico, expediente y permisos', async () => {
    const dni = (n: number) => `${n}${'TRWAGMYFPDXBNJZSQVHLCKE'[n % 23]}`;
    const alta = (o: Record<string, unknown>) =>
      request(app).post('/api/alumnado').set(auth()).send({
        fechaNacimiento: '2009-03-03', cursoEscolar: '2030-2031', estado: 'MATRICULADA', familia: 'BACHILLERATO', curso: 1, ...o,
      });
    // Dos hermanas en 1º con la misma madre; una alumna de 2º; una de 1º sin correo en la familia.
    const a1 = await alta({ nombre: 'Ana', apellidos: 'Noti Uno', documento: dni(71000001), email: 'ana.noti@example.com',
      contactos: [{ parentesco: 'Madre', nombre: 'Madre Noti', telefono: '+34 600 100 100', email: 'madre.noti@example.com', principal: true }] });
    const a2 = await alta({ nombre: 'Bea', apellidos: 'Noti Uno', documento: dni(71000002),
      contactos: [{ parentesco: 'Madre', nombre: 'Madre Noti', telefono: '+34 600 100 100', email: 'madre.noti@example.com', principal: true },
        { parentesco: 'Padre', nombre: 'Padre Noti', telefono: '+34 600 200 200', email: 'padre.noti@example.com' }] });
    const a3 = await alta({ nombre: 'Cris', apellidos: 'Noti Dos', documento: dni(71000003), curso: 2,
      contactos: [{ parentesco: 'Tutor', nombre: 'Tutor Noti', telefono: '+34 600 300 300', email: 'tutor.noti@example.com', principal: true }] });
    const a4 = await alta({ nombre: 'Dani', apellidos: 'Noti Sin', documento: dni(71000004),
      contactos: [{ parentesco: 'Madre', nombre: 'Sin Correo', telefono: '+34 600 400 400', principal: true }] });
    for (const r of [a1, a2, a3, a4]) expect(r.status).toBe(201);

    const op = (await request(app).get('/api/comunicaciones/notificaciones/opciones').set(auth())).body;
    expect(op.cursosEscolares.find((c: { cursoEscolar: string }) => c.cursoEscolar === '2030-2031').grupos).toEqual(
      expect.arrayContaining([expect.objectContaining({ familia: 'BACHILLERATO', curso: 1, alumnas: 3 }), expect.objectContaining({ familia: 'BACHILLERATO', curso: 2, alumnas: 1 })]),
    );

    const sel = { cursoEscolar: '2030-2031', grupos: [{ familia: 'BACHILLERATO', curso: 1 }] };
    const fam = (await request(app).post('/api/comunicaciones/notificaciones/destinatarios').set(auth()).send({ ...sel, destinatarios: 'FAMILIAS' })).body;
    // La madre de las dos hermanas cuenta una vez; Dani no tiene correo; 2º no entra.
    expect(fam.totales).toEqual({ alumnas: 3, correos: 2, sinCorreo: 1, telefonos: 3 });
    const ambos = (await request(app).post('/api/comunicaciones/notificaciones/destinatarios').set(auth()).send({ ...sel, destinatarios: 'AMBOS' })).body;
    expect(ambos.totales.correos).toBe(3);

    // Comercial solo ve Comunicaciones si se le da: de serie, no.
    expect((await request(app).post('/api/comunicaciones/notificaciones').set(auth('comercial')).send({ ...sel, destinatarios: 'FAMILIAS', asunto: 'x', mensaje: 'x' })).status).toBe(403);

    buzon.length = 0;
    const r = await request(app).post('/api/comunicaciones/notificaciones').set(auth()).send({
      ...sel, destinatarios: 'AMBOS', asunto: '1º de Bachillerato: no hay clase el viernes',
      mensaje: 'Os informamos de que el viernes 4 no hay clase en 1º de Bachillerato.\n\nMás información: https://www.albaydar.org', excluir: [a2.body.id],
    });
    expect(r.status).toBe(201);
    // Sin Bea: Ana, la madre (de Ana) y nadie de Dani.
    expect(r.body).toMatchObject({ alumnas: 2, correos: 2, destinatarios: 'AMBOS', grupos: [{ familia: 'BACHILLERATO', curso: 1, ciclo: null, etiqueta: 'Bachillerato' }] });
    await enviarCorreos();
    const para = buzon.map((m) => m.to).sort();
    expect(para).toEqual(['ana.noti@example.com', 'madre.noti@example.com']);
    const m = ultimoPara('madre.noti@example.com');
    expect(m.subject).toBe('1º de Bachillerato: no hay clase el viernes');
    expect(m.html).toContain('<a href="https://www.albaydar.org">');
    expect(m.html).not.toContain('ana.noti@example.com');

    const lista = (await request(app).get('/api/comunicaciones/notificaciones').set(auth())).body;
    expect(lista.items[0]).toMatchObject({ id: r.body.id, enviadas: 2, pendientes: 0, errores: 0, enviadaPor: expect.any(String) });
    const envios = (await request(app).get('/api/comunicaciones/envios?evento=NOTIFICACION').set(auth())).body;
    expect(envios.items[0].eventoNombre).toBe('Notificación');
    const ficha = (await request(app).get(`/api/alumnado/${a1.body.id}`).set(auth())).body;
    expect(ficha.historial[0]).toMatchObject({ titulo: 'Notificación enviada', tipo: 'CORREO' });

    // Sin nadie con correo: 400.
    const sin = await request(app).post('/api/comunicaciones/notificaciones').set(auth()).send({ ...sel, destinatarios: 'FAMILIAS', asunto: 'x', mensaje: 'x', excluir: [a1.body.id, a2.body.id] });
    expect(sin.body.error.code).toBe('SIN_DESTINATARIOS');
    expect((await request(app).post('/api/comunicaciones/notificaciones').set(auth()).send({ ...sel, grupos: [], destinatarios: 'FAMILIAS', asunto: 'x', mensaje: 'x' })).status).toBe(400);
  });
});
