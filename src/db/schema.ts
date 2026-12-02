// ─────────────────────────────────────────────────────────────────────────────
//  Albaydar · Esquema de base de datos (PostgreSQL + Drizzle ORM)
//
//  Alcance de esta fase: autenticación + primera parte del flujo de admisión
//  (captación pública → revisión → pedir que complete → citación → entrevista).
//  Matrícula, cobros, evaluación y comunicaciones quedan para fases siguientes.
//
//  Cambios en este archivo → `npm run db:generate` crea la migración SQL en
//  /drizzle, que se versiona en git y se aplica con `npm run db:migrate`.
// ─────────────────────────────────────────────────────────────────────────────
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Bytes (PNG de las firmas). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const creado = () => ts('created_at').notNull().defaultNow();
const actualizado = () =>
  ts('updated_at')
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// ── Enumerados ──────────────────────────────────────────────────────────────

export const familiaViaEnum = pgEnum('familia_via', [
  'BACHILLERATO',
  'CICLOS_CONCERTADOS_GM',
  'CICLOS_CONCERTADOS_GS',
  'CICLOS_PRIVADOS_GS',
]);

export const estadoSolicitudEnum = pgEnum('estado_solicitud', [
  'RECIBIDA', //               entra desde el formulario público
  'EN_REVISION', //            secretaría la revisa
  'PENDIENTE_COMPLETAR', //    se pidió a la familia que complete datos
  'CITACION_ENVIADA', //       huecos propuestos; la familia aún no elige
  'OTRA_FRANJA_SOLICITADA', // la familia pidió otra franja
  'ENTREVISTA_PROGRAMADA', //  la familia confirmó un hueco
  'ENTREVISTA_REALIZADA', //   pendiente de decisión
  'EN_ESPERA', //              lista de espera (correo automático de seguimiento)
  'ADMITIDA', //               → correo con datos bancarios para la reserva (fase 03)
  'NO_ADMITIDA',
  'PLAZA_RESERVADA', //        lo moverá el módulo de cobros (fase 03)
  'MATRICULADA', //            lo moverá el módulo de matrícula (fase 04)
  'DESCARTADA', //             baja, duplicada, desiste…
]);

/** Canal por el que llega la solicitud (filtro "Origen" del pipeline). */
export const canalSolicitudEnum = pgEnum('canal_solicitud', [
  'SOLICITUD_WEB',
  'TELEFONO',
  'PRESENCIAL',
  'PUERTAS_ABIERTAS',
  'HERMANA_EN_EL_CENTRO',
]);

export const tipoDocumentoEnum = pgEnum('tipo_documento', ['BOLETIN_NOTAS']);

/**
 * Estado de una franja ocupada en la agenda del equipo directivo.
 * La disponibilidad no se guarda: es la jornada laboral menos las franjas activas.
 */
export const estadoFranjaEnum = pgEnum('estado_franja', [
  'RESERVADA', //  propuesta a una familia; bloqueada hasta que elija (o caduque)
  'CONFIRMADA', // la familia la eligió: es una entrevista
  'BLOQUEADA', //  bloqueo manual (reunión, festivo…)
  'LIBERADA', //   ya no ocupa la agenda (histórico)
]);

export const estadoPlantillaEnum = pgEnum('estado_plantilla', ['ACTIVADA', 'BORRADOR']);

export const estadoPropuestaEnum = pgEnum('estado_propuesta', [
  'PENDIENTE',
  'CONFIRMADA',
  'OTRA_FRANJA',
  'ANULADA',
  'CADUCADA',
  'CANCELADA', // la familia canceló la cita desde su enlace (el enlace sigue sirviendo para verlo)
]);

export const estadoEntrevistaEnum = pgEnum('estado_entrevista', [
  'PROGRAMADA', //  "Confirmada" en el calendario
  'REPROGRAMADA',
  'REALIZADA',
  'NO_PRESENTADA',
  'CANCELADA',
]);

export const propositoTokenEnum = pgEnum('proposito_token', ['ELEGIR_CITA', 'COMPLETAR_SOLICITUD']);

export const estadoCorreoEnum = pgEnum('estado_correo', ['PENDIENTE', 'ENVIANDO', 'ENVIADO', 'ERROR']);

/** Reserva de plaza tras la admisión (fase 03). */
export const estadoReservaEnum = pgEnum('estado_reserva', [
  'PENDIENTE', // esperando el pago
  'PAGADA', //    cobrada por completo → la solicitud pasa a PLAZA_RESERVADA
  'VENCIDA', //   pasó el plazo sin pagar; secretaría decide qué hacer
  'ANULADA', //   cambio de decisión o descartada
]);

/** De momento solo la reserva; el resto de conceptos llega con la fase de cobros completa. */
export const conceptoCobroEnum = pgEnum('concepto_cobro', ['RESERVA_PLAZA']);
export const metodoPagoEnum = pgEnum('metodo_pago', ['TRANSFERENCIA', 'EFECTIVO']);

/** Expediente del alumnado. Etiquetas del mockup: ver modules/alumnado/dominio.ts. */
export const estadoAlumnaEnum = pgEnum('estado_alumna', [
  'RESERVA', //     plaza reservada y pagada; la matrícula aún no ha empezado
  'EN_PROCESO', //  matrícula en curso (también el alumnado que asigna la Junta)
  'MATRICULADA', // alumna del centro
  'BAJA',
]);

/** De dónde sale el expediente. */
export const origenAlumnaEnum = pgEnum('origen_alumna', ['ADMISION', 'MANUAL', 'SENECA']);

/**
 * Resultado del curso según las actas (ajuste A7, respuesta del centro del 11/11/2026):
 * en 1º promociona o repite; en 2º titula o repite. null = sin decidir.
 */
export const resultadoCursoEnum = pgEnum('resultado_curso', ['PROMOCIONA', 'REPITE', 'TITULA']);

export const tipoEventoAlumnaEnum = pgEnum('tipo_evento_alumna', ['ALTA', 'EDICION', 'ESTADO', 'BAJA', 'REACTIVADA', 'NOTA', 'NOTIFICACION']);

/** A quién va una notificación masiva (Comunicaciones › Notificaciones, 20/11/2026). */
export const destinatariosNotificacionEnum = pgEnum('destinatarios_notificacion', ['FAMILIAS', 'ALUMNADO', 'AMBOS']);

/** Matrícula digital (fase 04): ver docs/matricula.md. */
export const estadoMatriculaEnum = pgEnum('estado_matricula', [
  'BORRADOR', //  la familia o secretaría la rellenan
  'ENVIADA', //   completa y enviada; la familia ya no la edita
  'EXPORTADA', // cargada en Séneca: la alumna queda matriculada
]);

/** FAMILIA: todo el asistente. PROGENITOR: solo leer y firmar sus huecos (docs/matricula.md, punto 3). */
export const alcanceEnlaceEnum = pgEnum('alcance_enlace', ['FAMILIA', 'PROGENITOR']);

/** Mandatos SEPA (docs/matricula.md, punto 4): la orden de la vía y la de AlbaydarPLUS. */
export const tipoMandatoEnum = pgEnum('tipo_mandato', ['SEPA', 'PLUS']);
/** RCUR: recurrente (mensualidades; el primer cargo de la remesa irá como FRST). OOFF: cargo único. */
export const secuenciaMandatoEnum = pgEnum('secuencia_mandato', ['RCUR', 'OOFF']);
export const estadoMandatoEnum = pgEnum('estado_mandato', ['VIGENTE', 'ANULADO']);

