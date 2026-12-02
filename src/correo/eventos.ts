/**
 * Catálogo de eventos que envían correo y sus variables.
 *
 * Cada evento tiene una plantilla HTML editable en Comunicaciones (tabla
 * `plantillas_correo`). Aquí está la versión predeterminada con la que se
 * siembra la base de datos y que se usa si la plantilla de un evento
 * obligatorio no está activada.
 *
 * Sintaxis en asunto y cuerpo: {{variable}}. Las variables de tipo "html"
 * (listas, botón) se insertan tal cual; el resto se escapa.
 */

export interface VariableDef {
  nombre: string;
  descripcion: string;
  ejemplo: string;
  /** Bloque HTML generado por el sistema (lista, botón): se inserta sin escapar. */
  html?: boolean;
}

export interface EventoDef {
  clave: string;
  nombre: string;
  /** Cuándo se envía (texto que muestra la columna "Evento" del mockup). */
  cuando: string;
  destinatario: 'familia' | 'secretaria' | 'entrevistadora';
  /**
   * Lleva el enlace personal de la familia: si no hay plantilla activada,
   * se envía igualmente con la predeterminada para no romper el flujo.
   */
  obligatorio: boolean;
  /** false = el módulo que lo dispara aún no está construido (fases siguientes). */
  disponible: boolean;
  variables: VariableDef[];
  predeterminada: { nombre: string; asunto: string; cuerpoHtml: string };
}

const v = (nombre: string, descripcion: string, ejemplo: string, html = false): VariableDef => ({ nombre, descripcion, ejemplo, html });

// Variables comunes a todos los correos.
const BASE: VariableDef[] = [
  v('alumna', 'Nombre completo de la alumna', 'Lucía Márquez Peña'),
  v('tutor', 'Nombre de pila de la madre, padre o tutor', 'Elena'),
  v('codigo', 'Código de la solicitud', 'B2027-0001'),
  v('curso', 'Etapa y curso solicitados', 'Bachillerato 1º'),
  v('centro_nombre', 'Nombre del centro', 'Centro Educativo Albaydar'),
  v('centro_direccion', 'Dirección del centro', 'Avda. de la Palmera, 36 · 41012 Sevilla'),
  v('centro_telefono', 'Teléfono del centro', '954 61 02 54'),
];
const ENLACE = [
  v('enlace', 'Enlace personal de la familia (URL)', 'https://app.albaydar.org/cita/abc123'),
  v('boton', 'Botón rojo con el enlace personal', '<a href="#">Botón</a>', true),
];
const ENTREVISTA = [
  v('fecha_entrevista', 'Día de la entrevista', 'Martes 3 de noviembre'),
  v('hora', 'Hora de inicio', '10:00'),
  v('hora_fin', 'Hora de fin', '10:45'),
  v('sala', 'Lugar de la entrevista', 'Sala de reuniones de Dirección'),
  v('con', 'Quién hace la entrevista', 'el equipo directivo'),
];
const DECISION = [
  v('etapa', 'Vía y curso de la plaza', '1º Bachillerato'),
  v('curso_escolar', 'Curso escolar', '2027/28'),
];
const PAGO = [
  v('importe', 'Importe pendiente de la reserva', '300,00 €'),
  v('fecha_limite', 'Último día para pagar', 'jueves 5 de noviembre'),
  v('iban', 'IBAN del centro', 'ES91 2100 0418 4502 0005 1332'),
  v('titular', 'Titular de la cuenta', 'Centro Educativo Albaydar'),
  v('formas_pago', 'Formas de pago admitidas', 'transferencia o en efectivo en administración'),
];
const AVISO_NOTAS = v('aviso_notas', 'Recordatorio de subir el boletín de notas (vacío si ya lo subió)', '<p>Recuerden subir el boletín de notas.</p>', true);

const p = (t: string) => `<p>${t}</p>`;
const caja = (t: string) =>
  `<p style="background:#fafbfc;border:1px solid #e4e7ec;border-radius:9px;padding:12px 14px">${t}</p>`;
// Correos a la familia: «Estimada familia» y de usted, como en los mockups validados (19/10/2026).
// Las páginas públicas (/cita, /solicitud) van de tú.
const saludo = p('Estimada familia:');

