import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { receiveOrder, cancellationPreview, cancelOrder, type AnulacionInput } from '../../features/compras/infrastructure/adapters/persistence/compraLifecycle.js';
import { PrismaMaterialAdapter } from '../../features/inventario/infrastructure/adapters/persistence/prismaMaterialAdapter.js';

// Deliberately refuses all production connections. Requires an isolated local test schema.
const url = process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:55439/luxes_inventory_test';
const parsed = new URL(url);
if (parsed.hostname !== '127.0.0.1' || parsed.port !== '55439' || parsed.pathname !== '/luxes_inventory_test') throw new Error('Tests require the isolated local database.');
process.env.DATABASE_URL = url;
process.env.VAPID_PUBLIC_KEY = ''; process.env.VAPID_PRIVATE_KEY = '';
const { PrismaComprasAdapter } = await import('../../features/compras/infrastructure/adapters/persistence/prismaComprasAdapter.js');
const { processPurchaseCheque } = await import('../../shared/services/compraPayments.js');
const { ComprasController } = await import('../../features/compras/infrastructure/adapters/http/comprasController.js');
const { ComprasService } = await import('../../features/compras/application/services/ComprasService.js');
const db = new PrismaClient({ datasourceUrl: url });
const inventory = new PrismaMaterialAdapter(db);
const repo = new PrismaComprasAdapter(db);
const user = await db.user.create({ data: { nombre: 'Integration test', username: randomUUID(), email: `${randomUUID()}@example.test`, passwordHash: 'not-a-login', rol: 'Administrador' } });
const account = await db.metodoPago.create({ data: { nombre: `Test ${randomUUID()}` } });
after(async () => { await db.$disconnect(); });

async function fixture(paid = 0, baseId?: string, quantity = 1) {
  const base = baseId ? await db.material.findUniqueOrThrow({ where: { id: baseId } }) : await db.material.create({ data: { nombre: `Vinil ${randomUUID()}`, tipo: 'consumible', categoria: 'Impresión', stockActual: 12 } });
  const order = await db.ordenCompra.create({ data: { numero: `TEST_${randomUUID()}`, usuarioId: user.id, estado: 'aprobada', total: 100, subtotal: 100,
    detalles: { create: { materialId: base.id, descripcion: base.nombre, cantidad: quantity, precioUnitario: 100 / quantity, subtotal: 100 } },
    cuentaPorPagar: { create: { montoTotal: 100, montoPagado: 0, saldo: 100 } },
  }, include: { detalles: true } });
  if (paid) await repo.createAbono({ ordenCompraId: order.id, metodoPagoId: account.id, monto: paid });
  return { base, order, detail: order.detalles[0]! };
}
async function received(paid = 0) {
  const f = await fixture(paid);
  await receiveOrder(db, f.order.id, user.id, { detalles: [{ detalleId: f.detail.id, materialId: f.base.id, cantidad: 50, descargableInventario: true }] });
  const roll = await db.material.findFirstOrThrow({ where: { materialBaseId: f.base.id } });
  return { ...f, roll };
}
async function preview(id: string) { return db.$transaction(tx => cancellationPreview(tx, id)); }
function input(p: Awaited<ReturnType<typeof cancellationPreview>>, extra: Partial<AnulacionInput> = {}): AnulacionInput {
  return { version: p.version, motivo: 'Devolución acordada con el proveedor', confirmarNumero: p.numero, deuda: 'cancelar', reembolso: { monto: 0 }, devoluciones: [], ...extra };
}

