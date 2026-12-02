/**
 * Correo a la entrevistadora 10 minutos antes de la cita, con el enlace (sin login) para rellenar
 * la ficha y registrar el resultado o «No se presentó» (acordado el 27/11/2026). Contra PostgreSQL real.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { crearApp } from '../src/app';
import { db, pool } from '../src/lib/db';
import { correosSalientes, enlacesEntrevistadora, entrevistas, propuestaEntrevistadores, propuestasCita, solicitudEventos, solicitudes, usuarios, vias } from '../src/db/schema';
import { sembrarBase } from '../src/db/datos-base';
import { hashPassword } from '../src/modules/auth/auth.service';
import { invalidarCachePermisos } from '../src/modules/permisos/permisos.service';
import { avisosEntrevistadoras } from '../src/modules/entrevistas/enlace-entrevistadora';
import { sumarDias, sumarMin } from '../src/lib/fechas';

const app = crearApp();
const PASS = 'Albaydar-2026';
let token = '';
const auth = () => ({ Authorization: `Bearer ${token}` });

let viaId = '';
const ent: Record<string, string> = {};
let n = 0;

/** Solicitud con su cita (con quien entrevista) a la hora indicada. */
async function cita(inicio: Date, quienes: string[]) {
  n++;
  const r = await request(app)
    .post('/api/public/solicitudes')
    .send({ viaId, alumnaNombre: `Alumna${n}`, alumnaApellidos: 'Prueba', tutorNombre: `Tutor${n} Prueba`, email: `familia${n}@example.com`, telefono: '+34 600 000 000', centroProcedencia: 'Colegio Portaceli', consentimientoPrivacidad: true });
  expect(r.status).toBe(201);
  const [s] = await db.select().from(solicitudes).where(eq(solicitudes.alumnaNombre, `Alumna${n}`));
  await db.update(solicitudes).set({ estado: 'ENTREVISTA_PROGRAMADA' }).where(eq(solicitudes.id, s!.id));
  const [p] = await db.insert(propuestasCita).values({ solicitudId: s!.id, estado: 'CONFIRMADA', expiraEn: sumarDias(inicio, 1) }).returning();
  if (quienes.length) await db.insert(propuestaEntrevistadores).values(quienes.map((q) => ({ propuestaId: p!.id, entrevistadorId: ent[q]! })));
  const [e] = await db.insert(entrevistas).values({ solicitudId: s!.id, propuestaId: p!.id, inicio, fin: sumarMin(inicio, 45), lugar: 'Sala de reuniones' }).returning();
  return { solicitudId: s!.id, entrevistaId: e!.id };
}

/** Los avisos encolados para un correo, con el token del enlace. */
async function avisosA(para: string) {
  const filas = await db.select().from(correosSalientes).where(and(eq(correosSalientes.plantilla, 'FICHA_ENTREVISTADORA'), eq(correosSalientes.para, para)));
  return filas.map((f) => ({ ...f, token: /\/entrevista\/([A-Za-z0-9_-]+)/.exec(f.html)?.[1] ?? '' }));
}

beforeAll(async () => {
  await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
  await migrate(db, { migrationsFolder: './drizzle' });
  await sembrarBase(db);
  invalidarCachePermisos();
  await db.insert(usuarios).values({ email: 'direccion@albaydar.org', nombre: 'Equipo directivo', roles: ['DIRECCION'], passwordHash: await hashPassword(PASS) });
  token = (await request(app).post('/api/auth/login').send({ email: 'direccion@albaydar.org', password: PASS })).body.accessToken;
  const [v] = await db.insert(vias).values({ familia: 'BACHILLERATO', curso: 1, nombre: '1º Bachillerato', cursoEscolar: '2027-2028', plazas: 30 }).returning();
  viaId = v!.id;
  for (const [clave, nombre, email] of [
    ['vero', 'Verónica Llamas', 'vero@example.com'],
    ['marta', 'Marta Salamanca', 'marta@example.com'],
    ['paloma', 'Paloma Silla', undefined],
    ['reyes', 'Reyes Suárez', 'reyes@example.com'],
  ] as const) {
    const r = await request(app).post('/api/catalogo/entrevistadores').set(auth()).send({ nombre, ...(email ? { email } : {}) });
    expect(r.status).toBe(201);
    ent[clave] = r.body.id;
  }
  await request(app).patch(`/api/catalogo/entrevistadores/${ent.reyes}`).set(auth()).send({ activo: false });
});

