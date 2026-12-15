import { saoPauloDateKey } from "#lib/date-filter";
import { normalizeWhatsAppMessageStatus } from "#lib/whatsapp/message-status";
import { chooseOfferedEvaluationSlot } from "#lib/ai-assistant/evaluation-choice-parser";
import { sbcSchedulingHorizonDays, sbcAttendanceHoursOn, sbcRecessOn } from "#lib/ai-assistant/sbc-attendance-hours";

type Message = { body: string; fromMe: boolean; status: string };

function dateAtNoon(key: string) {
  return new Date(`${key}T12:00:00-03:00`);
}

function addDays(key: string, days: number) {
  const date = dateAtNoon(key);
  date.setUTCDate(date.getUTCDate() + days);
  return saoPauloDateKey(date);
}

export function sbcEvaluationOptionsOn(key: string, now: Date): string[] {
  const date = dateAtNoon(key);
  if (!Number.isFinite(+date) || saoPauloDateKey(date) !== key) return [];
  // Recesso e dia reduzido saem do calendário; antes só 05/12 estava no código.
  const hours = sbcAttendanceHoursOn(key, date.getUTCDay());
  if (!hours) return [];
  // Data muito à frente não é agenda: a grade aceitava 01/06/2027.
  const today = saoPauloDateKey(now);
  if (key > addDays(today, sbcSchedulingHorizonDays(today))) return [];
  const slots: string[] = [];
  for (let minute = hours.firstMinute; minute <= hours.lastMinute; minute += 30) {
    const time = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
    if (new Date(`${key}T${time}:00-03:00`).getTime() > now.getTime()) slots.push(`${key}T${time}`);
  }
  return slots;
}

export function buildSbcEvaluationOptions(now: Date, days = 7): string[] {
  const today = saoPauloDateKey(now);
  const recess = sbcRecessOn(today) ?? sbcRecessOn(addDays(today, 1));
  const first = recess && !sbcEvaluationOptionsOn(today, now).length ? recess.reopen : today;
  const count = Math.min(sbcSchedulingHorizonDays(today) + 1, Math.max(1, Math.floor(days)));
  const slots: string[] = [];
  for (let day = 0; day < count; day += 1) {
    slots.push(...sbcEvaluationOptionsOn(addDays(first, day), now));
  }
  return slots;
}

export function schedulingSuggestionExpiry(texts: string[], now = new Date()): string | null {
  const mentionsSlot = texts.some((text) => /\b\d{1,2}\/\d{1,2}(?:\/\d{4})?\b/u.test(text) && /\b\d{1,2}(?:h|:\d{2})/iu.test(text));
  if (!mentionsSlot) return null;
  const interval = 30 * 60_000;
  return new Date((Math.floor(now.getTime() / interval) + 1) * interval).toISOString();
}

export function isSchedulingSuggestionExpired(usage: unknown, now = new Date()) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return false;
  const value = (usage as Record<string, unknown>).schedulingValidUntil;
  if (typeof value !== "string") return false;
  const expires = Date.parse(value);
  return !Number.isFinite(expires) || expires <= now.getTime();
}

export function validateSbcEvaluationChoice(params: {
  offer: Message;
  reply: Message;
  date: string;
  time: string;
  now: Date;
}) {
  return deriveSbcEvaluationChoice(params) === `${params.date}T${params.time}`;
}

export function deriveSbcEvaluationChoice(params: { offer: Message; reply: Message; now: Date; requestedDaySlots?: string[]; availableSlots?: readonly string[] }): string | null {
  const { offer, reply, now } = params;
  const sentStatus = normalizeWhatsAppMessageStatus(offer.status);
  if (!offer.fromMe || reply.fromMe || !sentStatus || !["sent", "delivered", "read", "played"].includes(sentStatus)) return null;
  const slots = params.availableSlots ?? [...buildSbcEvaluationOptions(now), ...(params.requestedDaySlots || [])];
  return chooseOfferedEvaluationSlot(offer.body, reply.body, slots,
    params.availableSlots ? undefined : (key) => sbcEvaluationOptionsOn(key, new Date(`${key}T00:00:00-03:00`)).length);
}
