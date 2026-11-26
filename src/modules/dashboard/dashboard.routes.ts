import { Router } from 'express';
import { z } from 'zod';
import { requirePermiso } from '../../middleware/auth';
import { v, validate } from '../../middleware/validate';
import { disenoBody, disenoDe, disenoParaEditar, guardarDiseno, restaurarDiseno } from './dashboard.service';

/** Dashboard configurable por perfil (reunión del 18/11/2026). */
export const dashboardRouter = Router();

/** El diseño del perfil de quien entra (un único perfil por usuario). */
dashboardRouter.get('/diseno', requirePermiso('dashboard.ver'), async (req, res) => {
  res.json(await disenoDe(req.user!.roles[0] ?? ''));
});

const perfilParam = z.object({ perfil: z.string().trim().min(1).max(60) });

/** Editor (Configuración › Dashboard): diseño y catálogo de un perfil. */
dashboardRouter.get('/disenos/:perfil', requirePermiso('configuracion.ver'), validate({ params: perfilParam }), async (req, res) => {
  res.json(await disenoParaEditar(v<typeof perfilParam>(req, 'params').perfil));
});

dashboardRouter.put('/disenos/:perfil', requirePermiso('configuracion.editar'), validate({ params: perfilParam, body: disenoBody }), async (req, res) => {
  res.json(await guardarDiseno(v<typeof perfilParam>(req, 'params').perfil, v<typeof disenoBody>(req, 'body'), req.user!.id));
});

/** «Restaurar el de serie». */
dashboardRouter.delete('/disenos/:perfil', requirePermiso('configuracion.editar'), validate({ params: perfilParam }), async (req, res) => {
  res.json(await restaurarDiseno(v<typeof perfilParam>(req, 'params').perfil));
});
