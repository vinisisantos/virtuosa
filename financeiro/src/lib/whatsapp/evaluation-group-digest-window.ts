import { sbcAttendanceHoursOn } from "@/lib/ai-assistant/sbc-attendance-hours";
import { saoPauloDateKey, saoPauloDayRange } from "@/lib/date-filter";

export function sbcDigestWindow(now: Date) {
  const day = saoPauloDateKey(now);
  const { start, end } = saoPauloDayRange(now);
  const weekday = start.getUTCDay();
  const hours = sbcAttendanceHoursOn(day, weekday);
  if (!hours || day < "2026-12-16") return null;
  const openingHour = weekday === 6 ? 7 : 8;
  const opening = new Date(+start + (openingHour * 60 + 30) * 60_000);
  const close = new Date(+start + hours.lastMinute * 60_000);
  return { day, start, end, opening, close };
}

type AppointmentTime = { startTime: Date; previousStartTime?: Date | null };

export function digestForNotice(unit: string, event: AppointmentTime, now: Date) {
  if (unit !== "SBC") return null;
  const window = sbcDigestWindow(now);
  if (!window || now > window.close) return null;
  const touchesToday = [event.startTime, event.previousStartTime].some(time =>
    time && time >= window.start && time < window.end);
  return touchesToday ? window : null;
}

export function groupNoticeAvailableAt(appointment: { unit: string; startTime: Date }, now: Date, previousStartTime?: Date) {
  const window = digestForNotice(appointment.unit, { startTime: appointment.startTime, previousStartTime }, now);
  if (!window) return now;
  if (now < window.opening) return window.opening;
  // A fila já acorda a cada 5 s. Agrupa mudanças próximas sem perder uma avaliação iminente.
  const next = [appointment.startTime, previousStartTime].filter((time): time is Date => !!time && time > now);
  return new Date(Math.max(+now, Math.min(+now + 45_000, +window.close, ...next.map(time => +time - 5_000))));
}
