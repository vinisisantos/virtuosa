import type { Prisma } from "@prisma/client";
import { saoPauloDateKey } from "#lib/date-filter";
import { aliceEvaluationAllowedPeriods, evaluationSlotPeriod } from "#lib/ai-assistant/evaluation-offer-policy";
import { readSchedulingIntent } from "#lib/ai-assistant/scheduling-state";
import { addDaysToDateKey, buildEvaluationAvailabilitySlots, evaluationAvailabilityRange } from "#lib/evaluation-availability";

export const OSASCO_EVALUATION_MINUTES = 40;

/** Feriados em que a unidade não abre. A grade semanal não os conhece; datas passadas podem sair sem efeito. */
export const OSASCO_CLOSED_DATES: readonly string[] = ["2026-12-25", "2027-01-01"];

export async function osascoEvaluationSlots(db: Pick<Prisma.TransactionClient, "agendamento">,
  now: Date, selectedDay?: string) {
  const startDate = selectedDay || saoPauloDateKey(now);
  const endDate = selectedDay || addDaysToDateKey(startDate, 6);
  const { start, endExclusive } = evaluationAvailabilityRange(startDate, endDate);
  const occupied = await db.agendamento.findMany({
    where: { unit: "Osasco", procedimento: { contains: "avalia", mode: "insensitive" },
      status: { notIn: ["cancelado", "desmarcou", "falta"] }, startTime: { lt: endExclusive }, endTime: { gt: start } },
    select: { startTime: true, endTime: true },
  });
  return buildEvaluationAvailabilitySlots({ startDate, endDate, now }).filter(slot => {
    const begin = new Date(slot.id + ":00-03:00");
    const end = +begin + OSASCO_EVALUATION_MINUTES * 60_000;
    const saturday = new Date(slot.date + "T12:00:00-03:00").getUTCDay() === 6;
    return !OSASCO_CLOSED_DATES.includes(slot.date) && slot.time >= (saturday ? "08:00" : "10:00")
      && end <= +new Date(slot.date + (saturday ? "T13:00:00-03:00" : "T20:00:00-03:00"))
      && !occupied.some(row => +row.startTime < end && +row.endTime > +begin);
  }).map(slot => slot.id);
}

export const OSASCO_SATURDAY_CLOSING = "Aos sábados, a unidade de Osasco fecha às 13h.";

const normalizeInquiry = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .toLowerCase().replace(/[.!?]+$/u, "").replace(/\s+/gu, " ").trim();
const brandQuestion = /^(?:e )?qual (?:e )?a marca (?:do botox|da toxina(?: botulinica)?)$/u;
const applicationTiming = /^(?:e )?qual (?:e )?o prazo (?:para|pra) (?:agendar|marcar) (?:a )?(?:aplicacao (?:do|de) )?botox$/u;
const generalAvailability = /^(?:qual|quais|que) (?:os? )?(?:dias?|horarios?)(?: (?:e )?horarios?)?(?: (?:voce[s]? )?(?:tem|teria[m]?|ha|estao))?(?: horarios?)?(?: disponiv(?:el|eis))?(?: (?:para|pra|de) (?:uma |a )?avaliacao)?$/u;
const saturdayAfter = /^(?:no |aos? )?sabados? (?:depois das?|apos as?) (\d{1,2})(?::(\d{2})|h(\d{2})?)?$/u;
const weekdayWork = /^(?:na semana|durante a semana|nos dias de semana) (?:eu )?trabalho ate as (\d{1,2})(?:h)?(?: ou (?:ate )?as (\d{1,2})h?)?$/u;

const requestedDay = /\b(?:(?:para|pra) (?:a |o )?|(?:na|no|nessa|nesse|nesta|neste) )?(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?\b/u;
const requestedPeriod = /\b(?:(?:na parte da|no periodo da|de|pela|a|da) )?(?:manha|tarde|noite)\b/u;
const availableHours = /^(?:(?:voce|voces|vc|vcs) )?(?:tem|teria|teriam|ha) (?:(?:qual|quais|que|algum|alguma) )?(?:horarios?|horas?|vagas?|disponibilidade)(?: disponiv(?:el|eis))?$/u;

function dayLabel(key: string) {
  const weekday = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "UTC" }).format(new Date(key + "T12:00:00Z"));
  return weekday + ", " + key.split("-").reverse().join("/");
}

const clockLabel = (slot: string) => slot.slice(11).replace(":", "h").replace(/h00$/u, "h");

