export type FeriadoItem = { fecha: string; descripcion?: string };

export type AsistenciaMarcacion = { fechaHora: Date | string; tipo: string };

const TZ_ECUADOR = 'America/Guayaquil';

export function toDateKey(d: Date | string): string {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.slice(0, 10))) {
    return d.slice(0, 10);
  }
  const date = typeof d === 'string' ? new Date(d) : d;
  return date.toLocaleDateString('en-CA', { timeZone: TZ_ECUADOR });
}

/** Lunes (1) a sábado (6). Domingo no es día laborable. */
export function isDiaLaboralSemana(dateKey: string): boolean {
  const [y, m, day] = dateKey.split('-').map(Number);
  const dow = new Date(y, m - 1, day).getDay();
  return dow >= 1 && dow <= 6;
}

export function iterDatesInPeriod(fechaInicio: string, fechaFin: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${fechaInicio.slice(0, 10)}T12:00:00`);
  const end = new Date(`${fechaFin.slice(0, 10)}T12:00:00`);
  while (cursor <= end) {
    dates.push(toDateKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates;
}

export function diasEnPeriodo(fechaInicio: string, fechaFin: string): number {
  return iterDatesInPeriod(fechaInicio, fechaFin).length;
}

export function normalizeFeriados(raw: unknown): FeriadoItem[] {
  if (!Array.isArray(raw)) return [];
  const out: FeriadoItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const fecha = String((item as FeriadoItem).fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    const descripcion = String((item as FeriadoItem).descripcion || '').trim();
    out.push({ fecha, descripcion });
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

export function feriadosEnPeriodo(
  feriados: FeriadoItem[],
  fechaInicio: string,
  fechaFin: string,
): FeriadoItem[] {
  const ini = fechaInicio.slice(0, 10);
  const fin = fechaFin.slice(0, 10);
  return normalizeFeriados(feriados).filter((f) => f.fecha >= ini && f.fecha <= fin);
}

/** Días calendario del período (quincena = 15), menos feriados registrados. */
export function calcDiasLaborables(
  fechaInicio: string,
  fechaFin: string,
  feriados: FeriadoItem[] = [],
): number {
  const total = diasEnPeriodo(fechaInicio, fechaFin);
  const feriadosCount = feriadosEnPeriodo(feriados, fechaInicio, fechaFin).length;
  return Math.max(0, total - feriadosCount);
}

function getTodayEcuadorKey(): string {
  const d = new Date(Date.now() - 5 * 60 * 60 * 1000);
  return d.toISOString().split('T')[0];
}

function countDomingosOcurridosEnPeriodo(fechaInicio: string, fechaFin: string, hasta?: string): number {
  const hoy = getTodayEcuadorKey();
  const todayKey = hasta && hasta < hoy ? hasta : hoy;
  const ini = fechaInicio.slice(0, 10);
  const fin = fechaFin.slice(0, 10);

  // Si el período es estrictamente futuro respecto a hoy, no han ocurrido domingos
  if (ini > todayKey) return 0;

  // Solo contar domingos dentro del período que ya hayan transcurrido hasta hoy
  return iterDatesInPeriod(ini, fin).filter((d) => !isDiaLaboralSemana(d) && d <= todayKey).length;
}

function groupMarcacionesByDay(marcaciones: AsistenciaMarcacion[]): Map<string, AsistenciaMarcacion[]> {
  const map = new Map<string, AsistenciaMarcacion[]>();
  for (const m of marcaciones) {
    const key = toDateKey(m.fechaHora);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(m);
  }
  return map;
}

/** Día pagable: salida registrada (normal o con permiso), permiso pagado, o marcación legacy completa. */
export function isDiaAsistenciaPagable(marks: AsistenciaMarcacion[]): boolean {
  const tipos = new Set(marks.map((m) => m.tipo));
  return tipos.has('SALIDA') || tipos.has('SALIDA_PERMISO') || tipos.has('PERMISO') || tipos.has('MARCACION');
}

export function calcDiasLaborados(
  marcaciones: AsistenciaMarcacion[],
  feriados: FeriadoItem[],
  fechaInicio: string,
  fechaFin: string,
  hasContract: boolean,
  hasta?: string,
): { diasAsistencia: number; diasFeriado: number; diasLaborados: number } {
  const ini = fechaInicio.slice(0, 10);
  const fin = fechaFin.slice(0, 10);
  const byDay = groupMarcacionesByDay(marcaciones);

  let diasAsistencia = 0;
  for (const [dateKey, marks] of byDay) {
    if (dateKey < ini || dateKey > fin) continue;
    if (!isDiaLaboralSemana(dateKey)) continue;
    if (isDiaAsistenciaPagable(marks)) diasAsistencia += 1;
  }

  const feriadosDelPeriodo = feriadosEnPeriodo(feriados, fechaInicio, fechaFin).filter((f) =>
    isDiaLaboralSemana(f.fecha),
  );

  let diasFeriado = 0;
  if (hasContract) {
    for (const f of feriadosDelPeriodo) {
      const marks = byDay.get(f.fecha);
      const yaContado = marks && isDiaAsistenciaPagable(marks);
      if (!yaContado) diasFeriado += 1;
    }
  }

  let diasLaborados = diasAsistencia + diasFeriado;

  // Para colaboradores con contrato formal:
  // Solo se suman los domingos que YA han ocurrido hasta hoy en ese período,
  // y únicamente si el colaborador registra asistencias o feriados en el período:
  if (hasContract && (diasAsistencia > 0 || diasFeriado > 0)) {
    const domingosOcurridos = countDomingosOcurridosEnPeriodo(fechaInicio, fechaFin, hasta);
    diasLaborados += domingosOcurridos;
  }

  const diasLaborables = hasContract ? 15 : calcDiasLaborables(fechaInicio, fechaFin, feriados);
  diasLaborados = Math.min(diasLaborados, diasLaborables);

  return { diasAsistencia, diasFeriado, diasLaborados };
}
