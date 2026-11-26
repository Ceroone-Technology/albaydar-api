/**
 * Dashboard configurable por perfil (reunión del 18/11/2026): diseño de serie, guardar,
 * validaciones, restaurar y permisos, contra PostgreSQL real.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { crearApp } from '../src/app';
import { db, pool } from '../src/lib/db';
import { usuarios } from '../src/db/schema';
import { sembrarBase } from '../src/db/datos-base';
import { hashPassword } from '../src/modules/auth/auth.service';
import { invalidarCachePermisos } from '../src/modules/permisos/permisos.service';
import { DISENOS_DE_SERIE, TARJETAS } from '../src/modules/dashboard/tarjetas';

const app = crearApp();
const PASS = 'Albaydar-2026';
const tokens: Record<string, string> = {};
const auth = (quien: string) => ({ Authorization: `Bearer ${tokens[quien]}` });
const ids = (r: { body: { tarjetas: { id: string }[] } }) => r.body.tarjetas.map((x) => x.id);

beforeAll(async () => {
  await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
  await migrate(db, { migrationsFolder: './drizzle' });
  await sembrarBase(db);
  invalidarCachePermisos();
  const h = await hashPassword(PASS);
  const gente = [
    ['direccion', 'direccion@albaydar.org', 'DIRECCION'],
    ['secretaria', 'secretaria@albaydar.org', 'SECRETARIA'],
    ['administracion', 'administracion@albaydar.org', 'ADMINISTRACION'],
    ['comercial', 'comercial@albaydar.org', 'COMERCIAL'],
  ] as const;
  await db.insert(usuarios).values(gente.map(([, email, rol]) => ({ email, nombre: rol, roles: [rol], passwordHash: h })));
  for (const [quien, email] of gente) tokens[quien] = (await request(app).post('/api/auth/login').send({ email, password: PASS })).body.accessToken;
});

afterAll(async () => {
  await pool.end();
});

describe('Dashboard configurable por perfil', () => {
  it('sin guardar, cada perfil ve el de serie (y solo tarjetas de módulos que puede ver)', async () => {
    for (const quien of ['direccion', 'secretaria', 'administracion', 'comercial']) {
      const r = await request(app).get('/api/dashboard/diseno').set(auth(quien));
      expect(r.status).toBe(200);
      expect(r.body.deSerie).toBe(true);
      expect(ids(r)).toEqual(DISENOS_DE_SERIE[quien.toUpperCase()]!.map((x) => x.id));
    }
    // Secretaría no ve Cobros: su diseño de serie no lleva «Cobros pendientes».
    expect(ids(await request(app).get('/api/dashboard/diseno').set(auth('secretaria')))).not.toContain('cobros-pendientes');
  });

  it('el editor da el catálogo entero con las que ese perfil puede tener', async () => {
    const r = await request(app).get('/api/dashboard/disenos/SECRETARIA').set(auth('direccion'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ perfil: 'SECRETARIA', nombre: 'Secretaría', deSerie: true });
    expect(r.body.catalogo).toHaveLength(TARJETAS.length);
    const disp = Object.fromEntries(r.body.catalogo.map((x: { id: string; disponible: boolean }) => [x.id, x.disponible]));
    expect(disp).toMatchObject({ 'cobros-pendientes': false, 'resumen-indicadores': false, 'tareas-captacion': true, 'alertas-plazo': true });
    // Dirección (superadministradora) puede tenerlas todas.
    const dir = await request(app).get('/api/dashboard/disenos/DIRECCION').set(auth('direccion'));
    expect(dir.body.catalogo.every((x: { disponible: boolean }) => x.disponible)).toBe(true);
  });

  it('guardar cambia lo que ve ese perfil, en ese orden y con esos tamaños', async () => {
    const tarjetas = [
      { id: 'tareas-captacion', tamano: 4 },
      { id: 'alumnado-activo', tamano: 2 },
      { id: 'embudo', tamano: 2 },
    ];
    const r = await request(app).put('/api/dashboard/disenos/COMERCIAL').set(auth('direccion')).send({ tarjetas });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ deSerie: false, tarjetas });
    const visto = await request(app).get('/api/dashboard/diseno').set(auth('comercial'));
    expect(visto.body).toMatchObject({ perfil: 'COMERCIAL', deSerie: false, tarjetas });
    // A los demás perfiles no les cambia nada.
    expect((await request(app).get('/api/dashboard/diseno').set(auth('secretaria'))).body.deSerie).toBe(true);
  });

  it('un diseño vacío es válido (el perfil ve el Dashboard sin tarjetas)', async () => {
    const r = await request(app).put('/api/dashboard/disenos/ADMINISTRACION').set(auth('direccion')).send({ tarjetas: [] });
    expect(r.body).toMatchObject({ deSerie: false, tarjetas: [] });
  });

  it('valida: tarjeta repetida, sin permiso, tamaño que no admite, tarjeta o perfil inexistentes', async () => {
    const put = (perfil: string, tarjetas: unknown) => request(app).put(`/api/dashboard/disenos/${perfil}`).set(auth('direccion')).send({ tarjetas });
    expect((await put('COMERCIAL', [{ id: 'embudo', tamano: 4 }, { id: 'embudo', tamano: 2 }])).body.error.code).toBe('TARJETA_REPETIDA');
    const sinPermiso = await put('SECRETARIA', [{ id: 'cobros-pendientes', tamano: 1 }]);
    expect(sinPermiso.body.error).toMatchObject({ code: 'TARJETA_SIN_PERMISO', details: { tarjeta: 'cobros-pendientes' } });
    expect((await put('COMERCIAL', [{ id: 'embudo', tamano: 1 }])).body.error.code).toBe('TAMANO_NO_VALIDO');
    expect((await put('COMERCIAL', [{ id: 'no-existe', tamano: 1 }])).status).toBe(400);
    expect((await put('COMERCIAL', [{ id: 'embudo', tamano: 3 }])).status).toBe(400);
    expect((await put('NADIE', [])).body.error.code).toBe('PERFIL_NO_ENCONTRADO');
  });

  it('restaurar vuelve al de serie', async () => {
    const r = await request(app).delete('/api/dashboard/disenos/COMERCIAL').set(auth('direccion'));
    expect(r.status).toBe(200);
    expect(r.body.deSerie).toBe(true);
    expect(ids(r)).toEqual(DISENOS_DE_SERIE.COMERCIAL!.map((x) => x.id));
    expect((await request(app).get('/api/dashboard/diseno').set(auth('comercial'))).body.deSerie).toBe(true);
  });

  it('si el perfil pierde un permiso, la tarjeta deja de verse (y vuelve si lo recupera)', async () => {
    await request(app).put('/api/dashboard/disenos/COMERCIAL').set(auth('direccion')).send({ tarjetas: [{ id: 'tareas-captacion', tamano: 2 }, { id: 'embudo', tamano: 4 }] });
    await request(app).patch('/api/roles/COMERCIAL/modulos').set(auth('direccion')).send({ modulo: 'crm', ver: false, editar: false });
    expect(ids(await request(app).get('/api/dashboard/diseno').set(auth('comercial')))).toEqual(['embudo']);
    await request(app).patch('/api/roles/COMERCIAL/modulos').set(auth('direccion')).send({ modulo: 'crm', ver: true, editar: true });
    expect(ids(await request(app).get('/api/dashboard/diseno').set(auth('comercial')))).toEqual(['tareas-captacion', 'embudo']);
  });

  it('permisos: el editor es de Configuración; Administración lo ve pero no lo cambia', async () => {
    expect((await request(app).get('/api/dashboard/disenos/COMERCIAL').set(auth('administracion'))).status).toBe(200);
    expect((await request(app).put('/api/dashboard/disenos/COMERCIAL').set(auth('administracion')).send({ tarjetas: [] })).status).toBe(403);
    expect((await request(app).delete('/api/dashboard/disenos/COMERCIAL').set(auth('administracion'))).status).toBe(403);
    expect((await request(app).get('/api/dashboard/disenos/COMERCIAL').set(auth('secretaria'))).status).toBe(403);
    expect((await request(app).get('/api/dashboard/diseno')).status).toBe(401);
  });
});
