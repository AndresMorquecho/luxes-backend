import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';
import type { AddressInfo } from 'node:net';

const target = new URL(process.env.DATABASE_URL || 'postgresql://invalid/invalid');
if (target.hostname !== '127.0.0.1' || target.pathname !== '/luxes_payroll_qa') {
  throw new Error('Use only an isolated local copy named luxes_payroll_qa');
}
const { prisma } = await import('../../config/prismaClient.js');
const { env } = await import('../../config/env.js');
const { createNominaModule } = await import('../../features/nomina/infrastructure/composition/nominaContainer.js');
const { calcularRol, money, payrollInclude } = await import('../../features/nomina/application/payrollCalculation.js');
const { getBalancesReportData } = await import('../../features/gastos/application/balancesReport.js');
const { dashboardCash } = await import('../../features/gastos/application/dashboardCash.js');
const { balancePeriod } = await import('../../features/gastos/application/balanceRules.js');

test('roles, saldos, pagos y Excel por mes en copia local', async t => {
  const [db] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  assert.equal(db.db, 'luxes_payroll_qa');
  const admin = await prisma.user.findFirstOrThrow({
    where: { rol: { in: ['admin', 'Administrador'] }, estado: 'activo', archivedAt: null },
    select: { id: true, rol: true, email: true },
  });
  const token = jwt.sign({ sub: admin.id, rol: admin.rol, email: admin.email }, env.jwtSecret, { expiresIn: '5m' });
  const app = express();
  app.use('/api/nomina', (await createNominaModule()).nominaRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(async () => { server.close(); await prisma.$disconnect(); });
  async function request(url: string) {
    const response = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/nomina/' + url,
      { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200, url);
    return response;
  }
  const original = await prisma.nominaRegistro.findMany({ orderBy: { id: 'asc' } });
  assert.ok(original.length > 0);
  const years = new Set(original.map(n => n.fechaFin.getUTCFullYear()));
  for (const year of years) for (let month = 1; month <= 12; month++) {
    const prefix = year + '-' + String(month).padStart(2, '0') + '-';
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    await t.test(prefix.slice(0, 7), async () => {
      const workbook = new ExcelJS.Workbook();
      const file = await request('exportar?year=' + year + '&month=' + month);
      await workbook.xlsx.load(await file.arrayBuffer());
      const totals = [0, 0, 0, 0];
      for (const [idx, [start, end]] of [['01','15'], ['16', String(last)]].entries()) {
        const response = await request('nominas?fechaInicio=' + prefix + start + '&fechaFin=' + prefix + end);
        const { data } = await response.json() as { data: { calculo: ReturnType<typeof calcularRol> }[] };
        const cp = data.map(row => row.calculo);
        const sheet = workbook.worksheets[idx];
        const exported = [0, 0, 0];
        for (let i = 5; i < sheet.rowCount; i++) {
          const row = sheet.getRow(i);
          for (let k = 0; k < 3; k++) exported[k] += Number(row.getCell(15 + k).value);
          assert.equal(money(Number(row.getCell(6).value) + Number(row.getCell(11).value) -
            Number(row.getCell(14).value)), row.getCell(15).value);
        }
        const values = ['netoRecibir', 'totalAbonado', 'pendiente', 'excedente'] as const;
        values.forEach((key, i) => {
          const value = money(cp.reduce((s, v) => s + v[key], 0));
          if (i < 3) assert.equal(money(exported[i]), value, key);
          totals[i] += value;
        });
      }
      const balance = await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return getBalancesReportData(tx, balancePeriod(prefix + '01', prefix + last));
      });
      const dashboard = await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return dashboardCash(tx, balancePeriod(prefix + '01', prefix + last));
      });
      const n = balance.nomina;
      assert.equal(dashboard.nomina.pagosPeriodo, n.pagosPeriodo);
      assert.equal(dashboard.nomina.anticipos, n.anticipos);
      assert.equal(dashboard.nomina.abonadoEnPeriodo, n.abonadoEnPeriodo);
      assert.deepEqual(dashboard.nomina.porMesRol, n.porMesRol);
      assert.deepEqual(dashboard.nomina.otrosMeses, n.otrosMeses);
      assert.deepEqual(totals.map(money), [balance.gastosDevengados.porTipo['Nómina'], n.abonadoRol, n.pendiente, n.excedente]);
      assert.equal(money(n.abonadoRol + n.pendiente - n.excedente), money(totals[0]));
      assert.equal(money(n.abonadoAntes + n.abonadoEnPeriodo + n.pendienteCorte - n.excedenteCorte), money(totals[0]));
      assert.equal(money(n.abonadoEnPeriodo + n.abonadoFueraPeriodo + n.sinFecha), n.abonadoRol);
      assert.equal(money(n.porMesRol.reduce((s,g) => s + g.monto, 0)), n.pagosPeriodo);
      const total = (o: Record<string,number>) => money(Object.values(o).reduce((s,v) => s + v, 0));
      assert.equal(total(balance.egresos.desglose), total(balance.egresos.porMes));
      assert.equal(dashboard.totalIngresos, total(balance.ingresosDetalle));
      assert.equal(dashboard.totalEgresos, total(balance.egresos.desglose));
      assert.equal(money(dashboard.dailyData.reduce((s, d) => s + d.egresos, 0)), dashboard.totalEgresos);
      assert.equal(total(balance.egresos.porTipo), total(balance.egresos.porMes));
      assert.equal(total(balance.gastosDevengados.porTipo), total(balance.gastosDevengados.porMes));
      assert.equal(total(balance.gastosDevengados.porSemana), total(balance.gastosDevengados.porMes));
      assert.equal(total(balance.ingresosMetodo), total(balance.ingresosDetalle));
      assert.equal(total(balance.ventas.porMes), balance.carteraPeriodo.ventas);
    });
  }
  await t.test('las consultas conservan los roles originales, incluidos los abonos', async () => {
    const rows = await prisma.nominaRegistro.findMany({ orderBy: { id: 'asc' } });
    assert.deepEqual(rows.filter(n => original.some(o => o.id === n.id)), original);
    assert.equal(rows.length, await prisma.nominaBase.count());
  });
  await t.test('un cambio salarial solo afecta a los roles nuevos', async () => {
    const rollback = new Error('rollback');
    await assert.rejects(prisma.$transaction(async tx => {
      const sample = await tx.nominaRegistro.findFirstOrThrow({
        where: { diasLaborados: { gt: 0 }, empleado: { archivedAt: null } }, include: payrollInclude,
      });
      const emp = { id: sample.empleadoId };
      await tx.empleado.update({ where: emp, data: { sueldoDiario: 77, tieneContrato: false, iessValor: 99 } });
      const nuevo = await tx.nominaRegistro.create({ data: {
        empleadoId: emp.id, fechaInicio: new Date('2098-01-01'), fechaFin: new Date('2098-01-15'),
        diasLaborables: 12, diasLaborados: 10,
      } });
      await tx.empleado.update({ where: emp, data: { sueldoDiario: 10, tieneContrato: true } });
      const anterior = await tx.nominaRegistro.findUniqueOrThrow({ where: { id: sample.id }, include: payrollInclude });
      assert.deepEqual(calcularRol(anterior), calcularRol(sample));
      const base = await tx.nominaBase.findUniqueOrThrow({ where: { nominaId: nuevo.id } });
      assert.equal(Number(base.sueldoDiario), 77);
      assert.equal(base.tieneContrato, false);
      assert.equal(base.migrada, false);
      throw rollback;
    }), err => err === rollback);
  });
});