// CRM básico (18/11/2026): embudo de captación de Luis Fdo. (documento «Embudo de captación y
// matriculación de leads»). Etapas 1 y 2 del embudo, nutrición y perdido; de la 3 en adelante es
// la solicitud.
export const estadoInteresadoEnum = pgEnum('estado_interesado', [
  'NUEVO', //       acaba de entrar: llamar antes de 24 h
  'CONTACTADO', //  contactado y cualificado (ficha de nivel 2, A/B/C)
  'NUTRICION', //   sin respuesta o lo aplaza
  'SOLICITUD', //   pasó a solicitud de admisión
  'PERDIDO', //     con motivo obligatorio
]);
/** Canales de entrada del documento del embudo. */
export const origenInteresadoEnum = pgEnum('origen_interesado', [
  'REDES',
  'WEB',
  'TELEFONO',
  'EMAIL',
  'FERIA',
  'PORTAL',
  'RECOMENDACION',
]);
/** Motivo de pérdida: lista cerrada del documento del embudo. */
export const motivoPerdidaEnum = pgEnum('motivo_perdida', [
  'PRECIO',
  'ELIGIO_PUBLICO',
  'OTRO_PRIVADO',
  'SIN_REQUISITOS',
  'NO_CONTESTA',
  'NO_INTERESA',
]);
export const tipoEventoInteresadoEnum = pgEnum('tipo_evento_interesado', [
  'ALTA',
  'EDICION',
  'LLAMADA',
  'NOTA',
  'ESTADO',
  'CORREO',
  'SOLICITUD',
]);

// ── Usuarios internos y sesiones ────────────────────────────────────────────

export const usuarios = pgTable('usuarios', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Siempre en minúsculas (se normaliza en la aplicación). */
  email: text('email').notNull().unique(),
  nombre: text('nombre').notNull(),
  passwordHash: text('password_hash').notNull(),
  /** Códigos de la tabla `roles` (DIRECCION, ADMINISTRACION, SECRETARIA, COMERCIAL). */
  roles: text('roles').array().notNull().default(sql`'{}'::text[]`),
  activo: boolean('activo').notNull().default(true),
  ultimoAcceso: ts('ultimo_acceso'),
  intentosFallidos: integer('intentos_fallidos').notNull().default(0),
  bloqueadoHasta: ts('bloqueado_hasta'),
  createdAt: creado(),
  updatedAt: actualizado(),
});

/**
 * Roles del centro. Los cuatro perfiles acordados con el cliente vienen de serie;
 * Dirección es superadministrador y puede cambiar los permisos del resto.
 */
export const roles = pgTable('roles', {
  codigo: text('codigo').primaryKey(),
  nombre: text('nombre').notNull(),
  descripcion: text('descripcion'),
  /** Tiene todos los permisos y no se le pueden quitar. */
  esSuperadmin: boolean('es_superadmin').notNull().default(false),
  /** Claves del catálogo de permisos (p. ej. "solicitudes.editar"). */
  permisos: text('permisos').array().notNull().default(sql`'{}'::text[]`),
  orden: integer('orden').notNull().default(0),
  updatedAt: actualizado(),
});

/** Ajustes editables desde Configuración (horario de la agenda, etc.). */
export const ajustes = pgTable('ajustes', {
  clave: text('clave').primaryKey(),
  valor: jsonb('valor').notNull(),
  actualizadoPorId: uuid('actualizado_por_id').references(() => usuarios.id),
  updatedAt: actualizado(),
});

/**
 * Refresh tokens con rotación: cada uso emite uno nuevo y revoca el anterior.
 * Si alguien reutiliza un token ya rotado se revoca toda la `familia` (sesión).
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    usuarioId: uuid('usuario_id')
      .notNull()
      .references(() => usuarios.id, { onDelete: 'cascade' }),
    familia: uuid('familia').notNull(),
    /** SHA-256 del token; el token en claro nunca se guarda. */
    tokenHash: text('token_hash').notNull().unique(),
    expiraEn: ts('expira_en').notNull(),
    revocadoEn: ts('revocado_en'),
    reemplazadoPor: uuid('reemplazado_por'),
    userAgent: text('user_agent'),
    ip: text('ip'),
    createdAt: creado(),
  },
  (t) => [index('refresh_tokens_usuario_idx').on(t.usuarioId), index('refresh_tokens_familia_idx').on(t.familia)],
);

// ── Catálogo: vías (familia + curso) ────────────────────────────────────────

export const vias = pgTable(
  'vias',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familia: familiaViaEnum('familia').notNull(),
    curso: integer('curso').notNull(),
    nombre: text('nombre').notNull(),
    cursoEscolar: text('curso_escolar').notNull(), // "2027-2028"
    plazas: integer('plazas').notNull(),
    /** GS concertado: el cupo lo asigna la Junta y no se calcula plazas libres. */
    plazasAsignadasPorJunta: boolean('plazas_asignadas_por_junta').notNull().default(false),
    activa: boolean('activa').notNull().default(true),
  },
  (t) => [
    unique('vias_familia_curso_escolar_uq').on(t.familia, t.curso, t.cursoEscolar),
    check('vias_curso_chk', sql`${t.curso} in (1, 2)`),
    check('vias_plazas_chk', sql`${t.plazas} >= 0`),
  ],
);

// ── Catálogo de ciclos de FP (A6) ───────────────────────────────────────────

/**
 * Los ciclos que imparte el centro, cada uno de una familia de vías de ciclos (GM concertado,
 * GS concertado o GS privado). La solicitud de una vía de ciclos lleva el suyo. El catálogo
 * se carga por migración; las plazas por ciclo llegan en una segunda entrega.
 */
export const ciclos = pgTable(
  'ciclos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familia: familiaViaEnum('familia').notNull(),
    nombre: text('nombre').notNull(),
    orden: integer('orden').notNull().default(0),
    activo: boolean('activo').notNull().default(true),
  },
  (t) => [unique('ciclos_familia_nombre_uq').on(t.familia, t.nombre), check('ciclos_familia_chk', sql`${t.familia} <> 'BACHILLERATO'`)],
);

/**
 * Plazas de cada ciclo en una vía de ciclos (A6, entrega 2): la vía fija el curso y el curso
 * escolar. Las plazas de la vía son la suma de las de sus ciclos (`sumarPlazasVia`).
 */
export const plazasCiclo = pgTable(
  'plazas_ciclo',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    viaId: uuid('via_id')
      .notNull()
      .references(() => vias.id, { onDelete: 'cascade' }),
    cicloId: uuid('ciclo_id')
      .notNull()
      .references(() => ciclos.id),
    plazas: integer('plazas').notNull(),
  },
  (t) => [unique('plazas_ciclo_via_ciclo_uq').on(t.viaId, t.cicloId), check('plazas_ciclo_plazas_chk', sql`${t.plazas} >= 0`)],
);

// ── Entrevistadoras (lista de Configuración) ────────────────────────────────

/**
 * Personas que hacen las entrevistas (correo del centro, 11/11/2026). No entran en la plataforma:
 * se asignan como responsables de una solicitud junto al personal. El correo, si se tiene, servirá
 * para su calendario (B1).
 */
export const accesoCalendarioEnum = pgEnum('acceso_calendario', ['ESCRITURA', 'LECTURA', 'SOLO_OCUPADO', 'SIN_ACCESO', 'ERROR']);

