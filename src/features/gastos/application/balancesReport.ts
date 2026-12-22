import type { Prisma } from '@prisma/client';
import { numeroEnAbono } from '../../../shared/utils/cheque.js';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';
import { type BalancePeriod, paymentInPeriod, paymentMonth, saleBalance, summarizeSurveys, roundMoney, roleCutoff } from './balanceRules.js';
import { clasificadorPeriodo, movimientosDeCaja } from './balanceClassification.js';
import { balanceChecks } from './balanceChecks.js';
import { calcularRol } from '../../nomina/application/payrollCalculation.js';
import { leerRoles } from '../../nomina/application/payrollRead.js';
import { cashByRole, otherPaymentMonths, payrollCash } from './payrollCash.js';

const MONTHS = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'];

const relacionesCompra = {
  abonos: true, cuentaPorPagar: true,
  cheques: { select: { procesado: true, estado: true, monto: true, numeroCheque: true, metodoPagoId: true } },
} as const;

type Compra = Prisma.OrdenCompraGetPayload<{ include: typeof relacionesCompra }>;

// Compras cerraba saldos de hasta 0,009 antes de redondear el total a centavos.
// Exigir el pago al corte y el cheque de la misma cuenta. Una ficha repetida
// en otro banco no acredita dinero adicional ni invalida el abono original.
function esRedondeoDeCheque(oc: Compra, hasta: string) {
  const cxp = oc.cuentaPorPagar;
  if (oc.estadoPago !== 'pagado' || cxp?.estado !== 'pagado' || cxp.saldo !== 0 ||
      cxp.montoTotal !== oc.total || cxp.montoPagado !== cxp.montoTotal || oc.abonos.length !== 1) return false;

  const pago = oc.abonos[0];
  const fecha = getEcuadorDateString(pago.fecha);
  const diferencia = oc.total - pago.monto;
  if (!fecha || fecha > hasta || pago.monto <= 0 || roundMoney(pago.monto) !== pago.monto ||
      diferencia <= 0 || diferencia > 0.009) return false;

  const numero = numeroEnAbono(pago.referencia);
  return !!numero && oc.cheques.some(c => c.procesado && c.estado === 'PROCESADO' &&
    c.numeroCheque === numero && c.metodoPagoId === pago.metodoPagoId && c.monto === pago.monto);
}

// Las señales de control interno no son hechos contables ni forman parte de la respuesta HTTP.
export function balancesForDisplay(report: Awaited<ReturnType<typeof getBalancesReportData>>) {
  const { revision, nomina, ...balance } = report;
  const {
    avisos, rolesPorRevisar, sinAdjunto, montoSinAdjunto, revisarCaja, conflictosCategoria,
    ...nominaPublica
  } = nomina;
  return { ...balance, nomina: nominaPublica };
}

