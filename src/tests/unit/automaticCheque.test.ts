import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Prisma } from '@prisma/client';
import { fechaDeCobro, numeroEnAbono, numeroEnCheque, siguienteCobroDiario } from '../../shared/utils/cheque.js';
import { candidatosDeCheque, gastosDeCheques, type pagoCheque } from '../../features/gastos/application/automaticCheque.js';
import { getBalancesReportData } from '../../features/gastos/application/balancesReport.js';
import { dashboardCash } from '../../features/gastos/application/dashboardCash.js';
import { balancePeriod } from '../../features/gastos/application/balanceRules.js';

const fecha = new Date('2027-01-31');
const g = { id: 'g', fecha, createdAt: fecha, updatedAt: fecha, monto: 81.10, categoria: 'oficina',
  concepto: 'PAGO DE CHEQUE 123 FACT 90', proveedor: 'Prueba', metodoPagoId: 'cta' };
const metodos = [
  { id: 'cta', tipo: 'BANCO', nombre: 'Banco - A - 1234567 corriente ' },
  { id: 'ch', tipo: 'BANCO', nombre: 'Banco - A - 1234567 - cheques' },
  { id: 'otra', tipo: 'BANCO', nombre: 'Banco - A - 1234568 corriente' },
  { id: 'otroBanco', tipo: 'BANCO', nombre: 'Otro - A - 1234567 corriente' },
  { id: 'efectivo', tipo: 'EFECTIVO', nombre: 'Banco - A - 1234567' },
];
const cheque = { numeroCheque: '123', procesado: true, estado: 'PROCESADO', monto: g.monto,
  metodoPagoId: 'ch', fechaEmision: new Date('2027-01-01') };
const orden = { estado: 'aprobada', proveedor: { nombre: 'PRUEBA - G S.A' }, cheques: [cheque], fecha };
type Pago = Prisma.AbonoCompraGetPayload<{include: typeof pagoCheque}>;
const pago: Pago = { id: 'ab', monto: g.monto, fecha: new Date('2027-02-02T02:00:00Z'), ordenCompraId: 'o',
  metodoPagoId: 'ch', referencia: 'Cobro Cheque N° 123 — Cheque Posfechado N° 123', registradoPorUserId: null,
  metodoPago: metodos[1], ordenCompra: orden };

function incluido(gasto = g, pagos = [pago]) {
  return gastosDeCheques(candidatosDeCheque([gasto], new Set()), pagos, metodos).has('g');
}

test('el posfechado del día uno vence en Ecuador sin adelantarse al mes anterior', () => {
  assert.equal(fechaDeCobro('2027-02-01').toISOString(), '2027-02-01T05:00:00.000Z');
  assert.equal(fechaDeCobro('2027-02-01T15:00:00Z').toISOString(), '2027-02-01T15:00:00.000Z');
  assert.equal(siguienteCobroDiario(new Date('2027-02-01T04:59:59Z')), 2000);
  assert.equal(siguienteCobroDiario(new Date('2027-02-01T00:00:01Z')), 5 * 3600000);
});

test('reconoce un número completo y no interpreta comisiones, series ni importes como cheques', () => {
  for (const texto of ['Cheque #123', 'DCTO CHEQUE 123', 'pago cheque nro. 123', 'Cheque Nº123',
    'Pago de cheque 123 FACTURA 23-789', 'Cheque posfechado N° 123', 'cheque número 123']) {
    assert.equal(numeroEnCheque(texto), '123', texto);
  }
  for (const texto of ['DCTO COMISION CHEQUE 123', 'CHEQUE 123 ANULADO', 'CHEQUE 123-124',
    'CHEQUE 123 Y 124', 'ABONO DE CHEQUE FACTURA 123', 'FACT 123', 'CHEQUE 123A', '123']) {
    assert.equal(numeroEnCheque(texto), undefined, texto);
  }
  assert.equal(numeroEnAbono('Cobro Cheque N° 123 — Cheque N° 12'), '123');
  assert.equal(numeroEnAbono('Cobro Cheque N° 00123'), '00123');
});