export const entrevistadores = pgTable('entrevistadores', {
  id: uuid('id').primaryKey().defaultRandom(),
  nombre: text('nombre').notNull(),
  email: text('email'),
  activo: boolean('activo').notNull().default(true),
  orden: integer('orden').notNull().default(0),
  /**
   * Google Calendar (B1, 24/11/2026): el ID de su calendario (su correo de Google o
   * «…@group.calendar.google.com»). Sin él, no se mira su calendario.
   */
  calendarioId: text('calendario_id'),
  /** Resultado de la última comprobación («Probar conexión»); null = sin comprobar. */
  calendarioAcceso: accesoCalendarioEnum('calendario_acceso'),
  calendarioComprobadoEn: ts('calendario_comprobado_en'),
  /** Si la comprobación falló, por qué (en español, para secretaría). */
  calendarioError: text('calendario_error'),
  createdAt: creado(),
});

// ── Familias conocidas (para "familia ya vinculada") ────────────────────────

export const familias = pgTable('familias', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  telefono: text('telefono'),
  nombre: text('nombre').notNull(),
  /**
   * Texto del vínculo mientras no exista el módulo de Alumnado
   * (p. ej. "Hermana en 2º Bachillerato · Clara Márquez Peña").
   */
  vinculo: text('vinculo'),
  createdAt: creado(),
  updatedAt: actualizado(),
});

// ── Solicitudes de admisión ─────────────────────────────────────────────────

export const solicitudes = pgTable(
  'solicitudes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Código legible para la familia: B-2026-0001 (Bachillerato) o C-2026-0001 (Ciclos); las antiguas, SOL-2026-0001. */
    codigo: text('codigo').notNull().unique(),
    estado: estadoSolicitudEnum('estado').notNull().default('RECIBIDA'),
    viaId: uuid('via_id')
      .notNull()
      .references(() => vias.id),
    familiaId: uuid('familia_id').references(() => familias.id),
    /** Ciclo que pide (A6): obligatorio en las vías de ciclos al dar de alta; null en Bachillerato y en las antiguas. */
    cicloId: uuid('ciclo_id').references(() => ciclos.id),

    // Alumna
    alumnaNombre: text('alumna_nombre').notNull(),
    alumnaApellidos: text('alumna_apellidos').notNull(),
    /** Obligatorio en el formulario web; puede faltar en altas telefónicas. */
    centroProcedencia: text('centro_procedencia'),
    /** "Modalidad que le interesa" (Ciencias, Marketing y publicidad…). */
    modalidadInteres: text('modalidad_interes'),
    esAlumnaNueva: boolean('es_alumna_nueva').notNull().default(true),

    // Origen
    canal: canalSolicitudEnum('canal').notNull().default('SOLICITUD_WEB'),
    /** Plaza asignada por la Junta de Andalucía (SNEC) en lugar de vía propia. */
    asignadaSnec: boolean('asignada_snec').notNull().default(false),

    // Contacto: "Madre, padre o tutor"
    tutorNombre: text('tutor_nombre').notNull(),
    email: text('email').notNull(),
    telefono: text('telefono').notNull(),

    consentimientoPrivacidad: boolean('consentimiento_privacidad').notNull(),
    consentimientoEn: ts('consentimiento_en').notNull(),

    // Gestión interna
    observacionesInternas: text('observaciones_internas'),
    /** Resultado de las cinco comprobaciones de la última revisión. */
    revision: jsonb('revision').$type<import('../modules/solicitudes/revision').ResultadoRevision>(),
    revisadaEn: ts('revisada_en'),
    /** Cuándo entró en lista de espera: ordena las posiciones dentro de cada vía. */
    enEsperaDesde: ts('en_espera_desde'),
    /** Campos pedidos en el último "Pedir que complete". */
    camposPendientes: text('campos_pendientes').array().notNull().default(sql`'{}'::text[]`),

    ipOrigen: text('ip_origen'),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    index('solicitudes_estado_idx').on(t.estado),
    index('solicitudes_via_estado_idx').on(t.viaId, t.estado),
    index('solicitudes_email_idx').on(t.email),
    index('solicitudes_created_idx').on(t.createdAt),
    check('solicitudes_consentimiento_chk', sql`${t.consentimientoPrivacidad} = true`),
  ],
);

/** Historial auditable de todo lo que le pasa a una solicitud. */
/**
 * Responsables de una solicitud (16/11/2026): uno o varios, del personal de la plataforma o de la
 * lista de entrevistadoras. Cada fila es de uno de los dos.
 */
export const solicitudResponsables = pgTable(
  'solicitud_responsables',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id, { onDelete: 'cascade' }),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    entrevistadorId: uuid('entrevistador_id').references(() => entrevistadores.id),
    orden: integer('orden').notNull().default(0),
  },
  (t) => [
    unique('solicitud_responsables_usuario_uq').on(t.solicitudId, t.usuarioId),
    unique('solicitud_responsables_entrevistador_uq').on(t.solicitudId, t.entrevistadorId),
    check('solicitud_responsables_uno_chk', sql`(${t.usuarioId} is null) <> (${t.entrevistadorId} is null)`),
    index('solicitud_responsables_solicitud_idx').on(t.solicitudId),
  ],
);

export const solicitudEventos = pgTable(
  'solicitud_eventos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id, { onDelete: 'cascade' }),
    tipo: text('tipo').notNull(),
    deEstado: estadoSolicitudEnum('de_estado'),
    aEstado: estadoSolicitudEnum('a_estado'),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    /** usuario | familia | sistema */
    actor: text('actor').notNull().default('usuario'),
    detalle: jsonb('detalle').$type<Record<string, unknown>>(),
    createdAt: creado(),
  },
  (t) => [
    index('solicitud_eventos_solicitud_idx').on(t.solicitudId, t.createdAt),
    index('solicitud_eventos_tipo_idx').on(t.tipo, t.createdAt),
  ],
);

/** Aviso "la familia ya eligió fecha": qué respuestas ha visto ya cada usuario. */
export const eventosVistos = pgTable(
  'eventos_vistos',
  {
    usuarioId: uuid('usuario_id')
      .notNull()
      .references(() => usuarios.id, { onDelete: 'cascade' }),
    eventoId: uuid('evento_id')
      .notNull()
      .references(() => solicitudEventos.id, { onDelete: 'cascade' }),
    vistoEn: ts('visto_en').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.usuarioId, t.eventoId] })],
);

// ── Agenda del equipo directivo y citación ──────────────────────────────────

/** Propuesta de cita: de 1 a 3 huecos enviados a la familia de una solicitud. */
export const propuestasCita = pgTable(
  'propuestas_cita',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id, { onDelete: 'cascade' }),
    estado: estadoPropuestaEnum('estado').notNull().default('PENDIENTE'),
    enviadaPorId: uuid('enviada_por_id').references(() => usuarios.id),
    mensaje: text('mensaje'),
    /** "Ninguna me encaja": franja que propone la familia y si prefiere que la llamen. */
    franjaSolicitada: text('franja_solicitada'),
    prefiereLlamada: boolean('prefiere_llamada').notNull().default(false),
    /** Duración de cada franja propuesta: una de las de la agenda (30, 45 o 60 minutos de serie). */
    duracionMin: integer('duracion_min').notNull().default(45),
    respondidaEn: ts('respondida_en'),
    /** Momento en que la familia aceptó una franja: puede cambiarla durante las 24 h siguientes. */
    confirmadaEn: ts('confirmada_en'),
    /** Recordatorio "si no responde en 3 días". */
    recordatorioEnviadoEn: ts('recordatorio_enviado_en'),
    expiraEn: ts('expira_en').notNull(),
    createdAt: creado(),
  },
  (t) => [
    index('propuestas_solicitud_idx').on(t.solicitudId),
    index('propuestas_estado_created_idx').on(t.estado, t.createdAt),
  ],
);

