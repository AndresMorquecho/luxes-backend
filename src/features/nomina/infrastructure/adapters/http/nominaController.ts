import { Request, Response } from 'express';
import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import { prisma } from '../../../../../config/prismaClient.js';
import { safeUnlinkFile } from '../../../../../shared/utils/pathSafetyHelper.js';
import { assertActiveEmployees } from '../../../../../shared/services/activeAssignments.js';
import { calcularRol, money, permisoUSD, presentarRol, type PayrollRow } from '../../../application/payrollCalculation.js';
import { abrirQuincenaActual, leerRoles } from '../../../application/payrollRead.js';
import {
  calcDiasLaborables,
  normalizeFeriados,
} from '../../../../../shared/utils/nominaPeriodoHelpers.js';
import {
  loadSbuVigente,
} from '../../../../../shared/utils/decimosEcuadorHelpers.js';

const toDateOnly = (value: string | Date): Date => {
  const str = typeof value === 'string' ? value : value.toISOString().split('T')[0];
  return new Date(`${str}T00:00:00.000Z`);
};

const formatDateOnly = (value: Date): string => value.toISOString().split('T')[0];

async function loadPeriodoFeriados(fInicio: Date, fFin: Date): Promise<ReturnType<typeof normalizeFeriados>> {
  try {
    const config = await (prisma as any).nominaPeriodoConfig?.findUnique?.({
      where: {
        fechaInicio_fechaFin: {
          fechaInicio: fInicio,
          fechaFin: fFin,
        },
      },
    });
    return normalizeFeriados(config?.feriados);
  } catch {
    return [];
  }
}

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

function toGastoDate(f: string | Date | undefined): Date {
  if (!f) return new Date();
  if (typeof f === 'string') {
    const datePart = f.split('T')[0];
    return new Date(`${datePart}T12:00:00.000-05:00`);
  }
  const datePart = f.toISOString().split('T')[0];
  return new Date(`${datePart}T12:00:00.000-05:00`);
}

async function findCierreThatCovers(fecha: Date | string) {
  const f = typeof fecha === 'string' ? new Date(fecha) : fecha;
  return prisma.cierreCaja.findFirst({
    where: {
      fechaInicio: { lte: f },
      fechaFin: { gte: f },
    },
  });
}

export class NominaController {
  // ─── Horas Extras (Overtime) Endpoints ───
  
