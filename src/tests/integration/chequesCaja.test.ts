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

async function consultar(ruta: 'listMovimientos' | 'previewCierre' | 'saveCierre' | 'createTransferencia', datos: object, status = 200) {
  const req = (ruta === 'saveCierre' || ruta === 'createTransferencia' ? { body: datos } : { query: datos }) as Request;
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

test('concilia en caja, movimientos y saldos, incluso en otro mes y con cuentas de bancos distintos', async t => {
  const ref = randomUUID();
  // La base impide borrar usuarios para preservar autorías. Reutilizar el de pruebas.
  const usuario = await db.user.upsert({
    where: { username: 'caja-qa' }, update: {},
    create: { nombre: 'Caja QA', username: 'caja-qa', email: 'caja-qa@example.test', passwordHash: 'test', rol: 'Administrador' },
  });
  const proveedor = await db.proveedor.create({ data: { nombre: 'ABC ' + ref + ' S.A.' } });
  const titular = 'Banco ' + ref + ' - 1234567';
  const corriente = await db.metodoPago.create({ data: { nombre: 'Otro banco ' + ref + ' CORRIENTE', tipo: 'BANCO' } });
  const cheques = await db.metodoPago.create({ data: { nombre: titular + ' - CHEQUES', tipo: 'BANCO' } });
  const oc = await db.ordenCompra.create({ data: {
    numero: ref, proveedorId: proveedor.id, usuarioId: usuario.id, fecha: new Date(enero.desde),
    estado: 'aprobada', total: 900, subtotal: 900,
  } });
  const concepto = 'DCTO CHEQUE ABC 350';
  const registro = { monto: 450, metodoPagoId: cheques.id, ordenCompraId: oc.id };
  const gasto = { monto: 450, metodoPagoId: corriente.id, fecha: new Date(enero.desde),
    proveedor: 'ABC ' + ref, concepto, id: ref };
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

test('un pago documentado en Gastos se concilia una vez y queda protegido en ambos módulos', async t => {
  const ref = randomUUID();
  const fecha = new Date('2097-04-10');
  const usuario = await db.user.upsert({ where: { username: 'caja-qa' }, update: {},
    create: { nombre: 'Caja QA', username: 'caja-qa', email: 'caja-qa@example.test', passwordHash: 'test', rol: 'Administrador' } });
  const banco = await db.metodoPago.create({ data: { nombre: ref, tipo: 'BANCO' } });
  const proveedor = await db.proveedor.create({ data: { nombre: ref + ' - G S.A' } });
  const oc = await db.ordenCompra.create({ data: {
    numero: ref, proveedorId: proveedor.id, usuarioId: usuario.id, fecha: new Date('2097-03-20'),
    estado: 'recibida', total: 103.50, subtotal: 103.50, estadoPago: 'pagado',
    cuentaPorPagar: { create: { montoTotal: 103.50, montoPagado: 103.50, saldo: 0, estado: 'pagado' } },
  } });
  const datos = { monto: 103.50, metodoPagoId: banco.id, fecha, registradoPorUserId: usuario.id };
  const pago = { ...datos, ordenCompraId: oc.id };
  t.after(async () => {
    await db.balanceClasificacion.deleteMany({ where: { movimientoId: ref } });
    await db.gasto.deleteMany({ where: { id: ref } });
    await db.ordenCompra.delete({ where: { id: oc.id } });
    await db.proveedor.delete({ where: { id: proveedor.id } });
    await db.metodoPago.delete({ where: { id: banco.id } });
  });
  const manual = await db.gasto.create({ data: { ...datos, id: ref, concepto: 'PAGO CHEQUE 249', proveedor: ref, categoria: 'varios' } });
  const consulta = { desde: '2097-04-10', hasta: '2097-04-10' };
  await verificar(consulta, banco.id, 103.50, 0, -103.50);
  await db.chequeCompra.create({ data: { numeroCheque: '249', monto: datos.monto, metodoPagoId: banco.id,
    ordenCompraId: oc.id, fechaCobro: fecha, estado: 'PROCESADO', procesado: true } });
  const abono = await db.abonoCompra.create({ data: { ...pago, referencia: 'Cobro Cheque N° 249 — Pago conciliado con ' + ref } });
  await db.balanceClasificacion.create({ data: { origen: 'gasto', movimientoId: ref, version: manual.updatedAt,
    fecha, monto: manual.monto, original: manual.categoria, categoria: 'Cheque contabilizado en compras',
    motivo: 'Pago registrado en Gastos', abonoId: abono.id } });
  const req = { params: { id: ref }, body: { concepto: 'Cambio', monto: 1, fecha: consulta.desde },
    query: { metodoPagoId: banco.id, startDate: consulta.desde, endDate: consulta.hasta } } as unknown as Request;
  let status = 0;
  const res = { status(n: number) { status = n; return this; }, json(x: any) { return x; } } as unknown as Response;
  const lista = await ctrl.list(req, res) as any;
  assert.equal(status, 200);
  assert.equal(lista.totales.total, 103.50);
  assert.equal(lista.totales.otrosGastos, 0);
  assert.deepEqual(lista.data.map((x: any) => x.id), [abono.id]);
  for (const accion of ['update', 'remove'] as const) {
    const intento = await ctrl[accion](req, res) as any;
    assert.equal(status, 409);
    assert.equal(intento.error.code, 'GASTO_CONCILIADO');
  }
  assert.deepEqual(await db.gasto.findUnique({ where: { id: ref } }), manual);
  assert.deepEqual(await db.abonoCompra.findUnique({ where: { id: abono.id } }), abono);
  await verificar(consulta, banco.id, 103.50, 0, -103.50);
  await db.proveedor.update({ where: { id: proveedor.id }, data: { nombre: 'Nuevo nombre ' + ref } });
  await verificar(consulta, banco.id, 103.50, 0, -103.50);
  const inicio = await dashboardCash(db, balancePeriod(consulta.desde, consulta.hasta));
  assert.deepEqual(inicio.gastosIncluidosEnCompras, [ref]);
  assert.equal(inicio.totalEgresos, 103.50);
});

test('Pacífico separa los saldos y permite transferencias sin duplicar el cheque entre métodos', async t => {
  const { pacifico } = await import('../../shared/utils/cuentaBancaria.js');
  const { ComprasService } = await import('../../features/compras/application/services/ComprasService.js');
  const { ComprasController } = await import('../../features/compras/infrastructure/adapters/http/comprasController.js');
  const service = new ComprasService(repo);
  const compras = new ComprasController(service);
  const { corriente, cheques } = pacifico;
  const ahorro = randomUUID();
  const ref = randomUUID();
  const usuario = await db.user.upsert({
    where: { username: 'caja-qa' }, update: {},
    create: { nombre: 'Caja QA', username: 'caja-qa', email: 'caja-qa@example.test', passwordHash: 'test', rol: 'Administrador' },
  });
  const ids = [corriente, cheques, ahorro];
  const dia = '2097-03-02';
  const fecha = new Date(dia);
  const query = { desde: dia, hasta: dia };
  // Nombres distintos para probar la identificación de cheques por los métodos originales.
  await db.metodoPago.createMany({ data: ids.map((id, i) => ({ id, tipo: 'BANCO', nombre: ref + ' ' + i })) });
  const cierres: string[] = [];
  const transferencias = [ref];
  t.after(async () => {
    await db.cierreCaja.deleteMany({ where: { id: { in: cierres } } });
    await db.transferencia.deleteMany({ where: { id: { in: transferencias } } });
    await db.ingreso.deleteMany({ where: { id: ref } });
    await db.gasto.deleteMany({ where: { id: { in: [ref, ref + '-comision'] } } });
    await db.ordenCompra.deleteMany({ where: { numero: ref } });
    await db.proveedor.deleteMany({ where: { nombre: ref } });
    await db.metodoPago.deleteMany({ where: { id: { in: ids } } });
  });
  const proveedor = await db.proveedor.create({ data: { nombre: ref } });
  const oc = await db.ordenCompra.create({ data: {
    numero: ref, proveedorId: proveedor.id, usuarioId: usuario.id, fecha, estado: 'aprobada', total: 50, subtotal: 50,
  } });
  const manual = await db.gasto.create({ data: {
    id: ref, fecha, monto: 50, metodoPagoId: corriente, concepto: 'CHEQUE 901', proveedor: ref,
  } });
  const pago = { metodoPagoId: cheques, monto: 50, ordenCompraId: oc.id };
  await db.chequeCompra.create({ data: {
    ...pago, numeroCheque: '901', fechaEmision: fecha, fechaCobro: fecha, estado: 'PROCESADO', procesado: true,
  } });
  const abono = await db.abonoCompra.create({ data: { ...pago, fecha, referencia: 'Cobro Cheque N° 901' } });
  await db.ingreso.create({ data: { id: ref, concepto: 'Ingreso', monto: 110.59, fecha, metodoPagoId: corriente } });
  await db.gasto.create({ data: {
    id: ref + '-comision', fecha, monto: 0.59, metodoPagoId: corriente, concepto: 'COMISION CHEQUE 901',
  } });
  const interna = await db.transferencia.create({ data: {
    id: ref, fecha, monto: 0.18, origenMetodoId: corriente, destinoMetodoId: cheques,
  } });
  const enviar = (origenMetodoId: string, destinoMetodoId: string, status: number) => consultar('createTransferencia', {
    origenMetodoId, destinoMetodoId, monto: 10, fecha: dia,
  }, status);
  assert.equal((await enviar(corriente, corriente, 400)).code, 'VALIDATION_ERROR');
  transferencias.push((await enviar(corriente, cheques, 201)).id);
  transferencias.push((await enviar(corriente, ahorro, 201)).id);
  const res = { json: (j: any) => j.data.filter((m: any) => ids.includes(m.id)) } as Response;
  const api = async (saldos?: string) => await compras.listMetodosPago({ query: { ...query, saldos } } as unknown as Request, res) as any;
  const banco = await api();
  // Las pestañas anteriores también deben recibir los saldos individuales.
  assert.deepEqual(await api('cuenta'), banco);
  const fila = (id: string) => banco.find((m: any) => m.id === id);
  assert.equal(fila(corriente).saldoActual, 89.82);
  assert.equal(fila(cheques).saldoActual, -39.82);
  assert.equal(fila(ahorro).saldoActual, 10);
  assert.equal(fila(cheques).egresosPeriod, 50);
  assert.equal(fila(corriente).egresosPeriod, 20.77);
  assert.equal(banco.reduce((s: number, m: any) => s + Math.round(m.saldoActual * 100), 0), 6000);
  await consultar('listMovimientos', { ...query, cuentaId: corriente }, 400);
  const movCC = await consultar('listMovimientos', { ...query, metodoPagoId: corriente });
  const movCh = await consultar('listMovimientos', { ...query, metodoPagoId: cheques });
  assert.equal(movCC.kpi.balance, 89.82);
  assert.equal(movCh.kpi.balance, -39.82);
  assert.equal(movCC.movimientos.some((m: any) => m.gastoId === manual.id), false);
  assert.equal(movCh.movimientos.filter((m: any) => m.abonoId === abono.id).length, 1);
  const preview = await consultar('previewCierre', query);
  const antiguo = confirmar(preview);
  antiguo.metodosDetalle.metodos = antiguo.metodosDetalle.metodos.filter((m: any) => m.metodoPagoId !== cheques);
  assert.equal((await consultar('saveCierre', antiguo, 409)).code, 'CIERRE_DESACTUALIZADO');
  const guardado = await consultar('saveCierre', confirmar(preview), 201);
  cierres.push(guardado.id);
  const detalle = JSON.parse(guardado.metodosDetalle);
  const filas = detalle.metodos.filter((m: any) => [corriente, cheques].includes(m.metodoPagoId));
  assert.equal(filas.length, 2);
  for (const id of [corriente, cheques]) {
    const filaCierre = filas.find((m: any) => m.metodoPagoId === id);
    assert.equal(filaCierre.saldoFinal, fila(id).saldoActual);
    assert.equal(filaCierre.egresos, fila(id).egresosPeriod);
  }
  const items = detalle.seccionEgresos.items;
  assert.equal(items.some((m: any) => m.id === manual.id), false);
  assert.equal(items.filter((m: any) => m.id === abono.id).length, 1);
  assert.equal(items.find((m: any) => m.id === abono.id).metodoPagoId, cheques);
  const siguiente = await consultar('previewCierre', { desde: '2097-03-03', hasta: '2097-03-03' });
  for (const id of [corriente, cheques]) {
    const arrastre = siguiente.metodosDetalle.find((m: any) => m.metodoPagoId === id);
    assert.equal(arrastre.saldoInicial, fila(id).saldoActual);
  }
  assert.deepEqual(await db.gasto.findUnique({ where: { id: ref } }), manual);
  assert.deepEqual(await db.abonoCompra.findUnique({ where: { id: abono.id } }), abono);
  assert.deepEqual(await db.transferencia.findUnique({ where: { id: ref } }), interna);
});
