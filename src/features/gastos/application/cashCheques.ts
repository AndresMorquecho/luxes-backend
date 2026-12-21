import type { Prisma } from '@prisma/client';
import { clasificarMovimientos } from './balanceClassification.js';
import { esCategoriaNomina } from './payrollCash.js';

// Misma regla de Inicio y Balances. El abono gana incluso cuando pertenece
// a otra fecha o al método de cheques de la misma cuenta corriente.
// Nunca filtrar el abono por el rango o el método del gasto manual.
export async function gastosConciliadosEnCompras(
  db: Prisma.TransactionClient, fecha?: { gte?: Date; lt: Date },
) {
  const candidatos = await db.gasto.findMany({
    where: { fecha, concepto: { contains: 'cheque', mode: 'insensitive' }, metodoPagoId: { not: null } },
    select: { id: true, fecha: true, concepto: true, monto: true, categoria: true, metodoPagoId: true,
      proveedor: true, updatedAt: true, createdAt: true },
  });
  const generales = candidatos.filter(g => !esCategoriaNomina(g.categoria));
  if (!generales.length) return [];
  const filas = await db.balanceClasificacion.findMany({ where: { origen: 'gasto', fecha } });
  const clasificador = await clasificarMovimientos(db, filas, generales);
  return generales.filter(g => clasificador.incluidoEnCompras(g)).map(g => g.id);
}
