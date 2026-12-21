import { createHash } from 'node:crypto';
import type { Prisma, Gasto, Ingreso } from '@prisma/client';
import { categoriaAdmitida, coincideCheque, pagoCheque } from '../features/gastos/application/balanceClassification.js';

// Solo para lotes de operaciones identificadas. La lista se mantiene fuera del repositorio.
// El llamador controla la transacción y puede verificar los informes antes de confirmar.
export type Cambio = {
  origen: 'ingreso' | 'gasto'; id: string; categoria: string; motivo: string;
  huella: string; abonoId: string | null;
};

export function huella(x: Gasto | Ingreso) {
  return createHash('sha256').update(JSON.stringify([
    x.id, x.fecha.toISOString(), Number(x.monto), x.categoria, x.concepto, x.notas, x.metodoPagoId,
    x.updatedAt.toISOString(), 'proveedor' in x ? x.proveedor : x.cliente, 'proyectoId' in x ? x.proyectoId : null,
  ])).digest('hex');
}

export async function registrarClasificaciones(tx: Prisma.TransactionClient, cambios: Cambio[]) {
  if (new Set(cambios.map(c => c.origen + ':' + c.id)).size !== cambios.length) throw Error('ID repetido');
  const ids = (origen: Cambio['origen']) => cambios.filter(c => c.origen === origen).map(c => c.id);
  const gastos = await tx.gasto.findMany({ where: { id: { in: ids('gasto') } }, include: { metodoPago: true } });
  const ingresos = await tx.ingreso.findMany({ where: { id: { in: ids('ingreso') } } });
  const pagos = await tx.abonoCompra.findMany({
    where: { id: { in: cambios.flatMap(c => c.abonoId ? [c.abonoId] : []) } }, include: pagoCheque,
  });
  const filas = cambios.map(c => {
    const g = gastos.find(g => g.id === c.id);
    const x = c.origen === 'gasto' ? g : ingresos.find(i => i.id === c.id);
    if (!x || huella(x) !== c.huella || !c.motivo?.trim()) throw Error('El origen cambió o falta el motivo');
    if (g && (g.proyectoId || /n[oó]mina|recursos_humanos/i.test(g.categoria))) throw Error('Movimiento vinculado');
    if (c.abonoId) {
      const pago = pagos.find(p => p.id === c.abonoId);
      if (!g || !pago || c.origen !== 'gasto' || c.categoria !== 'Cheque contabilizado en compras'
        || !coincideCheque(g, g.metodoPago?.nombre ?? '', pago)) throw Error('Cheque sin coincidencia inequívoca');
    } else if (!categoriaAdmitida(c.origen, c.categoria)) throw Error('Categoría desconocida');
    return {
      origen: c.origen, movimientoId: x.id, version: x.updatedAt, fecha: x.fecha, monto: x.monto,
      original: x.categoria, categoria: c.categoria, motivo: c.motivo, abonoId: c.abonoId,
    };
  });
  const existentes = await tx.balanceClasificacion.findMany({ where: {
    movimientoId: { in: cambios.map(c => c.id) },
  } });
  const nuevas = filas.filter(f => {
    const otra = existentes.find(x => x.origen === f.origen && x.movimientoId === f.movimientoId
      && x.version.getTime() === f.version.getTime());
    if (otra && (otra.categoria !== f.categoria || otra.abonoId !== f.abonoId || otra.motivo !== f.motivo)) {
      throw Error('Clasificación previa distinta');
    }
    return !otra;
  });
  return nuevas.length ? (await tx.balanceClasificacion.createMany({ data: nuevas })).count : 0;
}