test('recepción crea rollo en metros, conserva base y rechaza repetición', async () => {
  const f = await received();
  assert.equal(f.roll.stockActual, 50);
  assert.equal(f.roll.codigo, 'R001');
  assert.equal((await db.unidadMedida.findUniqueOrThrow({ where: { id: f.roll.unidadMedidaId! } })).nombre, 'Metro');
  assert.equal((await db.material.findUniqueOrThrow({ where: { id: f.base.id } })).stockActual, 12);
  await assert.rejects(receiveOrder(db, f.order.id, user.id, { detalles: [{ detalleId: f.detail.id, cantidad: 50, descargableInventario: true }] }));
  assert.equal(await db.material.count({ where: { materialBaseId: f.base.id } }), 1);
});
test('fallo en segundo ítem revierte recepción, rollo y movimiento del primero', async () => {
  const f = await fixture();
  const free = await db.detalleCompra.create({ data: { ordenCompraId: f.order.id, descripcion: 'Sin vínculo', cantidad: 1, precioUnitario: 1 } });
  await assert.rejects(receiveOrder(db, f.order.id, user.id, { detalles: [{ detalleId: f.detail.id, cantidad: 50, descargableInventario: true }, { detalleId: free.id, cantidad: 50, descargableInventario: true }] }), /Vincula/);
  assert.equal((await db.detalleCompra.findUniqueOrThrow({ where: { id: f.detail.id } })).cantidadRecibida, null);
  assert.equal(await db.material.count({ where: { materialBaseId: f.base.id } }), 0);
});
test('recepciones simultáneas con huecos conservan consecutivos únicos y stock independiente', async () => {
  const first = await fixture();
  await db.material.create({ data: { nombre: `[R009] ${first.base.nombre}`, codigo: 'R009', materialBaseId: first.base.id, stockActual: 0, ocultado: true, tipo: 'consumible' } });
  const second = await fixture(0, first.base.id);
  await Promise.all([first, second].map(f => receiveOrder(db, f.order.id, user.id, { detalles: [{ detalleId: f.detail.id, cantidad: 50, descargableInventario: true }] })));
  const rolls = await db.material.findMany({ where: { materialBaseId: first.base.id }, orderBy: { codigo: 'asc' } });
  assert.deepEqual(rolls.map(r=>r.codigo), ['R009','R010','R011']);
});
test('varios rollos en una línea quedan separados', async () => {
  const f = await fixture(0, undefined, 2);
  await receiveOrder(db, f.order.id, user.id, { detalles: [{ detalleId: f.detail.id, cantidad: 95, rollos: [50,45], descargableInventario: true }] });
  const rolls = await db.material.findMany({ where: { materialBaseId: f.base.id }, orderBy: { codigo: 'asc' } });
  assert.deepEqual(rolls.map(r=>r.stockActual), [50,45]);
});
test('agotamiento decimal oculta, devolución reactiva y elimina base con historial se rechaza', async () => {
  const f = await received();
  await inventory.registrarMovimientoAtomico({ materialId: f.roll.id, tipo: 'salida', cantidad: 49.7, motivo: 'test' });
  await inventory.registrarMovimientoAtomico({ materialId: f.roll.id, tipo: 'salida', cantidad: 0.1, motivo: 'test' });
  await inventory.registrarMovimientoAtomico({ materialId: f.roll.id, tipo: 'salida', cantidad: 0.2, motivo: 'test' });
  assert.equal((await db.material.findUniqueOrThrow({ where: { id: f.roll.id } })).ocultado, true);
  await inventory.registrarMovimientoAtomico({ materialId: f.roll.id, tipo: 'entrada', cantidad: 5, motivo: 'devolución test' });
  assert.equal((await db.material.findUniqueOrThrow({ where: { id: f.roll.id } })).ocultado, false);
  await assert.rejects(inventory.delete(f.base.id), /historial/);
});
test('dos consumos simultáneos no generan stock negativo ni movimientos fantasma', async () => {
  const f = await received();
  const outcomes = await Promise.allSettled([1,2].map(()=>inventory.registrarMovimientoAtomico({ materialId:f.roll.id, tipo:'salida', cantidad:40, motivo:'test race' })));
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
  assert.equal((await db.material.findUniqueOrThrow({where:{id:f.roll.id}})).stockActual,10);
  assert.equal(await db.movimientoInventario.count({where:{materialId:f.roll.id,tipo:'salida'}}),1);
});
test('anulación pagada registra ingreso real, devolución parcial e historial; reintento no duplica', async () => {
  const f = await received(100);
  await inventory.registrarMovimientoAtomico({ materialId:f.roll.id,tipo:'salida',cantidad:10,motivo:'consumo' });
  const p = await preview(f.order.id);
  const body = input(p,{reembolso:{monto:60,metodoPagoId:account.id},devoluciones:[{materialId:f.roll.id,cantidad:20}]});
  const cashBefore = (await repo.findAllMetodosPago()).find(a => a.id === account.id)!.saldoActual!;
  await cancelOrder(db,f.order.id,user.id,body);
  await cancelOrder(db,f.order.id,user.id,body);
  const cashAfter = (await repo.findAllMetodosPago()).find(a => a.id === account.id)!.saldoActual!;
  assert.equal(Math.round((cashAfter - cashBefore) * 100), 6000);
  assert.equal((await db.ordenCompra.findUniqueOrThrow({where:{id:f.order.id}})).estado,'anulada');
  assert.equal((await db.ordenCompra.findUniqueOrThrow({where:{id:f.order.id}})).estadoPago,'anulado');
  assert.equal((await db.material.findUniqueOrThrow({where:{id:f.roll.id}})).stockActual,20);
  assert.equal(await db.abonoCompra.count({where:{ordenCompraId:f.order.id}}),1);
  assert.equal(await db.ingreso.count({where:{id:`reembolso-compra:${f.order.id}`}}),1);
  assert.equal(Number((await db.ingreso.findUniqueOrThrow({where:{id:`reembolso-compra:${f.order.id}`}})).monto),60);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({where:{ordenCompraId:f.order.id}})).estado,'anulada');
});
test('vista previa obsoleta y devolución excesiva se rechazan sin efectos', async () => {
  const f = await received(20), p=await preview(f.order.id);
  await repo.createAbono({ordenCompraId:f.order.id,metodoPagoId:account.id,monto:5});
  await assert.rejects(cancelOrder(db,f.order.id,user.id,input(p)),/saldos cambiaron/);
  const current=await preview(f.order.id);
  await assert.rejects(cancelOrder(db,f.order.id,user.id,input(current,{devoluciones:[{materialId:f.roll.id,cantidad:51}]})),/excede/);
  await assert.rejects(cancelOrder(db,f.order.id,user.id,input(current,{reembolso:{monto:26,metodoPagoId:account.id}})),/reembolso/);
  assert.equal((await db.ordenCompra.findUniqueOrThrow({where:{id:f.order.id}})).estado,'recibida');
  assert.equal(await db.ingreso.count({where:{id:`reembolso-compra:${f.order.id}`}}),0);
});
test('sin reembolso conserva caja, conserva deuda cobrable y cancela cheques pendientes', async () => {
  const f=await received(20);
  const cheque=await db.chequeCompra.create({data:{ordenCompraId:f.order.id,metodoPagoId:account.id,numeroCheque:randomUUID(),monto:80,fechaCobro:new Date('2099-01-01')}});
  await cancelOrder(db,f.order.id,user.id,input(await preview(f.order.id),{deuda:'conservar'}));
  await processPurchaseCheque(db,cheque.id);
  assert.equal((await db.chequeCompra.findUniqueOrThrow({where:{id:cheque.id}})).estado,'CANCELADO');
  await assert.rejects(repo.updateChequeCompra(cheque.id, { monto: 70 }), /vigentes/);
  await assert.rejects(repo.deleteChequeCompra(cheque.id), /historial/);
  assert.equal(await db.ingreso.count({where:{id:`reembolso-compra:${f.order.id}`}}),0);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({where:{ordenCompraId:f.order.id}})).saldo,80);
  await new ComprasService(repo).registrarAbono({ordenCompraId:f.order.id,metodoPagoId:account.id,monto:10});
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({where:{ordenCompraId:f.order.id}})).saldo,70);
});
test('fallo de auditoría revierte salidas, deuda, cheques y estado juntos', async () => {
  const f=await received();
  const body=input(await preview(f.order.id),{devoluciones:[{materialId:f.roll.id,cantidad:50}]});
  await assert.rejects(cancelOrder(db,f.order.id,'missing-user-for-rollback',body));
  assert.equal((await db.material.findUniqueOrThrow({where:{id:f.roll.id}})).stockActual,50);
  assert.equal((await db.ordenCompra.findUniqueOrThrow({where:{id:f.order.id}})).estado,'recibida');
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({where:{ordenCompraId:f.order.id}})).saldo,100);
});
test('API niega anulación y datos financieros a usuarios sin permiso', async () => {
  const ctrl=new ComprasController(new ComprasService(repo));
  let status=200;
  const res:any={status:(n:number)=>{status=n;return res;},json:(v:any)=>v};
  await ctrl.previewAnulacion({user:{id:user.id,rol:'Impresión',permissions:[]},params:{id:'not-needed'}} as any,res);
  assert.equal(status,403);
  await ctrl.deleteOrden({user:{id:user.id,rol:'Impresión',permissions:[]},params:{id:'not-needed'},body:{}} as any,res);
  assert.equal(status,403);
});
test('editar conserva número, pagos y cuenta de origen; un abono nuevo solo resta el adicional', async () => {
  const f=await fixture(40);
  const original=await db.abonoCompra.findFirstOrThrow({where:{ordenCompraId:f.order.id}});
  const edited=await repo.editarOrdenConReconciliacion(f.order.id,{impuesto:0,editadoPorId:user.id,detalles:[{id:f.detail.id,descripcion:f.detail.descripcion,cantidad:1,precioUnitario:120,materialId:f.base.id}],abonoMonto:10,metodoPagoId:account.id});
  assert.equal(edited.id,f.order.id);
  assert.equal(edited.numero,f.order.numero);
  assert.ok(await db.abonoCompra.findUnique({where:{id:original.id}}));
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({where:{ordenCompraId:f.order.id}})).saldo,70);
  assert.equal((await db.abonoCompra.aggregate({where:{ordenCompraId:f.order.id},_sum:{monto:true}}))._sum.monto,50);
  await assert.rejects(repo.editarOrdenConReconciliacion(f.order.id,{impuesto:0,editadoPorId:user.id,detalles:[{id:f.detail.id,descripcion:f.detail.descripcion,cantidad:1,precioUnitario:10,materialId:f.base.id}]}),/menor a los pagos/);
});
test('edición parcial conserva detalle recibido y trazabilidad de los rollos', async () => {
  const f=await fixture();
  const other=await db.detalleCompra.create({data:{ordenCompraId:f.order.id,descripcion:'Otro',cantidad:1,precioUnitario:0}});
  await receiveOrder(db,f.order.id,user.id,{detalles:[{detalleId:f.detail.id,cantidad:50,descargableInventario:true}]});
  await repo.editarOrdenConReconciliacion(f.order.id,{impuesto:0,editadoPorId:user.id,detalles:[{id:f.detail.id,materialId:f.base.id,descripcion:f.detail.descripcion,cantidad:1,precioUnitario:100},{id:other.id,descripcion:'Otro',cantidad:1,precioUnitario:0}]});
  assert.equal((await db.detalleCompra.findUniqueOrThrow({where:{id:f.detail.id}})).cantidadRecibida,50);
  const p=await preview(f.order.id);
  assert.equal(p.sinTrazabilidad,false);
  assert.equal(p.materiales.length,1);
});
test('concurrencia de anulación y cheque no crea egreso después de anular', async () => {
  const f=await fixture();
  const cheque=await db.chequeCompra.create({data:{ordenCompraId:f.order.id,metodoPagoId:account.id,numeroCheque:randomUUID(),monto:100,fechaCobro:new Date('2099-01-01')}});
  const p=await preview(f.order.id);
  const outcomes=await Promise.allSettled([cancelOrder(db,f.order.id,user.id,input(p)),processPurchaseCheque(db,cheque.id)]);
  const order=await db.ordenCompra.findUniqueOrThrow({where:{id:f.order.id}});
  if(order.estado==='anulada') {
    assert.equal(await db.abonoCompra.count({where:{ordenCompraId:f.order.id}}),0);
    assert.equal((await db.chequeCompra.findUniqueOrThrow({where:{id:cheque.id}})).estado,'CANCELADO');
  } else {
    assert.equal(outcomes[0]!.status,'rejected');
    assert.equal(await db.abonoCompra.count({where:{ordenCompraId:f.order.id}}),1);
  }
});

