import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import { crearClasificador, movimientosDeCaja, type pagoCheque } from '../../features/gastos/application/balanceClassification.js';
import { getBalancesReportData } from '../../features/gastos/application/balancesReport.js';
import { dashboardCash } from '../../features/gastos/application/dashboardCash.js';
import { balancePeriod } from '../../features/gastos/application/balanceRules.js';

const fecha = new Date('2026-11-05');
const gasto = { id:'g', createdAt:fecha, updatedAt:fecha, fecha, monto:100, categoria:'oficina', concepto:'PAGO DE CHEQUE 123', proveedor:'Ejemplo', metodoPagoId:'b' };
const fila = { origen:'gasto', movimientoId:'g', version:fecha, fecha, monto:new Prisma.Decimal(100), original:'oficina',
  categoria:'Cheque contabilizado en compras', abonoId:'ab', motivo:'Cheque 123', creadoEn:fecha };
const metodos = [{ id:'b', nombre:'Banco 1000001 corriente' }];
const abono: Prisma.AbonoCompraGetPayload<{include: typeof pagoCheque}> = {
  id:'ab', monto:100, fecha:new Date('2026-11-03'), ordenCompraId:'o', metodoPagoId:'ch',
  referencia:'Cobro Cheque N° 123', registradoPorUserId:null, metodoPago:{nombre:'Banco 1000001 cheques'},
  ordenCompra: { estado:'aprobada', proveedor:{nombre:'Ejemplo - SA'},
    cheques:[{numeroCheque:'123', fechaEmision:fecha, procesado:true, monto:100, estado:'PROCESADO', metodoPagoId:'ch'}] },
};

test('clasificar por versión, sin reinterpretar descripciones ni editar el original', () => {
  const c = crearClasificador([{...fila, abonoId:null, categoria:'Préstamos entregados'}]);
  assert.deepEqual(c.gasto(gasto),{grupo:'Préstamos entregados',devenga:false});
  for(const cambio of [{id:'otra'}, {updatedAt:new Date('2026-11-06')}, {monto:101}, {fecha:new Date('2026-11-01')}]) {
    const editado = {...gasto,...cambio,concepto:'PRÉSTAMO'};
    assert.deepEqual(c.gasto(editado),{grupo:'Oficina',devenga:true});
  }
  assert.equal(c.ingreso(gasto),'Otros ingresos');
  assert.equal(gasto.categoria,'oficina');
  assert.equal(c.gasto({...gasto,categoria:'servicios'}).grupo,'Servicios Básicos');
});

test('solo se consolida el asiento vinculado al cheque de la misma cuenta y proveedor', () => {
  const c = crearClasificador([fila],[abono],metodos);
  assert.equal(c.incluidoEnCompras(gasto),true);
  const directo = crearClasificador([fila],[abono],[{id:'ch',nombre:'Cheques'}]);
  assert.equal(directo.incluidoEnCompras({...gasto,concepto:'PAGO CHEQUE 123'}),false);
  assert.equal(directo.incluidoEnCompras({...gasto,metodoPagoId:'ch',concepto:'PAGO CHEQUE 123'}),true);
  assert.equal(directo.incluidoEnCompras({...gasto,metodoPagoId:'ch',concepto:'PAGO CHEQUE 1234'}),false);
  for(const cambio of [{concepto:'PAGO DE CHEQUE 1234'},{proveedor:'Distinto'},{updatedAt:new Date('2026-11-11')},{id:'otro'}]) {
    assert.equal(c.incluidoEnCompras({...gasto,...cambio}),false);
  }
  assert.equal(crearClasificador([], [abono], metodos).incluidoEnCompras(gasto),false);
  assert.equal(crearClasificador([fila], [], metodos).incluidoEnCompras(gasto),false);
  for(const cambio of [{id:'otro'},{monto:90},{metodoPago:{nombre:'Banco 1000002'}},
    {ordenCompra:{...abono.ordenCompra, estado:'anulada'}}, {ordenCompra:{...abono.ordenCompra, cheques:[]}},
    {ordenCompra:{...abono.ordenCompra, cheques:abono.ordenCompra.cheques.map(c=>({...c,procesado:false}))}}]) {
    assert.equal(crearClasificador([fila],[{...abono,...cambio}],metodos).incluidoEnCompras(gasto),false);
  }
});

test('las entradas y salidas se agrupan en centavos por separado', () => {
  const caja = movimientosDeCaja();
  caja.agregar('entradas','Transferencias internas',0.1);
  caja.agregar('entradas','Transferencias internas',0.2);
  caja.agregar('salidas','Transferencias internas',0.25);
  assert.deepEqual(caja.detalle, {entradas:{'Transferencias internas':0.3},salidas:{'Transferencias internas':0.25}});
});

test('Inicio y Balances cuentan un solo pago incluso al consultar por separado el día manual', async () => {
  const empty = {findMany:async()=>[]};
  const db = {
    proforma:empty,proyecto:{...empty,groupBy:async()=>[]},proyectoFase:empty,abonoProforma:empty,ordenCompra:empty,
    nominaRegistro:empty,egreso:empty,metodoPago:{findMany:async()=>metodos},balanceClasificacion:{findMany:async()=>[fila]},
    gasto:{findMany:async()=>[gasto,{...gasto,id:'p',categoria:'Préstamos entregados',monto:20}]},
    ingreso:{findMany:async()=>[{...gasto,id:'i',categoria:'Recuperación de préstamos',monto:12}]},
    abonoCompra:{findMany:async()=>[{...abono,ordenCompra:{...abono.ordenCompra,fecha}}]},
  } as unknown as Prisma.TransactionClient;
  for(const desde of ['2026-11-03','2026-11-05']) {
    const period=balancePeriod(desde,'2026-11-05');
    const r=await getBalancesReportData(db,period);
    const d=await dashboardCash(db,period);
    assert.equal(r.egresos.porMes.NOV,desde.endsWith('03')?120:20);
    assert.equal(d.totalEgresos,r.egresos.porMes.NOV);
    assert.equal(r.gastosDevengados.porMes.NOV,0);
    assert.equal(d.totalIngresos,12);
    assert.equal(r.ingresosDetalle.otrosIngresos,0);
    assert.deepEqual(r.movimientosCaja,d.movimientosCaja);
    assert.deepEqual(d.movimientosCaja,{entradas:{'Recuperación de préstamos':12},salidas:{'Préstamos entregados':20}});
  }
});
