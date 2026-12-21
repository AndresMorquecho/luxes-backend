import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Prisma } from '@prisma/client';
import { dashboardCash, previousPeriod } from '../../features/gastos/application/dashboardCash.js';
import { otherPaymentMonths } from '../../features/gastos/application/payrollCash.js';
import { balancePeriod } from '../../features/gastos/application/balanceRules.js';

test('origen del rol y mes de salida no se intercambian en el cambio de año', () => {
  const pagos = otherPaymentMonths([
    { fecha:'2026-12-31', monto:40 }, { fecha:'2027-01-01T04:59:59Z', monto:1 },
    { fecha:'2027-01-01', monto:2.01 }, { fecha:'2027-01-03', monto:3.02 },
    { fecha:'2026-11-30', monto:15 }, { fecha:'', monto:10 },
  ], '2026-12');
  assert.deepEqual(pagos,[{mes:'2026-11',monto:15},{mes:'2027-01',monto:5.03}]);
  const prev = previousPeriod(balancePeriod('2027-01-01','2027-01-07'));
  assert.equal(prev.desde,'2026-12-25');
  assert.equal(prev.hasta,'2026-12-31');
});

test('caja diaria y distribución incluyen el primer día, separan anticipos y excluyen deuda de compras', async () => {
  const fecha = new Date('2026-09-01');
  const db = {
    balanceClasificacion:{findMany:async()=>[]},
    nominaRegistro:{ findMany:async (args: { select?: unknown }) => args.select ? [
      {fechaFin:new Date('2026-08-31'),abonos:[{fecha,id:'a',monto:100}]},
      {fechaFin:new Date('2026-09-15'),abonos:[{fecha,id:'b',monto:50}]},
    ] : [] },
    gasto:{ findMany:async()=>[
      {fecha,id:'a',categoria:'nomina',monto:100},{fecha,id:'b',categoria:'nomina',monto:50},
      {fecha,id:'c',categoria:'oficina',monto:7},{fecha:new Date('2026-10-01'),id:'d',categoria:'oficina',monto:60},
    ] },
    ingreso:{findMany:async()=>[{fecha,monto:25}]},
    abonoProforma:{findMany:async()=>[{fecha:new Date('2026-10-01T04:59:59Z'),monto:80}]},
    abonoCompra:{findMany:async()=>[{fecha,monto:15},{fecha:new Date('2026-10-01'),monto:42}]},
    cuentaPorPagar:{findMany:async()=>[{saldo:999}]},
    egreso:{findMany:async()=>[{fecha,id:'e',monto:10}]},
  } as unknown as Prisma.TransactionClient;
  const r = await dashboardCash(db,balancePeriod('2026-09-01','2026-09-30'));
  assert.equal(r.totalIngresos,105);
  assert.equal(r.totalEgresos,182);
  assert.ok(!('revisarCaja' in r.nomina));
  assert.ok(!('rolesPorRevisar' in r.nomina));
  assert.equal(r.nomina.pagosPeriodo,150);
  assert.equal(r.nomina.anticipos,10);
  assert.deepEqual(r.nomina.cruces,[{pago:'2026-09',rol:'2026-08',monto:100},{pago:'2026-09',rol:'2026-09',monto:50}]);
  assert.equal(r.dailyData.length,30);
  assert.equal(r.dailyData[0].egresos,182);
  assert.equal(r.dailyData[29].ingresos,80);
  assert.equal(r.egresosDistribucion.reduce((s,g)=>s+g.valor,0),182);
});
