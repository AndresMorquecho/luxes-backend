import { gastosConciliadosEnCompras } from '../../../application/cashCheques.js';
import { dashboardCash, previousPeriod } from '../../../application/dashboardCash.js';
import { balancePeriod, paymentInPeriod, roundMoney } from '../../../application/balanceRules.js';
import { balancesForDisplay, getBalancesReportData } from '../../../application/balancesReport.js';
import type { Request, Response } from 'express';
import { prisma } from '../../../../../config/prismaClient.js';
import { Prisma } from '@prisma/client';
import { 
  parseEcuadorStartDate, 
  parseEcuadorEndDate, 
  getEcuadorDateString, 
  buildEcuadorQueryRange, 
  parseDateOnly 
} from '../../../../../shared/utils/dateOnly.js';

async function nextGastoId(): Promise<string> {
  const rows = await prisma.gasto.findMany({ select: { id: true } });
  const max = rows.reduce((m, r) => {
    const match = String(r.id).match(/^GTO-(\d+)$/);
    if (match) {
      const n = parseInt(match[1], 10);
      return Number.isFinite(n) && n > m ? n : m;
    }
    return m;
  }, 0);
  return `GTO-${String(max + 1).padStart(3, '0')}`;
}

async function nextIngresoId(): Promise<string> {
  const rows = await prisma.ingreso.findMany({ select: { id: true } });
  const max = rows.reduce((m, r) => {
    const match = String(r.id).match(/^ING-(\d+)$/);
    if (match) {
      const n = parseInt(match[1], 10);
      return Number.isFinite(n) && n > m ? n : m;
    }
    return m;
  }, 0);
  return `ING-${String(max + 1).padStart(3, '0')}`;
}

async function nextTransferenciaId(): Promise<string> {
  const rows = await prisma.transferencia.findMany({ select: { id: true } });
  const max = rows.reduce((m, r) => {
    const match = String(r.id).match(/^TRF-(\d+)$/);
    if (match) {
      const n = parseInt(match[1], 10);
      return Number.isFinite(n) && n > m ? n : m;
    }
    return m;
  }, 0);
  return `TRF-${String(max + 1).padStart(3, '0')}`;
}

function parseGastoFecha(fechaInput: any): Date {
  if (!fechaInput) return new Date();
  const str = String(fechaInput).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T12:00:00.000-05:00`);
  }
  return new Date(str);
}

/**
 * Checks if a given date falls within any closed cash-register period.
 * Returns the overlapping CierreCaja record or null.
 */
async function findCierreThatCovers(fecha: Date | string) {
  const dayStr = getEcuadorDateString(fecha);
  if (!dayStr) return null;
  const dayDate = parseDateOnly(dayStr);
  if (!dayDate) return null;
  return prisma.cierreCaja.findFirst({
    where: {
      fechaInicio: { lte: dayDate },
      fechaFin: { gte: dayDate },
    },
  });
}

function isAdminUser(req: any): boolean {
  const rol = ((req as any).user?.rol || '').toLowerCase();
  return rol === 'admin' || rol === 'administrador';
}

// Un gasto conciliado tiene el mismo efecto que su abono de Compras.
// Editar su importe o versión por separado volvería a generar dos salidas.
async function gastoVinculado(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM gastos WHERE id = ${id} FOR UPDATE`;
  const gasto = await tx.gasto.findUnique({ where: { id }, select: { updatedAt: true } });
  if (!gasto) return false;
  const enlace = await tx.balanceClasificacion.findFirst({
    where: { origen: 'gasto', movimientoId: id, version: gasto.updatedAt, abonoId: { not: null } },
    select: { abonoId: true },
  });
  return !!enlace?.abonoId && !!await tx.abonoCompra.findUnique({ where: { id: enlace.abonoId }, select: { id: true } });
}

const gastoProtegido = { success: false, error: {
  code: 'GASTO_CONCILIADO', message: 'El gasto ya está conciliado con un cheque de Compras y conserva su historial.',
} };

export class GastosController {
  // --- GASTOS CRUD ---

  async list(req: Request, res: Response): Promise<Response> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 25;
      const search = (req.query.search as string || '').toLowerCase();
      const origenFiltro = req.query.origen as string || 'todos';
      const usuarioIdFiltro = req.query.usuarioId as string || '';
      const metodoPagoIdFiltro = req.query.metodoPagoId as string || '';
      const startDateFiltro = req.query.startDate as string || '';
      const endDateFiltro = req.query.endDate as string || '';

