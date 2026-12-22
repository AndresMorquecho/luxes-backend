import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balancePeriod, paymentInPeriod, paymentMonth, saleBalance, summarizeSurveys, roleCutoff } from '../../features/gastos/application/balanceRules.js';
import { balancesForDisplay, getBalancesReportData } from '../../features/gastos/application/balancesReport.js';
const september = balancePeriod('2026-09-01','2026-09-30');
test('calendar dates include September 1 and exclude October 1 without an Ecuador shift',()=>{
  assert.equal(september.calendar.gte.toISOString(),'2026-09-01T00:00:00.000Z');
  assert.equal(september.calendar.lt.toISOString(),'2026-10-01T00:00:00.000Z');
  assert.throws(()=>balancePeriod('2026-02-30','2026-03-01'));
  assert.throws(()=>balancePeriod('2026-09-30','2026-09-01'));
  assert.throws(()=>balancePeriod(undefined,'2026-09-30'));
  assert.equal(balancePeriod('2024-02-01','2024-02-29').calendar.lt.toISOString(),'2024-03-01T00:00:00.000Z');
});
test('payments use Ecuador transaction dates and retain legacy calendar dates',()=>{
  assert.equal(paymentInPeriod('2026-09-01T00:00:00Z',september),true);
  assert.equal(paymentInPeriod('2026-09-01T04:59:59Z',september),false);
  assert.equal(paymentInPeriod('2026-09-01T05:00:00Z',september),true);
  assert.equal(paymentInPeriod('2026-10-01T04:59:59Z',september),true);
  assert.equal(paymentMonth('2026-10-01T04:59:59Z'),8);
  assert.equal(paymentInPeriod('2026-10-01T05:00:00Z',september),false);
  assert.equal(paymentInPeriod('2026-10-01T00:00:00Z',september),false);
});
test('approved sales without payment count; later payments do not clear the September balance',()=>{
  const sale={estado:'Aprobada',iva:0.15,items:[{cantidad:1,precioUnitario:100}],abonos:[] as {fecha:string;monto:number}[]};
  assert.deepEqual(saleBalance(sale,september),{included:true,total:115,paid:0,pendiente:115});
  sale.abonos=[{fecha:'2026-09-30T12:00:00Z',monto:40},{fecha:'2026-10-01T12:00:00Z',monto:75}];
  assert.deepEqual(saleBalance(sale,september),{included:true,total:115,paid:40,pendiente:75});
  assert.equal(saleBalance({...sale,estado:'Rechazada'},september).included,false);
  assert.equal(saleBalance({...sale,estado:'Pendiente',abonos:[]},september).included,false);
});
const phase=(id:string,survey:object)=>({proyectoId:id,datos:JSON.stringify({encuestaSatisfaccion:survey})});
test('empty, malformed, undated and out-of-period surveys never become dissatisfied responses',()=>{
  const rows=[phase('empty',{}),phase('zero',{completada:true,calificacionGeneral:0,fecha:'2026-09-01'}),phase('missing',{completada:true,calificacionGeneral:5}),phase('old',{completada:true,calificacionGeneral:2,fechaRespuesta:'2026-08-28T12:00:00Z'}),{proyectoId:'bad',datos:'invalid'}];
  assert.deepEqual(summarizeSurveys(rows,september),{totalEncuestas:0,satisfechos:0,neutros:0,inconformes:0});
});
test('actual survey categories sum to completed responses and each project counts once',()=>{
  const good=phase('a',{completada:true,calificacionGeneral:5,fechaRespuesta:'2026-09-01T05:00:00Z'});
  const rows=[good,good,phase('b',{completada:true,calificacionGeneral:3,fecha:'2026-09-15'}),phase('c',{completada:true,calificacionGeneral:2,fechaRespuesta:'2026-10-01T04:59:59Z'})];
  assert.deepEqual(summarizeSurveys(rows,september),{totalEncuestas:3,satisfechos:1,neutros:1,inconformes:1});
});
test('saldo al corte por rol conserva excedentes y abonos posteriores', () => {
  const pagado = roleCutoff(100, [
    { fecha:'2026-08-31', monto:10 }, { fecha:'2026-09-29', monto:70 },
    { fecha:'2026-10-01T04:59:59Z', monto:2 }, { fecha:'2026-10-01T05:00:00Z', monto:17 },
  ], september);
  assert.deepEqual(pagado, { antes:10, dentro:72, despues:17, sinFecha:0, pendiente:18, excedente:0 });
  const otro = roleCutoff(40, [{ fecha:'2026-09-15', monto:45 }], september);
  assert.equal(otro.excedente, 5);
  assert.equal(pagado.pendiente + otro.pendiente, 18);
});

