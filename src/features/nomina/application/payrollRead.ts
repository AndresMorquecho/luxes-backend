import type { Prisma } from '@prisma/client';
import {
  calcDiasLaborados, normalizeFeriados, iterDatesInPeriod, isDiaLaboralSemana,
} from '../../../shared/utils/nominaPeriodoHelpers.js';
import { fields, money, payrollInclude, type PayrollRow } from './payrollCalculation.js';

const ymd = (date: Date) => date.toISOString().slice(0, 10);
const ecuador = (date: Date) => ymd(new Date(date.getTime() - 5 * 3600000));

export function esQuincena(inicio: Date, fin: Date) {
  const primerDia = inicio.getUTCDate();
  const ultimoDia = new Date(Date.UTC(inicio.getUTCFullYear(), inicio.getUTCMonth() + 1, 0)).getUTCDate();
  return ymd(inicio).slice(0, 7) === ymd(fin).slice(0, 7) &&
    ((primerDia === 1 && fin.getUTCDate() === 15) || (primerDia === 16 && fin.getUTCDate() === ultimoDia));
}

/** Solo abrir la quincena actual. Navegar a otro mes nunca genera roles anticipados o retroactivos. */
export async function abrirQuincenaActual(db: Prisma.TransactionClient, inicio: Date, fin: Date) {
  const hoy = ecuador(new Date());
  if (!esQuincena(inicio, fin) || hoy < ymd(inicio) || hoy > ymd(fin)) return;
  const faltan = await db.empleado.findMany({
    where: { archivedAt: null, nominas: { none: { fechaInicio: inicio, fechaFin: fin } } },
    select: { id: true },
  });
  if (faltan.length) await db.nominaRegistro.createMany({
    data: faltan.map(e => ({
      empleadoId: e.id, fechaInicio: inicio, fechaFin: fin, diasLaborables: 15, diasLaborados: 0,
    })),
    skipDuplicates: true,
  });
}

/** Todas las pantallas leen los mismos insumos. No se actualizan roles al consultar.
 * Los períodos previos a la captura conservan sus días e importes registrados.
 * En roles abiertos las marcaciones y aprobaciones pueden llegar después del último acceso.
 */
export async function leerRoles(db: Prisma.TransactionClient, where: Prisma.NominaRegistroWhereInput) {
  const rows = await db.nominaRegistro.findMany({ where, include: payrollInclude });
  const periodos = new Map<string, PayrollRow[]>();
  for (const row of rows) {
    if (!row.baseSalarial) throw new Error('Rol sin base salarial capturada');
    // Las bajas anteriores a la migración ya conservan sus días registrados.
    // Una baja posterior mantiene lo acumulado por el rol abierto hasta esa fecha.
    const bajaAnterior = row.empleado.archivedAt && row.empleado.archivedAt <= row.baseSalarial.capturadaEn;
    if (row.estado === 'PAGADO' || bajaAnterior ||
        ymd(row.fechaFin) < ecuador(row.baseSalarial.capturadaEn) ||
        !esQuincena(row.fechaInicio, row.fechaFin)) continue;
    const key = ymd(row.fechaInicio);
    if (!periodos.has(key)) periodos.set(key, []);
    periodos.get(key)!.push(row);
  }
  for (const grupo of periodos.values()) await proyectarQuincena(db, grupo);
  return rows;
}

async function proyectarQuincena(db: Prisma.TransactionClient, grupo: PayrollRow[]) {
  const { fechaInicio, fechaFin } = grupo[0];
  const inicio = ymd(fechaInicio), fin = ymd(fechaFin);
  const ids = { in: grupo.map(n => n.empleadoId) };
  const fecha = { gte: fechaInicio, lte: fechaFin };
  const [config, marcas, extras, ingresos, egresos] = await Promise.all([
    db.nominaPeriodoConfig.findUnique({ where: { fechaInicio_fechaFin: { fechaInicio, fechaFin } } }),
    db.asistencia.findMany({
      where: { empleadoId: ids, fechaHora: { gte: new Date(inicio + 'T00:00:00-05:00'),
        lt: new Date(fechaFin.getTime() + 29 * 3600000) } },
      select: { empleadoId: true, fechaHora: true, tipo: true },
    }),
    db.horaExtra.findMany({ where: { colaboradorId: ids, fecha, aprobacionEstado: 'APROBADA' },
      select: { colaboradorId: true, total: true } }),
    db.ingresoDetalle.findMany({ where: { empleadoId: ids, fecha }, select: { empleadoId: true, monto: true, tipo: true } }),
    db.egreso.findMany({ where: { empleadoId: ids, fecha }, select: { empleadoId: true, monto: true, tipo: true } }),
  ]);
  const feriados = normalizeFeriados(config?.feriados);
  const dias = iterDatesInPeriod(inicio, fin).filter(d => isDiaLaboralSemana(d) && !feriados.some(f => f.fecha === d));
  for (const row of grupo) {
    const fijo = row.baseSalarial!.tieneContrato;
    const id = row.empleadoId;
    const hasta = row.empleado.archivedAt
      ? ymd(row.empleado.fechaBaja ?? row.empleado.archivedAt) : undefined;
    const diasRol = calcDiasLaborados(marcas.filter(m => m.empleadoId === id), feriados, inicio, fin, fijo, hasta);
    row.diasLaborables = fijo ? 15 : dias.length;
    row.diasLaborados = fijo ? diasRol.diasLaborados : diasRol.diasAsistencia;
    const total = (items: typeof ingresos | typeof egresos, tipo: string) =>
      money(items.reduce((s, i) => s + (i.empleadoId === id && i.tipo === tipo ? Number(i.monto) : 0), 0));
    row.ingresos = {
      ...fields(row.ingresos),
      horasExtras: money(extras.reduce((s, h) => s + (h.colaboradorId === id ? Number(h.total) : 0), 0)),
      trabajosEnEmpresa: total(ingresos, 'TRAB_EMP'), otrosIngresos: total(ingresos, 'OTROS'),
    } as Prisma.JsonObject;
    row.egresos = {
      ...fields(row.egresos),
      anticipos: total(egresos, 'ANTICIPO'), multas: total(egresos, 'MULTA'), dctoGenerico: total(egresos, 'OTROS'),
    } as Prisma.JsonObject;
  }
}