test('cuenta manual con posfechado crea un solo abono al cobrar, aun con dos procesos', async () => {
  const banco = await db.metodoPago.create({ data: { nombre: 'Banco ' + randomUUID(), tipo: 'BANCO' } });
  const inicial = { metodoPagoId: banco.id, monto: 40, numeroCheque: '744', fechaCobro: '2099-03-10',
    esChequePosfechado: true, referencia: 'Pago de material' };
  const input = { usuarioId: user.id, concepto: 'Prueba posfechado', montoTotal: 100, abonoInicial: inicial };
  for (const cambio of [{ numeroCheque: '  ' }, { fechaCobro: '' }, { monto: 101 }]) {
    await assert.rejects(repo.createCuentaPorPagarManual({ ...input, abonoInicial: { ...inicial, ...cambio } }), /cheque/);
  }
  const cuenta = await repo.createCuentaPorPagarManual(input);
  const where = { ordenCompraId: cuenta.ordenCompraId };
  const cheque = await db.chequeCompra.findFirstOrThrow({ where });
  assert.equal(cheque.estado, 'PENDIENTE');
  assert.equal(cheque.fechaCobro.toISOString(), '2099-03-10T05:00:00.000Z');
  assert.equal(cuenta.saldo, 100);
  assert.equal(cuenta.montoPagado, 0);
  assert.equal(await db.abonoCompra.count({ where }), 0);
  await Promise.all([processPurchaseCheque(db, cheque.id), processPurchaseCheque(db, cheque.id)]);
  const pagos = await db.abonoCompra.findMany({ where });
  assert.equal(pagos.length, 1);
  assert.equal(pagos[0].monto, 40);
  assert.equal(pagos[0].referencia, 'Cobro Cheque N° 744 — Pago de material');
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 60);
  await assert.rejects(repo.createAbono({ ...where, metodoPagoId: banco.id, monto: 40, referencia: 'Cheque #744' }), /ya está/);
  assert.equal(await db.abonoCompra.count({ where }), 1);

  const vencida = await repo.createCuentaPorPagarManual({ ...input,
    abonoInicial: { ...inicial, numeroCheque: '745', monto: 100, fechaCobro: '2020-01-01' } });
  const vencido = await db.chequeCompra.findFirstOrThrow({ where: { ordenCompraId: vencida.ordenCompraId } });
  assert.equal(vencida.saldo, 0);
  assert.equal(vencido.procesado, true);
  await processPurchaseCheque(db, vencido.id);
  assert.equal(await db.abonoCompra.count({ where: { ordenCompraId: vencida.ordenCompraId } }), 1);

  const directa = await repo.createCuentaPorPagarManual({ ...input, abonoInicial: { ...inicial, esChequePosfechado: false } });
  assert.equal(directa.saldo, 60);
  assert.equal(await db.abonoCompra.count({ where: { ordenCompraId: directa.ordenCompraId } }), 1);
  assert.equal(await db.chequeCompra.count({ where: { ordenCompraId: directa.ordenCompraId } }), 0);
});

