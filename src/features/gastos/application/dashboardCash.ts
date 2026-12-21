import type { Prisma } from '@prisma/client';
import { getEcuadorDateString as day } from '../../../shared/utils/dateOnly.js';
import { leerRoles } from '../../nomina/application/payrollRead.js';
import { calcularRol } from '../../nomina/application/payrollCalculation.js';
import { balancePeriod, paymentInPeriod, roundMoney, roleCutoff, type BalancePeriod } from './balanceRules.js';
import { clasificadorPeriodo, movimientosDeCaja } from './balanceClassification.js';
import { cashByRole, otherPaymentMonths, payrollCash } from './payrollCash.js';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export function previousPeriod(period: BalancePeriod) {
  const first = period.calendar.gte.getTime();
  return balancePeriod(iso(first - (period.calendar.lt.getTime() - first)), iso(first - DAY));
}

// La caja usa la fecha real de pago, incluso si el rol o la orden son anteriores.
// El período anterior y el actual se leen en una sola instantánea.
export async function dashboardCash(db: Prisma.TransactionClient, period: BalancePeriod) {
  const previous = previousPeriod(period);
  const both = balancePeriod(previous.desde, period.hasta);
  const { payrollPayments, general, manual } = await payrollCash(db, both);
  const clasificar = await clasificadorPeriodo(db, both, general);
  const cajaEspecial = movimientosDeCaja();
  const ingresos = await db.ingreso.findMany({
    where: { fecha: both.calendar }, select: { id: true, fecha: true, monto: true, categoria: true, updatedAt: true },
  });
  const cobros = await db.abonoProforma.findMany({
    where: { fecha: both.payments }, select: { fecha: true, monto: true },
  });
  const compras = await db.abonoCompra.findMany({
    where: { fecha: both.payments }, select: { fecha: true, monto: true },
  });
  const anticipos = await db.egreso.findMany({
    where: { fecha: both.calendar, tipo: 'ANTICIPO' }, select: { id: true, fecha: true, monto: true },
  });
  const daily = new Map<string, { ingresos: number; egresos: number }>();
  for (let t = period.calendar.gte.getTime(); t < period.calendar.lt.getTime(); t += DAY) {
    daily.set(iso(t), { ingresos: 0, egresos: 0 });
  }
  const categorias = new Map<string, number>();
  const actual = { ingresos: 0, egresos: 0 }, anterior = { ingresos: 0, egresos: 0 };
  function add(row: { fecha: string | Date; monto: unknown }, categoria?: string) {
    const fecha = day(row.fecha);
    const cantidad = Math.round(Number(row.monto) * 100);
    const campo = categoria ? 'egresos' : 'ingresos';
    const target = daily.get(fecha);
    if (target) {
      target[campo] += cantidad;
      actual[campo] += cantidad;
      if (categoria) categorias.set(categoria, (categorias.get(categoria) ?? 0) + cantidad);
    } else if (fecha >= previous.desde && fecha <= previous.hasta) {
      anterior[campo] += cantidad;
    }
  }
  for (const row of cobros) add(row);
  for (const row of ingresos) {
    add(row);
    const grupo = clasificar.ingreso(row);
    if (grupo !== 'Otros ingresos' && paymentInPeriod(row.fecha, period)) cajaEspecial.agregar('entradas', grupo, row.monto);
  }
  const gastosIncluidosEnCompras: string[] = [];
  for (const row of general) {
    if (clasificar.incluidoEnCompras(row)) {
      gastosIncluidosEnCompras.push(row.id);
      continue;
    }
    const { grupo, devenga } = clasificar.gasto(row);
    add(row, grupo);
    if (!devenga && paymentInPeriod(row.fecha, period)) cajaEspecial.agregar('salidas', grupo, row.monto);
  }
  for (const row of manual) add(row, 'Otros gastos de personal');
  for (const row of compras) add(row, 'Compras (OC)');
  for (const row of anticipos) add(row, 'Anticipos separados');
  for (const row of payrollPayments) add(row, 'Pagos de nómina');

  const pagos = payrollPayments.filter(row => paymentInPeriod(row.fecha, period));
  const origen = cashByRole(pagos, period);
  const mes = period.desde.slice(0, 7);
  const mensual = period.desde.endsWith('-01') && period.hasta.startsWith(mes);
  // El neto mensual usa las mismas quincenas que Balances, aun con el mes en curso.
  const inicio = period.calendar.gte;
  const fin = new Date(Date.UTC(inicio.getUTCFullYear(), inicio.getUTCMonth() + 1, 1));
  const roles = mensual ? (await leerRoles(db, { fechaFin: { gte: inicio, lt: fin } })).map(calcularRol) : [];
  const mesCompleto = balancePeriod(period.desde, iso(fin.getTime() - DAY));
  const abonadoEnPeriodo = roundMoney(roles.reduce((s, r) =>
    s + roleCutoff(r.netoRecibir, r.abonos, mesCompleto).dentro, 0));
  const totales = (campo: 'netoRecibir' | 'pendiente' | 'excedente' | 'totalAbonado') =>
    roundMoney(roles.reduce((s, r) => s + r[campo], 0));
  const cruces = new Map<string, { pago: string; rol: string; monto: number }>();
  for (const p of pagos) {
    const pago = day(p.fecha).slice(0, 7);
    const rol = p.cierre.slice(0, 7);
    const key = pago + '/' + rol;
    const item = cruces.get(key) ?? { pago, rol, monto: 0 };
    item.monto = roundMoney(item.monto + p.monto);
    cruces.set(key, item);
  }
  return {
    movimientosCaja: cajaEspecial.detalle, gastosIncluidosEnCompras,
    totalIngresos: actual.ingresos / 100, totalEgresos: actual.egresos / 100,
    totalIngresosPrev: anterior.ingresos / 100, totalEgresosPrev: anterior.egresos / 100,
    dailyData: [...daily].map(([fecha, v]) => ({
      fecha, ingresos: v.ingresos / 100, egresos: v.egresos / 100, balance: (v.ingresos - v.egresos) / 100,
    })),
    egresosDistribucion: [...categorias].map(([categoria, cents]) => ({
      categoria, valor: cents / 100, porcentaje: actual.egresos ? Math.round(cents / actual.egresos * 1000) / 10 : 0,
    })).sort((a, b) => b.valor - a.valor),
    anticiposPeriodo: anticipos.filter(row => paymentInPeriod(row.fecha, period)),
    nomina: {
      porMesRol: origen.porMesRol,
      pagosPeriodo: (categorias.get('Pagos de nómina') ?? 0) / 100,
      anticipos: (categorias.get('Anticipos separados') ?? 0) / 100,
      cruces: [...cruces.values()].sort((a,b) => a.pago.localeCompare(b.pago) || a.rol.localeCompare(b.rol)),
      ...(mensual && {
        neto: totales('netoRecibir'), pendiente: totales('pendiente'), excedente: totales('excedente'),
        abonadoEnPeriodo, abonadoRol: totales('totalAbonado'),
        otrosMeses: otherPaymentMonths(roles.flatMap(r => r.abonos), mes),
      }),
    },
  };
}
