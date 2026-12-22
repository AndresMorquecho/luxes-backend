// Solo para identificar el mismo cheque aunque los dos métodos se renombren.
// Cada método conserva su propio saldo, movimientos y columna de cierre.
export const pacifico = {
  corriente: '32544485-f5d7-4215-a221-b924be7d3f33',
  cheques: 'a83fe165-e265-4814-9e30-32e6fe6e0cd1',
} as const;

export function parDeChequesPacifico(a: string, b: string) {
  return (a === pacifico.corriente && b === pacifico.cheques)
    || (a === pacifico.cheques && b === pacifico.corriente);
}