test('números completos en la misma orden, cuenta y monto, incluso con registros simultáneos', async () => {
  const { order } = await fixture();
  const titular = 'Banco ' + randomUUID() + ' - 1000001';
  const banco = await db.metodoPago.create({ data: { nombre: titular + ' CORRIENTE', tipo: 'BANCO' } });
  const alias = await db.metodoPago.create({ data: { nombre: titular + ' - CHEQUES', tipo: 'BANCO' } });
  const data = { ordenCompraId: order.id, metodoPagoId: banco.id, monto: 20, fechaCobro: new Date('2099-03-10') };
  const intentos = await Promise.allSettled([
    repo.createChequeCompra({ ...data, numeroCheque: '123' }),
    repo.createChequeCompra({ ...data, numeroCheque: '123', metodoPagoId: alias.id }),
  ]);
  assert.equal(intentos.filter(r => r.status === 'fulfilled').length, 1);
  const where = { ordenCompraId: order.id };
  const largo = await db.chequeCompra.findFirstOrThrow({ where });
  await processPurchaseCheque(db, largo.id);
  const corto = await repo.createChequeCompra({ ...data, numeroCheque: '12' });
  await assert.rejects(repo.updateChequeCompra(corto.id, { numeroCheque: '123' }), /ya está/);
  await processPurchaseCheque(db, corto.id);
  assert.equal(await db.abonoCompra.count({ where }), 2);
  await repo.createAbono({ ...where, metodoPagoId: banco.id, monto: 20, referencia: 'Cheque #145' });
  const yaPagado = await repo.createChequeCompra({ ...data, metodoPagoId: alias.id, numeroCheque: '145' });
  await processPurchaseCheque(db, yaPagado.id);
  assert.equal(await db.abonoCompra.count({ where }), 3);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 40);
});