test('exige número, cuentas bancarias, beneficiario, centavos y cheque procesado de una OC vigente', () => {
  assert.equal(incluido(), true);
  assert.equal(incluido({ ...g, metodoPagoId: 'ch', proveedor: 'Prueba - G S.A' }), true);
  assert.equal(incluido(g, [{ ...pago, metodoPagoId: 'cta' }]), true);
  for (const metodoPagoId of ['otra', 'otroBanco']) {
    assert.equal(incluido({ ...g, metodoPagoId }), true);
    assert.equal(incluido(g, [{ ...pago, metodoPagoId }]), true);
  }
  assert.equal(incluido(g, [{ ...pago, metodoPagoId: 'efectivo' }]), false);
  assert.equal(incluido(g, []), false);
  assert.equal(incluido(g, [pago, { ...pago, id: 'otro' }]), false);
  for (const cambio of [{ proveedor: '' }, { proveedor: 'Prueba B' }, { concepto: 'CHEQUE 12' },
    { monto: 81.11 }, { metodoPagoId: 'inexistente' }, { metodoPagoId: 'efectivo' },
    { fecha: new Date('2026-10-01') }, { fecha: new Date('2027-02-09') }]) {
    assert.equal(incluido({ ...g, ...cambio }), false, JSON.stringify(cambio));
  }
  for (const cambio of [{ estado: 'anulada' }, { estado: 'rechazada' }, { cheques: [] },
    { cheques: [cheque, cheque] }, { cheques: [{ ...cheque, procesado: false }] },
    { cheques: [{ ...cheque, estado: 'CANCELADO' }] }, { cheques: [{ ...cheque, monto: 20 }] }]) {
    assert.equal(incluido(g, [{ ...pago, ordenCompra: { ...orden, ...cambio } }]), false);
  }
  for (const cambio of [{ referencia: 'Cheque 1234' }, { referencia: 'Factura 123' }, { monto: 81.09 }]) {
    assert.equal(incluido(g, [{ ...pago, ...cambio }]), false);
  }
});

test('concilia históricos y retroactivos y respeta las clasificaciones explícitas', () => {
  const antes = new Date('2026-11-01');
  const original = { ...g, fecha: antes, createdAt: antes };
  const abono = { ...pago, fecha: antes };
  assert.equal(incluido(original, [abono]), true);
  assert.equal(incluido({ ...original, createdAt: fecha }, [abono]), true);
  assert.equal(candidatosDeCheque([g], new Set([g.id])).size, 0);
  assert.equal(incluido({ ...g, fecha: cheque.fechaEmision }), true);
  assert.equal(incluido({ ...g, fecha: new Date('2027-02-08') }), true);
});

test('reconoce la sigla del beneficiario entre bancos sin inferir pagos por importe o factura', () => {
  const proveedor = 'ABC Gráfica';
  const gasto = { ...g, proveedor, concepto: 'DCTO CHEQUE ABC 259', metodoPagoId: 'otroBanco' };
  const cobro = { ...pago, referencia: 'Cobro Cheque N° 259 — pedido 71744',
    ordenCompra: { ...orden, proveedor: { nombre: 'ABC GRAFICA S.A.' },
      cheques: [{ ...cheque, numeroCheque: '259' }] } };
  assert.equal(incluido(gasto, [cobro]), true);
  assert.equal(incluido({ ...gasto, concepto: 'Cheque ABC N° 259' }, [cobro]), true);
  assert.equal(incluido({ ...gasto, concepto: 'Cheque ABC #259' }, [cobro]), true);
  assert.equal(incluido(gasto, [{ ...cobro, referencia: 'Cheque ABC 259' }]), true);
  assert.equal(incluido({ ...gasto, proveedor: 'ABC Papel' }, [cobro]), false);
  for (const texto of ['DCTO CHEQUE XYZ 259', 'DCTO CHEQUE ABC 2590', 'CHEQUE ABC 0259',
    'CHEQUE ABC 259 Y 260', 'COMISION CHEQUE ABC 259', 'FACT 259', 'CHEQUE FACTURA 259']) {
    assert.equal(incluido({ ...gasto, concepto: texto }, [cobro]), false, texto);
  }
});

