import type { BalanceClasificacion, Prisma } from '@prisma/client';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { expenseCategory, type BalancePeriod } from './balanceRules.js';
import { candidatosDeCheque, gastosDeCheques, pagoCheque } from './automaticCheque.js';
import { esCategoriaNomina } from './payrollCash.js';
export { pagoCheque };

// Una salida de caja puede ser un préstamo, una transferencia o la devolución
// de un cobro en exceso. En esos casos no genera un nuevo gasto devengado.
const soloCaja = new Set([
  'Préstamos entregados', 'Transferencias internas', 'Devolución de cobros en exceso',
  'Envíos de nómina reintegrados',
]);
const gastos = new Set([
  ...soloCaja, 'Pagos directos a proveedores', 'Personal · pagos manuales',
  'Devoluciones a clientes', 'Seguridad social',
]);
const entradas = new Set([
  'Recuperación de préstamos', 'Avances de tarjeta', 'Reintegros de nómina',
  'Cobros en exceso', 'Transferencias internas', 'Saldo inicial', 'Ajustes de caja',
  'Reembolso de compra', 'Reembolsos', 'Intereses',
]);

type Origen = 'ingreso' | 'gasto';
type Movimiento = { id: string; categoria: string; fecha: Date; monto: unknown; updatedAt: Date };

export function categoriaAdmitida(origen: Origen, categoria: string) {
  if (origen === 'ingreso') return entradas.has(categoria);
  return gastos.has(categoria) || ['vehiculos', 'redes_y_programas', 'servicios', 'logistica', 'oficina', 'varios', 'mantenimiento'].includes(categoria);
}

export function crearClasificador(filas: BalanceClasificacion[], pagos: PagoCompra[] = [], metodos: { id: string; nombre: string }[] = []) {
  const mapa = new Map(filas.map(f => [f.origen + ':' + f.movimientoId + ':' + f.version.getTime(), f]));
  function vigente(origen: Origen, row: Movimiento) {
    // Si se editó el asiento se respeta la nueva versión, incluso al reutilizar un ID.
    const ajuste = mapa.get(origen + ':' + row.id + ':' + row.updatedAt?.getTime());
    return ajuste && ajuste.original === row.categoria && ajuste.fecha.getTime() === row.fecha.getTime()
      && Number(ajuste.monto) === Number(row.monto) ? ajuste : undefined;
  }
  function categoria(origen: Origen, row: Movimiento) {
    const ajuste = vigente(origen, row);
    return ajuste && categoriaAdmitida(origen, ajuste.categoria) ? ajuste.categoria : row.categoria;
  }
  return {
    incluidoEnCompras(row: GastoManual) {
      const id = vigente('gasto', row)?.abonoId;
      if (!id) return false;
      const pago = pagos.find(p => p.id === id);
      const metodo = metodos.find(m => m.id === row.metodoPagoId);
      return !!pago && !!metodo && coincideCheque(row, metodo.nombre, pago);
    },
    gasto(row: Movimiento) {
      const cat = categoria('gasto', row);
      return { grupo: gastos.has(cat) ? cat : expenseCategory(cat), devenga: !soloCaja.has(cat) };
    },
    ingreso(row: Movimiento) {
      const cat = categoria('ingreso', row);
      return entradas.has(cat) ? cat : 'Otros ingresos';
    },
  };
}

