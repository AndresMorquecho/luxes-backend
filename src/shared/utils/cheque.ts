import { parDeChequesPacifico } from './cuentaBancaria.js';

// Los selectores envían YYYY-MM-DD. No adelantar el débito a las 19h
// del día anterior en Ecuador, ni mover las marcas de tiempo explícitas.
export function fechaDeCobro(fecha: string | Date) {
  return typeof fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fecha)
    ? new Date(fecha + 'T00:00:00-05:00') : new Date(fecha);
}

export function siguienteCobroDiario(ahora: Date) {
  const diaLocal = new Date(ahora.getTime() - 5 * 3600000).toISOString().slice(0, 10);
  return fechaDeCobro(diaLocal).getTime() + 86400000 + 1000 - ahora.getTime();
}

// Solo referencias de pago explícitas. No inferir el cheque de un importe,
// de una comisión bancaria ni de una lista de varios números.
export const normalizar = (valor: string) => valor.normalize('NFD').replace(/[\u0300-\u0302\u0308]/g, '')
  .trim().toUpperCase().replace(/\s+/g, ' ');

const referencia = /^(?:(?:PAGO|PAGADO|COBRO|SE COBRO|DCTO|DESCUENTO|DSCUENTO|ABONO)(?: DE)? )?CHEQUE(?: POSFECHADO)?\s*(?:N(?:[°º]|O|RO|UMERO)?\.?\s*)?[#:]?\s*(\d+)(?: FACT(?:URA)?\.? ?[#:]? ?\d+(?:-\d+)*)?$/;

// Sólo quitar sufijos jurídicos completos, nunca partes del nombre comercial.
export function nombreProveedor(valor: string) {
  return normalizar(valor).replace(/(?: - (?:G )?| )S\.? ?A\.?$/, '').trim();
}

export function numeroEnCheque(texto?: string | null, proveedor?: string) {
  const concepto = normalizar(texto ?? '');
  const directo = referencia.exec(concepto);
  if (directo || !proveedor) return directo?.[1];

  // «DCTO CHEQUE ABC 259» sólo si ABC identifica al proveedor del asiento.
  const sigla = /\bCHEQUE ([A-Z]{2,}) /.exec(concepto)?.[1];
  if (!sigla || sigla !== nombreProveedor(proveedor).split(' ')[0] ||
      ['FACT', 'FACTURA', 'COMISION', 'ANULADO'].includes(sigla)) return undefined;
  return referencia.exec(concepto.replace('CHEQUE ' + sigla + ' ', 'CHEQUE '))?.[1];
}

// El sistema añade una observación libre tras la raya al procesar el cheque.
// El identificador debe coincidir completo incluso si es alfanumérico.
export function numeroEnAbono(texto?: string | null, proveedor?: string) {
  const principal = (texto ?? '').split(' — ', 1)[0].trim();
  return numeroEnCheque(principal, proveedor) ?? /^Cobro Cheque N° ([a-zA-Z0-9_-]+)$/.exec(principal)?.[1];
}

export type Cuenta = { id: string; tipo: string; nombre: string };

function cuentaBancaria(nombre: string) {
  const base = normalizar(nombre).replace(/(?: - | )(?:CORRIENTE|CHEQUES?)$/, '').replace(/\s*-\s*/g, ' ');
  // Mantener banco y titular. Los dígitos por sí solos pueden coincidir entre bancos.
  return /\S \d{6,}$/.test(base) ? base : undefined;
}

export function mismaCuenta(a?: Cuenta, b?: Cuenta) {
  if (a?.tipo !== 'BANCO' || b?.tipo !== 'BANCO') return false;
  if (a.id === b.id || parDeChequesPacifico(a.id, b.id)) return true;
  const cuenta = cuentaBancaria(a.nombre);
  return !!cuenta && cuenta === cuentaBancaria(b.nombre);
}