test('cheques entre bancos en una OC protegen alta, edición, abono, ajuste y procesamiento', async () => {
  const { order } = await fixture();
  const nombre = 'ABC ' + randomUUID();
  const proveedor = await db.proveedor.create({ data: { nombre: nombre + ' S.A.' } });
  await db.ordenCompra.update({ where: { id: order.id }, data: { proveedorId: proveedor.id } });
  const cuentas = await Promise.all(['Ahorros', 'Corriente', 'Cheques'].map(nombre =>
    db.metodoPago.create({ data: { nombre: nombre + randomUUID(), tipo: 'BANCO' } })));
  const where = { ordenCompraId: order.id };
  const data = { ...where, monto: 20, numeroCheque: '259', fechaCobro: new Date('2099-03-10') };
  const intentos = await Promise.allSettled(cuentas.map(m =>
    repo.createChequeCompra({ ...data, metodoPagoId: m.id })));
  assert.equal(intentos.filter(r => r.status === 'fulfilled').length, 1);
  const cheque = await db.chequeCompra.findFirstOrThrow({ where });
  const [otra, tercera] = cuentas.filter(m => m.id !== cheque.metodoPagoId);
  const distinto = await repo.createChequeCompra({ ...data, metodoPagoId: otra.id, numeroCheque: '2590' });
  await assert.rejects(repo.updateChequeCompra(distinto.id, { numeroCheque: '259' }), /ya está/);
  const abono = await repo.createAbono({ ...where, metodoPagoId: otra.id, monto: 20, referencia: 'DCTO CHEQUE ABC 259' });
  await Promise.all([processPurchaseCheque(db, cheque.id), processPurchaseCheque(db, cheque.id)]);
  await assert.rejects(repo.createAbono({ ...where, metodoPagoId: tercera.id, monto: 20,
    referencia: 'Cheque #259' }), /ya está/);
  await assert.rejects(repo.updateOrden(order.id, { registrarAbonoAjuste: true, metodoPagoId: tercera.id,
    abonoMonto: 20, abonoReferencia: 'Cheque 259' }), /ya está/);
  const pagos = await db.abonoCompra.findMany({ where });
  assert.equal(pagos.length, 1);
  assert.equal(pagos[0].id, abono.id);
  assert.equal(pagos[0].metodoPagoId, otra.id);
  await assert.rejects(repo.deleteAbono(pagos[0].id, order.id, user.id), /protegido por cheque/);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 80);
  await processPurchaseCheque(db, distinto.id);
  assert.equal(await db.abonoCompra.count({ where }), 2);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 60);
});

