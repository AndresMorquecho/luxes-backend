import type { Prisma, PrismaClient } from '@prisma/client';
import { mismaCuenta, numeroEnAbono } from '../utils/cheque.js';
import { lockOrder, money } from '../../features/compras/infrastructure/adapters/persistence/compraLifecycle.js';

// La pantalla y el borrado usan la misma decisión. Al borrar, leer de nuevo
// bajo el bloqueo de la orden para cubrir cobros simultáneos del programador.
export async function abonosConProteccion(tx: Prisma.TransactionClient, ordenCompraId: string) {
  const abonos = await tx.abonoCompra.findMany({
    where: { ordenCompraId }, orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
    include: { metodoPago: true, registradoPor: { select: { id: true, nombre: true } } },
  });
  if (!abonos.length) return [];
  const orden = await tx.ordenCompra.findUniqueOrThrow({
    where: { id: ordenCompraId },
    select: {
      proveedor: { select: { nombre: true } },
      cheques: {
        where: { OR: [{ procesado: true }, { estado: 'PROCESADO' }] },
        select: { monto: true, numeroCheque: true, referencia: true },
      },
    },
  });
  const enlaces = await tx.balanceClasificacion.findMany({
    where: { abonoId: { in: abonos.map(a => a.id) } }, select: { abonoId: true },
  });
  const vinculados = new Set(enlaces.map(f => f.abonoId));
  const coincidencias = abonos.map(a => {
    const ref = a.referencia?.trim();
    const numero = numeroEnAbono(ref, orden.proveedor?.nombre);
    const cheque = orden.cheques.find(c => money(c.monto) === money(a.monto) && (
      numero === c.numeroCheque || ref === c.numeroCheque || (!!ref && ref === c.referencia?.trim()) ||
      ref?.split(' — ', 1)[0] === 'Cobro Cheque N° ' + c.numeroCheque));
    return { cheque, numero };
  });
  // Algunos cheques históricos se cobraron con referencia libre o en blanco.
  // Proteger los candidatos ambiguos sólo si queda un cheque sin identificar.
  const sinIdentificar = new Set(orden.cheques.filter(c => !coincidencias.some(({ cheque }) =>
    cheque?.numeroCheque === c.numeroCheque && money(cheque.monto) === money(c.monto)))
    .map(c => money(c.monto)));
  return abonos.map((abono, i) => {
    const { cheque, numero } = coincidencias[i];
    return {
      ...abono, numeroCheque: cheque?.numeroCheque ?? numero ?? null,
      protegidoPorCheque: !!cheque || !!numero || vinculados.has(abono.id) || sinIdentificar.has(money(abono.monto)),
    };
  });
}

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

// El llamador mantiene bloqueada la orden. Comparar entre bancos no
// cambia el método en el que se contabiliza el abono.
const metodosComparables = (a: { id: string; tipo: string }, b: { id: string; tipo: string }) =>
  a.id === b.id || (a.tipo === 'BANCO' && b.tipo === 'BANCO');

async function proveedorDeOrden(tx: Prisma.TransactionClient, id: string) {
  const orden = await tx.ordenCompra.findUniqueOrThrow({
    where: { id }, select: { proveedor: { select: { nombre: true } } },
  });
  return orden.proveedor?.nombre;
}

async function abonoDeCheque(tx: Prisma.TransactionClient, pago: PagoCheque, numero: string, proveedor?: string) {
  const abonos = await tx.abonoCompra.findMany({
    where: { ordenCompraId: pago.ordenCompraId, referencia: { not: null } },
    select: { monto: true, referencia: true, metodoPago: { select: { id: true, tipo: true } } },
  });
  const posibles = abonos.filter(a => money(a.monto) === money(pago.monto) &&
    numeroEnAbono(a.referencia, proveedor) === numero);
  if (!posibles.length) return false;
  const metodo = await tx.metodoPago.findUniqueOrThrow({ where: { id: pago.metodoPagoId } });
  return posibles.some(a => metodosComparables(metodo, a.metodoPago));
}

export async function validarChequeUnico(
  tx: Prisma.TransactionClient, ordenCompraId: string, metodoPagoId: string, numeroCheque: string,
  monto: number, excepto?: string,
) {
  if (!numeroCheque.trim()) throw new Error('Se requiere el número de cheque.');
  const existentes = await tx.chequeCompra.findMany({
    where: { ordenCompraId, numeroCheque, estado: { not: 'CANCELADO' },
      ...(excepto && { id: { not: excepto } }) },
    select: { monto: true, metodoPago: { select: { id: true, nombre: true, tipo: true } } },
  });
  if (!existentes.length) return;
  const metodo = await tx.metodoPago.findUniqueOrThrow({ where: { id: metodoPagoId } });
  if (existentes.some(c => c.metodoPago.id === metodo.id || mismaCuenta(metodo, c.metodoPago) ||
      (metodosComparables(metodo, c.metodoPago) && money(c.monto) === money(monto)))) {
    throw new Error('El cheque ya está registrado en esta orden.');
  }
}

export async function validarAbonoCheque(tx: Prisma.TransactionClient, data: NuevoPago) {
  if (!data.referencia || !/cheque/i.test(data.referencia)) return;
  const proveedor = await proveedorDeOrden(tx, data.ordenCompraId);
  const numero = numeroEnAbono(data.referencia, proveedor);
  if (numero && await abonoDeCheque(tx, data, numero, proveedor)) {
    throw new Error('El abono de este cheque ya está registrado en la orden.');
  }
}

export async function addPurchasePayment(tx: Prisma.TransactionClient, data: NuevoPago) {
  await validarAbonoCheque(tx, data);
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
    const order = await tx.ordenCompra.findUniqueOrThrow({
      where: { id: cheque.ordenCompraId }, select: { estado: true, proveedor: { select: { nombre: true } } },
    });
    if (order.estado === 'anulada') return tx.chequeCompra.update({ where: { id }, data: { estado: 'CANCELADO' } });
    const existing = await abonoDeCheque(tx, cheque, cheque.numeroCheque, order.proveedor?.nombre);
    if (!existing) await registrarPago(tx, { ordenCompraId: cheque.ordenCompraId, metodoPagoId: cheque.metodoPagoId, monto: cheque.monto, referencia: `Cobro Cheque N° ${cheque.numeroCheque}${cheque.referencia ? ` — ${cheque.referencia}` : ''}`, registradoPorUserId: cheque.registradoPorUserId });
    else await syncPurchaseBalance(tx, cheque.ordenCompraId);
    return tx.chequeCompra.update({ where: { id }, data: { estado: 'PROCESADO', procesado: true, notificado: true }, include: { ordenCompra: { include: { proveedor: true } }, metodoPago: true } });
  });
}