/**
 * Quién hace la entrevista de cada propuesta (Google Calendar, B1, 24/11/2026): se eligen al citar
 * (de partida, las entrevistadoras responsables de la solicitud). Sin filas: «Equipo directivo».
 */
export const propuestaEntrevistadores = pgTable(
  'propuesta_entrevistadores',
  {
    propuestaId: uuid('propuesta_id')
      .notNull()
      .references(() => propuestasCita.id, { onDelete: 'cascade' }),
    entrevistadorId: uuid('entrevistador_id')
      .notNull()
      .references(() => entrevistadores.id),
  },
  (t) => [primaryKey({ columns: [t.propuestaId, t.entrevistadorId] }), index('propuesta_entrevistadores_entrevistador_idx').on(t.entrevistadorId)],
);

/**
 * Franjas ocupadas de la agenda del equipo directivo.
 * Restricción EXCLUDE (en la migración): dos franjas activas nunca se solapan,
 * así que es imposible dar la misma hora a dos familias aunque lo intenten a la vez.
 */
export const franjasAgenda = pgTable(
  'franjas_agenda',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    inicio: ts('inicio').notNull(),
    fin: ts('fin').notNull(),
    estado: estadoFranjaEnum('estado').notNull(),
    /** Si viene de una propuesta, a cuál pertenece y en qué orden se mostró. */
    propuestaId: uuid('propuesta_id').references(() => propuestasCita.id, { onDelete: 'cascade' }),
    orden: integer('orden'),
    /** Bloqueos manuales: motivo visible en la agenda. */
    motivo: text('motivo'),
    creadoPorId: uuid('creado_por_id').references(() => usuarios.id),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    index('franjas_inicio_idx').on(t.inicio),
    index('franjas_propuesta_idx').on(t.propuestaId),
    check('franjas_rango_chk', sql`${t.fin} > ${t.inicio}`),
  ],
);

/**
 * Google Calendar (B1, 24/11/2026): el evento que la plataforma tiene puesto en el calendario de
 * cada entrevistadora por cada fecha de una propuesta (provisional mientras la familia decide;
 * definitivo, la elegida). Se borra con la franja liberada.
 */
export const eventosCalendario = pgTable(
  'eventos_calendario',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    propuestaId: uuid('propuesta_id')
      .notNull()
      .references(() => propuestasCita.id, { onDelete: 'cascade' }),
    franjaId: uuid('franja_id')
      .notNull()
      .references(() => franjasAgenda.id, { onDelete: 'cascade' }),
    entrevistadorId: uuid('entrevistador_id')
      .notNull()
      .references(() => entrevistadores.id),
    /** En qué calendario está (si la entrevistadora cambia de calendario, se mueve). */
    calendarioId: text('calendario_id').notNull(),
    googleEventoId: text('google_evento_id').notNull(),
    /** Huella de lo que se mandó (título, horas, provisional…): si cambia, se actualiza. */
    firma: text('firma').notNull(),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [unique('eventos_calendario_franja_entrevistador_uq').on(t.franjaId, t.entrevistadorId), index('eventos_calendario_propuesta_idx').on(t.propuestaId)],
);

/**
 * Cola de propuestas cuyos eventos de Google hay que revisar. La llena un disparador de la base de
 * datos al cambiar sus franjas o sus entrevistadoras; la vacía la tarea de calendario, con reintentos.
 */
export const calendarioPendientes = pgTable('calendario_pendientes', {
  propuestaId: uuid('propuesta_id')
    .primaryKey()
    .references(() => propuestasCita.id, { onDelete: 'cascade' }),
  pedidaEn: ts('pedida_en').notNull().defaultNow(),
  intentos: integer('intentos').notNull().default(0),
  proximoIntento: ts('proximo_intento').notNull().defaultNow(),
  ultimoError: text('ultimo_error'),
});

export const entrevistas = pgTable(
  'entrevistas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id, { onDelete: 'cascade' }),
    propuestaId: uuid('propuesta_id')
      .unique()
      .references(() => propuestasCita.id),
    /** Franja de la agenda que ocupa. Se suelta (null) si la entrevista se cancela. */
    franjaId: uuid('franja_id')
      .unique()
      .references(() => franjasAgenda.id),
    inicio: ts('inicio').notNull(),
    fin: ts('fin').notNull(),
    lugar: text('lugar').notNull(),
    modalidad: text('modalidad').notNull().default('PRESENCIAL'),
    estado: estadoEntrevistaEnum('estado').notNull().default('PROGRAMADA'),
    notas: text('notas'),
    /** Ficha de la entrevista (la de la solicitud en papel): ver modules/entrevistas/ficha.ts. Las observaciones son `notas`. */
    ficha: jsonb('ficha').$type<import('../modules/entrevistas/ficha').Ficha>(),
    /** Versión de la invitación .ics: sube en cada cambio de fecha. */
    secuenciaIcs: integer('secuencia_ics').notNull().default(0),
    /** Recordatorio "el día antes" a la familia. */
    recordatorioEnviadoEn: ts('recordatorio_enviado_en'),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    index('entrevistas_inicio_idx').on(t.inicio),
    index('entrevistas_estado_inicio_idx').on(t.estado, t.inicio),
    check('entrevistas_presencial_chk', sql`${t.modalidad} = 'PRESENCIAL'`),
  ],
);

/**
 * Enlace de la entrevistadora (acordado el 27/11/2026). 10 minutos antes de la cita le llega un
 * correo con un enlace, sin login (las entrevistadoras no entran en la plataforma), para
 * rellenar la ficha y registrar el resultado o «No se presentó». Hay una fila por cita,
 * entrevistadora y hora avisada: si la cita cambia de hora, se avisa otra vez y el enlace
 * anterior sigue valiendo. Del token solo se guarda el hash.
 */
export const enlacesEntrevistadora = pgTable(
  'enlaces_entrevistadora',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entrevistaId: uuid('entrevista_id')
      .notNull()
      .references(() => entrevistas.id, { onDelete: 'cascade' }),
    entrevistadorId: uuid('entrevistador_id')
      .notNull()
      .references(() => entrevistadores.id),
    /** Hora de inicio de la cita cuando se avisó. */
    inicioAvisado: ts('inicio_avisado').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiraEn: ts('expira_en').notNull(),
    ultimoUsoEn: ts('ultimo_uso_en'),
    createdAt: creado(),
  },
  (t) => [
    unique('enlaces_entrevistadora_aviso_uq').on(t.entrevistaId, t.entrevistadorId, t.inicioAvisado),
    index('enlaces_entrevistadora_entrevista_idx').on(t.entrevistaId),
  ],
);

// ── Enlaces públicos (sin login) ────────────────────────────────────────────