function weekdayInquiry(text: string, slots: readonly string[], prompt: unknown, now: Date) {
  if (!requestedDay.test(text)) return null;
  // Só responder diretamente se, removidas as preferências, sobrar apenas a consulta de horários.
  const question = text.replace(requestedDay, " ").replace(requestedPeriod, " ")
    .replace(/[,!?]+/gu, " ").replace(/\s+/gu, " ").trim().replace(/^e /u, "").replace(/ por favor$/u, "")
    .replace(/\bvcs?\b/gu, "voces").replace(/\bque horas?\b/u, "que horario");
  if (!generalAvailability.test(question) && !availableHours.test(question)) return null;
  const { dayKey, period } = readSchedulingIntent(text, slots);
  return osascoDayOptions(dayKey, period, slots, prompt, now);
}

export function osascoDayOptions(dayKey: string | null, period: string | null, slots: readonly string[], prompt: unknown, now: Date) {
  const allowed = aliceEvaluationAllowedPeriods(prompt, now);
  const options = [...new Set(slots)].filter(slot => {
    if (!dayKey || !slot.startsWith(dayKey + "T")) return false;
    const part = evaluationSlotPeriod(slot.slice(11));
    return (!period || part === period) && allowed.has(part);
  }).sort();
  if (!dayKey || !options.length) return "Não encontrei um horário de avaliação para essa preferência em Osasco. Qual outro dia funcionaria para você?";
  const selected = options.length <= 3 ? options : [options[0], options[Math.floor(options.length / 2)], options[options.length - 1]];
  const hours = new Intl.ListFormat("pt-BR", { type: "disjunction" }).format(selected.map(clockLabel));
  return `Para ${dayLabel(dayKey)}, tenho ${hours} para sua avaliação em Osasco. `
    + (selected.length === 1 ? "Esse horário funciona para você?" : "Qual horário fica melhor para você?");
}

export function osascoEvaluationInquiryReply(parts: readonly string[], slots: readonly string[], prompt?: unknown, now = new Date()) {
  const lines = parts.map(normalizeInquiry).filter(text => text && !/^(?:oi|ola|boa tarde|bom dia|boa noite)$/u.test(text));
  if (!lines.length) return null;
  const asksBrand = lines.some(text => brandQuestion.test(text));
  const asksTiming = lines.some(text => applicationTiming.test(text));
  const simple = lines.every(text => generalAvailability.test(text) || brandQuestion.test(text) || applicationTiming.test(text));
  const saturday = lines.map(text => text.match(saturdayAfter)).find(Boolean);
  const work = lines.map(text => text.match(weekdayWork)).find(Boolean);
  const workHours = work ? work.slice(1).filter(Boolean).map(Number) : [];
  const afterClosing = saturday && Number(saturday[1]) >= 13 && Number(saturday[1]) < 24
    && workHours.length && workHours.every(hour => hour < 24)
    && lines.every(text => saturdayAfter.test(text) || weekdayWork.test(text)
      || /^(?:no sabado|sai[ou] do (?:servico|trabalho) (?:a|as) \d{1,2}h?)$/u.test(text));
  if (!simple && !afterClosing) return weekdayInquiry(lines.join(" "), slots, prompt, now);
  const lead = asksBrand ? "A marca da toxina que usamos é Dysport." : "";
  const timing = asksTiming ? "Podemos marcar a avaliação mais próxima. A recepção e a especialista verificam a disponibilidade da doutora para a aplicação." : "";
  if (asksBrand && !asksTiming && lines.every(text => brandQuestion.test(text))) return lead;
  const candidates = slots.filter(slot => {
    if (!afterClosing) return true;
    const weekday = new Date(slot.slice(0,10) + "T12:00:00Z").getUTCDay();
    return weekday >= 1 && weekday <= 5 && slot.slice(11) > String(Math.min(...workHours)).padStart(2, "0") + ":00";
  }).slice().sort();
  const first = candidates[0];
  const next = candidates.find(slot => slot.slice(0,10) !== first?.slice(0,10));
  const offered = [first, next].filter((slot): slot is string => Boolean(slot))
    .map(slot => dayLabel(slot.slice(0, 10)) + ", às " + clockLabel(slot));
  const opening = afterClosing ? OSASCO_SATURDAY_CLOSING : lead;
  const proposal = offered.length ? "Para sua avaliação em Osasco, tenho " + offered.join(" ou ") + "."
    : "Qual outro dia você conseguiria vir para a avaliação em Osasco?";
  const question = !offered.length ? "" : afterClosing ? "Algum desses horários funciona num dia em que você sai mais cedo do trabalho?" : "Funciona para você?";
  return [opening, timing, proposal, question].filter(Boolean).join(" ");
}
