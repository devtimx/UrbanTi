/** Local calendar helpers (YYYY-MM-DD) matching trip departure_date. */
export function toLocalDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDays(date: Date, days: number): Date {
  const copy = new Date(date.getTime());
  copy.setDate(copy.getDate() + days);
  return copy;
}

const WEEKDAYS = ['dom', 'lun', 'mar', 'mie', 'jue', 'vie', 'sab'];
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

export function formatDateLabel(dateString: string, todayString?: string): string {
  const [year, month, day] = dateString.split('-').map(Number);
  if (!year || !month || !day) return dateString;
  const date = new Date(year, month - 1, day);
  const prefix = todayString && dateString === todayString ? 'Hoy' : null;
  const base = `${WEEKDAYS[date.getDay()]} ${day} ${MONTHS[month - 1]}`;
  return prefix ? `${prefix} · ${base}` : base;
}

export function formatTimeLabel(scheduledTime: string | null): string {
  if (!scheduledTime) return 'Cupo lleno';
  const [h, m] = scheduledTime.split(':');
  if (h === undefined || m === undefined) return scheduledTime;
  const hour = Number(h);
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const display = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(display).padStart(2, '0')}:${m} ${suffix}`;
}
