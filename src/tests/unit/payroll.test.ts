import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import { calcularRol, permisoUSD, type PayrollRow } from '../../features/nomina/application/payrollCalculation.js';
import { esQuincena } from '../../features/nomina/application/payrollRead.js';
import { payrollCash } from '../../features/gastos/application/payrollCash.js';
import { balancePeriod } from '../../features/gastos/application/balanceRules.js';
import { calcDiasLaborados } from '../../shared/utils/nominaPeriodoHelpers.js';

const decimal = (n: number) => new Prisma.Decimal(n);
const inicio = new Date('2026-08-01');
const fin = new Date('2026-08-15');
const rol: PayrollRow = {
  id: 'rol', empleadoId: 'qa', empleado: { nombre: 'QA', archivedAt: null, fechaBaja: null },
  fechaInicio: inicio, fechaFin: fin, updatedAt: inicio, estado: 'PENDIENTE', abonos: [],
  permisoHoras: decimal(0), diasLaborables: 13, diasLaborados: 13, ingresos: {}, egresos: {},
  baseSalarial: {
    nominaId: 'rol', capturadaEn: inicio, migrada: false, sueldoDiario: decimal(16),
    tieneContrato: false, decimoTerceroValor: null, decimoCuartoValor: null, iessValor: null,
  },
};

test('tarifa quincenal y conceptos explícitos, sin acumular provisiones ni descuentos derivados', () => {
  const cp = calcularRol({ ...rol, ingresos: { horasExtras: 10, fondosReserva: 99, provisionDecimo3: 90 },
    egresos: { iess: 80, dctoHorasNoLaboradas: 8, permisosDetalle: [{ multaDolares: 8 }], anticipos: 10 } });
  assert.equal(cp.sueldoDiario, 18.46);
  assert.equal(cp.totalBruto, 239.98);
  assert.equal(cp.netoRecibir, 231.98);
  assert.throws(() => calcularRol({ ...rol, baseSalarial: null }));
  assert.equal(permisoUSD([{ horas: 1.5 }, { multaDolares: 3 }, { eliminado: true, multaDolares: 4 }], 71), 7);
});

test('beneficios e IESS se aplican una sola vez y solo si hay días trabajados', () => {
  const fijo = { ...rol, diasLaborados: 15,
    baseSalarial: { ...rol.baseSalarial!, tieneContrato: true, sueldoDiario: decimal(16.07), iessValor: decimal(45.54) } };
  const cp = calcularRol(fijo);
  assert.equal(cp.sueldoQuincenaBase, 241);
  assert.equal(cp.totalBruto, 241.05);
  assert.equal(cp.iess, 22.77);
  assert.equal(cp.netoRecibir, 258.45);
  assert.equal(calcularRol({ ...fijo, diasLaborados: 0 }).netoRecibir, 0);
});

test('los abonos pertenecen al rol aunque se paguen otro mes y los excedentes se revisan por separado', () => {
  const abonos = [{ fecha: '2026-08-12', monto: '80.25' }, { fecha: '2026-09-03', monto: 160 }];
  const cp = calcularRol({ ...rol, abonos });
  assert.equal(cp.abonadoOtroMes, 160);
  assert.equal(cp.excedente, 0.27);
  assert.equal(cp.pendiente, 0);
  assert.equal(cp.estadoPago, 'REVISAR');
  const marcado = calcularRol({ ...rol, estado: 'PAGADO', abonos: [abonos[0]] });
  assert.equal(marcado.pendiente, 159.73);
  assert.equal(marcado.estadoPago, 'REVISAR');
});

test('caja prioriza el asiento por ID, conserva manuales y admite abonos antiguos sin asiento', async () => {
  const db = {
    nominaRegistro: { findMany: async () => [{ abonos: [
      { id: 'a', fecha: '2026-08-01', monto: 50 }, { id: 'b', fecha: '2026-08-02', monto: 60 },
      { id: 'c', fecha: '2026-08-15', monto: 5 }, { fecha: '2026-08-18', monto: 3 },
    ] }] },
    gasto: { findMany: async () => [
      { id: 'a', fecha: inicio, monto: 50, categoria: 'nomina' },
      { id: 'b', fecha: new Date('2026-09-02'), monto: 60, categoria: 'nomina' },
      { id: 'd', fecha: fin, monto: 12, categoria: 'recursos_humanos' },
      { id: 'e', fecha: fin, monto: 30, categoria: 'oficina' },
    ] },
  } as unknown as Prisma.TransactionClient;
  const { general, payrollPayments, manual } = await payrollCash(db, balancePeriod('2026-08-01','2026-08-31'));
  assert.deepEqual(general.map(g => g.id), ['e']);
  assert.deepEqual(manual.map(g => g.id), ['d']);
  assert.equal(payrollPayments.reduce((s,p) => s + p.monto, 0), 70);
});

test('evitar roles mensuales y domingos posteriores a la baja', () => {
  assert.equal(esQuincena(inicio, fin), true);
  assert.equal(esQuincena(inicio, new Date('2026-08-31')), false);
  assert.equal(esQuincena(new Date('2024-02-16'), new Date('2024-02-29')), true);
  const dias = calcDiasLaborados([{ fechaHora: '2024-02-01', tipo: 'SALIDA' }], [],
    '2024-02-01', '2024-02-15', true, '2024-02-05');
  assert.equal(dias.diasLaborados, 2);
});
