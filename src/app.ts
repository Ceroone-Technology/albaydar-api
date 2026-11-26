import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { Router } from 'express';
import helmet from 'helmet';
import { soloDesdeCloudFront } from './middleware/origen';
import { pinoHttp } from 'pino-http';
import { sql } from 'drizzle-orm';
import { env } from './config/env';
import { db } from './lib/db';
import { logger } from './lib/logger';
import { requireAuth } from './middleware/auth';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { agendaRouter } from './modules/agenda/agenda.routes';
import { alumnadoRouter } from './modules/alumnado/alumnado.routes';
import { crmRouter } from './modules/crm/crm.routes';
import { indicadoresRouter } from './modules/indicadores/indicadores.routes';
import { authRouter } from './modules/auth/auth.routes';
import { calendarioRouter } from './modules/calendario/calendario.routes';
import { dashboardRouter } from './modules/dashboard/dashboard.routes';
import { catalogoRouter } from './modules/catalogo/catalogo.routes';
import { cobrosRouter } from './modules/cobros/cobros.routes';
import { esRutaDeFirma, matriculasRouter } from './modules/matricula/matricula.routes';
import { reservasRouter } from './modules/reservas/reservas.routes';
import { comunicacionesRouter } from './modules/comunicaciones/comunicaciones.routes';
import { rolesRouter } from './modules/permisos/permisos.routes';
import { entrevistasRouter } from './modules/entrevistas/entrevistas.routes';
import { publicoRouter } from './modules/publico/publico.routes';
import { solicitudesRouter } from './modules/solicitudes/solicitudes.routes';
import { usuariosRouter } from './modules/usuarios/usuarios.routes';

export function crearApp() {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', 1);

  app.use(helmet());
  // En AWS: solo lo que llega por nuestra distribución de CloudFront (cabecera secreta).
  if (env.CLOUDFRONT_ORIGIN_SECRET) app.use(soloDesdeCloudFront(env.CLOUDFRONT_ORIGIN_SECRET));
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true, // para la cookie del refresh token
      // PUT: configuración de la agenda y de la reserva, y permisos de un rol.
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      // El front lee el nombre de las descargas (exportaciones CSV).
      exposedHeaders: ['Content-Disposition'],
    }),
  );
  // Límite general de 200 KB; las firmas de la matrícula llevan el suyo (matricula.routes.ts).
  const json = express.json({ limit: '200kb' });
  app.use((req, res, next) => (req.method === 'POST' && esRutaDeFirma(req.path) ? next() : json(req, res, next)));
  app.use(cookieParser());
  if (env.NODE_ENV !== 'test') app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' } }));

  app.get('/health', async (_req, res) => {
    await db.execute(sql`select 1`);
    res.json({ ok: true });
  });

  const api = Router();
  api.use('/auth', authRouter);
  api.use('/public', publicoRouter);

  // Todo lo demás requiere sesión. Se exige por prefijo, no en la raíz: así una ruta
  // que no existe responde 404 y no 401 (un 401 cierra la sesión en el front).
  const privados: [string, Router][] = [
    ['/solicitudes', solicitudesRouter],
    ['/agenda', agendaRouter],
    ['/entrevistas', entrevistasRouter],
    ['/usuarios', usuariosRouter],
    ['/roles', rolesRouter],
    ['/comunicaciones', comunicacionesRouter],
    ['/catalogo', catalogoRouter],
    ['/reservas', reservasRouter],
    ['/cobros', cobrosRouter],
    ['/alumnado', alumnadoRouter],
    ['/matriculas', matriculasRouter],
    ['/interesados', crmRouter],
    ['/indicadores', indicadoresRouter],
    ['/calendario', calendarioRouter],
    ['/dashboard', dashboardRouter],
  ];
  for (const [ruta, router] of privados) api.use(ruta, requireAuth, router);

  app.use('/api', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
