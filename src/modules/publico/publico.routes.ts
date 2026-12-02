import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { badRequest } from '../../lib/errors';
import { unFichero } from '../../middleware/subida';
import { v, validate } from '../../middleware/validate';
import { viasPublicas } from '../catalogo/catalogo.routes';
import * as citacion from '../citacion/citacion.service';
import { altaPublica, altaPublicaBody } from '../crm/crm.service';
import * as documentosSrv from '../documentos/documentos.service';
import { matriculaPublicaRouter } from '../matricula/matricula.routes';
import * as solicitudesSrv from '../solicitudes/solicitudes.service';
import { completarBody, solicitudPublicaBody, tokenParam } from '../solicitudes/solicitudes.schemas';
import { despertarCalendario } from '../calendario/sincronizacion';
import * as enlaceEntrevistadora from '../entrevistas/enlace-entrevistadora';
import { actualizarEntrevistaBody } from '../entrevistas/entrevistas.service';

/**
 * Rutas sin login para la familia:
 *  - formulario "Albaydar Solicitud"
 *  - completar la solicitud desde el enlace
 *  - página "Albaydar Cita" (elegir fecha, otra franja, notas, .ics)
 * y la ficha de la entrevista desde el enlace de la entrevistadora.
 */
export const publicoRouter = Router();

const mensajeLimite = { error: { code: 'DEMASIADAS_PETICIONES', message: 'Demasiadas peticiones. Inténtalo de nuevo en unos minutos.' } };
const limiteEnvio = rateLimit({ windowMs: 60 * 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, message: mensajeLimite });
// El formulario «Pide información» se rellena también en ferias con el QR, varias personas desde
// la misma wifi: un límite algo más holgado que el de las solicitudes.
const limiteInteresados = rateLimit({ windowMs: 60 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: mensajeLimite });
const limiteEnlace = rateLimit({ windowMs: 15 * 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false, message: mensajeLimite });

// Los enlaces personales no deben quedar en cachés intermedias ni en el Referer.
publicoRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

/** Matrícula digital desde el enlace de la familia (límites propios, por enlace). */
publicoRouter.use('/matricula', matriculaPublicaRouter);

publicoRouter.get('/vias', async (_req, res) => {
  res.json(await viasPublicas());
});

/** Formulario público de captación. */
/**
 * Formulario «Pide información» (19/11/2026): el destino de las campañas y los QR. Crea el
 * interesado en Captación (o lo apunta en el que ya había) y responde siempre 201 `{ recibido }`.
 */
publicoRouter.post('/interesados', limiteInteresados, validate({ body: altaPublicaBody }), async (req, res) => {
  await altaPublica(v<typeof altaPublicaBody>(req, 'body'));
  res.status(201).json({ recibido: true });
});

publicoRouter.post('/solicitudes', limiteEnvio, validate({ body: solicitudPublicaBody }), async (req, res) => {
  const body = v<typeof solicitudPublicaBody>(req, 'body');
  res.status(201).json(await solicitudesSrv.crearDesdeWeb(body, req.ip));
});

publicoRouter.get('/solicitudes/completar/:token', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  res.json(await solicitudesSrv.verCompletar(v<typeof tokenParam>(req, 'params').token));
});

publicoRouter.patch('/solicitudes/completar/:token', limiteEnvio, validate({ params: tokenParam, body: completarBody }), async (req, res) => {
  res.json(await solicitudesSrv.enviarCompletar(v<typeof tokenParam>(req, 'params').token, v<typeof completarBody>(req, 'body')));
});

// ── Cita ────────────────────────────────────────────────────────────────────

/** La hora elegida entre los huecos libres (GET /citas/:token/huecos). */
const elegirBody = z.object({ inicio: z.iso.datetime({ offset: true, error: 'Fecha y hora no válidas.' }) });
const otraFranjaBody = z.object({
  franja: z.string().trim().max(500).optional().nullable(),
  prefiereLlamada: z.boolean().default(false),
});

