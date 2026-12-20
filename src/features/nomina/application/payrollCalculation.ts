import type { Prisma } from '@prisma/client';
import { sueldoDiarioEnQuincena, sueldoQuincenaBase } from '../../../shared/utils/sueldoHelpers.js';
import { getEcuadorDateString } from '../../../shared/utils/dateOnly.js';

export const payrollInclude = {
  baseSalarial: true,
  empleado: { select: { nombre: true, archivedAt: true, fechaBaja: true } },
} as const;

export type PayrollRow = Prisma.NominaRegistroGetPayload<{ include: typeof payrollInclude }>;
export const money = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
type Detail = Record<string, unknown>;

function json(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}
export function fields(value: unknown): Detail {
  const parsed = json(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Detail : {};
}
export function payments(value: unknown) {
  const parsed = json(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((ab: Detail) => ({
    ...ab, id: String(ab.id ?? ''), monto: amount(ab.monto), fecha: String(ab.fecha ?? ''),
  }));
}
function amount(raw: unknown) {
  const value = Number(raw ?? 0);
  if (!Number.isFinite(value)) throw new Error('Importe de nómina inválido');
  return value;
}

export function permisoUSD(detalle: unknown, acumulado: unknown) {
  if (!Array.isArray(detalle) || !detalle.length) return money(amount(acumulado));
  return money(detalle.reduce((total: number, permiso: Detail) => {
    if (permiso.eliminado) return total;
    if (permiso.multaDolares !== undefined) return total + amount(permiso.multaDolares);
    const horas = amount(permiso.horas);
    return total + Math.floor(horas) * 2.5 + (horas % 1 >= 0.499 ? 1.5 : 0);
  }, 0));
}

/** Mismo redondeo por concepto que el rol quincenal. Las provisiones no son pagos. */
export function calcularRol(n: PayrollRow) {
  const base = n.baseSalarial;
  if (!base) throw new Error('Rol sin base salarial capturada');
  const isFijo = base.tieneContrato;
  const tarifa = amount(base.sueldoDiario);
  const mensual = tarifa >= 100 ? tarifa : tarifa * 30;
  const diasLaborables = isFijo ? 15 : n.diasLaborables || 13;
  const sueldoDiario = sueldoDiarioEnQuincena(tarifa, diasLaborables);
  const totalBruto = money(sueldoDiario * n.diasLaborados);
  const ing = fields(n.ingresos);
  const eg = fields(n.egresos);
  const valorPermisoHoras = permisoUSD(eg.permisosDetalle, n.permisoHoras);
  const subtotalDias = money(Math.max(0, totalBruto - valorPermisoHoras));
  const beneficios = isFijo && n.diasLaborados > 0;
  const decimoCuarto = beneficios ? money(amount(base.decimoCuartoValor ?? 40.16) / 2) : 0;
  const decimoTercero = beneficios ? money(amount(base.decimoTerceroValor ?? mensual / 12) / 2) : 0;
  const iess = beneficios ? money(amount(base.iessValor ?? mensual * 0.0945) / 2) : 0;
  const subtotalLiquidacion = money(subtotalDias + decimoCuarto + decimoTercero - iess);
  const extras = {
    horasExtras: amount(ing.horasExtras),
    trabajosEnEmpresa: amount(ing.trabajosEnEmpresa),
    otrosIngresos: amount(ing.otrosIngresos),
    fondosReserva: isFijo ? amount(ing.fondosReserva) : 0,
  };
  const descuentos = {
    extensionConyuge: amount(eg.extensionConyuge),
    prestamoQuirografario: amount(eg.prestamoQuirografario),
    anticipos: amount(eg.anticipos), multas: amount(eg.multas),
    dctoFiesta: amount(eg.dctoFiesta), dctoHerramientas: amount(eg.dctoHerramientas),
    dctoGenerico: amount(eg.dctoGenerico),
  };
  const sumaIngresos = money(Object.values(extras).reduce((s, v) => s + v, 0));
  const sumaEgresos = money(Object.values(descuentos).reduce((s, v) => s + v, 0));
  const netoRecibir = money(subtotalLiquidacion + sumaIngresos - sumaEgresos);
  const abonos = payments(n.abonos);
  const totalAbonado = money(abonos.reduce((s, a) => s + a.monto, 0));
  const mes = n.fechaFin.toISOString().slice(0, 7);
  const abonadoOtroMes = money(abonos.reduce((s, a) => {
    const dia = getEcuadorDateString(a.fecha);
    return dia && !dia.startsWith(mes) ? s + a.monto : s;
  }, 0));
  // Conservar el estado registrado y separar diferencias por empleado y quincena.
  const saldo = money(netoRecibir - totalAbonado);
  const pendiente = Math.max(0, saldo);
  const excedente = Math.max(0, -saldo);
  const revisar = excedente > 0 || (n.estado === 'PAGADO' && pendiente > 0);
  const estadoPago = revisar ? 'REVISAR'
    : n.estado === 'PAGADO' || (netoRecibir > 0 && saldo === 0) ? 'PAGADO'
    : totalAbonado > 0 ? 'ABONO_PARCIAL' : 'PENDIENTE';
  return {
    empleadoId: n.empleadoId, nombreEmpleado: n.empleado.nombre,
    fechaInicio: n.fechaInicio.toISOString().slice(0,10), fechaFin: n.fechaFin.toISOString().slice(0,10),
    isFijo, tieneContrato: isFijo, sueldoDiario, sueldoQuincenaBase: sueldoQuincenaBase(tarifa),
    diasLaborables, diasLaborados: n.diasLaborados, totalBruto, permisoHoras: valorPermisoHoras,
    valorPermisoHoras, subtotalDias, decimoCuarto, decimoTercero, iess, subtotalLiquidacion,
    ingresos: { decimoTercero, decimoCuarto, ...extras },
    egresos: { iess, dctoHorasNoLaboradas: valorPermisoHoras, ...descuentos },
    sumaIngresos, sumaEgresos, netoRecibir, abonos, totalAbonado, abonadoOtroMes,
    pendiente, excedente, estadoPago,
    provisiones: { decimo3: isFijo ? money(mensual / 12) : 0, decimo4: isFijo ? 40.16 : 0,
      acumuladoDecimo3: 0, acumuladoDecimo4: 0 },
  };
}

export function presentarRol(n: PayrollRow) {
  const calculo = calcularRol(n);
  return {
    id: n.id, empleadoId: n.empleadoId, fechaInicio: calculo.fechaInicio, fechaFin: calculo.fechaFin,
    diasLaborables: n.diasLaborables, diasLaborados: n.diasLaborados, permisoHoras: calculo.permisoHoras,
    ingresos: fields(n.ingresos), egresos: fields(n.egresos), abonos: calculo.abonos, estado: n.estado, calculo,
  };
}
