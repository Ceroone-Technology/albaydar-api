import { Router } from 'express';
import { z } from 'zod';
import { requirePermiso } from '../../middleware/auth';
import { v, validate } from '../../middleware/validate';
import { horaLocalAUtc } from '../../lib/fechas';
import { agendaConfig } from '../ajustes/ajustes.service';
import { estadoCalendario, ocupadoDeTodas, probarCalendario } from './calendario.service';

/** Google Calendar (B1, 24/11/2026). */
export const calendarioRouter = Router();

/** Si hay Google Calendar y con qué correo se comparten los calendarios. */
calendarioRouter.get('/estado', requirePermiso('configuracion.ver', 'entrevistas.ver', 'solicitudes.editar'), (_req, res) => {
  res.json(estadoCalendario());
});

const idParam = z.object({ id: z.string().uuid() });

/** «Probar conexión» del calendario de una entrevistadora (Configuración › Agenda). */
calendarioRouter.post('/entrevistadores/:id/probar', requirePermiso('configuracion.editar'), validate({ params: idParam }), async (req, res) => {
  res.json(await probarCalendario(v<typeof idParam>(req, 'params').id));
});

const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha AAAA-MM-DD.');
const rangoQuery = z
  .object({ desde: fecha, hasta: fecha })
  .refine((r) => r.desde <= r.hasta, 'El rango de fechas no es válido.')
  .refine((r) => (Date.parse(r.hasta) - Date.parse(r.desde)) / 86_400_000 < 31, 'Consulta como máximo un mes.');

/**
 * «Disponibilidad» (Entrevistas): lo ocupado en Google de cada entrevistadora activa y la
 * jornada de entrevistas, para pintar la semana. GET /api/calendario/ocupado?desde=…&hasta=…
 */
calendarioRouter.get('/ocupado', requirePermiso('entrevistas.ver', 'solicitudes.editar'), validate({ query: rangoQuery }), async (req, res) => {
  const q = v<typeof rangoQuery>(req, 'query');
  const cfg = await agendaConfig();
  const r = await ocupadoDeTodas(horaLocalAUtc(q.desde, '00:00'), horaLocalAUtc(q.hasta, '23:59'));
  res.json({
    jornada: { horaInicio: cfg.horaInicio, horaFin: cfg.horaFin, diasSemana: cfg.diasSemana },
    ...r,
  });
});