publicoRouter.get('/citas/:token', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  res.json(await citacion.verCita(v<typeof tokenParam>(req, 'params').token));
});

/** Los huecos libres para elegir (jornada, sala y calendario de las entrevistadoras; B1, 25/11/2026). */
publicoRouter.get('/citas/:token/huecos', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  res.json(await citacion.huecosFamilia(v<typeof tokenParam>(req, 'params').token));
});

publicoRouter.post('/citas/:token/elegir', limiteEnlace, validate({ params: tokenParam, body: elegirBody }), async (req, res) => {
  const r = await citacion.elegir(v<typeof tokenParam>(req, 'params').token, v<typeof elegirBody>(req, 'body').inicio);
  despertarCalendario();
  res.json(r);
});

const cancelarCitaBody = z.object({ motivo: z.string().trim().max(500).optional().nullable() });

/** La familia cancela su cita confirmada (desde el recordatorio del día antes o su enlace). */
publicoRouter.post('/citas/:token/cancelar', limiteEnlace, validate({ params: tokenParam, body: cancelarCitaBody }), async (req, res) => {
  const r = await citacion.cancelarPorFamilia(v<typeof tokenParam>(req, 'params').token, v<typeof cancelarCitaBody>(req, 'body').motivo ?? null);
  despertarCalendario();
  res.json(r);
});

publicoRouter.post('/citas/:token/otra-franja', limiteEnlace, validate({ params: tokenParam, body: otraFranjaBody }), async (req, res) => {
  const b = v<typeof otraFranjaBody>(req, 'body');
  const r = await citacion.pedirOtraFranja(v<typeof tokenParam>(req, 'params').token, b.franja ?? null, b.prefiereLlamada);
  despertarCalendario();
  res.json(r);
});

/** "Añadir a mi calendario" → entrevista-albaydar.ics */
publicoRouter.get('/citas/:token/ics', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  const ics = await citacion.icsDeToken(v<typeof tokenParam>(req, 'params').token);
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="entrevista-albaydar.ics"');
  res.send(ics);
});


/** Boletín de notas: multipart/form-data con el campo "archivo". Reemplaza el anterior. */
publicoRouter.post('/citas/:token/notas', limiteEnvio, validate({ params: tokenParam }), unFichero, async (req, res) => {
  if (!req.file) throw badRequest('FALTA_ARCHIVO', 'Adjunta el boletín de notas.');
  const s = await citacion.solicitudDeToken(v<typeof tokenParam>(req, 'params').token);
  res.status(201).json(await documentosSrv.subirNotas(s, req.file));
});

publicoRouter.delete('/citas/:token/notas', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  const s = await citacion.solicitudDeToken(v<typeof tokenParam>(req, 'params').token);
  await documentosSrv.quitarNotas(s);
  res.status(204).end();
});

// ── Ficha de la entrevista, desde el enlace de la entrevistadora (27/11/2026) ──

publicoRouter.get('/entrevistadora/:token', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  res.json(await enlaceEntrevistadora.verEnlace(v<typeof tokenParam>(req, 'params').token));
});

/** Ficha, nota y resultado (REALIZADA / NO_PRESENTADA), con las mismas reglas que en la plataforma. */
publicoRouter.patch('/entrevistadora/:token', limiteEnlace, validate({ params: tokenParam, body: actualizarEntrevistaBody }), async (req, res) => {
  res.json(await enlaceEntrevistadora.actualizarDesdeEnlace(v<typeof tokenParam>(req, 'params').token, v<typeof actualizarEntrevistaBody>(req, 'body')));
});

/** El boletín de notas que subió la familia. */
publicoRouter.get('/entrevistadora/:token/boletin', limiteEnlace, validate({ params: tokenParam }), async (req, res) => {
  const { doc, datos } = await enlaceEntrevistadora.boletinDesdeEnlace(v<typeof tokenParam>(req, 'params').token);
  res.setHeader('Content-Type', doc.mime);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(doc.nombreOriginal)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(datos);
});
