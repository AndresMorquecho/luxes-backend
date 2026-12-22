import type { Prisma } from '@prisma/client';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { nombreProveedor, numeroEnAbono, numeroEnCheque, type Cuenta } from '../../../shared/utils/cheque.js';

export const pagoCheque = {
  metodoPago: { select: { nombre: true } },
  ordenCompra: { select: {
    estado: true, proveedor: { select: { nombre: true } },
    cheques: { select: { numeroCheque: true, monto: true, metodoPagoId: true, procesado: true, estado: true, fechaEmision: true } },
  } },
} as const;

const semana = 7 * 86400000;

type Gasto = {
  id: string; concepto: string; proveedor: string; metodoPagoId: string | null;
  fecha: Date; monto: unknown;
};
type Pago = Prisma.AbonoCompraGetPayload<{ include: typeof pagoCheque }>;

function coincide(g: Gasto, pago: Pago, numero: string, cuentas: Map<string, Cuenta>) {
  const oc = pago.ordenCompra;
  const proveedor = nombreProveedor(g.proveedor);
  if (['anulada', 'cancelada', 'rechazada'].includes(oc.estado) || !g.metodoPagoId ||
      cuentas.get(g.metodoPagoId)?.tipo !== 'BANCO' || cuentas.get(pago.metodoPagoId)?.tipo !== 'BANCO' ||
      !proveedor || proveedor !== nombreProveedor(oc.proveedor?.nombre ?? '')) return false;

  const importe = Math.round(Number(g.monto) * 100);
  if (!(importe > 0) || importe !== Math.round(pago.monto * 100)) return false;
  // La cuenta del abono determina el débito. El cheque puede haberse
  // programado en otro banco, pero debe identificar un único pago en la OC.
  const cheques = oc.cheques.filter(c => c.numeroCheque === numero && c.estado !== 'CANCELADO' &&
    cuentas.get(c.metodoPagoId)?.tipo === 'BANCO' && Math.round(c.monto * 100) === importe);
  if (cheques.length !== 1) return false;
  const cheque = cheques[0];
  if (!cheque.procesado || cheque.estado !== 'PROCESADO') return false;

  // Un gasto puede asentarse desde la emisión del posfechado, incluso en
  // otro mes. Admitir también la demora habitual del extracto bancario.
  const dia = g.fecha.getTime();
  const cobro = Date.parse(getEcuadorDateString(pago.fecha));
  const emision = Date.parse(getEcuadorDateString(cheque.fechaEmision));
  return dia >= Math.min(emision, cobro - semana) && dia <= cobro + semana;
}

// Se evalúa en la misma instantánea que los totales. No se escribe un vínculo
// que pueda quedar obsoleto al corregir un gasto o retirar un abono.
export function gastosDeCheques(
  candidatos: Map<Gasto, string>, pagos: Pago[], metodos: Cuenta[],
) {
  const cuentas = new Map(metodos.map(m => [m.id, m]));
  const porNumero = new Map<string, Pago[]>();
  for (const pago of pagos) {
    const numero = numeroEnAbono(pago.referencia, pago.ordenCompra.proveedor?.nombre);
    if (!numero) continue;
    const grupo = porNumero.get(numero) ?? [];
    grupo.push(pago);
    porNumero.set(numero, grupo);
  }

  // Exigir unicidad en ambos sentidos. Dos gastos posibles, incluso en
  // meses distintos, no autorizan descontar dos veces el mismo abono.
  const unicos = new Map<string, string | null>();
  for (const [gasto, numero] of candidatos) {
    const posibles = porNumero.get(numero)?.filter(p => coincide(gasto, p, numero, cuentas)) ?? [];
    for (const p of posibles) {
      unicos.set(p.id, posibles.length === 1 && !unicos.has(p.id) ? gasto.id : null);
    }
  }
  const incluidos = new Set<string>();
  for (const id of unicos.values()) if (id) incluidos.add(id);
  return incluidos;
}

export function candidatosDeCheque(gastos: Gasto[], clasificados: Set<string>) {
  const candidatos = new Map<Gasto, string>();
  for (const gasto of gastos) {
    if (clasificados.has(gasto.id) || !gasto.metodoPagoId || !gasto.proveedor) continue;
    const numero = numeroEnCheque(gasto.concepto, gasto.proveedor);
    if (numero) candidatos.set(gasto, numero);
  }
  return candidatos;
}
