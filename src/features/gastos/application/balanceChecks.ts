import type { Prisma } from '@prisma/client';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { expenseCategory, roundMoney } from './balanceRules.js';

type Order = Prisma.OrdenCompraGetPayload<{
  include: { abonos: true; cheques: { select: { procesado: true; monto: true } } };
}>;
type Movimiento = { fecha: Date; monto: unknown; concepto: string; categoria: string };

// Señales para revisión humana. No ajustar importes automáticamente.
export function balanceChecks(orders: Order[], gastos: Movimiento[], ingresos: Movimiento[]) {
  const facturas = new Map<string, string[]>();
  const cheques: string[] = [];
  for (const oc of orders) {
    if (['anulada', 'rechazada', 'cancelada'].includes(oc.estado)) continue;
    const factura = oc.concepto?.trim().match(/^factura\s*#?\s*(\d+)$/i)?.[1];
    if (oc.proveedorId && factura) {
      const key = oc.proveedorId + ':' + factura;
      const lista = facturas.get(key) ?? [];
      lista.push(oc.numero);
      facturas.set(key, lista);
    }
    const procesado = oc.cheques.filter(c => c.procesado).reduce((s, c) => s + c.monto, 0);
    const abonado = oc.abonos.reduce((s, a) => s + a.monto, 0);
    if (roundMoney(procesado) > roundMoney(abonado)) cheques.push(oc.numero);
  }
  const conceptos: { fecha: string; grupo: string; motivo: string; monto: number }[] = [];
  for (const g of gastos) {
    const texto = (g.concepto || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const motivo = /\bnomina\b/.test(texto) ? 'Menciona nómina sin vínculo al rol'
      : /\bprestamo\b/.test(texto) ? 'Posible préstamo'
      : /\babono\b.*\bfact(ura)?\b/.test(texto) ? 'Abono de factura fuera de compras' : '';
    if (motivo) conceptos.push({ fecha: getEcuadorDateString(g.fecha), grupo: expenseCategory(g.categoria), motivo, monto: Number(g.monto) });
  }
  for (const i of ingresos) {
    if (/\b(saldo (de caja|anterior)|monto fantasma|avance (de )?tarjeta|pr[eé]stamo)\b/i.test(i.concepto)) {
      conceptos.push({ fecha: getEcuadorDateString(i.fecha), grupo: 'Otros ingresos', motivo: 'Confirmar el origen del ingreso', monto: Number(i.monto) });
    }
  }
  return {
    referencias: [...facturas.values()].filter(ids => ids.length > 1).map(ids => ids.sort()).sort(),
    cheques: cheques.sort(), conceptos: conceptos.sort((a,b) => a.fecha.localeCompare(b.fecha)),
  };
}