afterAll(async () => {
  await pool.end();
});

describe('Correo a la entrevistadora 10 minutos antes', () => {
  let futura: { solicitudId: string; entrevistaId: string };
  let enlaceVero = '';

  it('sale a los 10 minutos, solo a las que tienen correo y están activas, y una sola vez', async () => {
    const inicio = sumarMin(new Date(), 30);
    futura = await cita(inicio, ['vero', 'marta', 'paloma', 'reyes']);
    expect(await avisosEntrevistadoras(sumarMin(inicio, -11))).toBe(0);
    expect(await avisosEntrevistadoras(sumarMin(inicio, -10))).toBe(2);
    expect(await avisosEntrevistadoras(sumarMin(inicio, -9))).toBe(0);

    const [aVero] = await avisosA('vero@example.com');
    expect(await avisosA('marta@example.com')).toHaveLength(1);
    expect(await avisosA('reyes@example.com')).toHaveLength(0);
    expect(aVero).toMatchObject({ solicitudId: null, estado: 'PENDIENTE' });
    expect(aVero!.asunto).toContain('Alumna1 Prueba');
    expect(aVero!.html).toContain('Hola, Verónica Llamas');
    expect(aVero!.token).toHaveLength(43);
    enlaceVero = aVero!.token;

    const eventos = await db.select().from(solicitudEventos).where(and(eq(solicitudEventos.solicitudId, futura.solicitudId), eq(solicitudEventos.tipo, 'AVISO_ENTREVISTADORA')));
    expect(eventos.map((e) => e.detalle?.entrevistadora).sort()).toEqual(['Marta Salamanca', 'Verónica Llamas']);
  });

  it('si la cita cambia de hora, se avisa otra vez y el enlace anterior sigue valiendo', async () => {
    const nuevo = sumarMin(new Date(), 90);
    await db.update(entrevistas).set({ inicio: nuevo, fin: sumarMin(nuevo, 45) }).where(eq(entrevistas.id, futura.entrevistaId));
    expect(await avisosEntrevistadoras(sumarMin(nuevo, -5))).toBe(2);
    expect(await avisosA('vero@example.com')).toHaveLength(2);
    expect((await request(app).get(`/api/public/entrevistadora/${enlaceVero}`)).status).toBe(200);
  });

  it('la página enseña la cita y guarda la ficha; el resultado, solo desde la hora de la cita', async () => {
    const r = await request(app).get(`/api/public/entrevistadora/${enlaceVero}`);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toMatchObject({
      entrevistadora: 'Verónica Llamas',
      con: 'Verónica Llamas, Marta Salamanca, Paloma Silla y Reyes Suárez',
      entrevista: { estado: 'PROGRAMADA', empezada: false, ficha: null },
      solicitud: { alumna: 'Alumna1 Prueba', familia: 'Tutor1 Prueba', via: 'Bachillerato', curso: '1º', familiaVia: 'BACHILLERATO', cursoNumero: 1 },
      boletin: null,
    });

    const antes = await request(app).patch(`/api/public/entrevistadora/${enlaceVero}`).send({ estado: 'NO_PRESENTADA' });
    expect(antes.status).toBe(409);
    expect(antes.body.error.code).toBe('ENTREVISTA_FUTURA');

    const ficha = await request(app)
      .patch(`/api/public/entrevistadora/${enlaceVero}`)
      .send({ notas: 'Viene con su madre.', ficha: { motivoEleccion: 'Cercanía', realizadaPor: 'Verónica Llamas' } });
    expect(ficha.status).toBe(200);
    expect(ficha.body.entrevista).toMatchObject({ notas: 'Viene con su madre.', ficha: { motivoEleccion: 'Cercanía', realizadaPor: 'Verónica Llamas' } });
    // Las mismas reglas que en la plataforma.
    const mal = await request(app).patch(`/api/public/entrevistadora/${enlaceVero}`).send({ ficha: { optativa: 'LATIN' } });
    expect(mal.body.error.code).toBe('DATOS_INVALIDOS');
    const boletin = await request(app).get(`/api/public/entrevistadora/${enlaceVero}/boletin`);
    expect(boletin.body.error.code).toBe('SIN_BOLETIN');
  });

  it('empezada la cita: «Registrar resultado» pide la ficha y queda a nombre de la entrevistadora', async () => {
    const inicio = sumarMin(new Date(), -5);
    const c = await cita(inicio, ['marta']);
    expect(await avisosEntrevistadoras()).toBe(1);
    const enlace = (await avisosA('marta@example.com')).find((a) => a.asunto.includes('Alumna2'))!.token;
    expect((await request(app).get(`/api/public/entrevistadora/${enlace}`)).body.entrevista.empezada).toBe(true);

    const incompleta = await request(app).patch(`/api/public/entrevistadora/${enlace}`).send({ estado: 'REALIZADA' });
    expect(incompleta.status).toBe(400);
    expect(incompleta.body.error).toMatchObject({ code: 'FICHA_INCOMPLETA', details: { faltan: ['valoracion', 'entrevistados'] } });

    const ok = await request(app)
      .patch(`/api/public/entrevistadora/${enlace}`)
      .send({ estado: 'REALIZADA', ficha: { valoracion: 'FAVORABLE', entrevistados: ['MADRE', 'ALUMNA'] } });
    expect(ok.status).toBe(200);
    expect(ok.body.entrevista.estado).toBe('REALIZADA');

    const detalle = await request(app).get(`/api/solicitudes/${c.solicitudId}`).set(auth());
    expect(detalle.body.estado).toBe('ENTREVISTA_REALIZADA');
    const hecho = detalle.body.eventos.find((e: { tipo: string }) => e.tipo === 'ENTREVISTA_REALIZADA');
    expect(hecho).toMatchObject({ actor: 'entrevistadora', usuario: 'Marta Salamanca' });
    // Ya realizada, puede seguir completando la ficha.
    const despues = await request(app).patch(`/api/public/entrevistadora/${enlace}`).send({ ficha: { notaMedia: 8.5 } });
    expect(despues.body.entrevista.ficha.notaMedia).toBe(8.5);
  });

  it('«No se presentó» desde el enlace', async () => {
    const c = await cita(sumarMin(new Date(), -2), ['vero']);
    await avisosEntrevistadoras();
    const enlace = (await avisosA('vero@example.com')).find((a) => a.asunto.includes('Alumna3'))!.token;
    const r = await request(app).patch(`/api/public/entrevistadora/${enlace}`).send({ estado: 'NO_PRESENTADA' });
    expect(r.body.entrevista.estado).toBe('NO_PRESENTADA');
    const [e] = await db.select().from(entrevistas).where(eq(entrevistas.id, c.entrevistaId));
    expect(e!.estado).toBe('NO_PRESENTADA');
  });

  it('cancelada, no se avisa ni se puede tocar; un enlace caducado o inventado no sirve', async () => {
    const c = await cita(sumarMin(new Date(), 5), ['vero']);
    await request(app).post(`/api/entrevistas/${c.entrevistaId}/cancelar`).set(auth()).send({ notificar: false });
    expect(await avisosEntrevistadoras()).toBe(0);

    await db.update(entrevistas).set({ estado: 'CANCELADA' }).where(eq(entrevistas.id, futura.entrevistaId));
    const cancelada = await request(app).patch(`/api/public/entrevistadora/${enlaceVero}`).send({ notas: 'x' });
    expect(cancelada.body.error.code).toBe('ENTREVISTA_CANCELADA');
    expect((await request(app).get(`/api/public/entrevistadora/${enlaceVero}`)).body.entrevista.estado).toBe('CANCELADA');

    await db.update(enlacesEntrevistadora).set({ expiraEn: sumarDias(new Date(), -1) });
    const caducado = await request(app).get(`/api/public/entrevistadora/${enlaceVero}`);
    expect(caducado.status).toBe(410);
    expect(caducado.body.error.code).toBe('ENLACE_CADUCADO');
    const inventado = await request(app).get(`/api/public/entrevistadora/${'x'.repeat(43)}`);
    expect(inventado.status).toBe(404);
  });

  it('la plantilla está en Comunicaciones, para la entrevistadora', async () => {
    const r = await request(app).get('/api/comunicaciones/eventos').set(auth());
    expect(r.body.items.find((e: { clave: string }) => e.clave === 'FICHA_ENTREVISTADORA')).toMatchObject({ destinatario: 'entrevistadora', obligatorio: true });
  });
});