  async getOvertime(req: Request, res: Response): Promise<Response> {
    try {
      const { fechaInicio, fechaFin } = req.query;
      if (!fechaInicio || !fechaFin) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'fechaInicio y fechaFin son requeridos' }
        });
      }

      const records = await prisma.horaExtra.findMany({
        where: {
          fecha: {
            gte: toDateOnly(String(fechaInicio)),
            lte: toDateOnly(String(fechaFin)),
          }
        },
        orderBy: { fecha: 'asc' }
      });

      // Map decimal fields to number to avoid JSON big decimal issue
      const formatted = records.map(r => ({
        id: r.id,
        fecha: formatDateOnly(r.fecha),
        colaboradorId: r.colaboradorId,
        horas: Number(r.horas),
        detalleHorario: r.detalleHorario,
        descripcion: r.descripcion,
        valorPorHora: Number(r.valorPorHora),
        total: Number(r.total),
        estado: r.estado,
        aprobacionEstado: r.aprobacionEstado,
        origen: r.origen,
      }));

      return res.status(200).json({
        success: true,
        data: formatted
      });
    } catch (error) {
      console.error('[nomina/getOvertime]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener horas extras' }
      });
    }
  }

  async saveOvertimeBulk(req: Request, res: Response): Promise<Response> {
    try {
      const { horasExtras, fechaInicio, fechaFin } = req.body;
      if (!Array.isArray(horasExtras)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'horasExtras debe ser un arreglo' }
        });
      }

      // Upsert solo los registros recibidos (sin borrar otros del período)
      const existingOvertime = await prisma.horaExtra.findMany({
        where: { id: { in: horasExtras.map((r: any) => String(r.id || '')) } },
        select: { id: true, colaboradorId: true },
      });
      await assertActiveEmployees(horasExtras.filter((r: any) => !existingOvertime.some(e => e.id === String(r.id) && e.colaboradorId === String(r.colaboradorId))).map((r: any) => String(r.colaboradorId)));
      const saved = [];

      for (const r of horasExtras) {
        const total = Number(r.horas) * Number(r.valorPorHora);
        const recordId = r.id ? String(r.id) : undefined;

        const data = {
          fecha: toDateOnly(String(r.fecha)),
          colaboradorId: String(r.colaboradorId),
          horas: Number(r.horas),
          detalleHorario: r.detalleHorario || '',
          descripcion: r.descripcion || '',
          valorPorHora: Number(r.valorPorHora),
          total,
          estado: r.estado || 'DEUDOR',
          aprobacionEstado: r.aprobacionEstado || 'APROBADA',
          origen: r.origen || 'MANUAL',
        };

        const upserted = recordId
          ? await prisma.horaExtra.upsert({
              where: { id: recordId },
              update: data,
              create: { id: recordId, ...data },
            })
          : await prisma.horaExtra.create({ data });

        saved.push({
          id: upserted.id,
          fecha: formatDateOnly(upserted.fecha),
          colaboradorId: upserted.colaboradorId,
          horas: Number(upserted.horas),
          detalleHorario: upserted.detalleHorario,
          descripcion: upserted.descripcion,
          valorPorHora: Number(upserted.valorPorHora),
          total: Number(upserted.total),
          estado: upserted.estado,
          aprobacionEstado: upserted.aprobacionEstado,
          origen: upserted.origen,
        });
      }

      return res.status(200).json({
        success: true,
        data: saved
      });
    } catch (error) {
      console.error('[nomina/saveOvertimeBulk]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al guardar horas extras' }
      });
    }
  }

  async getPendingOvertime(_req: Request, res: Response): Promise<Response> {
    try {
      const records = await prisma.horaExtra.findMany({
        where: { aprobacionEstado: 'PENDIENTE' },
        orderBy: { fecha: 'desc' },
        include: { colaborador: { select: { id: true, nombre: true } } },
      });

      const formatted = records.map((r) => ({
        id: r.id,
        fecha: r.fecha.toISOString().split('T')[0],
        colaboradorId: r.colaboradorId,
        colaboradorNombre: r.colaborador.nombre,
        horas: Number(r.horas),
        detalleHorario: r.detalleHorario,
        descripcion: r.descripcion,
        valorPorHora: Number(r.valorPorHora),
        total: Number(r.total),
        estado: r.estado,
        aprobacionEstado: r.aprobacionEstado,
        origen: r.origen,
      }));

      return res.status(200).json({ success: true, data: formatted });
    } catch (error) {
      console.error('[nomina/getPendingOvertime]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener horas extras pendientes' },
      });
    }
  }

  async approveOvertime(req: Request, res: Response): Promise<Response> {
    try {
      const id = String(req.params.id);
      const updated = await prisma.horaExtra.update({
        where: { id },
        data: { aprobacionEstado: 'APROBADA' },
      });

      return res.status(200).json({
        success: true,
        data: {
          id: updated.id,
          aprobacionEstado: updated.aprobacionEstado,
          horas: Number(updated.horas),
          total: Number(updated.total),
        },
      });
    } catch (error) {
      console.error('[nomina/approveOvertime]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al aprobar horas extras' },
      });
    }
  }

  async rejectOvertime(req: Request, res: Response): Promise<Response> {
    try {
      const id = String(req.params.id);
      const updated = await prisma.horaExtra.update({
        where: { id },
        data: { aprobacionEstado: 'RECHAZADA' },
      });

      return res.status(200).json({
        success: true,
        data: { id: updated.id, aprobacionEstado: updated.aprobacionEstado },
      });
    } catch (error) {
      console.error('[nomina/rejectOvertime]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al rechazar horas extras' },
      });
    }
  }

  async deleteOvertime(req: Request, res: Response): Promise<Response> {
    try {
      const id = String(req.params.id);
      const existing = await prisma.horaExtra.findUnique({ where: { id } });
      if (!existing) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Registro de horas extras no encontrado' },
        });
      }

      await prisma.horaExtra.delete({ where: { id } });

      return res.status(200).json({ success: true });
    } catch (error) {
      console.error('[nomina/deleteOvertime]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar horas extras' },
      });
    }
  }

  async patchOvertime(req: Request, res: Response): Promise<Response> {
    try {
      const id = String(req.params.id);
      const existing = await prisma.horaExtra.findUnique({ where: { id } });
      if (!existing) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Registro de horas extras no encontrado' },
        });
      }

      const horas = req.body.horas !== undefined ? Number(req.body.horas) : Number(existing.horas);
      const valorPorHora =
        req.body.valorPorHora !== undefined ? Number(req.body.valorPorHora) : Number(existing.valorPorHora);

      if (horas <= 0 || valorPorHora < 0 || Number.isNaN(horas) || Number.isNaN(valorPorHora)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'Horas y valor por hora deben ser válidos' },
        });
      }

      const total = Math.round(horas * valorPorHora * 100) / 100;

      const updated = await prisma.horaExtra.update({
        where: { id },
        data: {
          horas,
          valorPorHora,
          total,
          ...(req.body.descripcion !== undefined && { descripcion: String(req.body.descripcion) }),
          ...(req.body.detalleHorario !== undefined && { detalleHorario: String(req.body.detalleHorario) }),
        },
      });

      return res.status(200).json({
        success: true,
        data: {
          id: updated.id,
          fecha: updated.fecha.toISOString().split('T')[0],
          colaboradorId: updated.colaboradorId,
          horas: Number(updated.horas),
          valorPorHora: Number(updated.valorPorHora),
          total: Number(updated.total),
          aprobacionEstado: updated.aprobacionEstado,
        },
      });
    } catch (error) {
      console.error('[nomina/patchOvertime]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al actualizar horas extras' },
      });
    }
  }

  // ─── Nómina Endpoints ───
  
  async getPayrolls(req: Request, res: Response): Promise<Response> {
    try {
      const { fechaInicio, fechaFin } = req.query;
      if (!fechaInicio || !fechaFin) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'fechaInicio y fechaFin son requeridos' }
        });
      }

      const fInicio = new Date(String(fechaInicio));
      const fFin = new Date(String(fechaFin));
      await abrirQuincenaActual(prisma, fInicio, fFin);
      const records = await leerRoles(prisma, { fechaInicio: fInicio, fechaFin: fFin });
      const formatted = records.map(presentarRol);

      return res.status(200).json({
        success: true,
        data: formatted
      });
    } catch (error) {
      console.error('[nomina/getPayrolls]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener registros de nómina' }
      });
    }
  }

  async getPeriodoConfig(req: Request, res: Response): Promise<Response> {
    try {
      const { fechaInicio, fechaFin } = req.query;
      if (!fechaInicio || !fechaFin) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'fechaInicio y fechaFin son requeridos' },
        });
      }

      const fInicio = new Date(String(fechaInicio));
      const fFin = new Date(String(fechaFin));
      const fInicioStr = String(fechaInicio).slice(0, 10);
      const fFinStr = String(fechaFin).slice(0, 10);

      const feriados = await loadPeriodoFeriados(fInicio, fFin);

      return res.status(200).json({
        success: true,
        data: {
          fechaInicio: fInicioStr,
          fechaFin: fFinStr,
          diasLaborables: calcDiasLaborables(fInicioStr, fFinStr, feriados),
          feriados,
        },
      });
    } catch (error) {
      console.error('[nomina/getPeriodoConfig]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener configuración del período' },
      });
    }
  }

  async getNominaGlobalConfig(_req: Request, res: Response): Promise<Response> {
    try {
      const sbuVigente = await loadSbuVigente(prisma as any);
      return res.status(200).json({ success: true, data: { sbuVigente } });
    } catch (error) {
      console.error('[nomina/getNominaGlobalConfig]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener configuración global' },
      });
    }
  }

  async saveNominaGlobalConfig(req: Request, res: Response): Promise<Response> {
    try {
      const sbu = Number(req.body?.sbuVigente);
      if (!sbu || sbu <= 0) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'sbuVigente debe ser mayor a 0' },
        });
      }
      const saved = await (prisma as any).nominaConfigGlobal.upsert({
        where: { id: 'default' },
        update: { sbuVigente: sbu },
        create: { id: 'default', sbuVigente: sbu },
      });
      return res.status(200).json({
        success: true,
        data: { sbuVigente: Number(saved.sbuVigente) },
      });
    } catch (error) {
      console.error('[nomina/saveNominaGlobalConfig]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al guardar configuración global' },
      });
    }
  }

  async savePeriodoConfig(req: Request, res: Response): Promise<Response> {
    try {
      const { fechaInicio, fechaFin, feriados } = req.body;
      if (!fechaInicio || !fechaFin) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'fechaInicio y fechaFin son requeridos' },
        });
      }

      const fInicio = new Date(String(fechaInicio));
      const fFin = new Date(String(fechaFin));
      const fInicioStr = String(fechaInicio).slice(0, 10);
      const fFinStr = String(fechaFin).slice(0, 10);

      const normalized = normalizeFeriados(feriados).filter(
        (f) => f.fecha >= fInicioStr && f.fecha <= fFinStr,
      );

      try {
        const saved = await (prisma as any).nominaPeriodoConfig.upsert({
          where: {
            fechaInicio_fechaFin: {
              fechaInicio: fInicio,
              fechaFin: fFin,
            },
          },
          update: { feriados: normalized },
          create: {
            fechaInicio: fInicio,
            fechaFin: fFin,
            feriados: normalized,
          },
        });

        return res.status(200).json({
          success: true,
          data: {
            fechaInicio: fInicioStr,
            fechaFin: fFinStr,
            diasLaborables: calcDiasLaborables(fInicioStr, fFinStr, normalized),
            feriados: normalizeFeriados(saved.feriados),
          },
        });
      } catch {
        return res.status(200).json({
          success: true,
          data: {
            fechaInicio: fInicioStr,
            fechaFin: fFinStr,
            diasLaborables: calcDiasLaborables(fInicioStr, fFinStr, normalized),
            feriados: normalized,
          },
        });
      }
    } catch (error) {
      console.error('[nomina/savePeriodoConfig]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al guardar feriados del período' },
      });
    }
  }

  async savePayroll(req: Request, res: Response): Promise<Response> {
    try {
      const data = req.body;
      if (!data.empleadoId || !data.fechaInicio || !data.fechaFin) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'empleadoId, fechaInicio y fechaFin son requeridos' }
        });
      }

      // 1. Obtener la nómina actual para comparar abonos
      const oldNomina = await prisma.nominaRegistro.findUnique({
        where: {
          empleadoId_fechaInicio_fechaFin: {
            empleadoId: String(data.empleadoId),
            fechaInicio: new Date(data.fechaInicio),
            fechaFin: new Date(data.fechaFin),
          }
        }
      });
      if (oldNomina && !Array.isArray(data.abonos)) {
        return res.status(400).json({ success: false, error: { code: 'ABONOS_REQUIRED', message: 'Falta la lista de abonos del rol.' } });
      }
      const oldAbonos = (oldNomina && Array.isArray(oldNomina.abonos))
        ? (oldNomina.abonos as any[])
        : [];
      
      const newAbonos = Array.isArray(data.abonos)
        ? (data.abonos as any[])
        : [];

      const empleado = await prisma.empleado.findUnique({
        where: { id: String(data.empleadoId) }
      });
      if (empleado?.archivedAt && !oldNomina) {
        return res.status(409).json({ success: false, error: { code: 'EMPLOYEE_ARCHIVED', message: 'El colaborador está dado de baja. Solo se pueden gestionar nóminas ya existentes.' } });
      }
      const empleadoNombre = empleado ? empleado.nombre.trim() : 'Empleado';
      const registradoPorUserId = (req as { user?: { id?: string } }).user?.id || null;

      // 2. Identificar abonos eliminados y validar cierres de caja antes de hacer cambios
      for (const oldAb of oldAbonos) {
        if (oldAb.id) {
          const existsInNew = newAbonos.some(n => n.id === oldAb.id);
          if (!existsInNew) {
            const existingGasto = await prisma.gasto.findUnique({ where: { id: oldAb.id } });
            if (existingGasto) {
              const cierreBloqueante = await findCierreThatCovers(existingGasto.fecha);
              if (cierreBloqueante) {
                const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
                const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
                return res.status(403).json({
                  success: false,
                  error: {
                    code: 'PERIODO_CERRADO',
                    message: `No se puede eliminar el abono porque pertenece a un período de caja cerrado (${fi} al ${ff}).`
                  }
                });
              }
            }
          }
        }
      }

      // 3. Procesar abonos (nuevos y modificados), sincronizando con Gasto y validando cierres
      for (const ab of newAbonos) {
        if (ab.metodoPagoId) {
          if (!ab.id || !ab.id.startsWith('GTO-')) {
            ab.id = await nextGastoId();
          }

          const oldAbMatch = oldAbonos.find(o => o.id === ab.id);
          const fStart = new Date(data.fechaInicio).toLocaleDateString('es-EC', { month: 'short', year: 'numeric' });
          const mp = await prisma.metodoPago.findUnique({ where: { id: ab.metodoPagoId } });
          ab.metodoPagoNombre = mp?.nombre || 'No especificado';

          if (!oldAbMatch) {
            // Abono NUEVO: validar que la fecha no caiga en caja cerrada
            const cierreBloqueante = await findCierreThatCovers(toGastoDate(ab.fecha));
            if (cierreBloqueante) {
              const fi = cierreBloqueante.fechaInicio.toISOString().split('T')[0];
              const ff = cierreBloqueante.fechaFin.toISOString().split('T')[0];
              return res.status(403).json({
                success: false,
                error: {
                  code: 'PERIODO_CERRADO',
                  message: `No se puede registrar el pago en la fecha ${ab.fecha} porque pertenece a un período de caja cerrado (${fi} al ${ff}).`
                }
              });
            }

            const existingGasto = await prisma.gasto.findUnique({ where: { id: ab.id } });
            if (!existingGasto) {
              const userObj = registradoPorUserId
                ? await prisma.user.findUnique({ where: { id: registradoPorUserId }, select: { nombre: true } })
                : null;
              ab.usuarioNombre = userObj?.nombre || ab.usuarioNombre || 'Usuario';

              if (!ab.fechaHora) {
                const now = new Date();
                const pad = (n: number) => String(n).padStart(2, '0');
                ab.fechaHora = `${ab.fecha || now.toISOString().slice(0, 10)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
              }

              await prisma.gasto.create({
                data: {
                  id: ab.id,
                  concepto: `Pago de Nómina - ${empleadoNombre} (${fStart})`,
                  categoria: 'nomina',
                  fecha: toGastoDate(ab.fecha),
                  monto: Number(ab.monto),
                  proveedor: empleadoNombre,
                  metodoPagoId: ab.metodoPagoId,
                  registradoPorUserId: registradoPorUserId ?? undefined,
                }
              });
            }
          } else {
            // Abono EXISTENTE: verificar si fue modificado (monto, fecha, metodoPagoId)
            const hasChanged = Number(oldAbMatch.monto) !== Number(ab.monto) ||
              String(oldAbMatch.metodoPagoId) !== String(ab.metodoPagoId) ||
              String(oldAbMatch.fecha).slice(0, 10) !== String(ab.fecha).slice(0, 10);

            if (hasChanged) {
              const existingGasto = await prisma.gasto.findUnique({ where: { id: ab.id } });
              if (existingGasto) {
                // Validar que la fecha original no esté en período cerrado
                const cierreOriginal = await findCierreThatCovers(existingGasto.fecha);
                if (cierreOriginal) {
                  const fi = cierreOriginal.fechaInicio.toISOString().split('T')[0];
                  const ff = cierreOriginal.fechaFin.toISOString().split('T')[0];
                  return res.status(403).json({
                    success: false,
                    error: {
                      code: 'PERIODO_CERRADO',
                      message: `No se puede modificar el pago porque su fecha original pertenece a un período de caja cerrado (${fi} al ${ff}).`
                    }
                  });
                }

                // Validar que la nueva fecha no esté en período cerrado
                const cierreNuevo = await findCierreThatCovers(toGastoDate(ab.fecha));
                if (cierreNuevo) {
                  const fi = cierreNuevo.fechaInicio.toISOString().split('T')[0];
                  const ff = cierreNuevo.fechaFin.toISOString().split('T')[0];
                  return res.status(403).json({
                    success: false,
                    error: {
                      code: 'PERIODO_CERRADO',
                      message: `No se puede mover el pago a la fecha ${ab.fecha} porque pertenece a un período de caja cerrado (${fi} al ${ff}).`
                    }
                  });
                }

                // Actualizar el Gasto correspondiente
                await prisma.gasto.update({
                  where: { id: ab.id },
                  data: {
                    monto: Number(ab.monto),
                    fecha: toGastoDate(ab.fecha),
                    metodoPagoId: ab.metodoPagoId,
                    proveedor: empleadoNombre,
                    concepto: `Pago de Nómina - ${empleadoNombre} (${fStart})`,
                  }
                });

                // Si la fecha cambió, sincronizar la fecha en fechaHora
                if (String(oldAbMatch.fecha).slice(0, 10) !== String(ab.fecha).slice(0, 10)) {
                  const timePart = (ab.fechaHora || '').split(' ')[1] || '00:00';
                  ab.fechaHora = `${ab.fecha} ${timePart}`;
                }
              }
            }
          }
        }
      }

      // 4. Eliminar gastos de los abonos que fueron removidos
      for (const oldAb of oldAbonos) {
        if (oldAb.id) {
          const existsInNew = newAbonos.some(n => n.id === oldAb.id);
          if (!existsInNew) {
            const existingGasto = await prisma.gasto.findUnique({ where: { id: oldAb.id } });
            if (existingGasto) {
              await prisma.gasto.delete({ where: { id: oldAb.id } });
            }
          }
        }
      }

      // 5. Upsert de la nómina con los abonos sincronizados
      // Recalculate permisoHoras and dctoHorasNoLaboradas from permisosDetalle to keep DB consistent
      const egresosFromBody = data.egresos || {};
      const recalcPermisoHoras = permisoUSD(egresosFromBody.permisosDetalle, data.permisoHoras);

      const egresosToSave = {
        ...egresosFromBody,
        dctoHorasNoLaboradas: recalcPermisoHoras,
      };

      const updated = await prisma.nominaRegistro.upsert({
        where: {
          empleadoId_fechaInicio_fechaFin: {
            empleadoId: String(data.empleadoId),
            fechaInicio: new Date(data.fechaInicio),
            fechaFin: new Date(data.fechaFin),
          }
        },
        update: {
          diasLaborables: Number(data.diasLaborables),
          diasLaborados: Number(data.diasLaborados),
          permisoHoras: recalcPermisoHoras,
          ingresos: data.ingresos || {},
          egresos: egresosToSave,
          abonos: newAbonos,
          estado: data.estado || "PENDIENTE",
        },
        create: {
          empleadoId: String(data.empleadoId),
          fechaInicio: new Date(data.fechaInicio),
          fechaFin: new Date(data.fechaFin),
          diasLaborables: Number(data.diasLaborables),
          diasLaborados: Number(data.diasLaborados),
          permisoHoras: recalcPermisoHoras,
          ingresos: data.ingresos || {},
          egresos: egresosToSave,
          abonos: newAbonos,
          estado: data.estado || "PENDIENTE",
        }
      });

      const [rol] = await leerRoles(prisma, { id: updated.id });
      return res.status(200).json({ success: true, data: presentarRol(rol) });
    } catch (error) {
      console.error('[nomina/savePayroll]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al guardar nómina' }
      });
    }
  }

  // ─── Vacaciones Endpoints ───

  async getVacaciones(req: Request, res: Response): Promise<Response> {
    try {
      const records = await prisma.vacacion.findMany();
      const formatted = records.map(r => ({
        id: r.id,
        empleadoId: r.empleadoId,
        año: r.anio,
        diasTomados: r.diasTomados || []
      }));
      return res.status(200).json({
        success: true,
        data: formatted
      });
    } catch (error) {
      console.error('[nomina/getVacaciones]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener vacaciones' }
      });
    }
  }

  async saveVacacion(req: Request, res: Response): Promise<Response> {
    try {
      const { empleadoId, año, diasTomados } = req.body;
      if (!empleadoId || año === undefined || !Array.isArray(diasTomados)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'empleadoId, año y diasTomados son requeridos' }
        });
      }

      await assertActiveEmployees([String(empleadoId)]);
      const updated = await prisma.vacacion.upsert({
        where: {
          empleadoId_anio: {
            empleadoId: String(empleadoId),
            anio: Number(año)
          }
        },
        update: {
          diasTomados: diasTomados
        },
        create: {
          empleadoId: String(empleadoId),
          anio: Number(año),
          diasTomados: diasTomados
        }
      });

      return res.status(200).json({
        success: true,
        data: {
          id: updated.id,
          empleadoId: updated.empleadoId,
          año: updated.anio,
          diasTomados: updated.diasTomados
        }
      });
    } catch (error) {
      console.error('[nomina/saveVacacion]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al guardar vacaciones' }
      });
    }
  }

  // ─── Egresos Detallados Endpoints ───

  async getDetailedEgresos(req: Request, res: Response): Promise<Response> {
    try {
      const { empleadoId, tipo, fechaInicio, fechaFin } = req.query;
      const whereClause: any = {};

      if (empleadoId) {
        whereClause.empleadoId = String(empleadoId);
      }

      if (tipo) {
        whereClause.tipo = String(tipo);
      }

      if (fechaInicio && fechaFin) {
        whereClause.fecha = {
          gte: new Date(String(fechaInicio)),
          lte: new Date(String(fechaFin))
        };
      }

      const records = await prisma.egreso.findMany({
        where: whereClause,
        orderBy: { fecha: 'asc' }
      });

      const formatted = records.map(r => ({
        id: r.id,
        empleadoId: r.empleadoId,
        tipo: r.tipo,
        monto: Number(r.monto),
        fecha: r.fecha.toISOString().split('T')[0],
        motivo: r.motivo
      }));

      return res.status(200).json({
        success: true,
        data: formatted
      });
    } catch (error) {
      console.error('[nomina/getDetailedEgresos]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener egresos detallados' }
      });
    }
  }

  async createDetailedEgreso(req: Request, res: Response): Promise<Response> {
    try {
      const { empleadoId, tipo, monto, fecha, motivo } = req.body;
      if (!empleadoId || !tipo || monto === undefined || !fecha) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'empleadoId, tipo, monto y fecha son requeridos' }
        });
      }

      if (!['ANTICIPO', 'MULTA', 'OTROS'].includes(tipo)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'tipo inválido (debe ser ANTICIPO, MULTA u OTROS)' }
        });
      }

      const newEgreso = await prisma.egreso.create({
        data: {
          empleadoId: String(empleadoId),
          tipo: String(tipo),
          monto: Number(monto),
          fecha: toGastoDate(fecha),
          motivo: motivo || ''
        }
      });

      // Recalcular la nómina del período correspondiente para este empleado
      await this.recalculatePayrollForEgreso(String(empleadoId), toGastoDate(fecha));

      return res.status(201).json({
        success: true,
        data: {
          id: newEgreso.id,
          empleadoId: newEgreso.empleadoId,
          tipo: newEgreso.tipo,
          monto: Number(newEgreso.monto),
          fecha: newEgreso.fecha.toISOString().split('T')[0],
          motivo: newEgreso.motivo
        }
      });
    } catch (error) {
      console.error('[nomina/createDetailedEgreso]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al crear egreso detallado' }
      });
    }
  }

  async deleteDetailedEgreso(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      if (!id) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'id es requerido' }
        });
      }

      const egreso = await prisma.egreso.findUnique({
        where: { id: String(id) }
      });

      if (!egreso) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Egreso no encontrado' }
        });
      }

      await prisma.egreso.delete({
        where: { id: String(id) }
      });

      // Recalcular la nómina del período correspondiente para este empleado
      await this.recalculatePayrollForEgreso(egreso.empleadoId, egreso.fecha);

      return res.status(200).json({
        success: true,
        message: 'Egreso eliminado correctamente'
      });
    } catch (error) {
      console.error('[nomina/deleteDetailedEgreso]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar egreso detallado' }
      });
    }
  }

  private async recalculatePayrollForEgreso(empleadoId: string, fechaEgreso: Date): Promise<void> {
    const fEgreso = toGastoDate(fechaEgreso);
    // Buscar la nómina que contenga la fecha del egreso para este empleado
    const payroll = await prisma.nominaRegistro.findFirst({
      where: {
        empleadoId,
        fechaInicio: { lte: fEgreso },
        fechaFin: { gte: fEgreso }
      }
    });

    if (payroll) {
      // Obtener todos los egresos del período de esta nómina
      const detailedEgresos = await prisma.egreso.findMany({
        where: {
          empleadoId,
          fecha: {
            gte: payroll.fechaInicio,
            lte: payroll.fechaFin
          }
        }
      });

      let anticiposSum = 0;
      let multasSum = 0;
      let otrosSum = 0;

      for (const e of detailedEgresos) {
        const mVal = Number(e.monto);
        if (e.tipo === 'ANTICIPO') anticiposSum += mVal;
        else if (e.tipo === 'MULTA') multasSum += mVal;
        else if (e.tipo === 'OTROS') otrosSum += mVal;
      }

      const currentEgresos = (payroll.egresos as any) || {};
      const updatedEgresos = {
        ...currentEgresos,
        anticipos: anticiposSum,
        multas: multasSum,
        dctoGenerico: otrosSum
      };

      await prisma.nominaRegistro.update({
        where: { id: payroll.id },
        data: {
          egresos: updatedEgresos
        }
      });
    }
  }

  // ─── Ingresos Detallados CRUD ───

  async getDetailedIngresos(req: Request, res: Response): Promise<Response> {
    try {
      const { empleadoId, fechaInicio, fechaFin } = req.query;
      const whereClause: any = {};

      if (empleadoId) {
        whereClause.empleadoId = String(empleadoId);
      }

      if (fechaInicio && fechaFin) {
        whereClause.fecha = {
          gte: toGastoDate(String(fechaInicio)),
          lte: toGastoDate(String(fechaFin))
        };
      }

      const records = await prisma.ingresoDetalle.findMany({
        where: whereClause,
        orderBy: { fecha: 'asc' }
      });

      const formatted = records.map(r => ({
        id: r.id,
        empleadoId: r.empleadoId,
        tipo: r.tipo,
        monto: Number(r.monto),
        fecha: r.fecha.toISOString().split('T')[0],
        motivo: r.motivo
      }));

      return res.status(200).json({
        success: true,
        data: formatted
      });
    } catch (error) {
      console.error('[nomina/getDetailedIngresos]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al obtener ingresos detallados' }
      });
    }
  }

  async createDetailedIngreso(req: Request, res: Response): Promise<Response> {
    try {
      const { empleadoId, tipo, monto, fecha, motivo } = req.body;
      if (!empleadoId || !tipo || monto === undefined || !fecha) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'empleadoId, tipo, monto y fecha son requeridos' }
        });
      }

      if (!['TRAB_EMP', 'OTROS'].includes(tipo)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'tipo inválido (debe ser TRAB_EMP u OTROS)' }
        });
      }

      const newIngreso = await prisma.ingresoDetalle.create({
        data: {
          empleadoId: String(empleadoId),
          tipo: String(tipo),
          monto: Number(monto),
          fecha: toGastoDate(fecha),
          motivo: motivo || ''
        }
      });

      // Recalcular la nómina del período correspondiente para este empleado
      await this.recalculatePayrollForIngreso(String(empleadoId), toGastoDate(fecha));

      return res.status(201).json({
        success: true,
        data: {
          id: newIngreso.id,
          empleadoId: newIngreso.empleadoId,
          tipo: newIngreso.tipo,
          monto: Number(newIngreso.monto),
          fecha: newIngreso.fecha.toISOString().split('T')[0],
          motivo: newIngreso.motivo
        }
      });
    } catch (error) {
      console.error('[nomina/createDetailedIngreso]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al crear ingreso detallado' }
      });
    }
  }

  async deleteDetailedIngreso(req: Request, res: Response): Promise<Response> {
    try {
      const { id } = req.params;
      if (!id) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'id es requerido' }
        });
      }

      const ingreso = await prisma.ingresoDetalle.findUnique({
        where: { id: String(id) }
      });

      if (!ingreso) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Ingreso no encontrado' }
        });
      }

      await prisma.ingresoDetalle.delete({
        where: { id: String(id) }
      });

      // Recalcular la nómina del período correspondiente para este empleado
      await this.recalculatePayrollForIngreso(ingreso.empleadoId, ingreso.fecha);

      return res.status(200).json({
        success: true,
        message: 'Ingreso eliminado correctamente'
      });
    } catch (error) {
      console.error('[nomina/deleteDetailedIngreso]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar ingreso detallado' }
      });
    }
  }

  private async recalculatePayrollForIngreso(empleadoId: string, fechaIngreso: Date): Promise<void> {
    const fIngreso = toGastoDate(fechaIngreso);
    // Buscar la nómina que contenga la fecha del ingreso para este empleado
    const payroll = await prisma.nominaRegistro.findFirst({
      where: {
        empleadoId,
        fechaInicio: { lte: fIngreso },
        fechaFin: { gte: fIngreso }
      }
    });

    if (payroll) {
      // Obtener todos las horas extras del período de esta nómina
      const detailedHorasExtras = await prisma.horaExtra.findMany({
        where: {
          colaboradorId: empleadoId,
          fecha: {
            gte: payroll.fechaInicio,
            lte: payroll.fechaFin
          }
        }
      });
      const horasExtrasSum = detailedHorasExtras
        .filter((h) => h.aprobacionEstado === 'APROBADA')
        .reduce((s, h) => s + Number(h.total), 0);

      // Obtener todos los ingresos detallados del período de esta nómina
      const detailedIngresos = await prisma.ingresoDetalle.findMany({
        where: {
          empleadoId,
          fecha: {
            gte: payroll.fechaInicio,
            lte: payroll.fechaFin
          }
        }
      });

      let trabEmpSum = 0;
      let otrosIngresosSum = 0;

      for (const i of detailedIngresos) {
        const mVal = Number(i.monto);
        if (i.tipo === 'TRAB_EMP') trabEmpSum += mVal;
        else if (i.tipo === 'OTROS') otrosIngresosSum += mVal;
      }

      const currentIngresos = (payroll.ingresos as any) || {};
      const updatedIngresos = {
        ...currentIngresos,
        horasExtras: horasExtrasSum,
        trabajosEnEmpresa: trabEmpSum,
        otrosIngresos: otrosIngresosSum
      };

      await prisma.nominaRegistro.update({
        where: { id: payroll.id },
        data: {
          ingresos: updatedIngresos
        }
      });
    }
  }

  async exportToExcel(req: Request, res: Response): Promise<void> {
    try {
      const { year, month } = req.query;
      if (!year || !month) {
        res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'year y month son requeridos' }
        });
        return;
      }

      const yVal = Number(year);
      const mVal = Number(month);

      // Calcular fechas para Q1 (01 al 15)
      const q1Inicio = new Date(Date.UTC(yVal, mVal - 1, 1));
      const q1Fin = new Date(Date.UTC(yVal, mVal - 1, 15));
      const q2Inicio = new Date(Date.UTC(yVal, mVal - 1, 16));
      const q2Fin = new Date(Date.UTC(yVal, mVal, 0));
      const [nominasQ1, nominasQ2] = await Promise.all([
        leerRoles(prisma, { fechaInicio: q1Inicio, fechaFin: q1Fin }),
        leerRoles(prisma, { fechaInicio: q2Inicio, fechaFin: q2Fin }),
      ]);

      // Obtener todos los detalles de horas extras, ingresos, egresos del mes
      const detailedHorasExtras = await prisma.horaExtra.findMany({
        where: {
          fecha: { gte: q1Inicio, lte: q2Fin }
        },
        orderBy: { fecha: 'asc' }
      });

      const detailedIngresos = await prisma.ingresoDetalle.findMany({
        where: { fecha: { gte: q1Inicio, lte: q2Fin } },
        orderBy: { fecha: 'asc' }
      });

      const detailedEgresos = await prisma.egreso.findMany({
        where: { fecha: { gte: q1Inicio, lte: q2Fin } },
        orderBy: { fecha: 'asc' }
      });

      const mapNominaRow = (raw: PayrollRow) => {
        const cp = calcularRol(raw);
        const permisos = money(cp.totalBruto - cp.subtotalDias);
        return {
          nombre: cp.nombreEmpleado, contrato: cp.isFijo ? 'CONTRATO' : 'POR ASIS',
          diario: cp.sueldoDiario, diasT: cp.diasLaborados, sueldoB: cp.totalBruto,
          ingresosVar: money(cp.sumaIngresos - cp.ingresos.fondosReserva),
          decimo3: cp.decimoTercero, decimo4: cp.decimoCuarto, fRes: cp.ingresos.fondosReserva,
          totalIngresos: money(cp.sumaIngresos + cp.decimoTercero + cp.decimoCuarto),
          iess: cp.iess, egresosVarios: money(cp.sumaEgresos + permisos),
          totalEgresos: money(cp.sumaEgresos + permisos + cp.iess),
          neto: cp.netoRecibir, pagado: cp.totalAbonado, pendiente: cp.pendiente,
          estado: cp.estadoPago.replace('_', ' '),
        };
      };

      // Crear Workbook
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'LUXES Portal';
      workbook.created = new Date();

      const mesesNombres = [
        'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
        'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
      ];
      const mesName = mesesNombres[mVal - 1];

      // Función para agregar una hoja de quincena
      const addQuincenaSheet = (sheetName: string, titleLabel: string, nominasList: PayrollRow[]) => {
        const sheet = workbook.addWorksheet(sheetName);
        sheet.views = [{ showGridLines: true }];

        // Fila 1: Título
        sheet.mergeCells('A1:R1');
        const titleCell = sheet.getCell('A1');
        titleCell.value = titleLabel;
        titleCell.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF1F4E78' } };
        titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getRow(1).height = 30;

        // Fila 2: Espacio en blanco
        sheet.getRow(2).height = 10;

        // Cabeceras de la tabla - Nivel 1 (Fila 3)
        const headerRow1Values = [
          'Colaborador', '', '', // colSpan 3
          'Sueldo Base', '', '', // colSpan 3
          'Ingresos Adicionales (+)', '', '', '', '', // colSpan 5
          'Egresos / Descuentos (-)', '', '', // colSpan 3
          'Liquidación Final', '', '', // colSpan 3
          'Estado'
        ];
        sheet.getRow(3).values = headerRow1Values;
        sheet.getRow(3).height = 24;

        sheet.mergeCells('A3:C3');
        sheet.mergeCells('D3:F3');
        sheet.mergeCells('G3:K3');
        sheet.mergeCells('L3:N3');
        sheet.mergeCells('O3:Q3');
        
        // Cabeceras de la tabla - Nivel 2 (Fila 4)
        const headerRow2Values = [
          '#', 'Nombres', 'Contrato',
          'Diario', 'Días T.', 'Sueldo B.',
          'Ingresos Var.', 'Décimo 3', 'Décimo 4', 'F. Res.', 'Total +',
          'IESS', 'Egresos Varios', 'Total -',
          'Neto', 'Pagado', 'Pendiente',
          'Estado Pago'
        ];
        sheet.getRow(4).values = headerRow2Values;
        sheet.getRow(4).height = 24;

        const applyHeaderStyles = (rowNum: number, bgColor: string, fgColor: string) => {
          const row = sheet.getRow(rowNum);
          row.eachCell((cell) => {
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: bgColor }
            };
            cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: fgColor } };
            cell.border = {
              top: { style: 'thin', color: { argb: 'FFD3D3D3' } },
              left: { style: 'thin', color: { argb: 'FFD3D3D3' } },
              bottom: { style: 'medium', color: { argb: 'FF808080' } },
              right: { style: 'thin', color: { argb: 'FFD3D3D3' } }
            };
            cell.alignment = { horizontal: 'center', vertical: 'middle' };
          });
        };

        applyHeaderStyles(3, 'FF1F4E78', 'FFFFFFFF');
        applyHeaderStyles(4, 'FF2F5597', 'FFFFFFFF');

        let currentRowIndex = 5;
        const dataRows = nominasList.sort((a, b) => a.empleado.nombre.localeCompare(b.empleado.nombre))
          .filter(n => !n.empleado.archivedAt || req.query.incluirBajas === 'true' ||
            (n.empleado.fechaBaja && n.fechaFin < n.empleado.fechaBaja) ||
            calcularRol(n).netoRecibir !== 0 || calcularRol(n).totalAbonado !== 0)
          .map((raw, index) => {
          const mapped = mapNominaRow(raw);
          return [
            index + 1,
            mapped.nombre,
            mapped.contrato,
            mapped.diario,
            mapped.diasT,
            mapped.sueldoB,
            mapped.ingresosVar,
            mapped.decimo3,
            mapped.decimo4,
            mapped.fRes,
            mapped.totalIngresos,
            mapped.iess,
            mapped.egresosVarios,
            mapped.totalEgresos,
            mapped.neto,
            mapped.pagado,
            mapped.pendiente,
            mapped.estado
          ];
        });

        dataRows.forEach((rowValues) => {
          const row = sheet.addRow(rowValues);
          row.height = 20;
          
          row.eachCell((cell, colNum) => {
            cell.font = { name: 'Calibri', size: 10 };
            cell.border = {
              top: { style: 'thin', color: { argb: 'FFE0E0E0' } },
              left: { style: 'thin', color: { argb: 'FFE0E0E0' } },
              bottom: { style: 'thin', color: { argb: 'FFE0E0E0' } },
              right: { style: 'thin', color: { argb: 'FFE0E0E0' } }
            };

            if (colNum === 1) cell.alignment = { horizontal: 'center' };
            else if (colNum === 2) cell.alignment = { horizontal: 'left' };
            else if (colNum === 3 || colNum === 18) cell.alignment = { horizontal: 'center' };
            else if (colNum === 5) cell.alignment = { horizontal: 'center' };
            else cell.alignment = { horizontal: 'right' };

            if ([4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].includes(colNum)) {
              cell.numFmt = '$#,##0.00';
            }
          });
          currentRowIndex++;
        });

        const totalsRowValues = [
          'TOTALES', '', '',
          { formula: `SUM(D5:D${currentRowIndex - 1})` },
          { formula: `SUM(E5:E${currentRowIndex - 1})` },
          { formula: `SUM(F5:F${currentRowIndex - 1})` },
          { formula: `SUM(G5:G${currentRowIndex - 1})` },
          { formula: `SUM(H5:H${currentRowIndex - 1})` },
          { formula: `SUM(I5:I${currentRowIndex - 1})` },
          { formula: `SUM(J5:J${currentRowIndex - 1})` },
          { formula: `SUM(K5:K${currentRowIndex - 1})` },
          { formula: `SUM(L5:L${currentRowIndex - 1})` },
          { formula: `SUM(M5:M${currentRowIndex - 1})` },
          { formula: `SUM(N5:N${currentRowIndex - 1})` },
          { formula: `SUM(O5:O${currentRowIndex - 1})` },
          { formula: `SUM(P5:P${currentRowIndex - 1})` },
          { formula: `SUM(Q5:Q${currentRowIndex - 1})` },
          ''
        ];

        const totalsRow = sheet.addRow(dataRows.length ? totalsRowValues : ['TOTAL', '', '', '', ...Array(13).fill(0), '']);
        sheet.mergeCells(`A${currentRowIndex}:C${currentRowIndex}`);
        totalsRow.height = 22;

        totalsRow.eachCell((cell, colNum) => {
          cell.font = { name: 'Calibri', size: 10, bold: true };
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFD9E1F2' }
          };
          cell.border = {
            top: { style: 'medium', color: { argb: 'FF808080' } },
            left: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            bottom: { style: 'double', color: { argb: 'FF000000' } },
            right: { style: 'thin', color: { argb: 'FFE0E0E0' } }
          };

          if (colNum === 1) cell.alignment = { horizontal: 'center' };
          else if (colNum === 5) cell.alignment = { horizontal: 'center' };
          else if (colNum > 3) {
            cell.alignment = { horizontal: 'right' };
            if (colNum !== 5) cell.numFmt = '$#,##0.00';
          }
        });

        sheet.autoFilter = {
          from: 'A4',
          to: `R${currentRowIndex - 1}`
        };

        sheet.columns.forEach((column, index) => {
          let maxLen = 0;
          column.eachCell && column.eachCell({ includeEmpty: true }, (cell) => {
            if (Number(cell.row) > 2 && Number(cell.row) < currentRowIndex) {
              const valStr = cell.value ? String(cell.value) : '';
              if (valStr.length > maxLen) maxLen = valStr.length;
            }
          });
          const colIndex = index + 1;
          if (colIndex === 1) column.width = 6;
          else if (colIndex === 2) column.width = 28;
          else if (colIndex === 3) column.width = 12;
          else if ([4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].includes(colIndex)) {
            column.width = Math.max(maxLen + 4, 12);
          } else {
            column.width = Math.max(maxLen + 3, 10);
          }
        });
      };

      addQuincenaSheet('1ra Quincena', `NÓMINA DE COLABORADORES — 1RA QUINCENA — ${mesName.toUpperCase()} ${yVal}`, nominasQ1);
      addQuincenaSheet('2da Quincena', `NÓMINA DE COLABORADORES — 2DA QUINCENA — ${mesName.toUpperCase()} ${yVal}`, nominasQ2);

      // Hoja 3: Detalle de Movimientos
      const detailSheet = workbook.addWorksheet('Detalle de Movimientos');
      detailSheet.views = [{ showGridLines: true }];

      detailSheet.mergeCells('A1:E1');
      const detTitleCell = detailSheet.getCell('A1');
      detTitleCell.value = `DESGLOSE DETALLADO DE INGRESOS Y EGRESOS — ${mesName.toUpperCase()} ${yVal}`;
      detTitleCell.font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FF1F4E78' } };
      detTitleCell.alignment = { horizontal: 'center', vertical: 'middle' };
      detailSheet.getRow(1).height = 28;

      let detailRowIndex = 3;

      const empleados = await prisma.empleado.findMany({
        select: { id: true, nombre: true }, orderBy: { nombre: 'asc' },
      });
      for (const emp of empleados) {
        const empHE = detailedHorasExtras.filter(h => h.colaboradorId === emp.id && h.aprobacionEstado === 'APROBADA');
        const empIng = detailedIngresos.filter(i => i.empleadoId === emp.id);
        const empEgr = detailedEgresos.filter(e => e.empleadoId === emp.id);
        const hasMovements = empHE.length > 0 || empIng.length > 0 || empEgr.length > 0;
        if (!hasMovements) continue;

        detailSheet.mergeCells(`A${detailRowIndex}:E${detailRowIndex}`);
        const nameCell = detailSheet.getCell(`A${detailRowIndex}`);
        nameCell.value = `COLABORADOR · ${emp.nombre.toUpperCase()}`;
        nameCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF1F4E78' } };
        nameCell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF2F2F2' }
        };
        detailSheet.getRow(detailRowIndex).height = 20;
        detailRowIndex++;

        const movHeaders = ['Fecha', 'Tipo', 'Concepto', 'Detalle / Horas', 'Monto'];
        const movHeaderRow = detailSheet.getRow(detailRowIndex);
        movHeaderRow.values = movHeaders;
        movHeaderRow.height = 18;
        movHeaderRow.eachCell((cell) => {
          cell.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FF595959' }
          };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        });
        detailRowIndex++;

        let totalIngs = 0;
        let totalEgs = 0;

        // Horas Extras
        for (const he of empHE) {
          const totalVal = Number(he.total);
          totalIngs += totalVal;
          const rowValues = [
            he.fecha.toISOString().split('T')[0],
            'INGRESO',
            'HORA EXTRA',
            `${he.horas} horas (${he.detalleHorario || he.descripcion || 'Extra'})`,
            totalVal
          ];
          detailSheet.addRow(rowValues);
          detailRowIndex++;
        }

        // Ingresos
        for (const ing of empIng) {
          const totalVal = Number(ing.monto);
          totalIngs += totalVal;
          const rowValues = [
            ing.fecha.toISOString().split('T')[0],
            'INGRESO',
            ing.tipo === 'TRAB_EMP' ? 'TRABAJO EMPRESA' : 'OTROS INGRESOS',
            ing.motivo || '',
            totalVal
          ];
          detailSheet.addRow(rowValues);
          detailRowIndex++;
        }

        // Egresos
        for (const egr of empEgr) {
          const totalVal = Number(egr.monto);
          totalEgs += totalVal;
          const rowValues = [
            egr.fecha.toISOString().split('T')[0],
            'EGRESO',
            egr.tipo === 'ANTICIPO' ? 'ANTICIPO' : egr.tipo === 'MULTA' ? 'MULTA' : 'OTROS EGRESOS',
            egr.motivo || '',
            totalVal
          ];
          detailSheet.addRow(rowValues);
          detailRowIndex++;
        }

        const summaryRowValues = [
          'SUBTOTALES',
          `Ingresos: ${totalIngs.toLocaleString('es-EC', { style: 'currency', currency: 'USD' })}`,
          `Egresos: ${totalEgs.toLocaleString('es-EC', { style: 'currency', currency: 'USD' })}`,
          'Neto Detalle:',
          totalIngs - totalEgs
        ];
        const sumRow = detailSheet.getRow(detailRowIndex);
        sumRow.values = summaryRowValues;
        sumRow.height = 18;

        sumRow.eachCell((cell, colIndex) => {
          cell.font = { name: 'Calibri', size: 9, bold: true };
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFEAEAEA' }
          };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FF808080' } },
            bottom: { style: 'thin', color: { argb: 'FF808080' } }
          };

          if (colIndex === 1) cell.alignment = { horizontal: 'center' };
          else if (colIndex === 5) {
            cell.alignment = { horizontal: 'right' };
            cell.numFmt = '$#,##0.00';
          } else {
            cell.alignment = { horizontal: 'left' };
          }
        });
        detailRowIndex++;

        detailSheet.addRow([]);
        detailSheet.addRow([]);
        detailRowIndex += 2;
      }

      detailSheet.columns = [
        { key: 'fecha', width: 14 },
        { key: 'tipo', width: 12 },
        { key: 'concepto', width: 18 },
        { key: 'detalle', width: 45 },
        { key: 'monto', width: 14 }
      ];

      detailSheet.eachRow((row, rowNum) => {
        if (rowNum > 2) {
          const firstVal = String(row.getCell(1).value || '');
          if (firstVal && !firstVal.includes('COLABORADOR') && !firstVal.includes('SUBTOTALES') && firstVal !== 'Fecha') {
            row.getCell(1).alignment = { horizontal: 'center' };
            row.getCell(2).alignment = { horizontal: 'center' };
            row.getCell(3).alignment = { horizontal: 'left' };
            row.getCell(4).alignment = { horizontal: 'left' };
            row.getCell(5).alignment = { horizontal: 'right' };
            row.getCell(5).numFmt = '$#,##0.00';

            row.eachCell((cell) => {
              cell.font = { name: 'Calibri', size: 9 };
              cell.border = {
                top: { style: 'thin', color: { argb: 'FFF0F0F0' } },
                bottom: { style: 'thin', color: { argb: 'FFF0F0F0' } },
                left: { style: 'thin', color: { argb: 'FFF0F0F0' } },
                right: { style: 'thin', color: { argb: 'FFF0F0F0' } }
              };
            });

            const tipoVal = row.getCell(2).value;
            if (tipoVal === 'INGRESO') {
              row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } };
              row.getCell(2).font = { name: 'Calibri', size: 9, color: { argb: 'FF375623' }, bold: true };
            } else if (tipoVal === 'EGRESO') {
              row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE4D6' } };
              row.getCell(2).font = { name: 'Calibri', size: 9, color: { argb: 'FFC65911' }, bold: true };
            }
          }
        }
      });

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Nomina_${mesName}_${yVal}.xlsx"`
      );

      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error('[nomina/exportToExcel]', error);
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al exportar la nómina a Excel' }
      });
    }
  }

  /**
   * Sube un comprobante de pago (imagen/archivo) al servidor.
   * El archivo se guarda en uploads/comprobantes/ mediante multer (middleware en la ruta).
   * Devuelve la URL relativa para guardarla en el abono.
   */
  async uploadComprobante(req: Request, res: Response): Promise<Response> {
    try {
      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({
          success: false,
          error: { code: 'NO_FILE', message: 'No se recibió ningún archivo.' }
        });
      }

      const url = `/uploads/nomina/comprobantes/${file.filename}`;
      return res.status(200).json({
        success: true,
        data: { url, filename: file.filename, originalName: file.originalname }
      });
    } catch (error) {
      console.error('[nomina/uploadComprobante]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al subir el comprobante.' }
      });
    }
  }

  /**
   * Elimina un comprobante de pago del disco.
   */
  async deleteComprobante(req: Request, res: Response): Promise<Response> {
    try {
      const { filename } = req.params;
      if (!filename) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'El nombre del archivo es requerido.' }
        });
      }

      const safeName = path.basename(String(filename));
      const uploadsBase = path.resolve('uploads');

      // Intentar borrar primero en la ruta estandarizada y fallback a legacy
      await safeUnlinkFile(uploadsBase, `/uploads/nomina/comprobantes/${safeName}`);
      await safeUnlinkFile(uploadsBase, `/uploads/comprobantes/${safeName}`);

      return res.status(200).json({ success: true });
    } catch (error) {
      console.error('[nomina/deleteComprobante]', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Error al eliminar el comprobante.' }
      });
    }
  }
}


