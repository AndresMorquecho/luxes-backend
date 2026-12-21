import { cuentaDe, esPacificoCompartido, pacifico } from '../../../shared/utils/cuentaBancaria.js';
import type { Prisma } from '@prisma/client';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { balancePeriod, paymentInPeriod, type BalancePeriod } from './balanceRules.js';
import { gastosConciliadosEnCompras } from './cashCheques.js';

type Importe = { metodoPagoId: string | null; monto: unknown };
function sumar(filas: Importe[]) {
  const total = new Map<string, number>();
  for (const { metodoPagoId, monto } of filas) {
    if (metodoPagoId) total.set(metodoPagoId, (total.get(metodoPagoId) ?? 0) + Math.round(Number(monto) * 100));
  }
  return (id: string) => total.get(id) ?? 0;
}

// Los abonos pueden ser instantes de Ecuador o fechas históricas a las
// 00:00 UTC. Para el período se usa la misma regla que en el cierre.
async function totales(db: Prisma.TransactionClient, omitidos: string[], periodo?: BalancePeriod) {
  const fecha = periodo?.calendar;
  const seleccionar = { fecha: true, monto: true, metodoPagoId: true };
  const resumir = (filas: { metodoPagoId: string | null; _sum: { monto: unknown } }[]) =>
    sumar(filas.map(f => ({ metodoPagoId: f.metodoPagoId, monto: f._sum.monto })));
  const ventasTodas = periodo ? null : await db.abonoProforma.groupBy({ by: ['metodoPagoId'], _sum: { monto: true } });
  const comprasTodas = periodo ? null : await db.abonoCompra.groupBy({ by: ['metodoPagoId'], _sum: { monto: true } });
  const ventas = periodo
    ? sumar((await db.abonoProforma.findMany({ where: { fecha: periodo.payments }, select: seleccionar }))
      .filter(p => paymentInPeriod(p.fecha, periodo)))
    : resumir(ventasTodas!);
  const compras = periodo
    ? sumar((await db.abonoCompra.findMany({ where: { fecha: periodo.payments }, select: seleccionar }))
      .filter(p => paymentInPeriod(p.fecha, periodo)))
    : resumir(comprasTodas!);
  const entradas = await db.ingreso.groupBy({
    by: ['metodoPagoId'], where: { fecha }, _sum: { monto: true },
  });
  const salidas = await db.gasto.groupBy({
    by: ['metodoPagoId'], where: { fecha, id: { notIn: omitidos } }, _sum: { monto: true },
  });
  const ingresos = resumir(entradas);
  const gastos = resumir(salidas);
  const recibidas = sumar((await db.transferencia.groupBy({
    by: ['destinoMetodoId'], where: { fecha }, _sum: { monto: true },
  })).map(t => ({ metodoPagoId: t.destinoMetodoId, monto: t._sum.monto })));
  const enviadas = sumar((await db.transferencia.groupBy({
    by: ['origenMetodoId'], where: { fecha }, _sum: { monto: true },
  })).map(t => ({ metodoPagoId: t.origenMetodoId, monto: t._sum.monto })));

  return (id: string) => {
    const entrada = ventas(id) + ingresos(id) + recibidas(id);
    const salida = compras(id) + gastos(id) + enviadas(id);
    return { ingresos: entrada / 100, egresos: salida / 100, neto: (entrada - salida) / 100 };
  };
}

export async function saldosPorMetodo(db: Prisma.TransactionClient, desde?: Date, hasta?: Date) {
  const metodos = await db.metodoPago.findMany({ orderBy: { nombre: 'asc' } });
  const omitidos = await gastosConciliadosEnCompras(db);
  const acumulado = await totales(db, omitidos);
  const periodo = desde && hasta
    ? await totales(db, omitidos, balancePeriod(getEcuadorDateString(desde), getEcuadorDateString(hasta)))
    : acumulado;
  // Primero conciliar cheques, luego sumar los dos métodos una sola vez.
  // Los flujos del período siguen separados para poder auditar cada canal.
  const compartido = (Math.round(acumulado(pacifico.corriente).neto * 100)
    + Math.round(acumulado(pacifico.cheques).neto * 100)) / 100;
  return metodos.map(m => {
    const importe = periodo(m.id);
    return {
      ...m, cuentaId: cuentaDe(m.id),
      ...(esPacificoCompartido(m.id)
        ? { cuentaNombre: pacifico.nombre, saldoActual: compartido, saldoMetodo: acumulado(m.id).neto }
        : { saldoActual: acumulado(m.id).neto }),
      ingresosPeriod: importe.ingresos, egresosPeriod: importe.egresos, netoPeriod: importe.neto,
    };
  });
}
