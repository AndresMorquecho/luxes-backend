// Vínculo explícito de los métodos de Luxes. Los identificadores internos
// sobreviven a cambios de nombre y no incluyen datos del titular ni del banco.
export const pacifico = {
  corriente: '32544485-f5d7-4215-a221-b924be7d3f33',
  cheques: 'a83fe165-e265-4814-9e30-32e6fe6e0cd1',
  nombre: 'Pacífico · Corriente y Cheques',
} as const;

export function esPacificoCompartido(id: string) {
  return id === pacifico.corriente || id === pacifico.cheques;
}

export function cuentaDe(id: string) {
  return esPacificoCompartido(id) ? pacifico.corriente : id;
}