test('al eliminar un abono de cheque incluso como administrador conserva pago, saldo e historial', async () => {
  const { order } = await fixture();
  const where = { ordenCompraId: order.id };
  const cheque = await repo.createChequeCompra({ ...where, metodoPagoId: account.id, monto: 35,
    numeroCheque: '120', fechaCobro: new Date('2099-01-01') });
  await processPurchaseCheque(db, cheque.id);
  const original = await db.abonoCompra.findFirstOrThrow({ where });
  const ctrl = new ComprasController(new ComprasService(repo));
  const request = (rol: string) => ({ params: { id: order.id, abonoId: original.id }, user: { id: user.id, rol } });
  let status = 200;
  const res = { status(n: number) { status = n; return this; }, json(v: any) { return v; } };
  const pagos = await repo.findAbonosByOrden(order.id);
  assert.equal(pagos[0].protegidoPorCheque, true);
  assert.equal(pagos[0].numeroCheque, '120');
  await ctrl.eliminarAbono(request('Operador') as any, res as any);
  assert.equal(status, 403);
  const resultado = await ctrl.eliminarAbono(request('Administrador') as any, res as any);
  assert.equal(status, 400);
  assert.match((resultado as any).error.message, /protegido por cheque/);
  assert.deepEqual(await db.abonoCompra.findUnique({ where: { id: original.id } }), original);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 65);
  assert.equal((await db.chequeCompra.findUniqueOrThrow({ where: { id: cheque.id } })).procesado, true);
  const log = await db.auditLog.findFirstOrThrow({ where: { userId: user.id, detalle: { contains: original.id } } });
  assert.match(log.accion, /bloqueada/);
  assert.equal(JSON.parse(log.detalle).abono.numeroCheque, '120');
});

