import type { Prisma } from '@prisma/client';
import { payments } from '../../nomina/application/payrollCalculation.js';
import { paymentInPeriod, type BalancePeriod } from './balanceRules.js';

const payrollCategories = new Set(['nomina', 'nómina', 'nominas', 'nóminas', 'recursos_humanos']);

/** Gasto y abono con el mismo ID representan un solo movimiento.
 * Prevalecen importe y fecha de caja. Solo se usa el abono si falta el asiento.
 * Un gasto manual sin vínculo conserva su propio devengo.
 */
export async function payrollCash(db: Prisma.TransactionClient, period: BalancePeriod) {
  const rows = await db.nominaRegistro.findMany({ select: { abonos: true } });
  const abonos = rows.flatMap(row => payments(row.abonos));
  const ids = new Set(abonos.map(a => a.id).filter(Boolean));
  const inPeriod = abonos.filter(a => paymentInPeriod(a.fecha, period));
  const gastos = await db.gasto.findMany({
    where: { OR: [
      { fecha: period.calendar },
      { id: { in: inPeriod.map(a => a.id).filter(Boolean) } },
    ] },
    select: { id: true, fecha: true, monto: true, categoria: true },
  });
  const posted = new Set(gastos.map(g => g.id));
  const actual = gastos.filter(g => paymentInPeriod(g.fecha, period));
  const manual = actual.filter(g => !ids.has(g.id) && payrollCategories.has(g.categoria.toLowerCase()));
  const general = actual.filter(g => !ids.has(g.id) && !payrollCategories.has(g.categoria.toLowerCase()));
  const payrollPayments: { fecha: string | Date; monto: number }[] = actual
    .filter(g => ids.has(g.id) || payrollCategories.has(g.categoria.toLowerCase()))
    .map(g => ({ fecha: g.fecha, monto: Number(g.monto) }));
  for (const ab of inPeriod) {
    if (ab.id && posted.has(ab.id)) continue;
    if (ab.id) posted.add(ab.id);
    payrollPayments.push({ fecha: ab.fecha, monto: ab.monto });
  }
  return { general, manual, payrollPayments };
}
