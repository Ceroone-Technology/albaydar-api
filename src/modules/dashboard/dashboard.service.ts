import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ajustes, roles } from '../../db/schema';
import { db } from '../../lib/db';
import { badRequest, notFound } from '../../lib/errors';
import { permisosDe } from '../permisos/permisos.service';
import { DISENOS_DE_SERIE, IDS_TARJETA, TAMANOS, TARJETAS, type TarjetaDiseno, type TarjetaId } from './tarjetas';

/**
 * Dashboard configurable por perfil (reunión del 18/11/2026). El diseño de cada perfil (qué
 * tarjetas ve, en qué orden y de qué tamaño) se guarda en `ajustes` con la clave
 * «dashboard:<PERFIL>»; sin guardar, el de serie. Lo arma Dirección en Configuración › Dashboard.
 */
const clave = (rol: string) => `dashboard:${rol}`;

export const disenoBody = z.object({
  tarjetas: z
    .array(z.object({ id: z.enum(IDS_TARJETA), tamano: z.union(TAMANOS.map((n) => z.literal(n)) as [z.ZodLiteral<1>, z.ZodLiteral<2>, z.ZodLiteral<4>]) }))
    .max(TARJETAS.length),
});

/** Qué tarjetas puede tener un perfil (según sus permisos de ahora). */
async function puede(rol: string): Promise<(id: TarjetaId) => boolean> {
  const ef = await permisosDe([rol]);
  return (id) => {
    const tarjeta = TARJETAS.find((x) => x.id === id)!;
    return ef.superadmin || tarjeta.permisos.some((p) => (ef.permisos as string[]).includes(p));
  };
}

function deSerie(rol: string): TarjetaDiseno[] {
  return DISENOS_DE_SERIE[rol] ?? TARJETAS.map((x) => ({ id: x.id, tamano: x.defecto }));
}

/**
 * El diseño de un perfil. Si sus permisos cambian después de guardarlo, las tarjetas que ya no
 * puede ver no se enseñan (y vuelven solas si recupera el permiso).
 */
export async function disenoDe(rol: string) {
  const [fila] = await db.select().from(ajustes).where(eq(ajustes.clave, clave(rol)));
  const guardado = fila ? disenoBody.safeParse(fila.valor) : null;
  const tarjetas = guardado?.success ? guardado.data.tarjetas : deSerie(rol);
  const ve = await puede(rol);
  return { perfil: rol, deSerie: !guardado?.success, tarjetas: tarjetas.filter((x) => ve(x.id)) };
}

async function rolExiste(rol: string) {
  const [r] = await db.select({ codigo: roles.codigo, nombre: roles.nombre }).from(roles).where(eq(roles.codigo, rol));
  if (!r) throw notFound('Ese perfil no existe.', 'PERFIL_NO_ENCONTRADO');
  return r;
}

/** Para el editor: el diseño y el catálogo, con las que ese perfil puede tener. */
export async function disenoParaEditar(rol: string) {
  const r = await rolExiste(rol);
  const ve = await puede(rol);
  return {
    ...(await disenoDe(rol)),
    nombre: r.nombre,
    catalogo: TARJETAS.map((x) => ({ id: x.id, tamanos: [...x.tamanos], defecto: x.defecto, disponible: ve(x.id) })),
  };
}

export async function guardarDiseno(rol: string, d: z.infer<typeof disenoBody>, usuarioId: string) {
  await rolExiste(rol);
  const ve = await puede(rol);
  const vistos = new Set<string>();
  for (const x of d.tarjetas) {
    if (vistos.has(x.id)) throw badRequest('TARJETA_REPETIDA', 'Una tarjeta solo puede estar una vez.');
    vistos.add(x.id);
    const tarjeta = TARJETAS.find((y) => y.id === x.id)!;
    if (!ve(x.id)) throw badRequest('TARJETA_SIN_PERMISO', 'Ese perfil no puede ver esa tarjeta: no tiene permiso en su módulo.', { tarjeta: x.id });
    if (!(tarjeta.tamanos as readonly number[]).includes(x.tamano)) throw badRequest('TAMANO_NO_VALIDO', 'Esa tarjeta no admite ese tamaño.', { tarjeta: x.id });
  }
  const valor = { tarjetas: d.tarjetas };
  await db
    .insert(ajustes)
    .values({ clave: clave(rol), valor, actualizadoPorId: usuarioId })
    .onConflictDoUpdate({ target: ajustes.clave, set: { valor, actualizadoPorId: usuarioId } });
  return disenoParaEditar(rol);
}

/** «Restaurar el de serie». */
export async function restaurarDiseno(rol: string) {
  await rolExiste(rol);
  await db.delete(ajustes).where(eq(ajustes.clave, clave(rol)));
  return disenoParaEditar(rol);
}
