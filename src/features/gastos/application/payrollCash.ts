import type { Prisma } from '@prisma/client';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { payments } from '../../nomina/application/payrollCalculation.js';
import { paymentInPeriod, roundMoney, type BalancePeriod } from './balanceRules.js';

const payrollCategories = new Set(['nomina', 'nómina', 'nominas', 'nóminas', 'recursos_humanos']);
export const esCategoriaNomina = (categoria: string) => payrollCategories.has(categoria.trim().toLowerCase());
type Payment = { fecha: Date | string; monto: number; cierre: string; sinAdjunto: boolean; revisar: boolean };

/** La fecha del asiento determina la salida. La quincena vinculada por ID
 * determina el origen. Una categoría o una descripción nunca crea un vínculo.
 */
export async function payrollCash(db: Prisma.TransactionClient, period: BalancePeriod) {
  const rows = await db.nominaRegistro.findMany({ select: { abonos: true, fechaFin: true, empleadoId: true } });
  const abonos = rows.flatMap(row => payments(row.abonos).map(a => ({
    ...a, empleadoId: row.empleadoId, nota: 'observaciones' in a ? String(a.observaciones ?? '') : '',
    cierre: getEcuadorDateString(row.fechaFin), sinAdjunto: !('comprobanteUrl' in a && a.comprobanteUrl),
  })));
  const linked = new Map<string, typeof abonos[number]>();
  const repeated = new Set<string>();
  for (const ab of abonos) {
    if (!ab.id) continue;
    if (linked.has(ab.id)) repeated.add(ab.id);
    else linked.set(ab.id, ab);
  }
  const inPeriod = abonos.filter(a => paymentInPeriod(a.fecha, period));
  const gastos = await db.gasto.findMany({
    where: { OR: [
      { fecha: period.calendar },
      { id: { in: inPeriod.map(a => a.id).filter(Boolean) } },
    ] },
    select: { id: true, fecha: true, monto: true, categoria: true, concepto: true, createdAt: true, updatedAt: true, proveedor: true, metodoPagoId: true },
  });
  const posted = new Set(gastos.map(g => g.id));
  const manual: typeof gastos = [], general: typeof gastos = [];
  const payrollPayments: Payment[] = [];
  // Las señales agregadas se reservan para el control interno de Balances.
  const coincidencias = new Map<string, { fecha: string; monto: number; cantidad: number }>();
  const avisos: { fecha: string; monto: number; motivo: string }[] = [];
  const registrar = (ab: typeof abonos[number], date: Date | string, monto: number) => {
    const fecha = getEcuadorDateString(date);
    const concepto = ab.nota.match(/\b(tarjeta|internet|préstamo|prestamo|arriendo|materiales|compra|factura|gasolina)\b/i)?.[1];
    if (concepto) avisos.push({ fecha, monto, motivo: 'El abono menciona ' + concepto.toLowerCase() });
    if (!ab.empleadoId) return;
    const key = JSON.stringify([ab.empleadoId, fecha, roundMoney(monto)]);
    const dato = coincidencias.get(key) ?? { fecha, monto, cantidad: 0 };
    dato.cantidad++;
    coincidencias.set(key, dato);
  };
  for (const g of gastos) {
    if (!paymentInPeriod(g.fecha, period)) continue;
    const personal = esCategoriaNomina(g.categoria);
    const ab = linked.get(g.id);
    if (!ab || !personal) {
      (personal ? manual : general).push(g);
      continue;
    }
    registrar(ab, g.fecha, Number(g.monto));
    const cierre = repeated.has(g.id) ? '' : ab.cierre;
    payrollPayments.push({
      fecha: g.fecha, monto: Number(g.monto), cierre, sinAdjunto: ab.sinAdjunto,
      revisar: !cierre || roundMoney(Number(g.monto)) !== roundMoney(ab.monto)
        || getEcuadorDateString(g.fecha) !== getEcuadorDateString(ab.fecha),
    });
  }
  // Abonos históricos sin asiento. Nunca duplicar un gasto de otra fecha o categoría.
  for (const ab of inPeriod) {
    if (ab.id && posted.has(ab.id)) continue;
    if (ab.id) posted.add(ab.id);
    registrar(ab, ab.fecha, ab.monto);
    payrollPayments.push({ fecha: ab.fecha, monto: ab.monto, cierre: repeated.has(ab.id) ? '' : ab.cierre,
      sinAdjunto: ab.sinAdjunto, revisar: true });
  }
  const conflictos = general.filter(g => linked.has(g.id));
  for (const { fecha, monto, cantidad } of coincidencias.values()) {
    if (cantidad > 1) avisos.push({ fecha, monto, motivo: cantidad + ' abonos del mismo importe a la misma persona, cada uno por' });
  }
  return { general, manual, payrollPayments, conflictos, avisos: avisos.sort((a,b) => a.fecha.localeCompare(b.fecha)) };
}


// Movimientos aplicados al rol del mes, agrupados por la fecha real del abono.
// Son la vista inversa de porMesRol y no se vuelven a sumar a la caja.
export function otherPaymentMonths(abonos: { fecha: string; monto: number }[], mesRol: string) {
  const meses = new Map<string, number>();
  for (const ab of abonos) {
    const mes = getEcuadorDateString(ab.fecha).slice(0, 7);
    if (mes && mes !== mesRol) meses.set(mes, (meses.get(mes) ?? 0) + Math.round(ab.monto * 100));
  }
  return [...meses].sort(([a], [b]) => a.localeCompare(b)).map(([mes, cents]) => ({ mes, monto: cents / 100 }));
}

export function cashByRole(items: Payment[], period: BalancePeriod) {
  const grupos = new Map<string, { mes: string; cantidad: number; monto: number }>();
  for (const p of items) {
    const mes = p.cierre.slice(0, 7);
    const grupo = grupos.get(mes) ?? { mes, cantidad: 0, monto: 0 };
    grupo.cantidad++;
    grupo.monto = roundMoney(grupo.monto + p.monto);
    grupos.set(mes, grupo);
  }
  const sinAdjunto = items.filter(p => p.sinAdjunto);
  return {
    porMesRol: [...grupos.values()].sort((a, b) => a.mes.localeCompare(b.mes)),
    deRolesPeriodo: roundMoney(items.reduce((s, p) =>
      s + (p.cierre >= period.desde && p.cierre <= period.hasta ? p.monto : 0), 0)),
    revisarCaja: items.filter(p => p.revisar).length,
    sinAdjunto: sinAdjunto.length,
    montoSinAdjunto: roundMoney(sinAdjunto.reduce((s, p) => s + p.monto, 0)),
  };
}
