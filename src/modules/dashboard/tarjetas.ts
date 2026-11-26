import type { Permiso } from '../permisos/catalogo';

/**
 * Dashboard configurable por perfil (reunión del 18/11/2026): catálogo de tarjetas. El front
 * tiene la misma lista (`dashboard-cards.ts`): si cambia una tarjeta, cambia en los dos repos.
 *
 * Cada tarjeta exige uno de sus permisos (basta uno): un perfil sin él no la puede tener.
 * Tamaño: columnas que ocupa en una rejilla de 4 (1 pequeña, 2 mediana, 4 ancha).
 */
export const TAMANOS = [1, 2, 4] as const;
export type Tamano = (typeof TAMANOS)[number];

export const TARJETAS = [
  { id: 'cobros-pendientes', permisos: ['cobros.ver'], tamanos: [1, 2], defecto: 1 },
  { id: 'entrevistas-semana', permisos: ['entrevistas.ver'], tamanos: [1, 2], defecto: 1 },
  { id: 'alumnado-activo', permisos: ['alumnado.ver'], tamanos: [1, 2], defecto: 1 },
  { id: 'matriculas-proceso', permisos: ['matricula.ver'], tamanos: [1, 2], defecto: 1 },
  { id: 'embudo', permisos: ['solicitudes.ver'], tamanos: [2, 4], defecto: 4 },
  { id: 'alertas-plazo', permisos: ['evaluacion.ver', 'cobros.ver'], tamanos: [2, 4], defecto: 4 },
  { id: 'tareas-captacion', permisos: ['crm.ver'], tamanos: [2, 4], defecto: 2 },
  { id: 'solicitudes-revisar', permisos: ['solicitudes.ver'], tamanos: [2, 4], defecto: 2 },
  { id: 'entrevistas-proximas', permisos: ['entrevistas.ver'], tamanos: [2, 4], defecto: 2 },
  { id: 'decisiones-pendientes', permisos: ['evaluacion.ver'], tamanos: [2, 4], defecto: 2 },
  { id: 'resumen-indicadores', permisos: ['indicadores.ver'], tamanos: [2, 4], defecto: 4 },
] as const satisfies readonly { id: string; permisos: readonly Permiso[]; tamanos: readonly Tamano[]; defecto: Tamano }[];

export type TarjetaId = (typeof TARJETAS)[number]['id'];
export const IDS_TARJETA = TARJETAS.map((t) => t.id) as [TarjetaId, ...TarjetaId[]];

export interface TarjetaDiseno {
  id: TarjetaId;
  tamano: Tamano;
}

const t = (id: TarjetaId, tamano?: Tamano): TarjetaDiseno => ({ id, tamano: tamano ?? TARJETAS.find((x) => x.id === id)!.defecto });

/**
 * El de serie de cada perfil: lo de su trabajo diario arriba. Un perfil creado después (sin
 * diseño de serie) ve todo lo que puede, en el orden del catálogo.
 */
export const DISENOS_DE_SERIE: Record<string, TarjetaDiseno[]> = {
  DIRECCION: [
    t('alumnado-activo'), t('matriculas-proceso'), t('cobros-pendientes'), t('entrevistas-semana'),
    t('decisiones-pendientes'), t('solicitudes-revisar'), t('embudo'), t('resumen-indicadores'), t('alertas-plazo'),
  ],
  SECRETARIA: [
    t('entrevistas-semana'), t('matriculas-proceso'), t('alumnado-activo'),
    t('solicitudes-revisar'), t('entrevistas-proximas'), t('tareas-captacion'), t('decisiones-pendientes'), t('embudo'), t('alertas-plazo'),
  ],
  ADMINISTRACION: [t('cobros-pendientes', 2), t('alumnado-activo', 2), t('alertas-plazo'), t('resumen-indicadores')],
  COMERCIAL: [t('tareas-captacion'), t('solicitudes-revisar'), t('entrevistas-semana'), t('alumnado-activo'), t('embudo')],
};