/** Enlace personal enviado por correo (la familia no tiene cuenta). Solo se guarda su hash. */
export const tokensPublicos = pgTable(
  'tokens_publicos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    proposito: propositoTokenEnum('proposito').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id, { onDelete: 'cascade' }),
    propuestaId: uuid('propuesta_id').references(() => propuestasCita.id, { onDelete: 'cascade' }),
    expiraEn: ts('expira_en').notNull(),
    /**
     * El enlace de la cita es reutilizable: sirve para elegir, cambiar la elección
     * y subir las notas hasta el día de la entrevista. Se revoca al sustituir la
     * propuesta. El de "completar solicitud" se revoca cuando la familia la envía.
     */
    revocadoEn: ts('revocado_en'),
    ultimoUsoEn: ts('ultimo_uso_en'),
    createdAt: creado(),
  },
  (t) => [index('tokens_solicitud_proposito_idx').on(t.solicitudId, t.proposito)],
);

// ── Documentos subidos por la familia ───────────────────────────────────────

/** De momento solo el boletín de notas, que se sube desde el enlace de la cita. */
export const documentos = pgTable(
  'documentos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id, { onDelete: 'cascade' }),
    tipo: tipoDocumentoEnum('tipo').notNull(),
    nombreOriginal: text('nombre_original').notNull(),
    mime: text('mime').notNull(),
    tamano: integer('tamano').notNull(),
    /** Clave en el almacenamiento (disco local o S3); nunca una ruta pública. */
    clave: text('clave').notNull(),
    sha256: text('sha256').notNull(),
    subidoPor: text('subido_por').notNull().default('familia'),
    eliminadoEn: ts('eliminado_en'),
    createdAt: creado(),
  },
  (t) => [index('documentos_solicitud_idx').on(t.solicitudId, t.tipo)],
);

// ── Plantillas de correo (módulo Comunicaciones) ────────────────────────────

/**
 * Plantillas HTML editables, vinculadas a un evento del sistema.
 * Solo puede haber una ACTIVADA por evento (índice único parcial en la migración).
 */
export const plantillasCorreo = pgTable(
  'plantillas_correo',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Clave del catálogo de eventos (p. ej. "CITA_CONFIRMADA"). */
    evento: text('evento').notNull(),
    nombre: text('nombre').notNull(),
    asunto: text('asunto').notNull(),
    /** HTML con variables {{alumna}}, {{enlace}}… Se inserta dentro del diseño común. */
    cuerpoHtml: text('cuerpo_html').notNull(),
    estado: estadoPlantillaEnum('estado').notNull().default('BORRADOR'),
    creadoPorId: uuid('creado_por_id').references(() => usuarios.id),
    actualizadoPorId: uuid('actualizado_por_id').references(() => usuarios.id),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    index('plantillas_evento_idx').on(t.evento),
    uniqueIndex('plantillas_una_activa_por_evento_uq').on(t.evento).where(sql`${t.estado} = 'ACTIVADA'`),
  ],
);

// ── Reserva de plaza y cobros (fase 03) ─────────────────────────────────────
// Importes siempre en céntimos (30000 = 300,00 €).

/** Reserva de plaza que se crea al admitir: importe y plazo salen de ajustes.reserva. */
export const reservas = pgTable(
  'reservas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id),
    importe: integer('importe').notNull(),
    /** Último día para pagar (AAAA-MM-DD, hora de Madrid). */
    fechaLimite: date('fecha_limite', { mode: 'string' }).notNull(),
    estado: estadoReservaEnum('estado').notNull().default('PENDIENTE'),
    creadaPorId: uuid('creada_por_id').references(() => usuarios.id),
    pagadaEn: ts('pagada_en'),
    vencidaEn: ts('vencida_en'),
    anuladaEn: ts('anulada_en'),
    motivoAnulacion: text('motivo_anulacion'),
    recordatorioEnviadoEn: ts('recordatorio_enviado_en'),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    // Una sola reserva vigente por solicitud.
    uniqueIndex('reservas_vigente_uq').on(t.solicitudId).where(sql`${t.estado} <> 'ANULADA'`),
    index('reservas_estado_idx').on(t.estado, t.fechaLimite),
    check('reservas_importe_chk', sql`${t.importe} >= 0`),
  ],
);

/** Cobro registrado a mano por administración. No se borra nunca: se anula con motivo. */
export const cobros = pgTable(
  'cobros',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    solicitudId: uuid('solicitud_id')
      .notNull()
      .references(() => solicitudes.id),
    reservaId: uuid('reserva_id').references(() => reservas.id),
    concepto: conceptoCobroEnum('concepto').notNull(),
    importe: integer('importe').notNull(),
    metodo: metodoPagoEnum('metodo').notNull(),
    /** Fecha del pago (AAAA-MM-DD), no la del registro. */
    fecha: date('fecha', { mode: 'string' }).notNull(),
    /** Recibo de la serie R: R-2026-0001. */
    reciboNumero: text('recibo_numero').notNull().unique(),
    registradoPorId: uuid('registrado_por_id')
      .notNull()
      .references(() => usuarios.id),
    observaciones: text('observaciones'),
    anuladoEn: ts('anulado_en'),
    anuladoPorId: uuid('anulado_por_id').references(() => usuarios.id),
    motivoAnulacion: text('motivo_anulacion'),
    /** Comprobante que manda la familia (captura o escaneo de la transferencia): opcional. */
    comprobanteClave: text('comprobante_clave'),
    comprobanteNombre: text('comprobante_nombre'),
    comprobanteMime: text('comprobante_mime'),
    comprobanteTamano: integer('comprobante_tamano'),
    comprobanteSubidoEn: ts('comprobante_subido_en'),
    createdAt: creado(),
  },
  (t) => [
    index('cobros_solicitud_idx').on(t.solicitudId),
    index('cobros_reserva_idx').on(t.reservaId),
    index('cobros_fecha_idx').on(t.fecha),
    check('cobros_importe_chk', sql`${t.importe} > 0`),
  ],
);

// ── Correo saliente (patrón outbox) ─────────────────────────────────────────

/**
 * Los correos se encolan en la MISMA transacción que el cambio de negocio y
 * un worker los envía. Si el SMTP cae, no se pierde ni la solicitud ni el aviso.
 */
export const correosSalientes = pgTable(
  'correos_salientes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Evento que lo generó (o "PRUEBA"). */
    plantilla: text('plantilla').notNull(),
    plantillaId: uuid('plantilla_id').references(() => plantillasCorreo.id, { onDelete: 'set null' }),
    para: text('para').notNull(),
    asunto: text('asunto').notNull(),
    html: text('html').notNull(),
    texto: text('texto').notNull(),
    adjuntos: jsonb('adjuntos').$type<{ filename: string; content: string; contentType: string }[]>(),
    estado: estadoCorreoEnum('estado').notNull().default('PENDIENTE'),
    intentos: integer('intentos').notNull().default(0),
    ultimoError: text('ultimo_error'),
    programadoPara: ts('programado_para').notNull().defaultNow(),
    reclamadoEn: ts('reclamado_en'),
    enviadoEn: ts('enviado_en'),
    solicitudId: uuid('solicitud_id').references(() => solicitudes.id, { onDelete: 'set null' }),
    /** Notificación masiva de la que sale (Comunicaciones › Notificaciones). */
    notificacionId: uuid('notificacion_id').references(() => notificaciones.id, { onDelete: 'set null' }),
    createdAt: creado(),
  },
  (t) => [
    index('correos_estado_programado_idx').on(t.estado, t.programadoPara),
    index('correos_notificacion_idx').on(t.notificacionId),
  ],
);