test('los pagos de otros roles, anticipos, gastos manuales y compras se cuentan una vez', async () => {
  const fecha = new Date('2026-09-15');
  const empty = { findMany: async () => [] };
  const gastos = [
    {id:'a', categoria:'nomina', monto:120}, {id:'b', categoria:'nomina', monto:20},
    {id:'c', categoria:'oficina', monto:5}, {id:'d', categoria:'recursos_humanos', monto:12},
    {id:'e', categoria:'proyecto', monto:8}, {id:'f', categoria:'mantenimiento', monto:3},
  ].map(g => ({...g, fecha, concepto:'NÓMINA'}));
  const orden = { fecha, total:40, estado:'aprobada', cheques:[], abonos:[{fecha,monto:10},{fecha:new Date('2026-10-03'),monto:30}] };
  const db:any = {
    balanceClasificacion:empty,proforma:empty, proyecto:{...empty,groupBy:async()=>[]}, proyectoFase:empty, ingreso:empty, abonoProforma:empty,
    gasto:{findMany:async()=>gastos}, ordenCompra:{findMany:async()=>[orden,{...orden,estado:'anulada',abonos:[{fecha,monto:2}]}]},
    abonoCompra:{findMany:async()=>[{fecha,monto:10,ordenCompra:orden},{fecha,monto:2,ordenCompra:orden},{fecha,monto:25,ordenCompra:{fecha:new Date('2026-08-15')}}]},
    nominaRegistro:{findMany:async(args:any)=>args.select ? [
      {fechaFin:new Date('2026-08-31'),abonos:[{id:'a',fecha,monto:120,observaciones:'Pago DE TARJETA personal'}]},
      {fechaFin:fecha,abonos:[{id:'b',fecha,monto:20},{id:'c',fecha,monto:5}]},
    ] : []}, egreso:{findMany:async()=>[{fecha,monto:4}]},
  };
  const r = await getBalancesReportData(db,september);
  assert.deepEqual(r.nomina.porMesRol, [{mes:'2026-08', cantidad:1, monto:120},{mes:'2026-09', cantidad:1, monto:20}]);
  assert.equal(r.nomina.conflictosCategoria,1);
  assert.deepEqual(r.nomina.avisos,[{fecha:'2026-09-15',monto:120,motivo:'El abono menciona tarjeta'}]);
  const vista = balancesForDisplay(r);
  assert.ok(r.revision.conceptos.length > 0);
  assert.ok(!('revision' in vista));
  for (const campo of ['avisos','rolesPorRevisar','sinAdjunto','montoSinAdjunto','revisarCaja','conflictosCategoria']) {
    assert.ok(campo in r.nomina);
    assert.ok(!(campo in vista.nomina));
  }
  assert.deepEqual(vista.nomina.porMesRol, r.nomina.porMesRol);
  assert.equal(vista.nomina.pendiente, r.nomina.pendiente);
  assert.equal(vista.nomina.excedente, r.nomina.excedente);
  assert.equal(vista.nomina.pendienteMarcadoPagado, r.nomina.pendienteMarcadoPagado);
  assert.deepEqual(vista.egresos.desglose, {
    'Pagos de nómina':140, 'Anticipos separados':4, 'Compras (OC)':37,
    'Oficina':5, 'Otros gastos de personal':12, 'Proyectos':8, 'Mantenimiento':3,
  });
  assert.equal(r.egresos.porMes.SEP,209);
  assert.equal(r.gastosDevengados.porMes.SEP,68);
  assert.deepEqual(r.cuentasPorPagar.SEP,{total:40,pagado:10,pendiente:30});
  assert.equal(r.comprasDetalle.deOtrasOrdenes,25);
  assert.equal(r.comprasDetalle.abonosAnuladas,2);
});

function ordenLiquidada(total: number, monto: number) {
  const cheque = { numeroCheque: '731', monto, estado: 'PROCESADO', procesado: true, metodoPagoId: 'ch' };
  return {
    fecha: new Date('2026-07-28'), total, estado: 'recibida', estadoPago: 'pagado',
    cuentaPorPagar: { montoTotal: total, montoPagado: total, estado: 'pagado', saldo: 0 },
    cheques: [cheque],
    abonos: [{ monto, fecha: new Date('2026-09-30T04:59:59Z'), referencia: 'cheque # 731 FACT 100', metodoPagoId: 'ch' }],
  };
}

async function corteCompras(ordenes: ReturnType<typeof ordenLiquidada>[], hasta = '2026-09-30') {
  const empty = { findMany: async () => [] };
  const db: any = {
    balanceClasificacion: empty, proforma: empty, proyecto: { ...empty, groupBy: async () => [] },
    proyectoFase: empty, ingreso: empty, abonoProforma: empty, gasto: empty, nominaRegistro: empty, egreso: empty,
    ordenCompra: { findMany: async () => ordenes },
    abonoCompra: { findMany: async () => ordenes.flatMap(o => o.abonos.map(a => ({ ...a, ordenCompra: o }))) },
  };
  return balancesForDisplay(await getBalancesReportData(db, balancePeriod('2026-01-01', hasta)));
}