// El asiento manual solo se omite si persiste el abono específico de la OC
// y coincide con un único cheque procesado de la misma cuenta y proveedor.
type PagoCompra = Prisma.AbonoCompraGetPayload<{ include: typeof pagoCheque }>;
type GastoManual = Movimiento & { proveedor: string; concepto: string; metodoPagoId: string | null };
const cuenta = (nombre: string) => nombre.replace(/\D/g, '');
const normalizar = (valor: string) => valor.toUpperCase().trim().replace(/\s+/g, ' ');
export function coincideCheque(g: GastoManual, metodo: string, pago: PagoCompra) {
  const numero = /^Cobro Cheque N° (\d+)\b/.exec(pago.referencia ?? '')?.[1];
  const proveedor = normalizar(g.proveedor);
  const orden = pago.ordenCompra;
  const fecha = new Date(getEcuadorDateString(pago.fecha) + 'T00:00:00Z');
  const dias = (g.fecha.getTime() - fecha.getTime()) / 86400000;
  if (!numero || !Number.isFinite(dias) || dias < 0 || dias > 7 ||
      fecha.toISOString().slice(0,7) !== g.fecha.toISOString().slice(0,7) ||
      !new RegExp('^(PAGO(?: DE)?|DCTO) CHEQUE ' + numero + '( |$)').test(normalizar(g.concepto)) ||
      Number(g.monto) !== pago.monto || (g.metodoPagoId !== pago.metodoPagoId &&
        (cuenta(metodo).length < 6 || cuenta(metodo) !== cuenta(pago.metodoPago.nombre))) ||
      !proveedor) return false;
  // Si el abono ya identifica el comprobante exacto de la misma cuenta y día,
  // renombrar al proveedor o anular la orden no deshace el desembolso histórico.
  const conciliado = dias === 0 && g.metodoPagoId === pago.metodoPagoId &&
    pago.referencia === `Cobro Cheque N° ${numero} — Pago conciliado con ${g.id}`;
  if (!conciliado && (normalizar(orden.proveedor?.nombre ?? '').split(' - ')[0] !== proveedor ||
      ['anulada', 'cancelada', 'rechazada'].includes(orden.estado))) return false;
  const cheques = orden.cheques.filter(c => c.numeroCheque === numero);
  return cheques.length === 1 && cheques[0].monto === pago.monto && cheques[0].metodoPagoId === pago.metodoPagoId
    && cheques[0].procesado && cheques[0].estado === 'PROCESADO';
}

export async function clasificadorPeriodo(
  db: Prisma.TransactionClient, period: BalancePeriod, generales: GastoManual[],
) {
  const filas = await db.balanceClasificacion.findMany({ where: { fecha: period.calendar } });
  return clasificarMovimientos(db, filas, generales);
}

export async function clasificarMovimientos(
  db: Prisma.TransactionClient, filas: BalanceClasificacion[], generales: GastoManual[],
) {
  const gastos = filas.filter(f => f.origen === 'gasto');
  const claves = gastos.flatMap(f => f.abonoId ? [f.abonoId] : []);
  const candidatos = candidatosDeCheque(generales, new Set(gastos.map(g => g.movimientoId)));
  const numeros = [...new Set(candidatos.values())];
  // No restringir por fecha del abono. El gasto puede caer en otro corte.
  const filtros: Prisma.AbonoCompraWhereInput[] = [];
  if (claves.length) filtros.push({ id: { in: claves } });
  if (numeros.length) filtros.push({ ordenCompra: { cheques: { some: { numeroCheque: { in: numeros } } } } });
  if (!filtros.length) return crearClasificador(filas);

  const pagos = await db.abonoCompra.findMany({ where: { OR: filtros }, include: pagoCheque });
  const metodos = await db.metodoPago.findMany({ select: { id: true, nombre: true, tipo: true } });
  const historico = crearClasificador(filas, pagos, metodos);
  if (!numeros.length || !pagos.length) return historico;

  // La unicidad se comprueba también fuera del filtro de fecha y cuenta.
  // Reservar los abonos con vínculo explícito para su asiento de origen.
  const importes = [...new Set([...candidatos.keys()].map(g => Number(g.monto)))];
  const relacionados = await db.gasto.findMany({
    where: { monto: { in: importes }, concepto: { contains: 'cheque', mode: 'insensitive' }, metodoPagoId: { not: null } },
    select: { id: true, fecha: true, concepto: true, monto: true, categoria: true, metodoPagoId: true,
      proveedor: true },
  });
  const enlaces = await db.balanceClasificacion.findMany({
    where: { origen: 'gasto', OR: [
      { abonoId: { in: pagos.map(p => p.id) } },
      { movimientoId: { in: relacionados.map(g => g.id) } },
    ] },
    select: { movimientoId: true, abonoId: true },
  });
  const reservados = new Set(enlaces.map(f => f.abonoId));
  const globales = candidatosDeCheque(relacionados.filter(g => !esCategoriaNomina(g.categoria)),
    new Set(enlaces.map(f => f.movimientoId)));
  const automaticos = gastosDeCheques(globales, pagos.filter(p => !reservados.has(p.id)), metodos);
  return {
    ...historico,
    incluidoEnCompras: (g: GastoManual) => automaticos.has(g.id) || historico.incluidoEnCompras(g),
  };
}

type Caja = { entradas: Record<string, number>; salidas: Record<string, number> };

export function movimientosDeCaja() {
  const detalle: Caja = { entradas: {}, salidas: {} };
  function agregar(tipo: keyof Caja, grupo: string, monto: unknown) {
    const importes = detalle[tipo];
    importes[grupo] = (Math.round((importes[grupo] ?? 0) * 100) + Math.round(Number(monto) * 100)) / 100;
  }
  return { detalle, agregar };
}