// Read-only report: no scheduler, reconciliation, or mutations.
export async function getBalancesReportData(db: Prisma.TransactionClient, period: BalancePeriod) {
      // --- 1. INGRESOS Y VENTAS POR MEDIO DE CONSECUCIÓN (LUXES, REDES, VENDEDORES) ---
      const proformas = await db.proforma.findMany({
        where: { fecha: period.calendar },
        include: { abonos: true, items: true }
      });

      const sourceData: Record<string, { ventas: number; ingresos: number }> = {
        LUXES: { ventas: 0, ingresos: 0 },
        REDES: { ventas: 0, ingresos: 0 },
        VENDEDORES: { ventas: 0, ingresos: 0 }
      };

      const balances = proformas.map(prof => ({ prof, ...saleBalance(prof, period) })).filter(b => b.included);
      for (const { prof, total } of balances) {
        const source = (prof.medio || 'LUXES').toUpperCase();
        sourceData[source] ||= { ventas: 0, ingresos: 0 };
        sourceData[source].ventas += total;
        sourceData[source].ingresos += prof.abonos.filter(a => paymentInPeriod(a.fecha, period)).reduce((s,a)=>s+Number(a.monto),0);
      }

      // --- 2. TRABAJOS REALIZADOS, CALIFICACIONES Y ENTREGAS ---
      const clientProjectCounts = await db.proyecto.groupBy({
        by: ['clienteNombre'],
        _count: { id: true },
        where: { fechaCreacion: period.timestamps }
      });

      const totalClientesConTrabajos = clientProjectCounts.length;

      const phasesWithSurvey = await db.proyectoFase.findMany({
        where: {
          fase: { in: ['INSTALACION', 'COMPLETADO'] },
          datos: { contains: 'encuestaSatisfaccion' }
        },
        include: {
          proyecto: {
            select: { id: true, fechaCreacion: true }
          }
        }
      });

      const surveyCounts = summarizeSurveys(phasesWithSurvey, period);

      const activeProjects = await db.proyecto.findMany({
        where: {
          NOT: { estado: { in: ['COMPLETADO', 'CANCELADO'] } },
          fechaCreacion: period.timestamps
        }
      });

      const completedProjects = await db.proyecto.findMany({
        where: {
          estado: 'COMPLETADO',
          fechaCompletado: period.timestamps
        }
      });

      let entregasFueraDeTiempo = 0;
      for (const p of completedProjects) {
        if (p.fechaEntregaEstimada && p.fechaCompletado) {
          const entrega = new Date(p.fechaEntregaEstimada);
          const completado = new Date(p.fechaCompletado);
          if (completado > entrega) entregasFueraDeTiempo++;
        }
      }

      // --- 3. VENTAS POR MES Y SEMANA ---
      const ventasPorMes: Record<string, number> = {};
      const ventasPorSemana: Record<string, number> = {
        'Semana 1': 0,
        'Semana 2': 0,
        'Semana 3': 0,
        'Semana 4': 0,
        'Semana 5': 0
      };

      for (const { prof, total: profTotal } of balances) {
        const f = new Date(prof.fecha);
        const monthLabel = MONTHS[f.getUTCMonth()]!;
        ventasPorMes[monthLabel] = (ventasPorMes[monthLabel] || 0) + profTotal;

        const day = f.getUTCDate();
        if (day <= 7) ventasPorSemana['Semana 1'] += profTotal;
        else if (day <= 14) ventasPorSemana['Semana 2'] += profTotal;
        else if (day <= 21) ventasPorSemana['Semana 3'] += profTotal;
        else if (day <= 28) ventasPorSemana['Semana 4'] += profTotal;
        else ventasPorSemana['Semana 5'] += profTotal;
      }

      // --- 4. INGRESOS POR METODO DE PAGO ---
      const allIngresos = await db.ingreso.findMany({
        where: { fecha: period.calendar },
        include: { metodoPago: true }
      });

      const abonosProforma = (await db.abonoProforma.findMany({
        where: { fecha: period.payments },
        include: { metodoPago: true, proforma: { select: { fecha: true } } }
      })).filter(a => paymentInPeriod(a.fecha, period));

      const { general: allGastosGeneral, manual, payrollPayments, conflictos, avisos } = await payrollCash(db, period);
      const clasificar = await clasificadorPeriodo(db, period, allGastosGeneral);
      const cajaEspecial = movimientosDeCaja();
      const ingresosPorMetodo: Record<string, number> = {};

      for (const ing of allIngresos) {
        const grupo = clasificar.ingreso(ing);
        if (grupo !== 'Otros ingresos') cajaEspecial.agregar('entradas', grupo, ing.monto);
        const mName = ing.metodoPago?.nombre || 'Otros';
        ingresosPorMetodo[mName] = (ingresosPorMetodo[mName] || 0) + Number(ing.monto);
      }
      for (const ab of abonosProforma) {
        const mName = ab.metodoPago?.nombre || 'Otros';
        ingresosPorMetodo[mName] = (ingresosPorMetodo[mName] || 0) + Number(ab.monto);
      }

      // --- 5. CUENTAS POR COBRAR POR MES ---
      const ctasPorCobrarPorMes: Record<string, number> = {};
      const ctasPorCobrarDetalle: any[] = [];
      for (const { prof, total, paid, pendiente } of balances) {
        if (pendiente <= 0) continue;
        const date = new Date(prof.fecha).toISOString().slice(0,10);
        const month = MONTHS[new Date(prof.fecha).getUTCMonth()]!;
        ctasPorCobrarPorMes[month] = (ctasPorCobrarPorMes[month] || 0) + pendiente;
        ctasPorCobrarDetalle.push({ id:prof.id, clienteNombre:prof.clienteNombre, total, cobrado:paid, pendiente, fecha:date });
      }

      // --- 6. GASTOS (DEVENGADOS) Y EGRESOS (PAGOS REALES) POR CATEGORÍA, MES Y SEMANA ---
      const ocs = (await db.ordenCompra.findMany({
        where: { fecha: period.payments },
        include: relacionesCompra
      })).filter(oc => paymentInPeriod(oc.fecha, period));

      const nominas = await leerRoles(db, { fechaFin: period.calendar });

      const gastosPorTipo: Record<string, number> = {
        'Nómina': 0,          // Neto del rol por fecha de cierre de la quincena
        'Compras (OC)': 0,
        'Vehículos': 0,
        'Redes y Programas': 0,
        'Servicios Básicos': 0,
        'Oficina': 0,
        'Logística': 0,
        'Varios': 0
      };

      const gastosPorMes: Record<string, number> = {};
      const gastosPorSemana: Record<string, number> = {
        'Semana 1': 0,
        'Semana 2': 0,
        'Semana 3': 0,
        'Semana 4': 0,
        'Semana 5': 0
      };

      const abonosDeRoles: { fecha: string; monto: number }[] = [];
      const nominaPorRol: Record<string, number> = {};
      let totalIess = 0;

      let abonadoRol = 0, pendiente = 0, excedente = 0;
      let abonadoAntes = 0, abonadoEnPeriodo = 0, abonadoDespues = 0, sinFecha = 0;
      let pendienteCorte = 0, excedenteCorte = 0, rolesPorRevisar = 0, pendienteMarcadoPagado = 0;
      for (const n of nominas) {
        const cp = calcularRol(n);
        abonosDeRoles.push(...cp.abonos);
        const costoLaboral = cp.netoRecibir;
        gastosPorTipo['Nómina'] = roundMoney(gastosPorTipo['Nómina'] + costoLaboral);
        totalIess = roundMoney(totalIess + cp.iess);
        abonadoRol = roundMoney(abonadoRol + cp.totalAbonado);
        pendiente = roundMoney(pendiente + cp.pendiente);
        excedente = roundMoney(excedente + cp.excedente);
        const corte = roleCutoff(costoLaboral, cp.abonos, period);
        abonadoAntes = roundMoney(abonadoAntes + corte.antes);
        abonadoEnPeriodo = roundMoney(abonadoEnPeriodo + corte.dentro);
        abonadoDespues = roundMoney(abonadoDespues + corte.despues);
        sinFecha = roundMoney(sinFecha + corte.sinFecha);
        pendienteCorte = roundMoney(pendienteCorte + corte.pendiente);
        excedenteCorte = roundMoney(excedenteCorte + corte.excedente);
        if (cp.estadoPago === 'REVISAR') rolesPorRevisar++;
        if (n.estado === 'PAGADO') pendienteMarcadoPagado = roundMoney(pendienteMarcadoPagado + cp.pendiente);
        if (costoLaboral !== 0) {
          const role = cp.nombreEmpleado;
          nominaPorRol[role] = roundMoney((nominaPorRol[role] || 0) + costoLaboral);
        }

        const f = new Date(n.fechaFin);
        // Use UTC month to avoid timezone shift with @db.Date fields stored as midnight UTC
        const MONTHS_UTC = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'];
        const monthLabel = MONTHS_UTC[f.getUTCMonth()];
        gastosPorMes[monthLabel] = (gastosPorMes[monthLabel] || 0) + costoLaboral;

        const day = f.getUTCDate();
        if (day <= 7) gastosPorSemana['Semana 1'] += costoLaboral;
        else if (day <= 14) gastosPorSemana['Semana 2'] += costoLaboral;
        else if (day <= 21) gastosPorSemana['Semana 3'] += costoLaboral;
        else if (day <= 28) gastosPorSemana['Semana 4'] += costoLaboral;
        else gastosPorSemana['Semana 5'] += costoLaboral;
      }


      for (const oc of ocs) {
        if (['anulada','cancelada','rechazada'].includes(oc.estado)) continue;
        const importe = roundMoney(Number(oc.total));
        gastosPorTipo['Compras (OC)'] = roundMoney(gastosPorTipo['Compras (OC)'] + importe);
        const f = new Date(getEcuadorDateString(oc.fecha));
        const monthLabel = MONTHS[f.getUTCMonth()];
        gastosPorMes[monthLabel] = (gastosPorMes[monthLabel] || 0) + importe;

        const day = f.getUTCDate();
        if (day <= 7) gastosPorSemana['Semana 1'] += importe;
        else if (day <= 14) gastosPorSemana['Semana 2'] += importe;
        else if (day <= 21) gastosPorSemana['Semana 3'] += importe;
        else if (day <= 28) gastosPorSemana['Semana 4'] += importe;
        else gastosPorSemana['Semana 5'] += importe;
      }

      const otrosPorTipo: Record<string, number> = {};
      const gastosDirectos = [...allGastosGeneral.filter(g => !clasificar.incluidoEnCompras(g)), ...manual];
      const manuales = new Set(manual);
      for (const g of gastosDirectos) {
        const { grupo: targetCat, devenga } = manuales.has(g)
          ? { grupo: 'Otros gastos de personal', devenga: true } : clasificar.gasto(g);
        otrosPorTipo[targetCat] = roundMoney((otrosPorTipo[targetCat] || 0) + Number(g.monto));
        if (!devenga) {
          cajaEspecial.agregar('salidas', targetCat, g.monto);
          continue;
        }
        gastosPorTipo[targetCat] = otrosPorTipo[targetCat];

        const f = new Date(g.fecha);
        const MONTHS_UTC = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'];
        const monthLabel = MONTHS_UTC[f.getUTCMonth()];
        gastosPorMes[monthLabel] = (gastosPorMes[monthLabel] || 0) + Number(g.monto);

        const day = f.getUTCDate();
        if (day <= 7) gastosPorSemana['Semana 1'] += Number(g.monto);
        else if (day <= 14) gastosPorSemana['Semana 2'] += Number(g.monto);
        else if (day <= 21) gastosPorSemana['Semana 3'] += Number(g.monto);
        else if (day <= 28) gastosPorSemana['Semana 4'] += Number(g.monto);
        else gastosPorSemana['Semana 5'] += Number(g.monto);
      }

      const abonosCompra = (await db.abonoCompra.findMany({
        where: { fecha: period.payments },
        include: { ordenCompra: { select: { fecha: true } } }
      })).filter(a => paymentInPeriod(a.fecha, period));

      const egresosAnticipos = await db.egreso.findMany({
        where: { tipo: 'ANTICIPO', fecha: period.calendar }
      });

      const pagosPeriodo = roundMoney(payrollPayments.reduce((s, p) => s + p.monto, 0));
      const anticipos = roundMoney(egresosAnticipos.reduce((s, e) => s + Number(e.monto), 0));
      const comprasPagadas = roundMoney(abonosCompra.reduce((s, a) => s + Number(a.monto), 0));
      // Conservar la clave agrupada de la API anterior. La UI usa solo el desglose.
      const egresosPorTipo = {
        'Nómina y Anticipos': roundMoney(anticipos + pagosPeriodo),
        'Compras (OC)': comprasPagadas, ...otrosPorTipo,
      };
      const desglose = {
        'Pagos de nómina': pagosPeriodo, 'Anticipos separados': anticipos,
        'Compras (OC)': comprasPagadas, ...otrosPorTipo,
      };
      const caja = cashByRole(payrollPayments, period);

      // --- 7. COMPARATIVOS MENSUALES (HISTÓRICO) ---
      const ingresosPorMes: Record<string, number> = {};
      const egresosPorMes: Record<string, number> = {};

      const MES_UTC = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'];

      for (const ing of allIngresos) {
        const month = MES_UTC[new Date(ing.fecha).getUTCMonth()];
        ingresosPorMes[month] = (ingresosPorMes[month] || 0) + Number(ing.monto);
      }
      for (const ab of abonosProforma) {
        const month = MES_UTC[paymentMonth(ab.fecha)];
        ingresosPorMes[month] = (ingresosPorMes[month] || 0) + Number(ab.monto);
      }

      for (const ab of abonosCompra) {
        const month = MES_UTC[paymentMonth(ab.fecha)];
        egresosPorMes[month] = (egresosPorMes[month] || 0) + Number(ab.monto);
      }
      for (const e of egresosAnticipos) {
        const month = MES_UTC[new Date(e.fecha).getUTCMonth()];
        egresosPorMes[month] = (egresosPorMes[month] || 0) + Number(e.monto);
      }
      for (const g of gastosDirectos) {
        const month = MES_UTC[new Date(g.fecha).getUTCMonth()];
        egresosPorMes[month] = (egresosPorMes[month] || 0) + Number(g.monto);
      }
      for (const ab of payrollPayments) {
        const month = MONTHS[paymentMonth(ab.fecha)]!;
        egresosPorMes[month] = (egresosPorMes[month] || 0) + ab.monto;
      }

      // --- 8. CUENTAS POR PAGAR (COMPRAS) POR MES ---
      const ctasPorPagarPorMes: Record<string, { total: number; pagado: number; pendiente: number; redondeo?: number }> = {};
      let abonosAnuladas = 0, saldosConservados = 0, excesoCompras = 0;
      for (const oc of ocs) {
        const month = MES_UTC[paymentMonth(oc.fecha)];
        if (!ctasPorPagarPorMes[month]) {
          ctasPorPagarPorMes[month] = { total: 0, pagado: 0, pendiente: 0 };
        }

        const pagadoVal = roundMoney(oc.abonos.filter(ab => getEcuadorDateString(ab.fecha) <= period.hasta)
          .reduce((sum, ab) => sum + Number(ab.monto), 0));
        const canceled = ['anulada','cancelada','rechazada'].includes(oc.estado);
        const total = roundMoney(Number(oc.total));
        const pending = canceled ? roundMoney(oc.cuentaPorPagar?.saldo || 0) : Math.max(0, roundMoney(total - pagadoVal));
        if (canceled) {
          abonosAnuladas = roundMoney(abonosAnuladas + pagadoVal);
          saldosConservados = roundMoney(saldosConservados + pending);
          if (!pending) continue;
        } else {
          excesoCompras = roundMoney(excesoCompras + Math.max(0, pagadoVal - total));
        }
        const item = ctasPorPagarPorMes[month];
        item.total = roundMoney(item.total + (canceled ? pending : total));
        item.pagado = roundMoney(item.pagado + (canceled ? 0 : pagadoVal));
        if (!canceled && pending === 0.01 && esRedondeoDeCheque(oc, period.hasta)) {
          item.redondeo = roundMoney((item.redondeo ?? 0) + pending);
        } else {
          item.pendiente = roundMoney(item.pendiente + pending);
        }
      }

      const monthsList = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
      const defaultMonthlyObject = (val = 0) => monthsList.reduce<Record<string, number>>((acc, m) => ({ ...acc, [m]: val }), {});


      // No exponer ruido binario de coma flotante en totales ni en las series.
      const series: Record<string, number>[] = [ventasPorMes, ventasPorSemana, gastosPorMes, gastosPorSemana, ingresosPorMes,
        egresosPorMes, ingresosPorMetodo, ctasPorCobrarPorMes, ...Object.values(sourceData)];
      for (const serie of series) {
        for (const key of Object.keys(serie)) serie[key] = roundMoney(serie[key]);
      }

      return {
          periodo: { desde: period.desde, hasta: period.hasta },
          revision: balanceChecks(ocs, allGastosGeneral, allIngresos),
          comprasDetalle: {
            abonosAnuladas, saldosConservados, excesoCompras, comprasPagadas,
            deOtrasOrdenes: roundMoney(abonosCompra.reduce((s, a) =>
              s + (paymentInPeriod(a.ordenCompra.fecha, period) ? 0 : Number(a.monto)), 0)),
          },
          movimientosCaja: cajaEspecial.detalle,
          ingresosDetalle: {
            cobrosVentas: roundMoney(abonosProforma.reduce((s,a)=>s+Number(a.monto),0)),
            otrosIngresos: roundMoney(allIngresos.filter(i => clasificar.ingreso(i) === 'Otros ingresos')
              .reduce((s,a)=>s+Number(a.monto),0)),
            ...cajaEspecial.detalle.entradas,
          },
          carteraPeriodo: {
            ventas: roundMoney(balances.reduce((s,b)=>s+b.total,0)),
            cobrado: roundMoney(balances.reduce((s,b)=>s+Math.min(b.paid,b.total),0)),
            pendiente: roundMoney(balances.reduce((s,b)=>s+b.pendiente,0)),
          },
          sourceAttr: sourceData,
          surveyStats: {
            totalClientes: totalClientesConTrabajos,
            ...surveyCounts,
            pendientesEntrega: activeProjects.length,
            tarde: entregasFueraDeTiempo
          },
          ventas: {
            porSemana: ventasPorSemana,
            porMes: { ...defaultMonthlyObject(0), ...ventasPorMes }
          },
          ingresosMetodo: ingresosPorMetodo,
          cuentasPorCobrar: { ...defaultMonthlyObject(0), ...ctasPorCobrarPorMes },
          cuentasPorCobrarDetalle: ctasPorCobrarDetalle,
          gastosDevengados: {
            porTipo: gastosPorTipo,
            porSemana: gastosPorSemana,
            porMes: { ...defaultMonthlyObject(0), ...gastosPorMes }
          },
          egresos: {
            porTipo: egresosPorTipo, desglose,
            porMes: { ...defaultMonthlyObject(0), ...egresosPorMes }
          },
          comparativos: {
            ingresosEgresos: {
              ingresos: { ...defaultMonthlyObject(0), ...ingresosPorMes },
              egresos: { ...defaultMonthlyObject(0), ...egresosPorMes }
            },
            ventasGastos: {
              ventas: { ...defaultMonthlyObject(0), ...ventasPorMes },
              gastos: { ...defaultMonthlyObject(0), ...gastosPorMes }
            }
          },
          nomina: {
            porRol: nominaPorRol,
            iessTotal: totalIess, abonadoRol, abonadoFueraPeriodo: roundMoney(abonadoAntes + abonadoDespues),
            pendiente, excedente, pagosPeriodo, anticipos, pendienteMarcadoPagado, rolesPorRevisar,
            abonadoAntes, abonadoEnPeriodo, abonadoDespues, sinFecha, pendienteCorte, excedenteCorte,
            ...caja, conflictosCategoria: conflictos.length, avisos,
            otrosMeses: period.desde.slice(0, 7) === period.hasta.slice(0, 7)
              ? otherPaymentMonths(abonosDeRoles, period.desde.slice(0, 7)) : [],
          },
          cuentasPorPagar: monthsList.reduce((acc: any, m) => {
            acc[m] = ctasPorPagarPorMes[m] || { total: 0, pagado: 0, pendiente: 0 };
            return acc;
          }, {})
      };
}
