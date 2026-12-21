import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';

const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@127.0.0.1:55439/luxes_inventory_test');
if (url.hostname !== '127.0.0.1' || url.port !== '55439' || url.pathname !== '/luxes_inventory_test') {
  throw new Error('Se requiere una base local de pruebas.');
}
process.env.DATABASE_URL = url.href;
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';
const { prisma: db } = await import('../../config/prismaClient.js');
const { GastosController } = await import('../../features/gastos/infrastructure/adapters/http/gastosController.js');
const { PrismaComprasAdapter } = await import('../../features/compras/infrastructure/adapters/persistence/prismaComprasAdapter.js');
const { parseEcuadorStartDate, parseEcuadorEndDate } = await import('../../shared/utils/dateOnly.js');
const { dashboardCash } = await import('../../features/gastos/application/dashboardCash.js');
const { balancePeriod } = await import('../../features/gastos/application/balanceRules.js');
const repo = new PrismaComprasAdapter(db);
const ctrl = new GastosController();
after(async () => { await db.$disconnect(); });

async function consultar(ruta: 'listMovimientos' | 'previewCierre' | 'saveCierre', datos: object, status = 200) {
  const req = (ruta === 'saveCierre' ? { body: datos } : { query: datos }) as Request;
  const res = {
    status(n: number) { assert.equal(n, status); return this; },
    json(x: { data?: unknown; error?: unknown }) { return x.data ?? x.error; },
  } as unknown as Response;
  return await ctrl[ruta](req, res) as any;
}

const enero = { desde: '2097-01-31', hasta: '2097-01-31' };
const febrero = { desde: '2097-02-01', hasta: '2097-02-01' };
const ambos = { desde: enero.desde, hasta: febrero.hasta };
const despues = { desde: '2097-02-02', hasta: '2097-02-02' };

async function verificar(query: typeof enero, id: string, egresos: number, inicial: number, saldo: number) {
  const metodos = await repo.findAllMetodosPago(parseEcuadorStartDate(query.desde), parseEcuadorEndDate(query.hasta));
  const banco = metodos.find(m => m.id === id)!;
  assert.equal(banco.egresosPeriod, egresos);
  assert.equal(banco.saldoActual, saldo);
  assert.equal(banco.netoPeriod, -egresos || 0);
  const movimientos = await consultar('listMovimientos', { ...query, metodoPagoId: id });
  assert.equal(movimientos.kpi.totalEgresosCaja, egresos);
  const cierre = await consultar('previewCierre', query);
  const detalle = cierre.metodosDetalle.find((m: any) => m.metodoPagoId === id);
  assert.equal(detalle.egresos, egresos);
  assert.equal(detalle.saldoInicial, inicial);
  assert.equal(detalle.saldoFinal, inicial - egresos);
}

function confirmar(cierre: any) {
  return { ...cierre, observaciones: 'prueba de cierre', metodosDetalle: {
    metodos: cierre.metodosDetalle.map((m: any) => ({ ...m, montoFisico: m.balance, diferencia: 0 })),
    efectivoFisicoContado: 80, diferenciaEfectivo: 0,
    seccionIngresos: cierre.seccionIngresos, seccionEgresos: cierre.seccionEgresos, usuariosDetalle: cierre.usuariosDetalle,
  } };
}