test('una referencia repartida en varias órdenes conserva cada importe y exige un abono inequívoco', () => {
  const parcial = { ...pago, id: 'parcial', ordenCompraId: 'otra', metodoPagoId: 'otroBanco', monto: 20,
    ordenCompra: { ...orden, cheques: [{ ...cheque, monto: 20, metodoPagoId: 'otroBanco' }] } };
  assert.equal(incluido(g, [pago, parcial]), true);
  assert.equal(incluido({ ...g, monto: 20 }, [pago, parcial]), true);
  assert.equal(incluido({ ...g, monto: 101.10 }, [pago, parcial]), false);
  assert.equal(incluido(g, [pago, { ...pago, id: 'igual', ordenCompraId: 'otra', metodoPagoId: 'otra' }]), false);
});

test('un abono reservado o con dos gastos compatibles en meses distintos no se aplica de nuevo', async () => {
  const { clasificarMovimientos } = await import('../../features/gastos/application/balanceClassification.js');
  const otro = { ...g, id: 'otro', fecha: new Date('2027-02-02'), metodoPagoId: 'otra' };
  let todos = [g, otro];
  let enlaces: { movimientoId: string; abonoId: string }[] = [];
  const db = {
    metodoPago: { findMany: async () => metodos }, balanceClasificacion: { findMany: async () => enlaces },
    gasto: { findMany: async () => todos }, abonoCompra: { findMany: async () => [pago] },
  } as unknown as Prisma.TransactionClient;
  for (const periodo of [[g], [otro], todos]) {
    const c = await clasificarMovimientos(db, [], periodo);
    for (const manual of periodo) assert.equal(c.incluidoEnCompras(manual), false);
  }
  todos = [g];
  enlaces = [{ movimientoId: 'anterior', abonoId: pago.id }];
  assert.equal((await clasificarMovimientos(db, [], todos)).incluidoEnCompras(g), false);
  enlaces = [];
  assert.equal((await clasificarMovimientos(db, [], todos)).incluidoEnCompras(g), true);
});

test('Inicio y Balances cuentan una sola salida al cruzar de mes, en ambos órdenes y al retirar el abono', async () => {
  const empty = { findMany: async () => [] };
  let gastos: (typeof g)[] = [], abonos: Pago[] = [];
  const db = {
    proforma: empty, proyecto: { ...empty, groupBy: async () => [] }, proyectoFase: empty,
    abonoProforma: empty, ordenCompra: empty, nominaRegistro: empty, egreso: empty, ingreso: empty,
    metodoPago: { findMany: async () => metodos }, balanceClasificacion: empty,
    gasto: { findMany: async () => gastos }, abonoCompra: { findMany: async () => abonos },
  } as unknown as Prisma.TransactionClient;

  async function verificar(desde: string, hasta: string, importe: number, devengado: number) {
    const p = balancePeriod(desde, hasta);
    const r = await getBalancesReportData(db, p);
    const d = await dashboardCash(db, p);
    assert.equal(d.totalEgresos, importe);
    assert.equal(d.dailyData.reduce((s, dia) => s + dia.egresos, 0), importe);
    assert.equal((r.egresos.porMes.ENE || 0) + (r.egresos.porMes.FEB || 0), importe);
    assert.equal(r.gastosDevengados.porTipo.Oficina ?? 0, devengado);
    return d;
  }
  for (const gastoPrimero of [true, false]) {
    gastos = gastoPrimero ? [g] : [];
    abonos = gastoPrimero ? [] : [pago];
    await verificar('2027-01-31', '2027-02-01', g.monto, gastoPrimero ? g.monto : 0);
    gastos = [g];
    abonos = [pago];
    const d = await verificar('2027-01-31', '2027-02-01', g.monto, 0);
    assert.deepEqual(d.gastosIncluidosEnCompras, ['g']);
    assert.equal(d.egresosDistribucion[0].categoria, 'Compras (OC)');
    await verificar('2027-01-31', '2027-01-31', 0, 0);
    await verificar('2027-02-01', '2027-02-01', g.monto, 0);
    abonos = [];
    await verificar('2027-01-31', '2027-01-31', g.monto, g.monto);
  }
});
