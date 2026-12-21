import { cuentaDe, esPacificoCompartido, pacifico } from '../../../shared/utils/cuentaBancaria.js';

type Fila = {
  metodoPagoId: string; nombre: string; saldoInicial: number;
  ingresos: number; egresos: number; saldoFinal: number; balance: number;
};

// Solo para nuevos cálculos. Los cierres ya guardados conservan su desglose original.
export function cierrePorCuenta(filas: Fila[]) {
  const vinculadas = filas.filter(m => esPacificoCompartido(m.metodoPagoId));
  if (!vinculadas.length) return filas;
  const sumar = (campo: 'saldoInicial' | 'ingresos' | 'egresos') =>
    vinculadas.reduce((total, m) => total + Math.round(m[campo] * 100), 0);
  const inicial = sumar('saldoInicial');
  const ingresos = sumar('ingresos');
  const egresos = sumar('egresos');
  const saldoFinal = (inicial + ingresos - egresos) / 100;
  const cuenta = {
    metodoPagoId: pacifico.corriente, nombre: pacifico.nombre,
    saldoInicial: inicial / 100, ingresos: ingresos / 100, egresos: egresos / 100,
    saldoFinal, balance: saldoFinal,
  };
  return filas.flatMap(m => m === vinculadas[0] ? [cuenta] : esPacificoCompartido(m.metodoPagoId) ? [] : [m]);
}

// La hoja y el PDF usan metodoPagoId como clave de columna. Conservar el
// método real y su nombre en el detalle sin modificar el movimiento de origen.
export function itemPorCuenta<T extends { metodoPagoId: string | null }>(item: T) {
  const id = item.metodoPagoId;
  return id && esPacificoCompartido(id)
    ? { ...item, metodoPagoOriginalId: id, metodoPagoId: cuentaDe(id) }
    : item;
}