test('concilia en caja, movimientos y saldos, incluso en otro mes y con dos métodos de la misma cuenta', async t => {
  const ref = randomUUID();
  // La base impide borrar usuarios para preservar autorías. Reutilizar el de pruebas.
  const usuario = await db.user.upsert({
    where: { username: 'caja-qa' }, update: {},
    create: { nombre: 'Caja QA', username: 'caja-qa', email: 'caja-qa@example.test', passwordHash: 'test', rol: 'Administrador' },
  });
  const proveedor = await db.proveedor.create({ data: { nombre: 'Empresa ' + ref } });
  const titular = 'Banco ' + ref + ' - 1234567';
  const corriente = await db.metodoPago.create({ data: { nombre: titular + ' CORRIENTE', tipo: 'BANCO' } });
  const cheques = await db.metodoPago.create({ data: { nombre: titular + ' - CHEQUES', tipo: 'BANCO' } });
  const oc = await db.ordenCompra.create({ data: {
    numero: ref, proveedorId: proveedor.id, usuarioId: usuario.id, fecha: new Date(enero.desde),
    estado: 'aprobada', total: 900, subtotal: 900,
  } });
  const concepto = 'PAGO DE CHEQUE 350';
  const registro = { monto: 450, metodoPagoId: cheques.id, ordenCompraId: oc.id };
  const gasto = { monto: 450, metodoPagoId: corriente.id, fecha: new Date(enero.desde),
    proveedor: proveedor.nombre, concepto, id: ref };
  const cobro = new Date('2097-02-02T03:00:00Z'); // 1 de febrero en Ecuador
  const guardados: string[] = [];
  t.after(async () => {
    await db.cierreCaja.deleteMany({ where: { id: { in: guardados } } });
    await db.gasto.deleteMany({ where: { id: { in: [ref, ref + '-2', ref + '-3'] } } });
    await db.ordenCompra.delete({ where: { id: oc.id } });
    await db.proveedor.delete({ where: { id: proveedor.id } });
    await db.metodoPago.deleteMany({ where: { id: { in: [corriente.id, cheques.id] } } });
  });
  const manual = await db.gasto.create({ data: gasto });
  const pendiente = await db.chequeCompra.create({ data: {
    ...registro, numeroCheque: '350', fechaEmision: gasto.fecha, fechaCobro: cobro,
  } });
  await verificar(enero, corriente.id, 450, 0, -450);
  const previaAntigua = await consultar('previewCierre', despues);
  const abono = await db.abonoCompra.create({ data: { ...registro, fecha: cobro, referencia: 'Cobro Cheque N° 350' } });
  await db.chequeCompra.update({ where: { id: pendiente.id }, data: { estado: 'PROCESADO', procesado: true } });
  await verificar(enero, corriente.id, 0, 0, 0);
  await verificar(enero, cheques.id, 0, 0, -450);
  await verificar(febrero, cheques.id, 450, 0, -450);
  await verificar(despues, cheques.id, 0, -450, -450);
  const desactualizado = await consultar('saveCierre', confirmar(previaAntigua), 409);
  assert.equal(desactualizado.code, 'CIERRE_DESACTUALIZADO');

  // Primero la compra. Un segundo cheque con el mismo importe y una comisión son legítimos.
  await db.chequeCompra.create({ data: { ...registro, numeroCheque: '351', fechaEmision: gasto.fecha,
    fechaCobro: cobro, estado: 'PROCESADO', procesado: true } });
  await db.abonoCompra.create({ data: { ...registro, fecha: cobro, referencia: 'Cobro Cheque N° 351' } });
  await db.gasto.create({ data: { ...gasto, id: ref + '-2', concepto: 'CHEQUE #351', metodoPagoId: cheques.id } });
  await db.gasto.create({ data: { ...gasto, id: ref + '-3', concepto: 'COMISION CHEQUE 350', monto: 2.75 } });
  await verificar(ambos, corriente.id, 2.75, 0, -2.75);
  await verificar(ambos, cheques.id, 900, 0, -900);
  await verificar(despues, corriente.id, 0, -2.75, -2.75);
  await verificar(despues, cheques.id, 0, -900, -900);
  const movimientos = await consultar('listMovimientos', ambos);
  assert.equal(movimientos.kpi.totalEgresosCaja, 902.75);
  assert.equal(movimientos.movimientos.length, 3);
  assert.equal(movimientos.movimientos.filter((m: any) => m.origen === 'orden_compra').length, 2);
  const inicio = await dashboardCash(db, balancePeriod(ambos.desde, ambos.hasta));
  assert.equal(inicio.totalEgresos, 902.75);
  assert.deepEqual(await db.gasto.findUnique({ where: { id: ref } }), manual);
  assert.deepEqual(await db.abonoCompra.findUnique({ where: { id: abono.id } }), abono);

  const previa = await consultar('previewCierre', ambos);
  const datos = confirmar(previa);
  assert.equal(previa.totalEgresos, 902.75);
  datos.metodosDetalle.seccionEgresos.items.push({ id: ref, monto: 450 });
  const guardado = await consultar('saveCierre', datos, 201);
  guardados.push(guardado.id);
  const detalle = JSON.parse(guardado.metodosDetalle);
  assert.equal(detalle.seccionEgresos.items.length, 3);
  assert.equal(detalle.seccionEgresos.gastosGenerales, 2.75);
  assert.equal(detalle.seccionEgresos.gastosCompras, 900);
  assert.equal(detalle.efectivoFisicoContado, 80);
  assert.equal(Number(guardado.totalEgresos), 902.75);
  assert.equal((await consultar('saveCierre', datos, 400)).code, 'CIERRE_DUPLICADO');
  await verificar(despues, cheques.id, 0, -900, -900);
  const { usuario: autor, ...fila } = guardado;
  assert.deepEqual(await db.cierreCaja.findUnique({ where: { id: guardado.id } }), fila);
});