/**
 * Aviso masivo por correo al alumnado de unos cursos o a sus familias (20/11/2026): «1º de
 * Bachillerato no tiene clase el viernes». Cada destinatario recibe su propio correo (nunca
 * todos en copia); los correos van por la cola de siempre con `notificacionId`.
 */
export const notificaciones = pgTable('notificaciones', {
  id: uuid('id').primaryKey().defaultRandom(),
  asunto: text('asunto').notNull(),
  /** Texto plano: se escapa y los saltos de línea pasan a párrafos. */
  mensaje: text('mensaje').notNull(),
  destinatarios: destinatariosNotificacionEnum('destinatarios').notNull(),
  cursoEscolar: text('curso_escolar').notNull(),
  /** Cursos elegidos: familia, curso (1 o 2) y, en ciclos, el ciclo (null = todos). */
  grupos: jsonb('grupos').$type<{ familia: string; curso: number; ciclo: string | null }[]>().notNull(),
  alumnas: integer('alumnas').notNull(),
  correos: integer('correos').notNull(),
  enviadaPorId: uuid('enviada_por_id').references(() => usuarios.id),
  createdAt: creado(),
});

/** Contador transaccional para códigos legibles (B-2026-0001, R-2026-0001) sin carreras. */
export const secuencias = pgTable('secuencias', {
  clave: text('clave').primaryKey(),
  valor: integer('valor').notNull().default(0),
});

// ── Alumnado ────────────────────────────────────────────────────────────────

/**
 * Expediente de cada alumna. Nace al pagar la reserva (desde la solicitud), por alta manual
 * o importado de Séneca. Los datos que la solicitud no recoge (documento, nacimiento,
 * domicilio) quedan vacíos hasta que secretaría o la matrícula los completen.
 */
export const alumnas = pgTable(
  'alumnas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** EXP-2026-0001, correlativo por año de alta (formato del mockup). */
    expediente: text('expediente').notNull().unique(),
    nombre: text('nombre').notNull(),
    apellidos: text('apellidos').notNull(),
    /** DNI o NIE normalizado (lib/documento-identidad.ts). Único si lo hay. */
    documento: text('documento'),
    email: text('email'),
    telefono: text('telefono'),
    fechaNacimiento: date('fecha_nacimiento', { mode: 'string' }),
    domicilio: text('domicilio'),
    familia: familiaViaEnum('familia').notNull(),
    curso: integer('curso').notNull(),
    /** "2027-2028". */
    cursoEscolar: text('curso_escolar').notNull(),
    /** Modalidad de Bachillerato o ciclo (texto mientras el centro no dé su catálogo). */
    estudios: text('estudios'),
    estado: estadoAlumnaEnum('estado').notNull(),
    origen: origenAlumnaEnum('origen').notNull(),
    /** Solicitud de admisión de la que viene, si la hay. */
    solicitudId: uuid('solicitud_id')
      .unique()
      .references(() => solicitudes.id, { onDelete: 'set null' }),
    /** Resultado del curso para la renovación (A7): null = sin decidir. Se vacía al pasar al curso siguiente. */
    resultadoCurso: resultadoCursoEnum('resultado_curso'),
    fechaAlta: date('fecha_alta', { mode: 'string' }).notNull(),
    fechaBaja: date('fecha_baja', { mode: 'string' }),
    motivoBaja: text('motivo_baja'),
    creadaPorId: uuid('creada_por_id').references(() => usuarios.id),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    uniqueIndex('alumnas_documento_uq').on(t.documento).where(sql`${t.documento} is not null`),
    index('alumnas_estado_idx').on(t.estado),
    index('alumnas_apellidos_idx').on(t.apellidos, t.nombre),
    check('alumnas_curso_chk', sql`${t.curso} in (1, 2)`),
    check('alumnas_baja_chk', sql`(${t.estado} = 'BAJA') = (${t.fechaBaja} is not null)`),
    // Promociona solo desde 1º; titula solo en 2º.
    check('alumnas_resultado_chk', sql`${t.resultadoCurso} is null or (${t.resultadoCurso} = 'PROMOCIONA' and ${t.curso} = 1) or (${t.resultadoCurso} = 'TITULA' and ${t.curso} = 2) or ${t.resultadoCurso} = 'REPITE'`),
  ],
);

/** Madre, padre, tutor u otro contacto. Como mucho uno principal por alumna. */
export const alumnaContactos = pgTable(
  'alumna_contactos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    alumnaId: uuid('alumna_id')
      .notNull()
      .references(() => alumnas.id, { onDelete: 'cascade' }),
    parentesco: text('parentesco').notNull(),
    nombre: text('nombre').notNull(),
    telefono: text('telefono').notNull(),
    /** En minúsculas. */
    email: text('email'),
    principal: boolean('principal').notNull().default(false),
    orden: integer('orden').notNull().default(0),
  },
  (t) => [
    index('alumna_contactos_alumna_idx').on(t.alumnaId),
    index('alumna_contactos_email_idx').on(t.email),
    index('alumna_contactos_telefono_idx').on(t.telefono),
    uniqueIndex('alumna_contactos_principal_uq').on(t.alumnaId).where(sql`${t.principal}`),
  ],
);

/** Historial propio del expediente: altas, cambios, bajas y notas internas. */
export const alumnaEventos = pgTable(
  'alumna_eventos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    alumnaId: uuid('alumna_id')
      .notNull()
      .references(() => alumnas.id, { onDelete: 'cascade' }),
    tipo: tipoEventoAlumnaEnum('tipo').notNull(),
    /** La nota, el motivo o un resumen legible del cambio. */
    texto: text('texto'),
    detalle: jsonb('detalle').$type<Record<string, unknown>>(),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    /** clock_timestamp(): varios eventos de una misma transacción quedan en orden (trampa 14). */
    createdAt: ts('created_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [index('alumna_eventos_alumna_idx').on(t.alumnaId, t.createdAt)],
);

// ── Matrícula digital (fase 04) ─────────────────────────────────────────────

/**
 * Una matrícula por alumna y curso escolar. El borrador (`datos`) tiene la forma del asistente
 * del front (modules/matricula/borrador.ts). `version` protege el borrador frente a dos
 * guardados simultáneos (familia y secretaría): 409 VERSION_ANTIGUA.
 */
export const matriculas = pgTable(
  'matriculas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** M-2027-0001: año de inicio del curso escolar y correlativo. */
    codigo: text('codigo').notNull().unique(),
    alumnaId: uuid('alumna_id')
      .notNull()
      .references(() => alumnas.id),
    /** Solicitud de admisión de la que viene (alumnado nuevo por admisión). */
    solicitudId: uuid('solicitud_id').references(() => solicitudes.id, { onDelete: 'set null' }),
    /** "2027-2028". */
    cursoEscolar: text('curso_escolar').notNull(),
    /** Vía, curso y «alumna nueva» del borrador, copiados para filtrar sin leer el JSON. */
    familia: familiaViaEnum('familia').notNull(),
    curso: integer('curso').notNull(),
    nuevaAlumna: boolean('nueva_alumna').notNull(),
    estado: estadoMatriculaEnum('estado').notNull().default('BORRADOR'),
    datos: jsonb('datos').$type<import('../modules/matricula/borrador').Borrador>().notNull(),
    version: integer('version').notNull().default(1),
    /** Página → primera vez que se marcó como leída, con la hora del servidor (ISO). */
    paginasLeidas: jsonb('paginas_leidas').$type<Record<string, string>>().notNull().default({}),
    /** Último guardado del borrador: quién (familia o secretaría) y cuándo. */
    guardadoEn: ts('guardado_en'),
    guardadoPor: text('guardado_por'),
    guardadoPorId: uuid('guardado_por_id').references(() => usuarios.id),
    enviadaEn: ts('enviada_en'),
    exportadaEn: ts('exportada_en'),
    devueltaEn: ts('devuelta_en'),
    motivoDevolucion: text('motivo_devolucion'),
    creadaPorId: uuid('creada_por_id').references(() => usuarios.id),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    unique('matriculas_alumna_curso_escolar_uq').on(t.alumnaId, t.cursoEscolar),
    index('matriculas_estado_idx').on(t.estado, t.cursoEscolar),
    check('matriculas_curso_chk', sql`${t.curso} in (1, 2)`),
    check('matriculas_version_chk', sql`${t.version} >= 1`),
  ],
);