test('separa el redondeo de compras cerradas solo desde el abono en Ecuador y conserva caja y devengados', async () => {
  const a = ordenLiquidada(80.32749999999999, 80.32);
  const b = ordenLiquidada(47.4375, 47.43);
  b.cheques.push({ ...b.cheques[0], metodoPagoId: 'otra' });
  const ordenes = [a, b, ordenLiquidada(103.50, 103.50)];
  const original = structuredClone(ordenes);
  const antes = await corteCompras(ordenes, '2026-09-28');
  assert.deepEqual(antes.cuentasPorPagar.JUL, { total: 231.27, pagado: 0, pendiente: 231.27 });
  assert.equal(antes.comprasDetalle.comprasPagadas, 0);
  const despues = await corteCompras(ordenes, '2026-09-29');
  assert.deepEqual(despues.cuentasPorPagar.JUL, { total: 231.27, pagado: 231.25, pendiente: 0, redondeo: 0.02 });
  assert.equal(despues.egresos.porTipo['Compras (OC)'], 231.25);
  assert.equal(despues.gastosDevengados.porTipo['Compras (OC)'], 231.27);
  assert.equal(despues.comprasDetalle.excesoCompras, 0);
  assert.deepEqual(ordenes, original);
});

test('no condona centavos reales ni aplica redondeo sin un pago y cheque acreditados', async () => {
  const base = ordenLiquidada(47.4375, 47.43);
  const pago = base.abonos[0], cuenta = base.cuentaPorPagar, cheque = base.cheques[0];
  for (const caso of [
    ordenLiquidada(47.44, 47.43),
    ordenLiquidada(47.4399, 47.43),
    { ...base, estadoPago: 'parcial' },
    { ...base, cuentaPorPagar: { ...cuenta, estado: 'pendiente' } },
    { ...base, cuentaPorPagar: { ...cuenta, saldo: 0.01 } },
    { ...base, cuentaPorPagar: { ...cuenta, montoPagado: 47.43 } },
    { ...base, abonos: [{ ...pago, referencia: 'Transferencia 731' }] },
    { ...base, cheques: [] },
    { ...base, cheques: [{ ...cheque, procesado: false }] },
    { ...base, cheques: [{ ...cheque, estado: 'CANCELADO' }] },
    { ...base, cheques: [{ ...cheque, numeroCheque: '7310' }] },
    { ...base, cheques: [{ ...cheque, metodoPagoId: 'otra' }] },
    { ...base, cheques: [{ ...cheque, monto: 47.44 }] },
    { ...base, abonos: [pago, { ...pago, fecha: new Date('2026-10-01') }] },
  ]) {
    const reporte = await corteCompras([caso]);
    assert.deepEqual(reporte.cuentasPorPagar.JUL, { total: 47.44, pagado: 47.43, pendiente: 0.01 });
  }
  const mixto = await corteCompras([base, ordenLiquidada(47.44, 47.43)]);
  assert.deepEqual(mixto.cuentasPorPagar.JUL, { total: 94.88, pagado: 94.86, pendiente: 0.01, redondeo: 0.01 });
  const anulada = await corteCompras([{ ...base, estado: 'anulada', cuentaPorPagar: { ...cuenta, saldo: 0.01 } }]);
  assert.deepEqual(anulada.cuentasPorPagar.JUL, { total: 0.01, pagado: 0, pendiente: 0.01 });
});

test('payroll cash flow follows payment date and only advances count as cash expenses',async()=>{
  const empty={findMany:async()=>[]};
  const db:any={balanceClasificacion:empty,proforma:empty,proyecto:{...empty,groupBy:async()=>[]},proyectoFase:empty,ingreso:empty,abonoProforma:empty,gasto:empty,ordenCompra:empty,abonoCompra:empty,
    nominaRegistro:{findMany:async(args:any)=>args.select ? [{abonos:JSON.stringify([{fecha:'2026-09-15',monto:20},{fecha:'2026-10-15',monto:90}])}] : []},
    egreso:{findMany:async(args:any)=>{assert.equal(args.where.tipo,'ANTICIPO');return [{fecha:new Date('2026-09-02T00:00:00Z'),monto:5}];}},
  };
  const report=await getBalancesReportData(db,september);
  assert.equal(report.egresos.porTipo['Nómina y Anticipos'],25);
  assert.equal(report.egresos.porMes.SEP,25);
  assert.equal((report.egresos.porMes as Record<string,number>).OCT,0);
});