export const EVENTOS: EventoDef[] = [
  // ── CRM básico (18/11/2026): el primer correo del embudo de captación ──
  {
    clave: 'BIENVENIDA_INTERESADO',
    nombre: 'Bienvenida al interesado',
    cuando: 'Se da de alta un interesado en Captación (con correo)',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [
      v('nombre', 'Nombre del interesado', 'Lucía'),
      v('estudio', 'Estudio que le interesa', 'Ciclo de Grado Superior · Marketing y Publicidad'),
      v('asesor', 'Quién le atenderá', 'María Reyes'),
      v('centro_nombre', 'Nombre del centro', 'Centro Educativo Albaydar'),
      v('centro_direccion', 'Dirección del centro', 'Avda. de la Palmera, 36 · 41012 Sevilla'),
      v('centro_telefono', 'Teléfono del centro', '954 61 02 54'),
    ],
    predeterminada: {
      nombre: 'Bienvenida al interesado',
      asunto: '{{nombre}}, te llamamos en menos de 24 horas',
      cuerpoHtml: [
        p('Hola {{nombre}}:'),
        p('Gracias por tu interés en <strong>{{estudio}}</strong> en el {{centro_nombre}}. Soy {{asesor}} y seré tu persona de referencia durante todo el proceso.'),
        p('Te llamaremos en las próximas 24 horas desde el {{centro_telefono}}. Guárdalo en tu agenda para reconocer la llamada. Si te viene mejor otra hora, respóndenos a este correo.'),
        p('Un saludo,<br>{{asesor}} · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  {
    clave: 'SOLICITUD_RECIBIDA',
    nombre: 'Solicitud recibida',
    cuando: 'La familia envía el formulario web',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: BASE,
    predeterminada: {
      nombre: 'Acuse de solicitud',
      asunto: 'Hemos recibido la solicitud de {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Solicitud recibida</h2>',
        saludo,
        p('Hemos recibido la solicitud de admisión de <strong>{{alumna}}</strong> para <strong>{{curso}}</strong>. Secretaría la revisará y les escribiremos a este correo con los siguientes pasos.'),
        p('Guarden este código por si necesitan contactar con nosotros: <strong>{{codigo}}</strong>.'),
      ].join('\n'),
    },
  },
  {
    clave: 'COMPLETAR_SOLICITUD',
    nombre: 'Pedir que complete',
    cuando: 'Secretaría pide completar la solicitud',
    destinatario: 'familia',
    obligatorio: true,
    disponible: true,
    variables: [...BASE, v('campos', 'Lista de datos que faltan', '<ul><li>Centro de procedencia</li></ul>', true), v('mensaje', 'Nota opcional de secretaría', 'Indíquennos el centro actual.'), ...ENLACE],
    predeterminada: {
      nombre: 'Solicitud incompleta',
      asunto: 'Faltan datos en la solicitud de {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Necesitamos completar la solicitud</h2>',
        saludo,
        p('Para continuar con la solicitud de <strong>{{alumna}}</strong> nos falta:'),
        '{{campos}}',
        p('{{mensaje}}'),
        p('Pueden completarla desde su enlace personal, sin crear una cuenta.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'CITACION_PROPUESTA',
    nombre: 'Elegir fecha de entrevista',
    cuando: 'Secretaría cita a entrevista: la familia elige día y hora desde su enlace',
    destinatario: 'familia',
    obligatorio: true,
    disponible: true,
    variables: [
      ...BASE,
      v('plazo', 'Hasta cuándo puede elegir', 'lunes 14 de diciembre'),
      v('fechas_propuestas', 'Antes, la lista de fechas; ahora, el plazo en una frase', '<p>Pueden elegir el día y la hora hasta el <strong>lunes 14 de diciembre</strong>.</p>', true),
      v('duracion', 'Duración de la entrevista en minutos', '45'),
      v('sala', 'Lugar de la entrevista', 'Sala de reuniones de Dirección'),
      v('con', 'Quién hace la entrevista', 'el equipo directivo'),
      v('mensaje', 'Nota opcional de secretaría', ''),
      ...ENLACE,
    ],
    predeterminada: {
      nombre: 'Elegir fecha de entrevista',
      asunto: 'Elijan la fecha de la entrevista de admisión de {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Elijan el día y la hora de la entrevista</h2>',
        saludo,
        p('Hemos revisado la solicitud de <strong>{{alumna}}</strong> para {{curso}}. Desde su enlace personal pueden elegir el día y la hora de la entrevista de admisión entre los huecos libres, hasta el <strong>{{plazo}}</strong>.'),
        p('La entrevista es presencial, con {{con}}, en la {{sala}} ({{centro_direccion}}). Dura unos {{duracion}} minutos.'),
        p('{{mensaje}}'),
        p('Si no encuentran ningún hueco que les venga bien, desde el mismo enlace pueden indicarnos cuándo les vendría mejor. Allí también pueden subir el boletín de notas del último curso.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'CITACION_RECORDATORIO',
    nombre: 'Recordatorio: elegir fecha',
    cuando: 'La familia no ha elegido fecha 3 días después de recibir el enlace',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [
      ...BASE,
      v('plazo', 'Hasta cuándo puede elegir', 'lunes 14 de diciembre'),
      v('fechas_propuestas', 'Antes, las fechas reservadas; ahora, el plazo en una frase', '<p>Pueden elegir el día y la hora hasta el <strong>lunes 14 de diciembre</strong>.</p>', true),
      v('sala', 'Lugar de la entrevista', 'Sala de reuniones de Dirección'),
      ...ENLACE,
    ],
    predeterminada: {
      nombre: 'Recordatorio de elección de fecha',
      asunto: 'Recordatorio: falta elegir la fecha de la entrevista de {{alumna}}',
      cuerpoHtml: [
        '<h2>Seguimos esperando su respuesta</h2>',
        saludo,
        p('Hace unos días les enviamos el enlace para elegir la fecha de la entrevista de admisión de <strong>{{alumna}}</strong> y todavía no la han elegido.'),
        p('Pueden hacerlo desde su enlace personal hasta el <strong>{{plazo}}</strong>, entre los huecos libres. Si ninguno les viene bien, indíquennos cuándo les vendría mejor.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'CITA_CONFIRMADA',
    nombre: 'Confirmación de entrevista',
    cuando: 'Solicitud pasa a "Entrevista programada" (la familia elige fecha)',
    destinatario: 'familia',
    obligatorio: true,
    disponible: true,
    variables: [...BASE, ...ENTREVISTA, v('cambio_hasta', 'Hasta cuándo puede cambiar la fecha la familia', 'miércoles 28 de octubre a las 10:15'), AVISO_NOTAS, ...ENLACE],
    predeterminada: {
      nombre: 'Confirmación de entrevista',
      asunto: 'Entrevista de admisión · {{alumna}} · {{fecha_entrevista}}',
      cuerpoHtml: [
        '<h2>{{fecha_entrevista}}, {{hora}}</h2>',
        saludo,
        p('Confirmamos la entrevista de admisión de <strong>{{alumna}}</strong>:'),
        caja('<strong>{{fecha_entrevista}}</strong> · {{hora}} – {{hora_fin}}<br>Presencial, con {{con}}<br>{{sala}} · {{centro_direccion}}'),
        p('Rogamos traigan el DNI de los tutores legales. Adjuntamos la invitación para añadirla a su calendario; el día antes les enviaremos un recordatorio.'),
        '{{aviso_notas}}',
        p('Si necesitan cambiar la fecha, pueden hacerlo desde el mismo enlace hasta el {{cambio_hasta}}. Después, llamen a secretaría ({{centro_telefono}}).'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'CITA_CAMBIADA',
    nombre: 'Cambio de fecha de entrevista',
    cuando: 'La familia cambia la fecha elegida (dentro de las 24 h siguientes a confirmarla)',
    destinatario: 'familia',
    obligatorio: true,
    disponible: true,
    variables: [...BASE, ...ENTREVISTA, AVISO_NOTAS, ...ENLACE],
    predeterminada: {
      nombre: 'Entrevista actualizada',
      asunto: 'Nueva fecha de entrevista: {{fecha_entrevista}}, {{hora}} · {{alumna}}',
      cuerpoHtml: [
        '<h2>Hemos actualizado la entrevista</h2>',
        saludo,
        p('La entrevista de admisión de <strong>{{alumna}}</strong> queda así:'),
        caja('<strong>{{fecha_entrevista}}</strong> · {{hora}} – {{hora_fin}}<br>Presencial, con {{con}}<br>{{sala}} · {{centro_direccion}}'),
        p('Adjuntamos la invitación actualizada para su calendario.'),
        '{{aviso_notas}}',
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'ENTREVISTA_RECORDATORIO',
    nombre: 'Recordatorio de entrevista',
    cuando: 'El día antes de la entrevista',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, ...ENTREVISTA, AVISO_NOTAS, ...ENLACE],
    predeterminada: {
      nombre: 'Recordatorio del día antes',
      asunto: 'Mañana: entrevista de admisión de {{alumna}} a las {{hora}}',
      cuerpoHtml: [
        '<h2>Les esperamos mañana</h2>',
        saludo,
        p('Les recordamos la entrevista de admisión de <strong>{{alumna}}</strong>:'),
        caja('<strong>{{fecha_entrevista}}</strong> · {{hora}} – {{hora_fin}}<br>{{sala}} · {{centro_direccion}}'),
        p('No olviden traer el DNI de los tutores legales.'),
        '{{aviso_notas}}',
        p('¿No pueden venir? Desde su enlace pueden cancelar la cita y les propondremos otra fecha.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'FICHA_ENTREVISTADORA',
    nombre: 'Ficha de la entrevista, a la entrevistadora',
    cuando: '10 minutos antes de la entrevista, a cada entrevistadora con correo',
    destinatario: 'entrevistadora',
    // Lleva su enlace: sin él no puede rellenar la ficha.
    obligatorio: true,
    disponible: true,
    variables: [
      v('entrevistadora', 'Nombre de la entrevistadora', 'Verónica Llamas'),
      v('alumna', 'Nombre completo de la alumna', 'Lucía Márquez Peña'),
      v('familia', 'Nombre completo de la madre, padre o tutor', 'Elena Peña Ríos'),
      v('telefono', 'Teléfono de la familia', '+34 622 418 903'),
      v('codigo', 'Código de la solicitud', 'B2027-0001'),
      v('curso', 'Etapa y curso solicitados', 'Bachillerato 1º'),
      ...ENTREVISTA,
      v('centro_nombre', 'Nombre del centro', 'Centro Educativo Albaydar'),
      v('enlace', 'Enlace a la ficha de la entrevista (URL)', 'https://app.albaydar.org/entrevista/abc123'),
      v('boton', 'Botón con el enlace a la ficha', '<a href="#">Botón</a>', true),
    ],
    predeterminada: {
      nombre: 'Ficha de la entrevista',
      asunto: 'Entrevista a las {{hora}}: {{alumna}} · ficha',
      cuerpoHtml: [
        '<h2>Tu entrevista empieza en 10 minutos</h2>',
        p('Hola, {{entrevistadora}}:'),
        caja('<strong>{{alumna}}</strong> · {{curso}}<br>{{fecha_entrevista}} · {{hora}} – {{hora_fin}} · {{sala}}<br>Familia: {{familia}} · {{telefono}}'),
        p('Desde este enlace puedes rellenar la ficha de la entrevista y, al terminar, registrar el resultado. Si la familia no viene, marca «No se presentó».'),
        '{{boton}}',
        p('El enlace es personal: no lo reenvíes.'),
      ].join('\n'),
    },
  },
  {
    clave: 'CITA_CANCELADA',
    nombre: 'Entrevista anulada',
    cuando: 'Se anula una entrevista confirmada',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, v('fecha_entrevista', 'Día de la entrevista anulada', 'Martes 3 de noviembre'), v('hora', 'Hora de la entrevista anulada', '10:00'), v('motivo', 'Motivo (opcional)', '')],
    predeterminada: {
      nombre: 'Entrevista anulada',
      asunto: 'Entrevista anulada: {{fecha_entrevista}}, {{hora}} · {{alumna}}',
      cuerpoHtml: [
        '<h2>Entrevista anulada</h2>',
        saludo,
        p('La entrevista de <strong>{{alumna}}</strong> prevista para el {{fecha_entrevista}} a las {{hora}} queda anulada. {{motivo}}'),
        p('Secretaría se pondrá en contacto con ustedes para proponerles una nueva fecha.'),
      ].join('\n'),
    },
  },
  {
    clave: 'AVISO_OTRA_FRANJA',
    nombre: 'Aviso interno: la familia pide otra franja',
    cuando: 'La familia responde "Ninguna me encaja"',
    destinatario: 'secretaria',
    obligatorio: false,
    disponible: true,
    variables: [
      v('alumna', 'Nombre completo de la alumna', 'Lucía Márquez Peña'),
      v('tutor', 'Nombre completo del tutor', 'Elena Peña Ríos'),
      v('codigo', 'Código de la solicitud', 'B2027-0001'),
      v('curso', 'Etapa y curso', 'Bachillerato 1º'),
      v('telefono', 'Teléfono de la familia', '+34 622 418 903'),
      v('franja_solicitada', 'Disponibilidad que indica la familia', 'Martes o jueves a partir de las 17:00'),
      v('prefiere_llamada', '"Sí" si quiere que la llamen', 'Sí'),
      v('enlace', 'Enlace a la solicitud en la plataforma', 'https://app.albaydar.org/admision?ref=B2027-0001'),
      v('boton', 'Botón con el enlace', '<a href="#">Botón</a>', true),
    ],
    predeterminada: {
      nombre: 'Aviso: ninguna fecha encaja',
      asunto: 'La familia de {{alumna}} pide otra franja · {{codigo}}',
      cuerpoHtml: [
        '<h2>Ninguna fecha le encaja</h2>',
        p('{{tutor}} ha respondido a la propuesta de entrevista de <strong>{{alumna}}</strong> ({{curso}}):'),
        caja('Disponibilidad: <strong>{{franja_solicitada}}</strong><br>¿Prefiere que la llamen? {{prefiere_llamada}} · {{telefono}}'),
        p('Las fechas que le propusimos ya se han liberado en la agenda. Propón nuevas fechas desde la solicitud.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'AVISO_CANCELACION_FAMILIA',
    nombre: 'Aviso interno: la familia cancela la cita',
    cuando: 'La familia cancela la entrevista desde su enlace',
    destinatario: 'secretaria',
    obligatorio: false,
    disponible: true,
    variables: [
      v('alumna', 'Nombre completo de la alumna', 'Lucía Márquez Peña'),
      v('tutor', 'Nombre completo del tutor', 'Elena Peña Ríos'),
      v('codigo', 'Código de la solicitud', 'B2027-0001'),
      v('curso', 'Etapa y curso', 'Bachillerato 1º'),
      v('telefono', 'Teléfono de la familia', '+34 622 418 903'),
      v('fecha_entrevista', 'Día de la entrevista cancelada', 'Martes 3 de noviembre'),
      v('hora', 'Hora de la entrevista cancelada', '10:00'),
      v('motivo', 'Motivo que indica la familia', 'Coincide con un viaje familiar'),
      v('enlace', 'Enlace a la solicitud en la plataforma', 'https://app.albaydar.org/admision?ref=B2027-0001'),
      v('boton', 'Botón con el enlace', '<a href="#">Botón</a>', true),
    ],
    predeterminada: {
      nombre: 'Aviso: la familia cancela la cita',
      asunto: 'La familia de {{alumna}} cancela la entrevista · {{codigo}}',
      cuerpoHtml: [
        '<h2>Cita cancelada por la familia</h2>',
        p('{{tutor}} ha cancelado la entrevista de <strong>{{alumna}}</strong> ({{curso}}) prevista para el {{fecha_entrevista}} a las {{hora}}.'),
        caja('Motivo: <strong>{{motivo}}</strong><br>Teléfono: {{telefono}}'),
        p('La hora ya se ha liberado en la agenda y la solicitud vuelve a revisión. Propón nuevas fechas desde la solicitud.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  // ── Fase 03: decisión de admisión y reserva de plaza ──
  {
    clave: 'ADMITIDA',
    nombre: 'Admisión y reserva de plaza',
    cuando: 'Dirección registra la decisión "Admitida"',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, ...DECISION, ...PAGO, v('plazo_dias', 'Días para pagar', '15')],
    predeterminada: {
      nombre: 'Admisión y reserva de plaza',
      asunto: 'Plaza admitida para {{alumna}} · reserva antes del {{fecha_limite}}',
      cuerpoHtml: [
        saludo,
        p('Nos complace comunicarles que <strong>{{alumna}}</strong> ha sido admitida en {{etapa}} para el curso {{curso_escolar}}.'),
        p('Para confirmar la plaza, realicen el pago de <strong>{{importe}}</strong> antes del <strong>{{fecha_limite}}</strong> ({{plazo_dias}} días naturales). Pueden pagar por {{formas_pago}}.'),
        caja('Transferencia a {{titular}}<br>IBAN <strong>{{iban}}</strong><br>Concepto: {{codigo}} · {{alumna}}'),
        p('Secretaría · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  {
    clave: 'EN_ESPERA',
    nombre: 'Lista de espera',
    cuando: 'Dirección registra la decisión "En espera"',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, ...DECISION, v('posicion', 'Posición en la lista de espera de su vía', '3'), v('motivo', 'Observación opcional de Dirección', '')],
    predeterminada: {
      nombre: 'Lista de espera',
      asunto: 'Solicitud de {{alumna}}: lista de espera · {{codigo}}',
      cuerpoHtml: [
        saludo,
        p('Tras la entrevista, la solicitud de <strong>{{alumna}}</strong> para {{etapa}} (curso {{curso_escolar}}) queda en lista de espera, en la posición <strong>{{posicion}}</strong>.'),
        p('{{motivo}}'),
        p('Si se libera una plaza, nos pondremos en contacto con ustedes por este mismo correo.'),
        p('Secretaría · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  {
    clave: 'NO_ADMITIDA',
    nombre: 'Solicitud no admitida',
    cuando: 'Dirección registra la decisión "No admitida"',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, ...DECISION, v('motivo', 'Motivo (opcional)', 'No quedan plazas en la vía solicitada.')],
    predeterminada: {
      nombre: 'Solicitud no admitida',
      asunto: 'Resolución de la solicitud de {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        saludo,
        p('Lamentamos comunicarles que la solicitud de <strong>{{alumna}}</strong> para {{etapa}} (curso {{curso_escolar}}) no ha sido admitida.'),
        p('{{motivo}}'),
        p('Agradecemos su interés en el centro. Para cualquier aclaración pueden llamar a secretaría ({{centro_telefono}}).'),
        p('Secretaría · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  {
    clave: 'RECORDATORIO_PAGO',
    nombre: 'Recordatorio de pago',
    cuando: 'Reserva sin pagar a 3 días del vencimiento',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, v('concepto', 'Concepto', 'la reserva de plaza'), ...PAGO],
    predeterminada: {
      nombre: 'Recordatorio de pago',
      asunto: 'Recordatorio: {{concepto}} de {{alumna}}',
      cuerpoHtml: [
        saludo,
        p('Les recordamos que el pago de {{concepto}} ({{importe}}) vence el {{fecha_limite}}.'),
        p('Pueden abonarlo por {{formas_pago}}.'),
        caja('Transferencia a {{titular}}<br>IBAN <strong>{{iban}}</strong><br>Concepto: {{codigo}} · {{alumna}}'),
        p('Administración · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  {
    clave: 'PAGO_RECIBIDO',
    nombre: 'Pago recibido',
    cuando: 'Administración registra un cobro de la reserva (parcial o completo)',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [
      ...BASE,
      v('importe_pagado', 'Importe de este pago', '300,00 €'),
      v('forma_pago', 'Forma de pago', 'Transferencia'),
      v('fecha_pago', 'Día del pago', 'martes 3 de noviembre'),
      v('recibo', 'Número de recibo', 'R-2026-0001'),
      v('pendiente', 'Lo que queda por pagar', '0,00 €'),
      v('situacion', 'Cómo queda la reserva tras el pago', 'Con este pago, la plaza de Lucía Márquez Peña queda reservada.'),
    ],
    predeterminada: {
      nombre: 'Pago recibido',
      asunto: 'Pago recibido · {{alumna}} · recibo {{recibo}}',
      cuerpoHtml: [
        saludo,
        p('Hemos recibido <strong>{{importe_pagado}}</strong> ({{forma_pago}}, {{fecha_pago}}) para la reserva de plaza de <strong>{{alumna}}</strong> en {{curso}}.'),
        caja('Recibo <strong>{{recibo}}</strong> · {{codigo}}'),
        p('{{situacion}}'),
        p('Para cualquier duda pueden llamar a administración ({{centro_telefono}}).'),
        p('Administración · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  {
    clave: 'RESERVA_VENCIDA',
    nombre: 'Aviso interno: reserva vencida',
    cuando: 'Pasa el plazo de la reserva sin pagarla (a secretaría y administración)',
    destinatario: 'secretaria',
    obligatorio: false,
    disponible: true,
    variables: [
      v('alumna', 'Nombre completo de la alumna', 'Lucía Márquez Peña'),
      v('tutor', 'Nombre completo del tutor', 'Elena Peña Ríos'),
      v('codigo', 'Código de la solicitud', 'B2027-0001'),
      v('curso', 'Etapa y curso', 'Bachillerato 1º'),
      v('telefono', 'Teléfono de la familia', '+34 622 418 903'),
      v('importe', 'Importe pendiente', '300,00 €'),
      v('fecha_limite', 'Día en que venció', 'jueves 5 de noviembre'),
      v('enlace', 'Enlace a la solicitud en la plataforma', 'https://app.albaydar.org/admision?ref=B2027-0001'),
      v('boton', 'Botón con el enlace', '<a href="#">Botón</a>', true),
    ],
    predeterminada: {
      nombre: 'Aviso: reserva vencida',
      asunto: 'Reserva vencida sin pagar · {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Reserva vencida sin pagar</h2>',
        p('La reserva de plaza de <strong>{{alumna}}</strong> ({{curso}}) venció el {{fecha_limite}} con <strong>{{importe}}</strong> pendiente.'),
        caja('Familia: {{tutor}} · {{telefono}}'),
        p('La plaza sigue ocupada hasta que decidáis: registrar el pago si llega, cambiar el plazo o «Liberar plaza» en el control de reservas.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    // Ajuste A5 (respuesta del centro, 11/11/2026): la reserva vencida la libera secretaría, caso por caso.
    clave: 'PLAZA_LIBERADA',
    nombre: 'Plaza liberada',
    cuando: 'Secretaría libera la plaza de una reserva sin pagar (control de reservas)',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, ...DECISION, v('fecha_limite', 'Último día que tenía para pagar', 'jueves 5 de noviembre')],
    predeterminada: {
      nombre: 'Plaza liberada',
      asunto: 'Reserva de plaza sin completar · {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        saludo,
        p('La reserva de plaza de <strong>{{alumna}}</strong> para {{etapa}} (curso {{curso_escolar}}) no se completó en el plazo, que terminaba el {{fecha_limite}}, así que la plaza ha quedado libre.'),
        p('Si sigue interesada o se trata de un error, llamen a secretaría ({{centro_telefono}}) y lo revisamos.'),
        p('Secretaría · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
  // ── Fase 04: matrícula digital ──
  {
    clave: 'MATRICULA_ENLACE',
    nombre: 'Enlace de la matrícula',
    cuando: 'Secretaría abre la matrícula o envía un enlace nuevo',
    destinatario: 'familia',
    obligatorio: true,
    disponible: true,
    variables: [...BASE, v('curso_escolar', 'Curso escolar', '2027/28'), v('fecha_limite', 'Último día en que sirve el enlace', 'jueves 30 de septiembre'), ...ENLACE],
    predeterminada: {
      nombre: 'Enlace de la matrícula',
      asunto: 'Matrícula de {{alumna}} · curso {{curso_escolar}}',
      cuerpoHtml: [
        '<h2>Ya pueden hacer la matrícula</h2>',
        saludo,
        p('Ya está abierta la matrícula de <strong>{{alumna}}</strong> en {{curso}} para el curso {{curso_escolar}}.'),
        p('Desde su enlace personal, sin crear una cuenta, podrán completar los datos, subir los documentos y firmar. Lo que rellenen se guarda solo, así que pueden hacerlo en varias veces.'),
        '{{boton}}',
        p('El enlace es personal: no lo compartan. Sirve hasta el {{fecha_limite}}.'),
      ].join('\n'),
    },
  },
  {
    clave: 'MATRICULA_ENLACE_PROGENITOR',
    nombre: 'Enlace para la firma del otro progenitor',
    cuando: 'Secretaría envía un enlace al otro progenitor para que firme',
    destinatario: 'familia',
    obligatorio: true,
    disponible: true,
    variables: [...BASE, v('curso_escolar', 'Curso escolar', '2027/28'), v('fecha_limite', 'Último día en que sirve el enlace', 'jueves 30 de septiembre'), ...ENLACE],
    predeterminada: {
      nombre: 'Firma del otro progenitor',
      asunto: 'Su firma en la matrícula de {{alumna}}',
      cuerpoHtml: [
        '<h2>Necesitamos su firma</h2>',
        saludo,
        p('En la matrícula de <strong>{{alumna}}</strong> para el curso {{curso_escolar}} hay documentos que debe firmar usted: la información sobre protección de datos y sus autorizaciones.'),
        p('Desde este enlace podrá leerlos y firmarlos, sin crear una cuenta.'),
        '{{boton}}',
        p('El enlace es personal: no lo comparta. Sirve hasta el {{fecha_limite}}.'),
      ].join('\n'),
    },
  },
  {
    clave: 'MATRICULA_RECIBIDA',
    nombre: 'Matrícula recibida',
    cuando: 'La familia (o secretaría) envía la matrícula: lleva los documentos firmados en PDF',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, v('curso_escolar', 'Curso escolar', '2027/28'), v('documentos', 'Lista de los documentos firmados que se adjuntan', '<ul><li>Impreso de matriculación</li></ul>', true)],
    predeterminada: {
      nombre: 'Matrícula recibida',
      asunto: 'Hemos recibido la matrícula de {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Matrícula recibida</h2>',
        saludo,
        p('Hemos recibido la matrícula de <strong>{{alumna}}</strong> en {{curso}} para el curso {{curso_escolar}}. Secretaría la revisará y les avisará cuando quede registrada.'),
        p('Les adjuntamos una copia en PDF de los documentos que han firmado:'),
        '{{documentos}}',
        p('Si hay que corregir algo, secretaría se pondrá en contacto con ustedes.'),
      ].join('\n'),
    },
  },
  {
    clave: 'AVISO_MATRICULA_ENVIADA',
    nombre: 'Aviso interno: matrícula enviada',
    cuando: 'La familia envía la matrícula desde su enlace (a secretaría)',
    destinatario: 'secretaria',
    obligatorio: false,
    disponible: true,
    variables: [
      v('alumna', 'Nombre completo de la alumna', 'Lucía Márquez Peña'),
      v('codigo', 'Código de la matrícula', 'M-2027-0001'),
      v('curso', 'Etapa y curso', 'Bachillerato 1º'),
      v('curso_escolar', 'Curso escolar', '2027/28'),
      v('enlace', 'Enlace a la matrícula en la plataforma', 'https://app.albaydar.org/enrollments/uuid'),
      v('boton', 'Botón con el enlace', '<a href="#">Botón</a>', true),
    ],
    predeterminada: {
      nombre: 'Aviso: matrícula enviada',
      asunto: 'Matrícula enviada · {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Matrícula enviada</h2>',
        p('La familia de <strong>{{alumna}}</strong> ha enviado la matrícula de {{curso}} ({{curso_escolar}}). Está lista para revisarla y exportarla a Séneca.'),
        '{{boton}}',
      ].join('\n'),
    },
  },
  {
    clave: 'MATRICULA_DEVUELTA',
    nombre: 'Matrícula devuelta para corregir',
    cuando: 'Secretaría devuelve una matrícula enviada para que la familia corrija algo',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, v('curso_escolar', 'Curso escolar', '2027/28'), v('motivo', 'Qué hay que corregir', 'Falta la copia del DNI por la cara de atrás.')],
    predeterminada: {
      nombre: 'Matrícula devuelta',
      asunto: 'Hay que revisar la matrícula de {{alumna}} · {{codigo}}',
      cuerpoHtml: [
        '<h2>Hay que revisar la matrícula</h2>',
        saludo,
        p('Hemos revisado la matrícula de <strong>{{alumna}}</strong> para el curso {{curso_escolar}} y necesitamos que corrijan lo siguiente:'),
        caja('{{motivo}}'),
        p('Pueden hacerlo desde el mismo enlace personal con el que la rellenaron y volver a enviarla. Si no lo encuentran, escríbannos y les enviaremos uno nuevo.'),
      ].join('\n'),
    },
  },
  {
    clave: 'MATRICULA_CONFIRMADA',
    nombre: 'Confirmación de matrícula',
    cuando: 'Matrícula exportada a Séneca',
    destinatario: 'familia',
    obligatorio: false,
    disponible: true,
    variables: [...BASE, v('etapa', 'Etapa', 'Bachillerato'), v('curso_escolar', 'Curso escolar', '2027/28')],
    predeterminada: {
      nombre: 'Confirmación de matrícula',
      asunto: 'Matrícula confirmada · {{alumna}} · curso {{curso_escolar}}',
      cuerpoHtml: [
        saludo,
        // El mockup añadía «Adjuntamos el listado de libros y el calendario de acogida»: no los tenemos (pregunta 33).
        p('La matrícula de <strong>{{alumna}}</strong> en {{etapa}} ha quedado registrada.'),
        p('Secretaría · {{centro_nombre}}'),
      ].join('\n'),
    },
  },
];

export type ClaveEvento = (typeof EVENTOS)[number]['clave'];
export const evento = (clave: string) => EVENTOS.find((e) => e.clave === clave);