/** Enlaces personales de la matrícula (sin login). Solo se guarda el hash del token. */
export const enlacesMatricula = pgTable(
  'enlaces_matricula',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    alcance: alcanceEnlaceEnum('alcance').notNull(),
    /** Solo en PROGENITOR: 'padre' o 'madre' (qué huecos de la LOPD puede firmar). */
    progenitor: text('progenitor'),
    /** A quién se envió (correo en minúsculas), si se envió. */
    enviadoA: text('enviado_a'),
    expiraEn: ts('expira_en').notNull(),
    revocadoEn: ts('revocado_en'),
    ultimoUsoEn: ts('ultimo_uso_en'),
    creadoPorId: uuid('creado_por_id').references(() => usuarios.id),
    createdAt: creado(),
  },
  (t) => [
    index('enlaces_matricula_idx').on(t.matriculaId),
    check('enlaces_matricula_progenitor_chk', sql`(${t.alcance} = 'PROGENITOR') = (${t.progenitor} in ('padre', 'madre'))`),
  ],
);

/** Historial de la matrícula: alta, enlaces, guardados de secretaría, envío, devolución… */
export const matriculaEventos = pgTable(
  'matricula_eventos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id, { onDelete: 'cascade' }),
    tipo: text('tipo').notNull(),
    texto: text('texto'),
    detalle: jsonb('detalle').$type<Record<string, unknown>>(),
    /** usuario | familia | sistema */
    actor: text('actor').notNull(),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    enlaceId: uuid('enlace_id').references(() => enlacesMatricula.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [index('matricula_eventos_idx').on(t.matriculaId, t.createdAt)],
);

/**
 * Cada documento tal como se firmó (sin la fecha, que es la de la firma). Uno por huella: las seis
 * firmas de la LOPD comparten el mismo. Sirve de prueba y para el PDF final.
 */
export const documentosMatricula = pgTable(
  'documentos_matricula',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id),
    documento: text('documento').notNull(),
    version: text('version').notNull(),
    huella: text('huella').notNull(),
    contenido: jsonb('contenido').$type<import('../modules/matricula/documentos/generar').ContenidoFirmado>().notNull(),
    createdAt: creado(),
  },
  (t) => [unique('documentos_matricula_huella_uq').on(t.matriculaId, t.huella)],
);

/**
 * Firma electrónica simple de un hueco (docs/matricula.md, puntos 1 y 2). No se borra nunca:
 * se anula con motivo (cambió el documento, se volvió a firmar, se borró). Una vigente por hueco.
 */
export const firmasMatricula = pgTable(
  'firmas_matricula',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id),
    /** impreso-titular, lopd-madre… */
    hueco: text('hueco').notNull(),
    documento: text('documento').notNull(),
    version: text('version').notNull(),
    /** SHA-256 del documento firmado (documentos_matricula). */
    huella: text('huella').notNull(),
    /** El trazo: PNG validado por su firma de bytes, 200 KB como máximo. */
    imagen: bytea('imagen').notNull(),
    imagenSha256: text('imagen_sha256').notNull(),
    /** Hora del servidor. */
    firmadaEn: ts('firmada_en').notNull().defaultNow(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    /** Enlace con el que firmó la familia (nunca el token) o usuario de secretaría si firmó en su presencia. */
    enlaceId: uuid('enlace_id').references(() => enlacesMatricula.id),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    anuladaEn: ts('anulada_en'),
    motivoAnulacion: text('motivo_anulacion'),
  },
  (t) => [
    index('firmas_matricula_idx').on(t.matriculaId),
    uniqueIndex('firmas_matricula_vigente_uq').on(t.matriculaId, t.hueco).where(sql`${t.anuladaEn} is null`),
  ],
);

/** Mandato SEPA que nace de la firma de la orden (sepa-titular) o de la de AlbaydarPLUS (plus-titular). */
export const mandatosSepa = pgTable(
  'mandatos_sepa',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id),
    firmaId: uuid('firma_id')
      .notNull()
      .unique()
      .references(() => firmasMatricula.id),
    /** M-2027-0001-SEPA1: única y nunca reutilizada (máximo 35 caracteres en la norma). */
    referencia: text('referencia').notNull().unique(),
    tipo: tipoMandatoEnum('tipo').notNull(),
    secuencia: secuenciaMandatoEnum('secuencia').notNull(),
    esquema: text('esquema').notNull().default('CORE'),
    acreedorIdentificador: text('acreedor_identificador').notNull(),
    acreedorNombre: text('acreedor_nombre').notNull(),
    iban: text('iban').notNull(),
    bic: text('bic'),
    titular: text('titular').notNull(),
    titularDocumento: text('titular_documento').notNull(),
    /** Día de la firma (AAAA-MM-DD, hora de Madrid). */
    fechaFirma: date('fecha_firma', { mode: 'string' }).notNull(),
    estado: estadoMandatoEnum('estado').notNull().default('VIGENTE'),
    anuladoEn: ts('anulado_en'),
    motivoAnulacion: text('motivo_anulacion'),
    createdAt: creado(),
  },
  (t) => [
    index('mandatos_sepa_matricula_idx').on(t.matriculaId),
    uniqueIndex('mandatos_sepa_vigente_uq').on(t.matriculaId, t.tipo).where(sql`${t.estado} = 'VIGENTE'`),
    check('mandatos_sepa_referencia_chk', sql`length(${t.referencia}) <= 35`),
  ],
);

/**
 * Archivos que aporta la familia: la foto de carné y los documentos del checklist (copia del DNI,
 * Libro de Familia…). Uno vigente por destino; al sustituirlo o quitarlo, el anterior se marca
 * eliminado y se borra del almacén. Los plazos de conservación (docs/matricula.md, punto 7) están
 * pendientes del centro (pregunta 25): `conservarHasta` queda vacío y nada se borra solo.
 */
