import type { Prisma, PrismaClient } from '@prisma/client';
import { mismaCuenta, numeroEnAbono } from '../utils/cheque.js';
import { lockOrder, money } from '../../features/compras/infrastructure/adapters/persistence/compraLifecycle.js';

export async function syncPurchaseBalance(tx: Prisma.TransactionClient, orderId: string) {
  const cxp = await tx.cuentaPorPagar.findUnique({ where: { ordenCompraId: orderId } });
  if (!cxp || cxp.estado === 'anulada') return;
  const sum = await tx.abonoCompra.aggregate({ where: { ordenCompraId: orderId }, _sum: { monto: true } });
  const paid = money(sum._sum.monto || 0), balance = money(Math.max(0, cxp.montoTotal - paid));
  await tx.cuentaPorPagar.update({ where: { id: cxp.id }, data: { montoPagado: paid, saldo: balance, estado: balance <= 0 ? 'pagado' : paid > 0 ? 'parcial' : 'pendiente' } });
  await tx.ordenCompra.update({ where: { id: orderId }, data: { estadoPago: balance <= 0 ? 'pagado' : paid > 0 ? 'parcial' : 'sin_pagar' } });
}

type PagoCheque = { ordenCompraId: string; metodoPagoId: string; monto: number };
type NuevoPago = PagoCheque & { referencia?: string; registradoPorUserId?: string | null };

// El llamador mantiene bloqueada la orden. Los métodos de corriente y
// cheques pueden designar la misma cuenta en el catálogo.
async function metodosDeCuenta(tx: Prisma.TransactionClient, id: string) {
  const metodos = await tx.metodoPago.findMany({ select: { id: true, nombre: true, tipo: true } });
  const origen = metodos.find(m => m.id === id);
  return metodos.filter(m => m.id === id || mismaCuenta(origen, m)).map(m => m.id);
}

async function abonoDeCheque(tx: Prisma.TransactionClient, pago: PagoCheque, numero: string) {
  const metodos = await metodosDeCuenta(tx, pago.metodoPagoId);
  const abonos = await tx.abonoCompra.findMany({
    where: { ordenCompraId: pago.ordenCompraId, metodoPagoId: { in: metodos }, monto: pago.monto },
    select: { referencia: true },
  });
  // La búsqueda por subcadena confundía, por ejemplo, el 12 con el 123.
  return abonos.some(a => numeroEnAbono(a.referencia) === numero);
}

export async function validarChequeUnico(
  tx: Prisma.TransactionClient, ordenCompraId: string, metodoPagoId: string, numeroCheque: string, excepto?: string,
) {
  if (!numeroCheque.trim()) throw new Error('Se requiere el número de cheque.');
  const metodos = await metodosDeCuenta(tx, metodoPagoId);
  const existente = await tx.chequeCompra.findFirst({
    where: { ordenCompraId, metodoPagoId: { in: metodos }, numeroCheque, estado: { not: 'CANCELADO' },
      ...(excepto && { id: { not: excepto } }) },
    select: { id: true },
  });
  if (existente) throw new Error('El cheque ya está registrado en esta orden y cuenta.');
}

export async function addPurchasePayment(tx: Prisma.TransactionClient, data: NuevoPago) {
  const numero = numeroEnAbono(data.referencia);
  if (numero && await abonoDeCheque(tx, data, numero)) {
    throw new Error('El abono de este cheque ya está registrado en la orden.');
  }
  return registrarPago(tx, data);
}

async function registrarPago(tx: Prisma.TransactionClient, data: NuevoPago) {
  const cxp = await tx.cuentaPorPagar.findUnique({ where: { ordenCompraId: data.ordenCompraId } });
  if (!cxp || cxp.estado === 'anulada' || !Number.isFinite(data.monto) || data.monto <= 0 || data.monto > cxp.saldo + 0.000001) throw new Error('El pago excede la deuda vigente o la deuda fue anulada.');
  const row = await tx.abonoCompra.create({ data, include: { metodoPago: true, registradoPor: { select: { id: true, nombre: true } } } });
  await syncPurchaseBalance(tx, data.ordenCompraId);
  return row;
}
export async function processPurchaseCheque(db: PrismaClient, id: string) {
  const ref = await db.chequeCompra.findUniqueOrThrow({ where: { id } });
  return db.$transaction(async tx => {
    await lockOrder(tx, ref.ordenCompraId);
    const cheque = await tx.chequeCompra.findUniqueOrThrow({ where: { id } });
    if (cheque.procesado || cheque.estado !== 'PENDIENTE') return cheque;
    const order = await tx.ordenCompra.findUniqueOrThrow({ where: { id: cheque.ordenCompraId } });
    if (order.estado === 'anulada') return tx.chequeCompra.update({ where: { id }, data: { estado: 'CANCELADO' } });
    const existing = await abonoDeCheque(tx, cheque, cheque.numeroCheque);
    if (!existing) await registrarPago(tx, { ordenCompraId: cheque.ordenCompraId, metodoPagoId: cheque.metodoPagoId, monto: cheque.monto, referencia: `Cobro Cheque N° ${cheque.numeroCheque}${cheque.referencia ? ` — ${cheque.referencia}` : ''}`, registradoPorUserId: cheque.registradoPorUserId });
    else await syncPurchaseBalance(tx, cheque.ordenCompraId);
    return tx.chequeCompra.update({ where: { id }, data: { estado: 'PROCESADO', procesado: true, notificado: true }, include: { ordenCompra: { include: { proveedor: true } }, metodoPago: true } });
  });
}