      const [gastos, abonosCompra, nominas, anticipos] = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const omitidos = await gastosConciliadosEnCompras(tx);
        const relaciones = { metodoPago: true, registradoPor: { select: { id: true, nombre: true } } } as const;
        return Promise.all([
          tx.gasto.findMany({
            where: { id: { notIn: omitidos } }, include: relaciones, orderBy: { fecha: 'desc' },
          }),
          tx.abonoCompra.findMany({
            include: { ...relaciones, ordenCompra: { include: { proveedor: { select: { nombre: true } } } } },
            orderBy: { fecha: 'desc' },
          }),
          tx.nominaRegistro.findMany({ include: { empleado: { select: { nombre: true } } } }),
          tx.egreso.findMany({
            where: { tipo: 'ANTICIPO' }, include: { empleado: { select: { nombre: true } } }, orderBy: { fecha: 'desc' },
          }),
        ]);
      }, { isolationLevel: 'RepeatableRead', timeout: 30000 });

      const gastosManual = gastos.map((g) => {
        const cat = (g.categoria || '').toLowerCase();
        const isVehiculo = cat === 'vehiculos' || cat === 'mantenimiento';
        const isNomina = cat === 'nomina' || cat === 'nominas' || cat === 'recursos_humanos';
        let conceptoFinal = g.concepto;
        if (isVehiculo) {
          const match = g.concepto.match(/Vehículo:\s*(.+?)(?:\s*\([^)]+\)|$)/i);
          const placa = match ? match[1].trim() : (g.proveedor || 'Vehículo');
          conceptoFinal = `[${placa}] ${g.concepto}`;
        }
        return {
          id: g.id,
          gastoId: g.id,
          concepto: conceptoFinal,
          categoria: g.categoria,
          fecha: g.fecha,
          monto: Number(g.monto),
          proveedor: g.proveedor,
          notas: g.notas,
          metodoPagoId: g.metodoPagoId,
          metodoPago: g.metodoPago,
          registradoPor: g.registradoPor,
          origen: isVehiculo ? 'vehiculo' : isNomina ? 'nomina' : 'otros_gastos',
          readonly: isNomina,
          referencia: '',
        };
      });

      const pagosCompra = abonosCompra.map((ab) => {
        const ref = ab.referencia || '';
        return {
          id: ab.id,
          abonoId: ab.id,
          ordenCompraId: ab.ordenCompraId,
          ordenNumero: ab.ordenCompra?.numero || '',
          concepto: `Abono OC: ${ab.ordenCompra?.numero || ''} ${ref ? '- ' + ref : ''}`.trim(),
          categoria: 'compras',
          fecha: ab.fecha,
          monto: Number(ab.monto),
          proveedor: ab.ordenCompra?.proveedor?.nombre || 'Sin proveedor',
          notas: ref,
          metodoPagoId: ab.metodoPagoId,
          metodoPago: ab.metodoPago,
          registradoPor: ab.registradoPor,
          origen: 'orden_compra' as const,
          readonly: true,
          referencia: ref,
        };
      });

      const pagosNomina: any[] = [];

      const anticiposEmpleados = anticipos.map((ant) => ({
        id: ant.id,
        anticipoId: ant.id,
        empleadoId: ant.empleadoId,
        empleadoNombre: ant.empleado?.nombre || '',
        concepto: `Abono a Empleado ${ant.empleado?.nombre || 'Sin nombre'} [Anticipo]`,
        categoria: 'recursos_humanos',
        fecha: ant.fecha,
        monto: Number(ant.monto),
        proveedor: ant.empleado?.nombre || 'Personal',
        notas: ant.motivo || 'Anticipo registrado en RRHH',
        metodoPagoId: null,
        metodoPago: null,
        registradoPor: null,
        origen: 'nomina' as const,
        readonly: true,
        referencia: '',
      }));

      let filteredData = [...gastosManual, ...pagosCompra, ...pagosNomina, ...anticiposEmpleados].sort(
        (a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime(),
      );

      // Filtering by origen
      if (origenFiltro !== 'todos') {
        filteredData = filteredData.filter((g) => g.origen === origenFiltro);
      }

      // Filtering by usuario
      if (usuarioIdFiltro) {
        filteredData = filteredData.filter((g) => (g as any).registradoPor?.id === usuarioIdFiltro);
      }

      // Filtering by metodoPago
      if (metodoPagoIdFiltro) {
        filteredData = filteredData.filter((g) => g.metodoPagoId === metodoPagoIdFiltro);
      }

      // Filtering by dates
      if (startDateFiltro) {
        const d = new Date(startDateFiltro);
        d.setHours(0,0,0,0);
        filteredData = filteredData.filter((g) => new Date(g.fecha) >= d);
      }
      if (endDateFiltro) {
        const d = new Date(endDateFiltro);
        d.setHours(23,59,59,999);
        filteredData = filteredData.filter((g) => new Date(g.fecha) <= d);
      }

      // Filtering by search query
      if (search) {
        filteredData = filteredData.filter((g) =>
          g.concepto?.toLowerCase().includes(search) ||
          g.proveedor?.toLowerCase().includes(search) ||
          g.referencia?.toLowerCase().includes(search) ||
          g.notas?.toLowerCase().includes(search)
        );
      }

      // Calculate totals
      const sumMontos = (list: any[]) => list.reduce((s, g) => s + Number(g.monto?.toString() || 0), 0);
      const totalMonto = sumMontos(filteredData);
      const totalOtrosGastos = sumMontos(filteredData.filter(g => g.origen === 'otros_gastos'));
      const totalNomina = sumMontos(filteredData.filter(g => g.origen === 'nomina'));
      const totalVehiculos = sumMontos(filteredData.filter(g => g.origen === 'vehiculo'));
      const totalOC = sumMontos(filteredData.filter(g => g.origen === 'orden_compra'));

      // Pagination
      const totalCount = filteredData.length;
      const totalPages = Math.ceil(totalCount / limit);
      const data = filteredData.slice((page - 1) * limit, page * limit);

      return res.status(200).json({ 
        success: true, 
        data,
        totales: {
          total: totalMonto,
          otrosGastos: totalOtrosGastos,
          nomina: totalNomina,
          vehiculos: totalVehiculos,
          ordenesCompra: totalOC
        },
        pagination: { totalCount, totalPages, currentPage: page, limit }
      });
    } catch (error) {
      console.error('[gastos/list]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al obtener gastos' } });
    }
  }

  async create(req: Request, res: Response): Promise<Response> {
    try {
      const b = req.body || {};
      if (!b.concepto || !b.fecha || b.monto === undefined) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Concepto, fecha y monto son requeridos' } });
      }

      // Verificar si la fecha cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(parseGastoFecha(b.fecha));
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden registrar gastos en un período cerrado (${fi} al ${ff}). Elimine el cierre de caja primero.` } });
      }

      const id = b.id && String(b.id).startsWith('GTO-') ? b.id : await nextGastoId();
      const registradoPorUserId = (req as { user?: { id?: string } }).user?.id || null;

      const gasto = await prisma.gasto.create({
        data: {
          id,
          concepto: b.concepto,
          categoria: b.categoria ?? 'oficina',
          fecha: parseGastoFecha(b.fecha),
          monto: Number(b.monto),
          proveedor: b.proveedor ?? '',
          notas: b.notas ?? '',
          proyectoId: b.proyectoId || null,
          metodoPagoId: b.metodoPagoId || null,
          registradoPorUserId: registradoPorUserId ?? undefined,
        },
        include: { metodoPago: true },
      });

      return res.status(201).json({ success: true, data: gasto });
    } catch (error) {
      console.error('[gastos/create]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al crear gasto' } });
    }
  }

  async update(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      const b = req.body || {};

      if (!b.concepto || !b.fecha || b.monto === undefined) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Concepto, fecha y monto son requeridos' } });
      }

      // Verificar si la fecha cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(parseGastoFecha(b.fecha));
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden editar gastos en un período cerrado (${fi} al ${ff}). Elimine el cierre de caja primero.` } });
      }

      const gasto = await prisma.$transaction(async tx => {
        if (await gastoVinculado(tx, String(id))) return null;
        return tx.gasto.update({
          where: { id: String(id) },
          data: {
            concepto: b.concepto,
            categoria: b.categoria,
            fecha: parseGastoFecha(b.fecha),
            monto: Number(b.monto),
            proveedor: b.proveedor ?? '',
            notas: b.notas ?? '',
            proyectoId: b.proyectoId || null,
            metodoPagoId: b.metodoPagoId || null,
          },
          include: { metodoPago: true },
        });
      });
      if (!gasto) return res.status(409).json(gastoProtegido);

      return res.status(200).json({ success: true, data: gasto });
    } catch (error) {
      console.error('[gastos/update]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al actualizar gasto' } });
    }
  }

  async remove(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      const pagoCompra = await prisma.abonoCompra.findUnique({ where: { id: String(id) } });
      if (pagoCompra) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'Los pagos de órdenes de compra no se eliminan desde Gastos.' },
        });
      }

      // Verificar si el gasto cae en un período cerrado
      const gastoExistente = await prisma.gasto.findUnique({ where: { id: String(id) } });
      if (gastoExistente) {
        const cierreBloqueante = await findCierreThatCovers(gastoExistente.fecha);
        if (cierreBloqueante) {
          const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
          const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
          return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden eliminar gastos en un período cerrado (${fi} al ${ff}). Elimine el cierre de caja primero.` } });
        }
      }
      const eliminado = await prisma.$transaction(async tx => {
        if (await gastoVinculado(tx, String(id))) return null;
        return tx.gasto.delete({ where: { id: String(id) } });
      });
      if (!eliminado) return res.status(409).json(gastoProtegido);
      return res.status(200).json({ success: true, data: { id } });
    } catch (error) {
      console.error('[gastos/remove]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar gasto' } });
    }
  }

  // --- CIERRES DE CAJA ---

  async listCierres(_req: Request, res: Response): Promise<Response> {
    try {
      const cierres = await prisma.cierreCaja.findMany({
        include: { usuario: { select: { nombre: true } } },
        orderBy: { fecha: 'desc' },
      });
      return res.status(200).json({ success: true, data: cierres });
    } catch (error) {
      console.error('[cierre/list]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al listar cierres de caja' } });
    }
  }

  async previewCierre(req: Request, res: Response): Promise<Response> {
    try {
      const { desde, hasta } = req.query;
      if (!desde || !hasta) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Fechas desde y hasta son requeridas' } });
      }

      const desdeStr = String(desde).split('T')[0];
      const hastaStr = String(hasta).split('T')[0];
      const data = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return this.calcularCierre(tx, desdeStr, hastaStr);
      }, { isolationLevel: 'RepeatableRead', timeout: 30000 });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      console.error('[cierre/preview]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al generar previsualización de cierre' } });
    }
  }

  private async calcularCierre(db: Prisma.TransactionClient, desdeStr: string, hastaStr: string) {
      const { gte, lte } = buildEcuadorQueryRange(desdeStr, hastaStr);

      const isInRange = (itemDate?: Date | string | null) => {
        const ecDay = getEcuadorDateString(itemDate);
        return Boolean(ecDay && ecDay >= desdeStr && ecDay <= hastaStr);
      };

      // 1. Obtener ingresos (abonos reales de proformas)
      const rawAbonosProforma = await db.abonoProforma.findMany({
        where: { fecha: { gte, lte } },
        include: { 
          metodoPago: true,
          registradoPor: { select: { id: true, nombre: true } },
          proforma: {
            include: {
              cliente: true
            }
          }
        },
      });

      // 1.5 Obtener ingresos manuales de caja
      const rawIngresosManuales = await db.ingreso.findMany({
        where: { fecha: { gte, lte } },
        include: {
          metodoPago: true,
          registradoPor: { select: { id: true, nombre: true } }
        }
      });

      // 1.6 Obtener transferencias entre cuentas
      const rawTransferencias = await db.transferencia.findMany({
        where: { fecha: { gte, lte } },
        include: {
          origenMetodo: true,
          destinoMetodo: true,
        }
      });

      // El mismo conjunto se excluye del período y del arrastre. Un abono
      // posterior también puede conciliar un asiento de una fecha anterior.
      const periodo = balancePeriod(desdeStr, hastaStr);
      const omitidos = await gastosConciliadosEnCompras(db, { lt: periodo.calendar.lt });
      const filtroCheque = { id: { notIn: omitidos } };
      const rawGastos = await db.gasto.findMany({
        where: { ...filtroCheque, fecha: periodo.calendar },
        include: { 
          metodoPago: true,
          registradoPor: { select: { id: true, nombre: true } },
          mantenimientos: true
        },
      });

      const rawAbonosCompra = await db.abonoCompra.findMany({
        where: { fecha: { gte, lte } },
        include: { 
          metodoPago: true,
          registradoPor: { select: { id: true, nombre: true } },
          ordenCompra: {
            include: {
              proveedor: true
            }
          }
        },
      });

      const rawAnticipos = await db.egreso.findMany({
        where: {
          tipo: 'ANTICIPO',
          fecha: { gte, lte }
        }
      });

      // Filtrar exactamente al día de Ecuador
      const abonosProforma = rawAbonosProforma.filter(ab => isInRange(ab.fecha));
      const ingresosManuales = rawIngresosManuales.filter(ing => isInRange(ing.fecha));
      const transferencias = rawTransferencias.filter(t => isInRange(t.fecha));
      const gastos = rawGastos.filter(g => isInRange(g.fecha));
      const abonos = rawAbonosCompra.filter(a => isInRange(a.fecha));
      const anticipos = rawAnticipos.filter(ant => isInRange(ant.fecha));

      // Calcular montos de ingresos por método de pago
      const ingresosDetalle: Record<string, { id: string; nombre: string; total: number }> = {};
      let totalIngresos = 0;

      for (const ab of abonosProforma) {
        const total = Number(ab.monto);
        totalIngresos += total;

        const methodId = ab.metodoPagoId || 'no_especificado';
        const methodName = ab.metodoPago?.nombre || 'No especificado';
        if (!ingresosDetalle[methodId]) {
          ingresosDetalle[methodId] = { id: methodId, nombre: methodName, total: 0 };
        }
        ingresosDetalle[methodId].total += total;
      }

      for (const ing of ingresosManuales) {
        const total = Number(ing.monto);
        totalIngresos += total;

        const methodId = ing.metodoPagoId || 'no_especificado';
        const methodName = ing.metodoPago?.nombre || 'No especificado';
        if (!ingresosDetalle[methodId]) {
          ingresosDetalle[methodId] = { id: methodId, nombre: methodName, total: 0 };
        }
        ingresosDetalle[methodId].total += total;
      }

      // Calcular montos de egresos por método de pago
      const egresosDetalle: Record<string, { id: string; nombre: string; total: number }> = {};
      let totalEgresos = 0;

      for (const g of gastos) {
        const monto = Number(g.monto);
        totalEgresos += monto;
        const methodId = g.metodoPagoId || 'no_especificado';
        const methodName = g.metodoPago?.nombre || 'No especificado';
        if (!egresosDetalle[methodId]) {
          egresosDetalle[methodId] = { id: methodId, nombre: methodName, total: 0 };
        }
        egresosDetalle[methodId].total += monto;
      }

      for (const ab of abonos) {
        const monto = Number(ab.monto);
        totalEgresos += monto;
        const methodId = ab.metodoPagoId || 'no_especificado';
        const methodName = ab.metodoPago?.nombre || 'No especificado';
        if (!egresosDetalle[methodId]) {
          egresosDetalle[methodId] = { id: methodId, nombre: methodName, total: 0 };
        }
        egresosDetalle[methodId].total += monto;
      }

      for (const ant of anticipos) {
        const monto = Number(ant.monto);
        totalEgresos += monto;
        const methodId = 'no_especificado';
        if (!egresosDetalle[methodId]) {
          egresosDetalle[methodId] = { id: methodId, nombre: 'No especificado', total: 0 };
        }
        egresosDetalle[methodId].total += monto;
      }

      // Registrar transferencias internas en los desgloses de cuentas individuales
      for (const t of transferencias) {
        const monto = Number(t.monto);
        
        // Destino (Ingreso)
        const destId = t.destinoMetodoId;
        const destName = t.destinoMetodo?.nombre || 'Destino no especificado';
        if (!ingresosDetalle[destId]) {
          ingresosDetalle[destId] = { id: destId, nombre: destName, total: 0 };
        }
        ingresosDetalle[destId].total += monto;

        // Origen (Egreso)
        const origId = t.origenMetodoId;
        const origName = t.origenMetodo?.nombre || 'Origen no especificado';
        if (!egresosDetalle[origId]) {
          egresosDetalle[origId] = { id: origId, nombre: origName, total: 0 };
        }
        egresosDetalle[origId].total += monto;
      }

      // 2.5 Calcular el Saldo de Arrastre acumulado (saldoInicial real) para cada cuenta HASTA la fecha de consulta (exclusivo)
      const isBeforeDesde = (itemDate?: Date | string | null) => {
        const ecDay = getEcuadorDateString(itemDate);
        return Boolean(ecDay && ecDay < desdeStr);
      };

      const [allAbonosProformaPrev, allIngresosManualesPrev, allTransPrev, allGastosPrev, allAbonosCompraPrev] = await Promise.all([
        db.abonoProforma.findMany({ where: { fecha: { lt: periodo.timestamps.gte } } }),
        db.ingreso.findMany({ where: { fecha: { lt: periodo.timestamps.gte } } }),
        db.transferencia.findMany({ where: { fecha: { lt: periodo.timestamps.gte } } }),
        db.gasto.findMany({ where: { ...filtroCheque, fecha: { lt: periodo.calendar.gte } },
          select: { fecha: true, metodoPagoId: true, monto: true } }),
        db.abonoCompra.findMany({ where: { fecha: { lt: periodo.timestamps.gte } } }),
      ]);

      const ingProformaPrevMap: Record<string, number> = {};
      allAbonosProformaPrev.filter(ab => isBeforeDesde(ab.fecha)).forEach(ab => {
        if (ab.metodoPagoId) {
          ingProformaPrevMap[ab.metodoPagoId] = (ingProformaPrevMap[ab.metodoPagoId] || 0) + Number(ab.monto);
        }
      });

      const ingManualPrevMap: Record<string, number> = {};
      allIngresosManualesPrev.filter(ing => isBeforeDesde(ing.fecha)).forEach(ing => {
        if (ing.metodoPagoId) {
          ingManualPrevMap[ing.metodoPagoId] = (ingManualPrevMap[ing.metodoPagoId] || 0) + Number(ing.monto);
        }
      });

      const transRecibidasPrevMap: Record<string, number> = {};
      const transEnviadasPrevMap: Record<string, number> = {};
      allTransPrev.filter(t => isBeforeDesde(t.fecha)).forEach(t => {
        if (t.destinoMetodoId) {
          transRecibidasPrevMap[t.destinoMetodoId] = (transRecibidasPrevMap[t.destinoMetodoId] || 0) + Number(t.monto);
        }
        if (t.origenMetodoId) {
          transEnviadasPrevMap[t.origenMetodoId] = (transEnviadasPrevMap[t.origenMetodoId] || 0) + Number(t.monto);
        }
      });

      const gastosPrevMap: Record<string, number> = {};
      allGastosPrev.filter(g => isBeforeDesde(g.fecha)).forEach(g => {
        if (g.metodoPagoId) {
          gastosPrevMap[g.metodoPagoId] = (gastosPrevMap[g.metodoPagoId] || 0) + Number(g.monto);
        }
      });

      const abonosCompraPrevMap: Record<string, number> = {};
      allAbonosCompraPrev.filter(ab => isBeforeDesde(ab.fecha)).forEach(ab => {
        if (ab.metodoPagoId) {
          abonosCompraPrevMap[ab.metodoPagoId] = (abonosCompraPrevMap[ab.metodoPagoId] || 0) + Number(ab.monto);
        }
      });

      const saldosInicialesMap: Record<string, number> = {};
      const metodosPagoAll = await db.metodoPago.findMany();

      metodosPagoAll.forEach(m => {
        const ingPrev = (ingProformaPrevMap[m.id] || 0) + (ingManualPrevMap[m.id] || 0) + (transRecibidasPrevMap[m.id] || 0);
        const egrPrev = (gastosPrevMap[m.id] || 0) + (abonosCompraPrevMap[m.id] || 0) + (transEnviadasPrevMap[m.id] || 0);
        saldosInicialesMap[m.id] = ingPrev - egrPrev;
      });

      // 3. Consolidar por métodos de pago
      const metodosDetalleList = metodosPagoAll.map(m => {
        const saldoInicial = roundMoney(saldosInicialesMap[m.id] || 0);
        const ingreso = roundMoney(ingresosDetalle[m.id]?.total || 0);
        const egreso = roundMoney(egresosDetalle[m.id]?.total || 0);
        const saldoFinal = roundMoney(saldoInicial + ingreso - egreso);
        return {
          metodoPagoId: m.id,
          nombre: m.nombre,
          saldoInicial: saldoInicial,
          ingresos: ingreso,
          egresos: egreso,
          balance: saldoFinal,
          saldoFinal,
        };
      });

      // Incluir no clasificados si existen montos
      const noEspIng = ingresosDetalle['no_especificado']?.total || 0;
      const noEspEgr = egresosDetalle['no_especificado']?.total || 0;
      if (noEspIng > 0 || noEspEgr > 0) {
        metodosDetalleList.push({
          metodoPagoId: 'no_especificado',
          nombre: 'No especificado',
          saldoInicial: 0,
          ingresos: noEspIng,
          egresos: noEspEgr,
          balance: noEspIng - noEspEgr,
          saldoFinal: noEspIng - noEspEgr,
        });
      }

      // 4. Segmentación por Secciones de Ingresos (Abonos Iniciales vs Posteriores)
      let abonosInicialesSum = 0;
      let abonosPosterioresSum = 0;
      let ingresosManualesSum = 0;

      if (abonosProforma.length > 0) {
        const proformaIds = [...new Set(abonosProforma.map(ab => ab.proformaId))];
        
        // Cargar todos los abonos para estas proformas para determinar el primero cronológico
        const allAbonosForProformas = await db.abonoProforma.findMany({
          where: { proformaId: { in: proformaIds } },
          orderBy: { fecha: 'asc' },
        });

        const firstAbonoIdByProforma = new Map<string, string>();
        for (const ab of allAbonosForProformas) {
          if (!firstAbonoIdByProforma.has(ab.proformaId)) {
            firstAbonoIdByProforma.set(ab.proformaId, ab.id);
          }
        }

        for (const ab of abonosProforma) {
          const isInicial = firstAbonoIdByProforma.get(ab.proformaId) === ab.id;
          if (isInicial) {
            abonosInicialesSum += Number(ab.monto);
          } else {
            abonosPosterioresSum += Number(ab.monto);
          }
        }
      }

      for (const ing of ingresosManuales) {
        ingresosManualesSum += Number(ing.monto);
      }

      // 5. Segmentación por Secciones de Egresos
      let egresosGeneralesSum = 0;
      let egresosAutoSum = 0;
      let egresosComprasSum = 0; // AbonosCompra
      let egresosPagosSum = 0;   // Nominas/personal/pagos category

      for (const g of gastos) {
        const monto = Number(g.monto);
        const cat = (g.categoria || '').toLowerCase();
        const isAuto = cat === 'vehiculos' || cat === 'vehiculo' || cat === 'auto' || (g.mantenimientos && g.mantenimientos.length > 0);
        const isPago = cat === 'nomina' || cat === 'nominas' || cat === 'personal' || cat === 'pagos' || cat === 'pago';

        if (isAuto) {
          egresosAutoSum += monto;
        } else if (isPago) {
          egresosPagosSum += monto;
        } else {
          egresosGeneralesSum += monto;
        }
      }

      for (const ab of abonos) {
        egresosComprasSum += Number(ab.monto);
      }

      // 6. Segmentación por Usuario
      const usuariosDetalleMap: Record<string, { id: string; nombre: string; ingresos: number; egresos: number; balance: number }> = {};

      const addUsuarioTx = (userId: string | null, userName: string | null, monto: number, type: 'ingreso' | 'egreso') => {
        const uid = userId || 'sistema';
        const name = userName || 'Sistema / General';
        if (!usuariosDetalleMap[uid]) {
          usuariosDetalleMap[uid] = { id: uid, nombre: name, ingresos: 0, egresos: 0, balance: 0 };
        }
        if (type === 'ingreso') {
          usuariosDetalleMap[uid].ingresos += monto;
        } else {
          usuariosDetalleMap[uid].egresos += monto;
        }
        usuariosDetalleMap[uid].balance = usuariosDetalleMap[uid].ingresos - usuariosDetalleMap[uid].egresos;
      };

      for (const ab of abonosProforma) {
        addUsuarioTx(ab.registradoPorUserId, ab.registradoPor?.nombre || 'No especificado', Number(ab.monto), 'ingreso');
      }
      for (const ing of ingresosManuales) {
        addUsuarioTx(ing.registradoPorUserId, ing.registradoPor?.nombre || 'No especificado', Number(ing.monto), 'ingreso');
      }
      for (const g of gastos) {
        addUsuarioTx(g.registradoPorUserId, g.registradoPor?.nombre || 'No especificado', Number(g.monto), 'egreso');
      }
      for (const ab of abonos) {
        addUsuarioTx(ab.registradoPorUserId, ab.registradoPor?.nombre || 'No especificado', Number(ab.monto), 'egreso');
      }

      const usuariosDetalle = Object.values(usuariosDetalleMap);

      // Construir listado detallado de ítems de ingresos reales
      const itemsIngresosList = [
        ...abonosProforma.map(ab => ({
          id: ab.id,
          fecha: ab.fecha,
          cliente: ab.proforma?.cliente?.nombre || ab.proforma?.clienteNombre || 'Cliente General',
          metodoPagoId: ab.metodoPagoId,
          metodoPagoNombre: ab.metodoPago?.nombre || 'Efectivo Caja Chica',
          monto: Number(ab.monto),
          proformaNumero: ab.proforma?.id || ab.proformaId || '',
          ordenPedido: '',
          detalle: ab.referencia || `ABONO PROFORMA #${ab.proforma?.id || ab.proformaId || ''}`,
          esTransferencia: false,
        })),
        ...ingresosManuales.map(ing => ({
          id: ing.id,
          fecha: ing.fecha,
          cliente: ing.cliente || 'Ingreso Caja',
          metodoPagoId: ing.metodoPagoId,
          metodoPagoNombre: ing.metodoPago?.nombre || 'Efectivo Caja Chica',
          monto: Number(ing.monto),
          proformaNumero: '',
          ordenPedido: '',
          detalle: ing.concepto || ing.notas || 'INGRESO DE CAJA',
          esTransferencia: false,
        })),
        ...transferencias.map(t => ({
          id: `${t.id}-ingreso`,
          fecha: t.fecha,
          cliente: (t.destinoMetodo?.nombre || 'CUENTA DESTINO').toUpperCase(),
          metodoPagoId: t.destinoMetodoId,
          metodoPagoNombre: t.destinoMetodo?.nombre || 'Destino',
          monto: Number(t.monto),
          proformaNumero: '',
          ordenPedido: '',
          detalle: t.referencia ? `TRANSFERENCIA RECIBIDA DE ${t.origenMetodo?.nombre || 'Cuenta Origen'} - ${t.referencia}` : `TRANSFERENCIA RECIBIDA DE ${t.origenMetodo?.nombre || 'Cuenta Origen'}`,
          esTransferencia: true,
        }))
      ].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());

      // Construir listado detallado de ítems de egresos reales
      const itemsEgresosList = [
        ...gastos.map(g => ({
          id: g.id,
          fecha: g.fecha,
          proveedor: g.proveedor || 'Gasto General',
          metodoPagoId: g.metodoPagoId,
          metodoPagoNombre: g.metodoPago?.nombre || 'Efectivo Caja Chica',
          monto: Number(g.monto),
          facturaNumero: '',
          ivaPorcentaje: '',
          detalle: g.concepto || g.notas || 'GASTO GENERAL',
          esTransferencia: false,
        })),
        ...abonos.map(ab => ({
          id: ab.id,
          fecha: ab.fecha,
          proveedor: ab.ordenCompra?.proveedor?.nombre || 'Proveedor Compra',
          metodoPagoId: ab.metodoPagoId,
          metodoPagoNombre: ab.metodoPago?.nombre || 'Efectivo Caja Chica',
          monto: Number(ab.monto),
          facturaNumero: ab.ordenCompra?.numero || '',
          ivaPorcentaje: '',
          detalle: ab.referencia ? `Pago OC ${ab.ordenCompra?.numero || ''} — ${ab.referencia}` : `Pago OC ${ab.ordenCompra?.numero || ''} — PAGO COMPRA`,
          esTransferencia: false,
        })),
        ...transferencias.map(t => ({
          id: `${t.id}-egreso`,
          fecha: t.fecha,
          proveedor: (t.origenMetodo?.nombre || 'CUENTA ORIGEN').toUpperCase(),
          metodoPagoId: t.origenMetodoId,
          metodoPagoNombre: t.origenMetodo?.nombre || 'Origen',
          monto: Number(t.monto),
          facturaNumero: '',
          ivaPorcentaje: '',
          detalle: t.referencia ? `TRANSFERENCIA ENVIADA A ${t.destinoMetodo?.nombre || 'Cuenta Destino'} - ${t.referencia}` : `TRANSFERENCIA ENVIADA A ${t.destinoMetodo?.nombre || 'Cuenta Destino'}`,
          esTransferencia: true,
        }))
      ].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());

      const dayStartDate = parseDateOnly(desdeStr);
      const dayEndDate = parseDateOnly(hastaStr);
      const cierreExistente = await db.cierreCaja.findFirst({
        where: {
          fechaInicio: { lte: dayEndDate! },
          fechaFin: { gte: dayStartDate! }
        }
      });

      return {
        fechaInicio: desdeStr,
        fechaFin: hastaStr,
        esCerrado: Boolean(cierreExistente),
        cierreExistenteId: cierreExistente?.id || null,
        observacionesCierre: cierreExistente?.observaciones || null,
        totalIngresos,
        totalEgresos,
        balance: totalIngresos - totalEgresos,
        metodosDetalle: metodosDetalleList,
        ingresosConteo: itemsIngresosList.length,
        egresosConteo: itemsEgresosList.length,

        // Secciones de Ingresos
        seccionIngresos: {
          abonosIniciales: abonosInicialesSum,
          abonosPosteriores: abonosPosterioresSum,
          otrosIngresos: ingresosManualesSum,
          items: itemsIngresosList,
        },

        // Secciones de Egresos
        seccionEgresos: {
          gastosGenerales: egresosGeneralesSum,
          gastosAuto: egresosAutoSum,
          gastosCompras: egresosComprasSum,
          gastosPagos: egresosPagosSum,
          items: itemsEgresosList,
        },

        // Detalle por Usuario
        usuariosDetalle,
      };
  }

  async saveCierre(req: Request, res: Response): Promise<Response> {
    try {
      const b = req.body || {};
      if (!b.fechaInicio || !b.fechaFin || b.totalIngresos === undefined || b.totalEgresos === undefined) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Datos incompletos para cierre de caja' } });
      }

      // Verificar que no exista un cierre que se solape con este rango
      const fi = parseDateOnly(b.fechaInicio);
      const ff = parseDateOnly(b.fechaFin);
      if (!fi || !ff || !Number.isFinite(fi.getTime()) || !Number.isFinite(ff.getTime()) || fi > ff) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Fechas de inicio y fin son inválidas' } });
      }

      const desde = fi.toISOString().slice(0, 10);
      const hasta = ff.toISOString().slice(0, 10);
      const usuarioId = (req as any).user?.id || null;
      const resultado = await prisma.$transaction(async tx => {
        const solapado = await tx.cierreCaja.findFirst({
          where: { fechaInicio: { lte: ff }, fechaFin: { gte: fi } },
        });
        if (solapado) {
          const si = solapado.fechaInicio.toISOString().split('T')[0];
          const sf = solapado.fechaFin.toISOString().split('T')[0];
          return { status: 400, error: { code: 'CIERRE_DUPLICADO', message: `Ya existe un cierre de caja que cubre el rango ${si} al ${sf}.` } };
        }

        // Verificar también el arrastre: un cheque anterior puede haberse
        // conciliado entre la vista previa y la confirmación del cierre.
        const actual = await this.calcularCierre(tx, desde, hasta);
        const detalle = b.metodosDetalle;
        const enviados = Array.isArray(detalle) ? detalle : detalle?.metodos;
        const igual = (a: unknown, valor: number) => roundMoney(Number(a)) === roundMoney(valor);
        const metodos = actual.metodosDetalle.map(m => {
          const anterior = Array.isArray(enviados)
            ? enviados.find((fila: { metodoPagoId?: string }) => fila?.metodoPagoId === m.metodoPagoId)
            : undefined;
          if (!anterior || !igual(anterior.saldoInicial, m.saldoInicial) || !igual(anterior.ingresos, m.ingresos)
              || !igual(anterior.egresos, m.egresos) || !igual(anterior.saldoFinal, m.saldoFinal)) return null;
          return { ...m, montoFisico: anterior.montoFisico, diferencia: anterior.diferencia };
        });
        if (!igual(b.totalIngresos, actual.totalIngresos) || !igual(b.totalEgresos, actual.totalEgresos)
            || enviados?.length !== metodos.length || metodos.includes(null)) {
          return { status: 409, error: { code: 'CIERRE_DESACTUALIZADO',
            message: 'Los movimientos cambiaron. Actualiza la vista previa antes de confirmar el cierre.' } };
        }
        const datos = Array.isArray(detalle) ? metodos : {
          metodos, efectivoFisicoContado: detalle.efectivoFisicoContado, diferenciaEfectivo: detalle.diferenciaEfectivo,
          seccionIngresos: actual.seccionIngresos, seccionEgresos: actual.seccionEgresos,
          usuariosDetalle: actual.usuariosDetalle,
        };
        const cierre = await tx.cierreCaja.create({
          data: {
            fechaInicio: fi, fechaFin: ff,
            totalIngresos: actual.totalIngresos, totalEgresos: actual.totalEgresos, balance: actual.balance,
            metodosDetalle: JSON.stringify(datos), observaciones: b.observaciones ?? '', usuarioId,
          },
          include: { usuario: { select: { nombre: true } } },
        });
        return { status: 201, cierre };
      }, { isolationLevel: 'Serializable', timeout: 30000 });
      if (resultado.error) return res.status(resultado.status).json({ success: false, error: resultado.error });
      return res.status(201).json({ success: true, data: resultado.cierre });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        return res.status(409).json({ success: false, error: { code: 'CIERRE_DESACTUALIZADO',
          message: 'Los movimientos cambiaron. Actualiza la vista previa antes de confirmar el cierre.' } });
      }
      console.error('[cierre/save]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al registrar cierre de caja' } });
    }
  }

  async removeCierre(req: Request, res: Response): Promise<Response> {
    try {
      if (!isAdminUser(req)) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Solo los administradores pueden eliminar cierres de caja.' } });
      }

      const { id } = req.params;
      const cierre = await prisma.cierreCaja.findUnique({ where: { id: String(id) } });
      if (!cierre) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Cierre de caja no encontrado.' } });
      }

      await prisma.cierreCaja.delete({ where: { id: String(id) } });
      return res.status(200).json({ success: true, data: { id } });
    } catch (error) {
      console.error('[cierre/remove]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar cierre de caja' } });
    }
  }

  // --- MOVIMIENTOS FINANCIEROS (VISTA UNIFICADA) ---

  async listMovimientos(req: Request, res: Response): Promise<Response> {
    try {
      // Una pestaña anterior podría pedir el filtro agrupado. Evitar que
      // reciba todo el libro como si perteneciera a un solo método.
      if (req.query.cuentaId) {
        return res.status(400).json({ success: false, error: { message: 'Actualiza la página y elige Corriente o Cheques.' } });
      }
      const { desde, hasta, tipo, metodoPagoId } = req.query;

      // Default: últimos 30 días
      let desdeStr = desde ? String(desde).split('T')[0] : '';
      let hastaStr = hasta ? String(hasta).split('T')[0] : '';

      if (!desdeStr) {
        const d = new Date();
        d.setDate(d.getDate() - 30);
        desdeStr = d.toISOString().slice(0, 10);
      }
      if (!hastaStr) {
        hastaStr = new Date().toISOString().slice(0, 10);
      }

      const data = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return this.movimientosCaja(tx, desdeStr, hastaStr, tipo, metodoPagoId);
      }, { isolationLevel: 'RepeatableRead', timeout: 30000 });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      console.error('[movimientos/list]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al obtener movimientos financieros' } });
    }
  }

  private async movimientosCaja(
    db: Prisma.TransactionClient, desdeStr: string, hastaStr: string, tipo: Request['query']['tipo'],
    metodoPagoId: Request['query']['metodoPagoId'],
  ) {
      const { gte, lte } = buildEcuadorQueryRange(desdeStr, hastaStr);

      const isInRange = (itemDate?: Date | string | null) => {
        const ecDay = getEcuadorDateString(itemDate);
        return Boolean(ecDay && ecDay >= desdeStr && ecDay <= hastaStr);
      };

      interface Movimiento {
        id: string;
        tipo: 'ingreso' | 'egreso';
        origen: 'proforma' | 'gasto' | 'orden_compra' | 'cuenta_por_pagar' | 'pago_nomina' | 'anticipo_empleado' | 'ingreso_manual' | 'transferencia';
        fecha: Date;
        monto: number;
        descripcion: string;
        referencia: string;
        metodoPago: string;
        metodoPagoId: string | null;
        entidad: string;
        usuario: string;
        categoria?: string;
        esCompromiso?: boolean;
        ordenTotal?: number | null;
        ordenSaldo?: number | null;
        esPagoAjuste?: boolean;
        proformaId?: string;
        proformaNumero?: string;
        abonoId?: string;
        ingresoId?: string;
        concepto?: string;
        cliente?: string;
        notas?: string;
        transferenciaId?: string;
        gastoId?: string;
        proveedor?: string;
        ordenCompraId?: string;
        ordenNumero?: string;
        cxpId?: string | null;
        empleadoId?: string;
        empleadoNombre?: string;
        anticipoId?: string;
        motivo?: string;
      }

      const movimientos: Movimiento[] = [];

      // 1. INGRESOS — AbonoProforma Y Ingreso Manual
      if (!tipo || tipo === 'todos' || tipo === 'ingreso') {
        const whereIngreso: any = {
          fecha: { gte, lte },
        };
        if (metodoPagoId) whereIngreso.metodoPagoId = String(metodoPagoId);

        const abonosProforma = await db.abonoProforma.findMany({
          where: whereIngreso,
          include: {
            metodoPago: true,
            registradoPor: { select: { nombre: true } },
            proforma: {
              include: {
                cliente: { select: { nombre: true } },
              },
            },
          },
          orderBy: { fecha: 'desc' },
        });

        for (const ab of abonosProforma) {
          if (!isInRange(ab.fecha)) continue;
          const profId = ab.proforma?.id || ab.proformaId || '';
          movimientos.push({
            id: ab.id,
            abonoId: ab.id,
            proformaId: profId,
            proformaNumero: profId,
            tipo: 'ingreso',
            origen: 'proforma',
            fecha: ab.fecha,
            monto: Number(ab.monto),
            descripcion: `Cobro Proforma ${profId}`,
            referencia: ab.referencia || '',
            metodoPago: ab.metodoPago?.nombre || 'No especificado',
            metodoPagoId: ab.metodoPagoId,
            entidad: ab.proforma?.clienteNombre || ab.proforma?.cliente?.nombre || 'Cliente no especificado',
            usuario: ab.registradoPor?.nombre || '—',
            categoria: 'Ingresos Proforma',
          });
        }

        // Ingresos manuales
        const whereIngresoManual: any = {
          fecha: { gte, lte },
        };
        if (metodoPagoId) whereIngresoManual.metodoPagoId = String(metodoPagoId);

        const ingresosManuales = await db.ingreso.findMany({
          where: whereIngresoManual,
          include: {
            metodoPago: true,
            registradoPor: { select: { nombre: true } },
          },
          orderBy: { fecha: 'desc' },
        });

        for (const ing of ingresosManuales) {
          if (!isInRange(ing.fecha)) continue;
          const combinedFecha = new Date(ing.fecha);
          if (ing.createdAt) {
            const timeRef = new Date(ing.createdAt);
            combinedFecha.setUTCHours(timeRef.getUTCHours(), timeRef.getUTCMinutes(), timeRef.getUTCSeconds(), timeRef.getUTCMilliseconds());
          }

          movimientos.push({
            id: ing.id,
            ingresoId: ing.id,
            tipo: 'ingreso',
            origen: 'ingreso_manual',
            fecha: combinedFecha,
            monto: Number(ing.monto),
            descripcion: ing.concepto,
            concepto: ing.concepto,
            categoria: ing.categoria || 'Otros Ingresos',
            cliente: ing.cliente || '',
            notas: ing.notas || '',
            referencia: ing.notas || '',
            metodoPago: ing.metodoPago?.nombre || 'No especificado',
            metodoPagoId: ing.metodoPagoId,
            entidad: ing.cliente || ing.categoria || 'Ingreso manual',
            usuario: ing.registradoPor?.nombre || '—',
          });
        }
      }

      // 1.7 TRANSFERENCIAS entre cuentas (afectan origen como egreso y destino como ingreso)
      const whereTransferencia: any = {
        fecha: { gte, lte },
      };
      
      if (metodoPagoId) {
        whereTransferencia.OR = [
          { origenMetodoId: String(metodoPagoId) },
          { destinoMetodoId: String(metodoPagoId) },
        ];
      }

      const transferencias = await db.transferencia.findMany({
        where: whereTransferencia,
        include: {
          origenMetodo: true,
          destinoMetodo: true,
          registradoPor: { select: { nombre: true } },
        },
        orderBy: { fecha: 'desc' },
      });

      for (const t of transferencias) {
        if (!isInRange(t.fecha)) continue;
        const combinedFecha = new Date(t.fecha);
        if (t.createdAt) {
          const timeRef = new Date(t.createdAt);
          combinedFecha.setUTCHours(timeRef.getUTCHours(), timeRef.getUTCMinutes(), timeRef.getUTCSeconds(), timeRef.getUTCMilliseconds());
        }

        if (metodoPagoId) {
          const isOrigin = t.origenMetodoId === String(metodoPagoId);
          const isDest = t.destinoMetodoId === String(metodoPagoId);
          
          if (isOrigin && (!tipo || tipo === 'todos' || tipo === 'egreso')) {
            movimientos.push({
              id: `${t.id}-egreso`,
              transferenciaId: t.id,
              tipo: 'egreso',
              origen: 'transferencia',
              fecha: combinedFecha,
              monto: Number(t.monto),
              descripcion: `Transferencia enviada a ${t.destinoMetodo?.nombre || 'Cuenta Destino'}`,
              referencia: t.referencia || '',
              metodoPago: t.origenMetodo?.nombre || 'No especificado',
              metodoPagoId: t.origenMetodoId,
              entidad: 'Transferencia interna',
              usuario: t.registradoPor?.nombre || '—',
              categoria: 'Transferencias',
            });
          }
          if (isDest && (!tipo || tipo === 'todos' || tipo === 'ingreso')) {
            movimientos.push({
              id: `${t.id}-ingreso`,
              transferenciaId: t.id,
              tipo: 'ingreso',
              origen: 'transferencia',
              fecha: combinedFecha,
              monto: Number(t.monto),
              descripcion: `Transferencia recibida de ${t.origenMetodo?.nombre || 'Cuenta Origen'}`,
              referencia: t.referencia || '',
              metodoPago: t.destinoMetodo?.nombre || 'No especificado',
              metodoPagoId: t.destinoMetodoId,
              entidad: 'Transferencia interna',
              usuario: t.registradoPor?.nombre || '—',
              categoria: 'Transferencias',
            });
          }
        } else {
          if (!tipo || tipo === 'todos' || tipo === 'egreso') {
            movimientos.push({
              id: `${t.id}-egreso`,
              transferenciaId: t.id,
              tipo: 'egreso',
              origen: 'transferencia',
              fecha: combinedFecha,
              monto: Number(t.monto),
              descripcion: `Transferencia enviada a ${t.destinoMetodo?.nombre || 'Cuenta Destino'}`,
              referencia: t.referencia || '',
              metodoPago: t.origenMetodo?.nombre || 'No especificado',
              metodoPagoId: t.origenMetodoId,
              entidad: 'Transferencia interna',
              usuario: t.registradoPor?.nombre || '—',
              categoria: 'Transferencias',
            });
          }
          if (!tipo || tipo === 'todos' || tipo === 'ingreso') {
            movimientos.push({
              id: `${t.id}-ingreso`,
              transferenciaId: t.id,
              tipo: 'ingreso',
              origen: 'transferencia',
              fecha: combinedFecha,
              monto: Number(t.monto),
              descripcion: `Transferencia recibida de ${t.origenMetodo?.nombre || 'Cuenta Origen'}`,
              referencia: t.referencia || '',
              metodoPago: t.destinoMetodo?.nombre || 'No especificado',
              metodoPagoId: t.destinoMetodoId,
              entidad: 'Transferencia interna',
              usuario: t.registradoPor?.nombre || '—',
              categoria: 'Transferencias',
            });
          }
        }
      }

      // 2. EGRESOS — Gastos
      if (!tipo || tipo === 'todos' || tipo === 'egreso') {
        const periodo = balancePeriod(desdeStr, hastaStr);
        const omitidos = await gastosConciliadosEnCompras(db, periodo.calendar);
        const whereGasto: Prisma.GastoWhereInput = {
          fecha: periodo.calendar, id: { notIn: omitidos },
        };
        if (metodoPagoId) whereGasto.metodoPagoId = String(metodoPagoId);

        const gastos = await db.gasto.findMany({
          where: whereGasto,
          include: {
            metodoPago: true,
            registradoPor: { select: { nombre: true } },
          },
          orderBy: { fecha: 'desc' },
        });

        for (const g of gastos) {
          if (!isInRange(g.fecha)) continue;
          const combinedFecha = new Date(g.fecha);
          if (g.createdAt) {
            const timeRef = new Date(g.createdAt);
            combinedFecha.setUTCHours(timeRef.getUTCHours(), timeRef.getUTCMinutes(), timeRef.getUTCSeconds(), timeRef.getUTCMilliseconds());
          }

          const cat = (g.categoria || '').toLowerCase();
          const isNom = cat === 'nomina' || cat === 'nominas' || cat === 'recursos_humanos';

          movimientos.push({
            id: g.id,
            gastoId: g.id,
            tipo: 'egreso',
            origen: isNom ? 'pago_nomina' : 'gasto',
            fecha: combinedFecha,
            monto: Number(g.monto),
            descripcion: g.concepto,
            concepto: g.concepto,
            proveedor: g.proveedor || '',
            notas: g.notas || '',
            referencia: g.notas || '',
            metodoPago: g.metodoPago?.nombre || 'No especificado',
            metodoPagoId: g.metodoPagoId,
            entidad: g.proveedor || (isNom ? 'Personal' : g.categoria || ''),
            usuario: g.registradoPor?.nombre || '—',
            categoria: isNom ? 'Nómina y Anticipos' : (g.categoria || 'Varios'),
          });
        }

        // 3. EGRESOS — AbonoCompra
        const whereAbono: any = {
          fecha: { gte, lte },
        };
        if (metodoPagoId) whereAbono.metodoPagoId = String(metodoPagoId);

        const abonosCompra = await db.abonoCompra.findMany({
          where: whereAbono,
          include: {
            metodoPago: true,
            registradoPor: { select: { nombre: true } },
            ordenCompra: {
              include: {
                proveedor: { select: { nombre: true } },
                cuentaPorPagar: {
                  select: { id: true, montoTotal: true, montoPagado: true, saldo: true },
                },
              },
            },
          },
          orderBy: { fecha: 'desc' },
        });

        for (const ab of abonosCompra) {
          if (!isInRange(ab.fecha)) continue;
          const ref = ab.referencia || '';
          const esPagoAjuste = /ajuste por edición/i.test(ref);
          const cxp = ab.ordenCompra?.cuentaPorPagar;
          const baseDesc = esPagoAjuste
            ? `Pago ajuste OC ${ab.ordenCompra?.numero || ''}`
            : `Pago OC ${ab.ordenCompra?.numero || ''}`;
          movimientos.push({
            id: ab.id,
            abonoId: ab.id,
            ordenCompraId: ab.ordenCompraId,
            ordenNumero: ab.ordenCompra?.numero || '',
            cxpId: cxp ? cxp.id : null,
            tipo: 'egreso',
            origen: 'orden_compra',
            fecha: ab.fecha,
            monto: Number(ab.monto),
            descripcion: ref ? `${baseDesc} — ${ref}`.trim() : baseDesc,
            referencia: ref,
            metodoPago: ab.metodoPago?.nombre || 'No especificado',
            metodoPagoId: ab.metodoPagoId,
            entidad: ab.ordenCompra?.proveedor?.nombre || 'Sin proveedor',
            usuario: ab.registradoPor?.nombre || '—',
            ordenTotal: cxp ? Number(cxp.montoTotal) : null,
            ordenSaldo: cxp ? Number(cxp.saldo) : null,
            esPagoAjuste,
            categoria: 'Compras',
          });
        }

        // 3.5 EGRESOS — Anticipos y Nomina
        // Los anticipos sin método aparecen solo en la vista general.
        const anticipos = metodoPagoId ? [] : await db.egreso.findMany({
          where: {
            tipo: 'ANTICIPO',
            fecha: { gte, lte }
          },
          include: { empleado: { select: { nombre: true } } }
        });

        for (const ant of anticipos) {
          if (!isInRange(ant.fecha)) continue;
          movimientos.push({
            id: ant.id,
            anticipoId: ant.id,
            empleadoId: ant.empleadoId,
            empleadoNombre: ant.empleado?.nombre || '',
            motivo: ant.motivo || '',
            tipo: 'egreso',
            origen: 'anticipo_empleado',
            fecha: ant.fecha,
            monto: Number(ant.monto),
            descripcion: `Anticipo de Sueldo - ${ant.empleado?.nombre || 'Sin nombre'}`,
            referencia: ant.motivo || '',
            metodoPago: 'No especificado',
            metodoPagoId: null,
            entidad: ant.empleado?.nombre || 'Personal',
            usuario: '—',
            categoria: 'Nómina y Anticipos',
          });
        }

        // 4. EGRESOS — Saldos pendientes de órdenes de compra (compromiso, no caja)
        if (!metodoPagoId) {
          const cxpPendientes = await db.cuentaPorPagar.findMany({
            where: {
              saldo: { gt: 0.01 },
              ordenCompra: {
                estado: { in: ['aprobada', 'parcialmente_recibida'] },
                fecha: { gte, lte },
              },
            },
            include: {
              ordenCompra: {
                include: { proveedor: { select: { nombre: true } } },
              },
            },
          });

          for (const cxp of cxpPendientes) {
            const oc = cxp.ordenCompra;
            if (!oc || !isInRange(oc.fecha)) continue;
            const saldo = Number(cxp.saldo);
            const total = Number(cxp.montoTotal);
            movimientos.push({
              id: `cxp-saldo-${cxp.id}`,
              cxpId: cxp.id,
              ordenCompraId: oc.id,
              ordenNumero: oc.numero,
              tipo: 'egreso',
              origen: 'cuenta_por_pagar',
              fecha: oc.fecha,
              monto: saldo,
              descripcion: `Saldo pendiente OC ${oc.numero}`,
              referencia: `Total orden $${total.toFixed(2)} — aún por pagar`,
              metodoPago: 'Cuenta por pagar',
              metodoPagoId: null,
              entidad: oc.proveedor?.nombre || 'Sin proveedor',
              usuario: '—',
              esCompromiso: true,
              ordenTotal: total,
              ordenSaldo: saldo,
            });
          }
        }
      }

      // Sort unified by date descending
      movimientos.sort((a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime());

      // Compute KPIs (caja + compromisos OC pendientes)
      const movCaja = movimientos.filter((m) => !m.esCompromiso);
      const compromisos = movimientos.filter((m) => m.esCompromiso);
      const sumarMontos = (lista: Movimiento[]) => roundMoney(lista.reduce((s, m) => s + m.monto, 0));
      const totalIngresos = sumarMontos(movCaja.filter(m => m.tipo === 'ingreso'));
      const totalEgresosCaja = sumarMontos(movCaja.filter(m => m.tipo === 'egreso'));
      const totalCompromisos = sumarMontos(compromisos);
      const totalEgresos = roundMoney(totalEgresosCaja + totalCompromisos);

      return {
        movimientos,
        kpi: {
          totalIngresos,
          totalEgresos,
          totalEgresosCaja,
          totalCompromisos,
          balance: roundMoney(totalIngresos - totalEgresos),
          conteo: movimientos.length,
        },
      };
  }

  // --- REPORTES FINANCIEROS Y OPERATIVOS DEL DASHBOARD REDISEÑADO ---

  async getDashboardSummary(req: Request, res: Response): Promise<Response> {
    try {
      const hoy = new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10);
      const porDefecto = new Date(Date.parse(hoy) - 29 * 86400000).toISOString().slice(0, 10);
      let period;
      try {
        period = balancePeriod(req.query.desde || porDefecto, req.query.hasta || hoy);
      } catch {
        return res.status(400).json({ success: false, error: { message: 'Indica un período válido.' } });
      }
      const desdeDate = period.timestamps.gte;
      const hastaLimit = new Date(period.timestamps.lt.getTime() - 1);
      const previous = previousPeriod(period);

      // 1. Usuarios y actividades
      const dbUsers = await prisma.user.findMany({
        where: { estado: 'activo' },
        select: { 
          id: true, 
          nombre: true, 
          username: true, 
          rol: true, 
          empleadoId: true,
          empleado: { select: { foto: true } }
        }
      });

      const userIds = dbUsers.map(u => u.id);
      const latestTaskByUser: Record<string, { id: string; titulo: string; estado: string; prioridad: string } | null> = {};
      const lastActionByUser: Record<string, { fecha: Date; accion: string; modulo: string; detalle: string } | null> = {};
      const taskCountByUser: Record<string, number> = {};

      if (userIds.length > 0) {
        // Fetch active tasks in batch
        const allActiveAssignments = await prisma.tareaAsignacion.findMany({
          where: {
            userId: { in: userIds },
            tarea: { estado: { in: ['pendiente', 'en_progreso'] } }
          },
          select: {
            userId: true,
            tarea: {
              select: { id: true, titulo: true, estado: true, prioridad: true, fechaCreacion: true }
            }
          }
        });

        const latestTaskTimeByUser: Record<string, number> = {};
        for (const assign of allActiveAssignments) {
          const uid = assign.userId;
          taskCountByUser[uid] = (taskCountByUser[uid] || 0) + 1;
          const task = assign.tarea;
          const taskTime = new Date(task.fechaCreacion).getTime();
          if (!latestTaskByUser[uid] || taskTime > latestTaskTimeByUser[uid]) {
            latestTaskByUser[uid] = {
              id: task.id,
              titulo: task.titulo,
              estado: task.estado,
              prioridad: task.prioridad
            };
            latestTaskTimeByUser[uid] = taskTime;
          }
        }

        // Fetch last actions in batch using PostgreSQL native DISTINCT ON
        const lastActionsRaw = await prisma.$queryRaw<any[]>`
          SELECT DISTINCT ON (user_id) user_id as "userId", fecha, accion, modulo, detalle
          FROM audit_logs
          WHERE user_id IN (${Prisma.join(userIds)})
          ORDER BY user_id, fecha DESC
        `;

        for (const action of lastActionsRaw) {
          lastActionByUser[action.userId] = {
            fecha: action.fecha,
            accion: action.accion,
            modulo: action.modulo,
            detalle: action.detalle
          };
        }
      }

      const usersActivity = dbUsers.map(u => {
        const fotoRaw = u.empleado?.foto?.trim();
        let fotoUrl: string | null = fotoRaw || null;
        if (fotoRaw && u.empleadoId && fotoRaw.startsWith('data:image/')) {
          fotoUrl = `/api/empleados/${u.empleadoId}/foto`;
        }
        return {
          id: u.id,
          nombre: u.nombre,
          username: u.username,
          rol: u.rol,
          empleadoId: u.empleadoId,
          foto: fotoUrl,
          activeTask: latestTaskByUser[u.id] || null,
          pendingTasksCount: taskCountByUser[u.id] || 0,
          lastAction: lastActionByUser[u.id] || null
        };
      });

      // 2. Cola de impresión
      const currentPrintingJob = await prisma.impresionJob.findFirst({
        where: { status: { in: ['Imprimiendo', 'Pausado', 'Listo'] } },
        select: {
          id: true,
          name: true,
          client: true,
          width: true,
          height: true,
          copies: true,
          responsible: true,
          status: true,
          elapsedSeconds: true,
          format: true,
          urgency: true,
          notes: true,
          fileUrl: true,
          proyectoNombre: true,
          proyectoId: true,
          startTime: true
        }
      });

      const printQueue = await prisma.impresionJob.findMany({
        where: { status: 'En espera' },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        take: 5,
        select: {
          id: true,
          name: true,
          client: true,
          width: true,
          height: true,
          copies: true,
          responsible: true,
          status: true,
          elapsedSeconds: true,
          format: true,
          urgency: true,
          notes: true,
          fileUrl: true,
          proyectoNombre: true,
          proyectoId: true,
          startTime: true
        }
      });

      // 3. Proformas en el período
      const proformas = await prisma.proforma.findMany({
        where: { fecha: period.calendar },
        include: { items: true }
      });

      let totalFacturado = 0;
      let porAprobarCount = 0;
      let rechazadasCount = 0;
      let aprobadasCount = 0;
      let pagadasCount = 0;

      for (const prof of proformas) {
        const sub = prof.items.reduce((s, item) => s + Number(item.cantidad || 0) * Number(item.precioUnitario || 0), 0);
        const total = sub * (1 + Number(prof.iva || 0.12));
        totalFacturado += total;

        if (prof.estado === 'Pendiente') porAprobarCount++;
        else if (prof.estado === 'Rechazada') rechazadasCount++;
        else if (prof.estado === 'Aprobada') aprobadasCount++;
        else if (prof.estado === 'Pagada') pagadasCount++;
      }

      // 4. Proyectos y fases
      const proyectos = await prisma.proyecto.findMany({
        where: {
          OR: [
            { fechaCreacion: { gte: desdeDate, lte: hastaLimit } },
            { estado: 'ACTIVO' }
          ]
        },
        select: { id: true, nombre: true, faseActual: true, progreso: true, estado: true, clienteNombre: true, responsable: true, requiereInstalacion: true }
      });

      // Calcular dinero pendiente de cobro de proformas (Aprobadas)
      const approvedProformas = await prisma.proforma.findMany({
        where: { estado: 'Aprobada' },
        include: { items: true, abonos: true }
      });
      let totalProformasPendienteCobro = 0;
      for (const prof of approvedProformas) {
        const sub = prof.items.reduce((s, item) => s + Number(item.cantidad || 0) * Number(item.precioUnitario || 0), 0);
        const total = sub * (1 + Number(prof.iva || 0.12));
        const totalAbonos = prof.abonos.reduce((s, ab) => s + Number(ab.monto), 0);
        const saldo = total - totalAbonos;
        if (saldo > 0.01) {
          totalProformasPendienteCobro += saldo;
        }
      }

      // Calcular dinero pendiente de cuentas por pagar
      const allCxPPendientes = await prisma.cuentaPorPagar.findMany({
        where: { saldo: { gt: 0.01 } },
        select: { saldo: true }
      });
      const totalCxPPendientes = allCxPPendientes.reduce((sum, c) => sum + Number(c.saldo), 0);

      const proyectosFaseCount = {
        DISENIO: 0,
        APROBACION: 0,
        PRODUCCION: 0,
        INSTALACION: 0,
        COMPLETADO: 0
      };

      for (const proy of proyectos) {
        const fase = proy.faseActual as keyof typeof proyectosFaseCount;
        if (proyectosFaseCount[fase] !== undefined) {
          proyectosFaseCount[fase]++;
        }
      }

      // La distribución, los indicadores y la serie diaria comparten el mismo cálculo de caja.
      const { totalIngresos, totalEgresos, totalIngresosPrev, totalEgresosPrev,
        dailyData, egresosDistribucion, anticiposPeriodo, nomina, movimientosCaja, gastosIncluidosEnCompras } = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return dashboardCash(tx, period);
      }, { isolationLevel: 'RepeatableRead', timeout: 30000 });

      const relaciones = { metodoPago: true, registradoPor: { select: { nombre: true } } } as const;
      const [abonosProforma, dbIngresos, dbGastos, abonosCompra] = await Promise.all([
        prisma.abonoProforma.findMany({
          where: { fecha: period.payments },
          include: { ...relaciones, proforma: { select: { id: true, clienteNombre: true } } },
        }),
        prisma.ingreso.findMany({ where: { fecha: period.calendar }, include: relaciones, orderBy: { fecha: 'desc' }, take: 5 }),
        prisma.gasto.findMany({ where: { fecha: period.calendar, id: { notIn: gastosIncluidosEnCompras } }, include: relaciones, orderBy: { fecha: 'desc' }, take: 5 }),
        prisma.abonoCompra.findMany({
          where: { fecha: period.payments },
          include: { ...relaciones, ordenCompra: { select: { numero: true, proveedor: { select: { nombre: true } } } } },
        }),
      ]);

      interface Movement {
        id: string;
        tipo: 'ingreso' | 'egreso';
        origen: 'proforma' | 'gasto' | 'orden_compra' | 'anticipo' | 'ingreso_manual';
        fecha: Date;
        monto: number;
        descripcion: string;
        referencia: string;
        metodoPago: string;
        entidad: string;
        usuario: string;
      }

      const recentMovements: Movement[] = [];

      // Incomes
      for (const ab of abonosProforma) {
        if (!paymentInPeriod(ab.fecha, period)) continue;
        const monto = Number(ab.monto);
        recentMovements.push({
          id: ab.id,
          tipo: 'ingreso',
          origen: 'proforma',
          fecha: ab.fecha,
          monto,
          descripcion: `Cobro Proforma ${ab.proforma?.id || ab.proformaId || ''}`,
          referencia: ab.referencia || '',
          metodoPago: ab.metodoPago?.nombre || 'No especificado',
          entidad: ab.proforma?.clienteNombre || 'Cliente no especificado',
          usuario: ab.registradoPor?.nombre || '—',
        });
      }

      // Manual Incomes
      for (const ing of dbIngresos) {
        const monto = Number(ing.monto);
        recentMovements.push({
          id: ing.id,
          tipo: 'ingreso',
          origen: 'ingreso_manual',
          fecha: ing.fecha,
          monto,
          descripcion: ing.concepto,
          referencia: ing.notas || '',
          metodoPago: ing.metodoPago?.nombre || 'No especificado',
          entidad: ing.cliente || ing.categoria || 'Otros',
          usuario: ing.registradoPor?.nombre || '—',
        });
      }

      // Expenses - General Gastos
      for (const g of dbGastos) {
        const monto = Number(g.monto);
        recentMovements.push({
          id: g.id,
          tipo: 'egreso',
          origen: 'gasto',
          fecha: g.fecha,
          monto,
          descripcion: g.concepto,
          referencia: '',
          metodoPago: g.metodoPago?.nombre || 'No especificado',
          entidad: g.proveedor || g.categoria || '',
          usuario: g.registradoPor?.nombre || '—',
        });
      }

      // Expenses - OC Payments
      for (const ab of abonosCompra) {
        if (!paymentInPeriod(ab.fecha, period)) continue;
        const monto = Number(ab.monto);
        const ref = ab.referencia || '';
        const esPagoAjuste = /ajuste por edición/i.test(ref);
        const baseDesc = esPagoAjuste
          ? `Pago ajuste OC ${ab.ordenCompra?.numero || ''}`
          : `Pago OC ${ab.ordenCompra?.numero || ''}`;
        recentMovements.push({
          id: ab.id,
          tipo: 'egreso',
          origen: 'orden_compra',
          fecha: ab.fecha,
          monto,
          descripcion: baseDesc,
          referencia: ref,
          metodoPago: ab.metodoPago?.nombre || 'No especificado',
          entidad: ab.ordenCompra?.proveedor?.nombre || 'Sin proveedor',
          usuario: ab.registradoPor?.nombre || '—',
        });
      }

      for (const a of anticiposPeriodo) {
        recentMovements.push({
          id: a.id, tipo: 'egreso', origen: 'anticipo', fecha: a.fecha, monto: Number(a.monto),
          descripcion: 'Anticipo de personal', referencia: '', metodoPago: 'Sin especificar', entidad: '', usuario: '—',
        });
      }

      const prevCxP = await prisma.cuentaPorPagar.findMany({
        where: {
          ordenCompra: {
            fecha: previous.calendar
          }
        },
        select: { saldo: true }
      });
      const totalCxPPrev = prevCxP.reduce((sum, c) => sum + Number(c.saldo), 0);

      const balancePrev = totalIngresosPrev - totalEgresosPrev;

      const prevProformas = await prisma.proforma.findMany({
        where: { fecha: previous.calendar, estado: 'Aprobada' },
        include: { items: true, abonos: true }
      });
      let totalProformasPendienteCobroPrev = 0;
      for (const prof of prevProformas) {
        const sub = prof.items.reduce((s, item) => s + Number(item.cantidad || 0) * Number(item.precioUnitario || 0), 0);
        const total = sub * (1 + Number(prof.iva || 0.12));
        const totalAbonos = prof.abonos.reduce((s, ab) => s + Number(ab.monto), 0);
        const saldo = total - totalAbonos;
        if (saldo > 0.01) {
          totalProformasPendienteCobroPrev += saldo;
        }
      }

      const pctChange = (curr: number, prev: number) => {
        if (prev === 0) return null;
        return Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(1));
      };

      const changeBalance = pctChange(totalIngresos - totalEgresos, balancePrev);
      const changeIngresos = pctChange(totalIngresos, totalIngresosPrev);
      const changeEgresos = pctChange(totalEgresos, totalEgresosPrev);
      const changeProformasPendienteCobro = pctChange(totalProformasPendienteCobro, totalProformasPendienteCobroPrev);
      const changeCxPPendientes = pctChange(totalCxPPendientes, totalCxPPrev);

      // 4. Quick Summary Counts
      const ocsPendientesCount = await prisma.ordenCompra.count({
        where: {
          OR: [
            { estado: 'pendiente_aprobacion' },
            { estadoPago: { in: ['sin_pagar', 'pago_parcial'] } }
          ]
        }
      });
      const proformasAprobadasCount = await prisma.proforma.count({
        where: { estado: 'Aprobada' }
      });
      const tareasPendientesCount = await prisma.tarea.count({
        where: { estado: { in: ['pendiente', 'en_progreso'] } }
      });

      // Sort and slice top 5
      recentMovements.sort((a, b) => b.fecha.getTime() - a.fecha.getTime());
      const top5Movements = recentMovements.slice(0, 5);

      return res.status(200).json({
        success: true,
        data: {
          periodo: { desde: period.desde, hasta: period.hasta },
          kpi: {
            ingresos: totalIngresos,
            egresos: totalEgresos,
            balance: roundMoney(totalIngresos - totalEgresos),
            proformasTotal: proformas.length,
            proformasMonto: totalFacturado,
            porAprobar: porAprobarCount,
            rechazadas: rechazadasCount,
            aprobadas: aprobadasCount,
            pagadas: pagadasCount,
            proyectosActivos: proyectos.filter(p => p.estado === 'ACTIVO').length,
            totalProformasPendienteCobro,
            totalCxPPendientes,
            changeBalance,
            changeIngresos,
            changeEgresos,
            changeProformasPendienteCobro,
            changeCxPPendientes
          },
          usersActivity,
          currentPrintingJob,
          printQueue,
          proyectosActivos: proyectos,
          proformas: proformas.map(p => {
            const sub = p.items.reduce((s, item) => s + Number(item.cantidad || 0) * Number(item.precioUnitario || 0), 0);
            const total = sub * (1 + Number(p.iva || 0.12));
            return {
              id: p.id,
              fecha: p.fecha.toISOString().split('T')[0],
              clienteNombre: p.clienteNombre,
              estado: p.estado,
              total
            };
          }),
          proyectosFaseCount,
          recentMovements: top5Movements.map(m => ({ ...m, dia: getEcuadorDateString(m.fecha) })),
          nomina,
          dailyData,
          egresosDistribucion,
          movimientosCaja,
          quickSummary: {
            ocsPendientes: ocsPendientesCount,
            proformasAprobadas: proformasAprobadasCount,
            tareasPendientes: tareasPendientesCount
          }
        }
      });
    } catch (error) {
      console.error('[reportes/dashboard-summary]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al generar resumen consolidado del dashboard' } });
    }
  }

  // --- INGRESO MANUAL CRUD ---

  async listIngresos(req: Request, res: Response): Promise<Response> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 25;
      const search = (req.query.search as string || '').toLowerCase();
      const metodoPagoIdFiltro = req.query.metodoPagoId as string || '';
      const startDateFiltro = req.query.startDate as string || '';
      const endDateFiltro = req.query.endDate as string || '';

      const where: any = {};
      if (metodoPagoIdFiltro) where.metodoPagoId = metodoPagoIdFiltro;
      
      if (startDateFiltro || endDateFiltro) {
        where.fecha = {};
        if (startDateFiltro) where.fecha.gte = parseEcuadorStartDate(startDateFiltro);
        if (endDateFiltro) where.fecha.lte = parseEcuadorEndDate(endDateFiltro);
      }

      if (search) {
        where.OR = [
          { concepto: { contains: search, mode: 'insensitive' } },
          { notas: { contains: search, mode: 'insensitive' } },
          { cliente: { contains: search, mode: 'insensitive' } },
        ];
      }

      const [ingresos, totalCount] = await Promise.all([
        prisma.ingreso.findMany({
          where,
          include: {
            metodoPago: true,
            registradoPor: { select: { id: true, nombre: true } },
          },
          orderBy: { fecha: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.ingreso.count({ where }),
      ]);

      const data = ingresos.map(ing => ({
        ...ing,
        monto: Number(ing.monto),
      }));

      return res.status(200).json({
        success: true,
        data,
        pagination: { totalCount, totalPages: Math.ceil(totalCount / limit), currentPage: page, limit }
      });
    } catch (error) {
      console.error('[ingresos/list]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al obtener ingresos' } });
    }
  }

  async createIngreso(req: Request, res: Response): Promise<Response> {
    try {
      const b = req.body || {};
      if (!b.concepto || !b.fecha || b.monto === undefined || !b.metodoPagoId) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Concepto, fecha, monto y método de pago son requeridos' } });
      }

      // Verificar si la fecha cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(parseGastoFecha(b.fecha));
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden registrar ingresos en un período cerrado (${fi} al ${ff}). Elimine el cierre de caja primero.` } });
      }

      const id = await nextIngresoId();
      const registradoPorUserId = (req as { user?: { id?: string } }).user?.id || null;

      const ingreso = await prisma.ingreso.create({
        data: {
          id,
          concepto: b.concepto,
          categoria: b.categoria ?? 'Otros',
          fecha: parseGastoFecha(b.fecha),
          monto: Number(b.monto),
          cliente: b.cliente ?? '',
          notas: b.notas ?? '',
          metodoPagoId: b.metodoPagoId,
          registradoPorUserId,
        },
        include: { metodoPago: true },
      });

      return res.status(201).json({ success: true, data: { ...ingreso, monto: Number(ingreso.monto) } });
    } catch (error) {
      console.error('[ingresos/create]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al registrar ingreso' } });
    }
  }

  async updateIngreso(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      if (String(id).startsWith('reembolso-compra:')) return res.status(409).json({ success: false, error: { message: 'Este ingreso pertenece a una anulación auditada. Registra un movimiento compensatorio para corregirlo y conserva su historial.' } });
      const b = req.body || {};

      if (!b.concepto || !b.fecha || b.monto === undefined || !b.metodoPagoId) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Concepto, fecha, monto y método de pago son requeridos' } });
      }

      // Verificar si la fecha cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(parseGastoFecha(b.fecha));
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden editar ingresos en un período cerrado (${fi} al ${ff}).` } });
      }

      // Verificar el ingreso original también por si cambiaron de fecha a un periodo cerrado
      const existente = await prisma.ingreso.findUnique({ where: { id: String(id) } });
      if (!existente) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Ingreso no encontrado' } });
      }
      const cierreBloqueanteExistente = await findCierreThatCovers(existente.fecha);
      if (cierreBloqueanteExistente) {
        const fi = cierreBloqueanteExistente.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueanteExistente.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden editar ingresos registrados originalmente en un período cerrado (${fi} al ${ff}).` } });
      }

      const ingreso = await prisma.ingreso.update({
        where: { id: String(id) },
        data: {
          concepto: b.concepto,
          categoria: b.categoria ?? 'Otros',
          fecha: parseGastoFecha(b.fecha),
          monto: Number(b.monto),
          cliente: b.cliente ?? '',
          notas: b.notas ?? '',
          metodoPagoId: b.metodoPagoId,
        },
        include: { metodoPago: true },
      });

      return res.status(200).json({ success: true, data: { ...ingreso, monto: Number(ingreso.monto) } });
    } catch (error) {
      console.error('[ingresos/update]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al actualizar ingreso' } });
    }
  }

  async removeIngreso(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      if (String(id).startsWith('reembolso-compra:')) return res.status(409).json({ success: false, error: { message: 'Este ingreso pertenece a una anulación auditada. Registra un movimiento compensatorio para corregirlo y conserva su historial.' } });
      const existente = await prisma.ingreso.findUnique({ where: { id: String(id) } });
      if (!existente) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Ingreso no encontrado' } });
      }

      // Verificar si cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(existente.fecha);
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden eliminar ingresos en un período cerrado (${fi} al ${ff}).` } });
      }

      await prisma.ingreso.delete({ where: { id: String(id) } });
      return res.status(200).json({ success: true, data: { id } });
    } catch (error) {
      console.error('[ingresos/remove]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar ingreso' } });
    }
  }

  // --- TRANSFERENCIA CRUD ---

  async listTransferencias(req: Request, res: Response): Promise<Response> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 25;
      const search = (req.query.search as string || '').toLowerCase();
      const originId = req.query.origenMetodoId as string || '';
      const destId = req.query.destinoMetodoId as string || '';
      const startDateFiltro = req.query.startDate as string || '';
      const endDateFiltro = req.query.endDate as string || '';

      const where: any = {};
      if (originId) where.origenMetodoId = originId;
      if (destId) where.destinoMetodoId = destId;
      
      if (startDateFiltro || endDateFiltro) {
        where.fecha = {};
        if (startDateFiltro) where.fecha.gte = parseEcuadorStartDate(startDateFiltro);
        if (endDateFiltro) where.fecha.lte = parseEcuadorEndDate(endDateFiltro);
      }

      if (search) {
        where.referencia = { contains: search, mode: 'insensitive' };
      }

      const [transferencias, totalCount] = await Promise.all([
        prisma.transferencia.findMany({
          where,
          include: {
            origenMetodo: true,
            destinoMetodo: true,
            registradoPor: { select: { id: true, nombre: true } },
          },
          orderBy: { fecha: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.transferencia.count({ where }),
      ]);

      const data = transferencias.map(t => ({
        ...t,
        monto: Number(t.monto),
      }));

      return res.status(200).json({
        success: true,
        data,
        pagination: { totalCount, totalPages: Math.ceil(totalCount / limit), currentPage: page, limit }
      });
    } catch (error) {
      console.error('[transferencias/list]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al obtener transferencias' } });
    }
  }

  async createTransferencia(req: Request, res: Response): Promise<Response> {
    try {
      const b = req.body || {};
      if (!b.origenMetodoId || !b.destinoMetodoId || b.monto === undefined || !b.fecha) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Cuenta origen, cuenta destino, monto y fecha son requeridos' } });
      }

      if (b.origenMetodoId === b.destinoMetodoId) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'La cuenta origen y destino deben ser diferentes' } });
      }

      if (Number(b.monto) <= 0) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'El monto de la transferencia debe ser mayor a cero' } });
      }

      // Verificar si la fecha cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(parseGastoFecha(b.fecha));
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden registrar transferencias en un período cerrado (${fi} al ${ff}).` } });
      }

      const id = await nextTransferenciaId();
      const registradoPorUserId = (req as { user?: { id?: string } }).user?.id || null;

      const transferencia = await prisma.transferencia.create({
        data: {
          id,
          origenMetodoId: b.origenMetodoId,
          destinoMetodoId: b.destinoMetodoId,
          monto: Number(b.monto),
          fecha: parseGastoFecha(b.fecha),
          referencia: b.referencia ?? '',
          registradoPorUserId,
        },
        include: { origenMetodo: true, destinoMetodo: true },
      });

      return res.status(201).json({ success: true, data: { ...transferencia, monto: Number(transferencia.monto) } });
    } catch (error) {
      console.error('[transferencias/create]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al registrar transferencia' } });
    }
  }

  async removeTransferencia(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      const existente = await prisma.transferencia.findUnique({ where: { id: String(id) } });
      if (!existente) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Transferencia no encontrada' } });
      }

      // Verificar si cae en un período cerrado
      const cierreBloqueante = await findCierreThatCovers(existente.fecha);
      if (cierreBloqueante) {
        const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
        const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
        return res.status(403).json({ success: false, error: { code: 'PERIODO_CERRADO', message: `No se pueden eliminar transferencias en un período cerrado (${fi} al ${ff}).` } });
      }

      await prisma.transferencia.delete({ where: { id: String(id) } });
      return res.status(200).json({ success: true, data: { id } });
    } catch (error) {
      console.error('[transferencias/remove]', error);
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar transferencia' } });
    }
  }

  async testDebug(req: Request, res: Response): Promise<Response> {
    try {
      // Trace exacta del cálculo para julio 2026
      const nominas = await prisma.nominaRegistro.findMany({
        where: {
          fechaInicio: { gte: new Date('2026-07-01'), lte: new Date('2026-07-31') },
          diasLaborados: { gt: 0 }
        },
        include: { empleado: { select: { nombre: true, cargo: true } } }
      });

      const trace = nominas.map(n => {
        const ingObj: any = n.ingresos ? (typeof n.ingresos === 'string' ? JSON.parse(n.ingresos as string) : n.ingresos) : {};
        const egrObj: any = n.egresos ? (typeof n.egresos === 'string' ? JSON.parse(n.egresos as string) : n.egresos) : {};

        const ingVal = Object.values(ingObj).reduce((sum: number, v: any) => sum + (typeof v === 'number' ? v : (typeof v === 'string' ? Number(v) || 0 : 0)), 0) as number;
        const egrVal = Object.values(egrObj).reduce((sum: number, v: any) => sum + (typeof v === 'number' ? v : (typeof v === 'string' ? Number(v) || 0 : 0)), 0) as number;
        const iessVal = Number(egrObj.iess) || 0;
        const neto = ingVal - egrVal;
        const netoPositivo = Math.max(0, neto);
        const costoLaboral = netoPositivo + iessVal;

        return {
          empleado: n.empleado?.nombre,
          diasLaborados: n.diasLaborados,
          sueldoDiario: (n as any).sueldoDiario,
          ingObj_raw: ingObj,
          egrObj_raw: egrObj,
          ingVal,
          egrVal,
          iessVal,
          neto,
          netoPositivo,
          costoLaboral,
          gastosPorMes_JUL: costoLaboral
        };
      });

      const totalGastosPorMesJUL = trace.reduce((s, t) => s + t.costoLaboral, 0);

      return res.status(200).json({
        success: true,
        descripcion: 'Traza exacta del cálculo gastosPorMes para Julio 2026',
        nominas_activas_julio: trace,
        total_gastosPorMes_JUL: totalGastosPorMesJUL
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  async getBalancesReport(req: Request, res: Response): Promise<Response> {
    let period;
    try { period = balancePeriod(req.query.desde, req.query.hasta); }
    catch (error: any) { return res.status(400).json({ success:false, error:{message:error.message} }); }
    try {
      const data = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return balancesForDisplay(await getBalancesReportData(tx, period));
      }, { isolationLevel: 'RepeatableRead', timeout: 30000 });
      return res.status(200).json({success:true,data});
    } catch (error) {
      console.error('[finanzas/reportes/balances]', error);
      return res.status(500).json({ success:false, error:{message:'Error al generar reporte de balances'} });
    }
  }
}