test('protección distingue abonos directos de igual importe, valida el último y audita la eliminación permitida', async () => {
  const { order } = await fixture();
  const where = { ordenCompraId: order.id };
  const datos = { ...where, metodoPagoId: account.id, monto: 25 };
  const ch = await repo.createChequeCompra({ ...datos, numeroCheque: '45', fechaCobro: new Date('2099-01-01') });
  await processPurchaseCheque(db, ch.id);
  const directo = await repo.createAbono({ ...datos, referencia: 'Transferencia 451' });
  await db.abonoCompra.update({ where: { id: directo.id }, data: { fecha: new Date('2020-01-01') } });
  const otro = await repo.createAbono({ ...datos, referencia: 'Efectivo' });
  const pagos = await repo.findAbonosByOrden(order.id);
  assert.equal(pagos.filter(a => a.protegidoPorCheque).length, 1);
  assert.equal(pagos.find(a => a.id === directo.id)?.protegidoPorCheque, false);
  await assert.rejects(repo.deleteAbono(directo.id, order.id, user.id), /último/);
  await assert.rejects(repo.deleteAbono(otro.id, order.id, 'usuario-inexistente'), /Foreign key|constraint/i);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 25);
  await new ComprasService(repo).eliminarAbono(order.id, otro.id, user.id);
  assert.equal(await db.abonoCompra.count({ where }), 2);
  assert.equal((await db.cuentaPorPagar.findUniqueOrThrow({ where })).saldo, 50);
  assert.equal(await db.auditLog.count({ where: { userId: user.id, detalle: { contains: otro.id },
    accion: 'Eliminar abono directo' } }), 1);
});

test('el último abono directo queda bloqueado hasta el final del día de cierre en Ecuador', async t => {
  const { order } = await fixture();
  const dia = new Date('2098-06-30');
  const pago = await db.abonoCompra.create({ data: { ordenCompraId: order.id, metodoPagoId: account.id,
    monto: 20, fecha: new Date('2098-07-01T04:59:59Z') } });
  const cierre = await db.cierreCaja.create({ data: { fechaInicio: dia, fechaFin: dia,
    totalIngresos: 0, totalEgresos: 20, balance: -20 } });
  t.after(async () => { await db.cierreCaja.delete({ where: { id: cierre.id } }); });
  const ctrl = new ComprasController(new ComprasService(repo));
  const req = { params: { id: order.id, abonoId: pago.id }, user: { id: user.id, rol: 'Administrador' } };
  let status = 0;
  const res = { status(n: number) { status = n; return this; }, json(v: any) { return v; } };
  const result = await ctrl.eliminarAbono(req as any, res as any) as any;
  assert.equal(status, 403);
  assert.equal(result.error.code, 'PERIODO_CERRADO');
  assert.deepEqual(await db.abonoCompra.findUnique({ where: { id: pago.id } }), pago);
});

test('protege referencias históricas, cheques sin referencia y pagos con texto libre', async () => {
  for (const referencia of ['CHEQUE 8201', 'sin referencia', '']) {
    const { order } = await fixture();
    const banco = await db.metodoPago.create({ data: { nombre: randomUUID(), tipo: 'BANCO' } });
    const datos = { ordenCompraId: order.id, metodoPagoId: banco.id, monto: 45 };
    const pago = await repo.createAbono({ ...datos, referencia });
    if (referencia !== 'CHEQUE 8201') {
      await db.chequeCompra.create({ data: { ...datos, numeroCheque: '820', fechaCobro: new Date(),
        procesado: true, estado: 'PROCESADO', referencia: 'Otra referencia' } });
    }
    await assert.rejects(repo.deleteAbono(pago.id, order.id, user.id), /protegido por cheque/);
    assert.equal((await db.abonoCompra.findUniqueOrThrow({ where: { id: pago.id } })).monto, 45);
  }
});

