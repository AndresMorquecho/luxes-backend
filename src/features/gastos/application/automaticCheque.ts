import type { Prisma } from '@prisma/client';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { mismaCuenta, normalizar, numeroEnAbono, numeroEnCheque, type Cuenta } from '../../../shared/utils/cheque.js';

export const pagoCheque = {
  metodoPago: { select: { nombre: true } },
  ordenCompra: { select: {
    estado: true, proveedor: { select: { nombre: true } },
    cheques: { select: { numeroCheque: true, monto: true, metodoPagoId: true, procesado: true, estado: true, fechaEmision: true } },
  } },
} as const;

// Corte del historial verificado en Luxes. La fecha de alta permite reconocer
// también un nuevo asiento retroactivo sin reinterpretar pares históricos.
const inicio = Date.parse('2026-12-21T05:00:00Z');
const semana = 7 * 86400000;

type Gasto = {
  id: string; concepto: string; proveedor: string; metodoPagoId: string | null;
  fecha: Date; createdAt: Date; monto: unknown;
};
type Pago = Prisma.AbonoCompraGetPayload<{ include: typeof pagoCheque }>;

function mismoProveedor(manual: string, nombre: string) {
  const g = normalizar(manual);
  const proveedor = normalizar(nombre);
  // El catálogo también tiene razones sociales como "Empresa - G S.A".
  return !!g && (g === proveedor || g === proveedor.replace(/ - (?:G )?S\.?A\.?$/, ''));
}

function coincide(g: Gasto, pago: Pago, numero: string, cuentas: Map<string, Cuenta>) {
  const oc = pago.ordenCompra;
  if (g.createdAt.getTime() < inicio && pago.fecha.getTime() < inicio) return false;
  if (['anulada', 'cancelada', 'rechazada'].includes(oc.estado) || !g.metodoPagoId ||
      !mismaCuenta(cuentas.get(g.metodoPagoId), cuentas.get(pago.metodoPagoId)) ||
      !mismoProveedor(g.proveedor, oc.proveedor?.nombre ?? '')) return false;

  const importe = Math.round(Number(g.monto) * 100);
  if (!(importe > 0) || importe !== Math.round(pago.monto * 100)) return false;
  const cheques = oc.cheques.filter(c => c.numeroCheque === numero &&
    mismaCuenta(cuentas.get(c.metodoPagoId), cuentas.get(pago.metodoPagoId)));
  if (cheques.length !== 1) return false;
  const cheque = cheques[0];
  if (!cheque.procesado || cheque.estado !== 'PROCESADO' || Math.round(cheque.monto * 100) !== importe) return false;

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
    const numero = numeroEnAbono(pago.referencia);
    if (!numero) continue;
    const grupo = porNumero.get(numero) ?? [];
    grupo.push(pago);
    porNumero.set(numero, grupo);
  }

  const incluidos = new Set<string>();
  for (const [gasto, numero] of candidatos) {
    const posibles = porNumero.get(numero)?.filter(p => coincide(gasto, p, numero, cuentas));
    if (posibles?.length === 1) incluidos.add(gasto.id);
  }
  return incluidos;
}

export function candidatosDeCheque(gastos: Gasto[], clasificados: Set<string>) {
  const candidatos = new Map<Gasto, string>();
  for (const gasto of gastos) {
    if (clasificados.has(gasto.id) || !gasto.metodoPagoId || !gasto.proveedor) continue;
    const numero = numeroEnCheque(gasto.concepto);
    if (numero) candidatos.set(gasto, numero);
  }
  return candidatos;
}