export const archivosMatricula = pgTable(
  'archivos_matricula',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id),
    /** photo, m4, c2, b1 o b2. */
    destino: text('destino').notNull(),
    /** Categoría de conservación: FOTO o COPIA_DOCUMENTO. */
    tipoConservacion: text('tipo_conservacion').notNull(),
    conservarHasta: date('conservar_hasta', { mode: 'string' }),
    nombreOriginal: text('nombre_original').notNull(),
    mime: text('mime').notNull(),
    tamano: integer('tamano').notNull(),
    /** Clave en el almacén; nunca una URL pública. */
    clave: text('clave').notNull(),
    sha256: text('sha256').notNull(),
    enlaceId: uuid('enlace_id').references(() => enlacesMatricula.id),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    eliminadoEn: ts('eliminado_en'),
    createdAt: creado(),
  },
  (t) => [
    index('archivos_matricula_idx').on(t.matriculaId),
    uniqueIndex('archivos_matricula_vigente_uq').on(t.matriculaId, t.destino).where(sql`${t.eliminadoEn} is null`),
  ],
);

/**
 * PDF final de cada documento firmado, generado al enviar la matrícula: texto, datos, trazos y hoja
 * de evidencias. Se guarda en el almacén con su SHA-256. Si secretaría devuelve la matrícula a
 * borrador, se anulan y al volver a enviarla se generan otros.
 */
export const pdfsMatricula = pgTable(
  'pdfs_matricula',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matriculaId: uuid('matricula_id')
      .notNull()
      .references(() => matriculas.id),
    documento: text('documento').notNull(),
    huella: text('huella').notNull(),
    clave: text('clave').notNull(),
    sha256: text('sha256').notNull(),
    tamano: integer('tamano').notNull(),
    anuladoEn: ts('anulado_en'),
    createdAt: creado(),
  },
  (t) => [
    index('pdfs_matricula_idx').on(t.matriculaId),
    uniqueIndex('pdfs_matricula_vigente_uq').on(t.matriculaId, t.documento).where(sql`${t.anuladoEn} is null`),
  ],
);

// ── Tipos inferidos ─────────────────────────────────────────────────────────
export type Usuario = typeof usuarios.$inferSelect;
export type Via = typeof vias.$inferSelect;
export type Ciclo = typeof ciclos.$inferSelect;
export type Entrevistador = typeof entrevistadores.$inferSelect;
export type Solicitud = typeof solicitudes.$inferSelect;
export type NuevaSolicitud = typeof solicitudes.$inferInsert;
export type FranjaAgenda = typeof franjasAgenda.$inferSelect;
export type Rol = typeof roles.$inferSelect;
export type PlantillaCorreo = typeof plantillasCorreo.$inferSelect;
export type PropuestaCita = typeof propuestasCita.$inferSelect;
export type Entrevista = typeof entrevistas.$inferSelect;
export type EstadoSolicitud = (typeof estadoSolicitudEnum.enumValues)[number];
export type FamiliaVia = (typeof familiaViaEnum.enumValues)[number];
export type CanalSolicitud = (typeof canalSolicitudEnum.enumValues)[number];
export type EstadoEntrevista = (typeof estadoEntrevistaEnum.enumValues)[number];
export type Documento = typeof documentos.$inferSelect;
export type Reserva = typeof reservas.$inferSelect;
export type Cobro = typeof cobros.$inferSelect;
export type MetodoPago = (typeof metodoPagoEnum.enumValues)[number];
export type Alumna = typeof alumnas.$inferSelect;
export type AlumnaContacto = typeof alumnaContactos.$inferSelect;
export type EstadoAlumna = (typeof estadoAlumnaEnum.enumValues)[number];
export type OrigenAlumna = (typeof origenAlumnaEnum.enumValues)[number];
export type ResultadoCurso = (typeof resultadoCursoEnum.enumValues)[number];
export type Matricula = typeof matriculas.$inferSelect;
export type EnlaceMatricula = typeof enlacesMatricula.$inferSelect;
export type EstadoMatricula = (typeof estadoMatriculaEnum.enumValues)[number];
export type FirmaMatricula = typeof firmasMatricula.$inferSelect;
export type MandatoSepa = typeof mandatosSepa.$inferSelect;
export type ArchivoMatricula = typeof archivosMatricula.$inferSelect;

// ── CRM básico: interesados (18/11/2026) ────────────────────────────────────

/**
 * Interesado (lead): alguien que pide información antes de presentar la solicitud. Nivel 1 (para no
 * perderlo) al darlo de alta; nivel 2 (cualificación) en la primera llamada. Siempre con una próxima
 * acción con fecha y responsable («ningún lead sin próxima acción»).
 */
export const interesados = pgTable(
  'interesados',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    estado: estadoInteresadoEnum('estado').notNull().default('NUEVO'),
    // Nivel 1
    nombre: text('nombre').notNull(),
    telefono: text('telefono'),
    email: text('email'),
    /** Estudio de interés: la familia de vías y, en ciclos, el ciclo. */
    familia: familiaViaEnum('familia'),
    cicloId: uuid('ciclo_id').references(() => ciclos.id),
    origen: origenInteresadoEnum('origen').notNull(),
    campana: text('campana'),
    /** Consentimiento de comunicaciones comerciales (RGPD). */
    consentimientoComunicaciones: boolean('consentimiento_comunicaciones').notNull().default(false),
    // Nivel 2 (primera llamada)
    esMenor: boolean('es_menor'),
    tutorNombre: text('tutor_nombre'),
    tutorTelefono: text('tutor_telefono'),
    estudiosActuales: text('estudios_actuales'),
    localidad: text('localidad'),
    motivacion: text('motivacion'),
    otrosCentros: text('otros_centros'),
    /** A = cumple requisitos, empieza este curso y responde; B = duda o el próximo curso; C = sin requisitos o sin respuesta. */
    puntuacion: text('puntuacion'),
    // Seguimiento
    asesorId: uuid('asesor_id').references(() => usuarios.id),
    proximaAccion: text('proxima_accion'),
    proximaAccionEl: date('proxima_accion_el', { mode: 'string' }),
    intentos: integer('intentos').notNull().default(0),
    ultimoContactoEn: ts('ultimo_contacto_en'),
    motivoPerdida: motivoPerdidaEnum('motivo_perdida'),
    solicitudId: uuid('solicitud_id').references(() => solicitudes.id),
    notas: text('notas'),
    creadoPorId: uuid('creado_por_id').references(() => usuarios.id),
    createdAt: creado(),
    updatedAt: actualizado(),
  },
  (t) => [
    index('interesados_estado_idx').on(t.estado),
    index('interesados_email_idx').on(t.email),
    index('interesados_telefono_idx').on(t.telefono),
    index('interesados_proxima_idx').on(t.proximaAccionEl),
    check('interesados_puntuacion_chk', sql`${t.puntuacion} is null or ${t.puntuacion} in ('A', 'B', 'C')`),
    check('interesados_perdido_chk', sql`(${t.estado} = 'PERDIDO') = (${t.motivoPerdida} is not null)`),
  ],
);

/** Historial del interesado: alta, llamadas, notas, cambios de estado, correos y paso a solicitud. */
export const interesadoEventos = pgTable(
  'interesado_eventos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    interesadoId: uuid('interesado_id')
      .notNull()
      .references(() => interesados.id, { onDelete: 'cascade' }),
    tipo: tipoEventoInteresadoEnum('tipo').notNull(),
    texto: text('texto'),
    detalle: jsonb('detalle').$type<Record<string, unknown>>(),
    usuarioId: uuid('usuario_id').references(() => usuarios.id),
    createdAt: ts('created_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [index('interesado_eventos_interesado_idx').on(t.interesadoId, t.createdAt)],
);

export type Interesado = typeof interesados.$inferSelect;
export type EstadoInteresado = (typeof estadoInteresadoEnum.enumValues)[number];