test('conciliación de Gastos y Compras entre meses sin modificar el historial en PostgreSQL', async () => {
  const { getBalancesReportData } = await import('../../features/gastos/application/balancesReport.js');
  const { dashboardCash } = await import('../../features/gastos/application/dashboardCash.js');
  const { balancePeriod } = await import('../../features/gastos/application/balanceRules.js');
  const rollback = new Error('fin de la prueba local');
  await assert.rejects(db.$transaction(async tx => {
    const proveedor = await tx.proveedor.create({ data: { nombre: 'Proveedor - G S.A' } });
    const banco = await tx.metodoPago.create({ data: { nombre: 'Cuenta ' + randomUUID(), tipo: 'BANCO' } });
    const base = { monto: 100.25, metodoPagoId: banco.id };
    const fecha = new Date('2098-01-31');
    const fechaCobro = new Date('2098-02-02T03:30:00Z');
    async function verificar(desde: string, hasta: string, caja: number, devengo: number) {
      const p = balancePeriod(desde, hasta);
      const r = await getBalancesReportData(tx, p);
      const d = await dashboardCash(tx, p);
      assert.equal(d.totalEgresos, caja);
      assert.equal((r.egresos.porMes.ENE || 0) + (r.egresos.porMes.FEB || 0), caja);
      assert.equal((r.gastosDevengados.porMes.ENE || 0) + (r.gastosDevengados.porMes.FEB || 0), devengo);
      return d;
    }
    const ambos = (caja: number, devengo: number) => verificar('2098-01-31', '2098-02-01', caja, devengo);
    const gasto = await tx.gasto.create({ data: { ...base, fecha, id: randomUUID(), concepto: 'DCTO CHEQUE 155',
      proveedor: 'Proveedor', categoria: 'oficina' } });
    await ambos(100.25, 100.25);
    const oc = await tx.ordenCompra.create({ data: { usuarioId: user.id, proveedorId: proveedor.id, fecha,
      numero: randomUUID(), estado: 'aprobada', total: 200.50, subtotal: 200.50 } });
    const registro = { ...base, ordenCompraId: oc.id };
    const primero = await tx.chequeCompra.create({ data: { ...registro, numeroCheque: '155', fechaEmision: fecha, fechaCobro } });
    await ambos(100.25, 300.75);
    await tx.chequeCompra.update({ where: { id: primero.id }, data: { procesado: true, estado: 'PROCESADO' } });
    const abono = await tx.abonoCompra.create({ data: { ...registro, fecha: fechaCobro, referencia: 'Cobro Cheque N° 155 — Factura 1' } });
    await ambos(100.25, 200.50);
    await verificar('2098-01-31', '2098-01-31', 0, 200.50);
    const febrero = await verificar('2098-02-01', '2098-02-01', 100.25, 0);
    assert.equal(febrero.totalEgresosPrev, 0);
    await tx.chequeCompra.create({ data: { ...registro, numeroCheque: '156', fechaEmision: fecha, fechaCobro,
      procesado: true, estado: 'PROCESADO' } });
    await tx.abonoCompra.create({ data: { ...registro, fecha: fechaCobro, referencia: 'Cobro Cheque N° 156' } });
    await ambos(200.50, 200.50);
    await tx.gasto.create({ data: { ...base, fecha, id: randomUUID(), concepto: 'PAGO DE CHEQUE 156', proveedor: 'Proveedor' } });
    const d = await ambos(200.50, 200.50);
    assert.equal(d.gastosIncluidosEnCompras.length, 2);
    assert.deepEqual(await tx.gasto.findUnique({ where: { id: gasto.id } }), gasto);
    assert.deepEqual(await tx.abonoCompra.findUnique({ where: { id: abono.id } }), abono);
    assert.equal(await tx.balanceClasificacion.count({ where: { movimientoId: gasto.id } }), 0);
    throw rollback;
  }, { timeout: 20000 }), e => e === rollback);
});
