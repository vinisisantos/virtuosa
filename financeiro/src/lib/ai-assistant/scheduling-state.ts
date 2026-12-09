import { parseClockTokens } from "#lib/ai-assistant/clock-parser";
import { evaluationSlotPeriod } from "#lib/ai-assistant/evaluation-offer-policy";

/**
 * Estado da negociação de agenda.
 *
 * A oferta e a escolha da cliente só existiam como texto no WhatsApp e eram
 * reconstruídas por regex a cada turno. Quando o dia vinha em uma mensagem e o
 * horário em outra, nada ligava as duas: a Alice repetia a pergunta que a
 * cliente acabara de responder. Aqui a escolha é acumulada campo a campo.
 */
export type SchedulingIntent = { dayKey: string | null; period: string | null; time: string | null };
export type SchedulingState = SchedulingIntent & {
  offerMessageId: string | null; offeredSlots: readonly string[]; offerExpiresAt: Date | null;
  /** Última mensagem da cliente que alimentou a escolha; impede reservar com estado antigo. */
  filledFromMessageId: string | null;
};

const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}|\p{Cf}/gu, "").toLowerCase();
const weekdays = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const weekdayPattern = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?\b/gu;
const datePattern = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/gu;
const periodPattern = /\b(manha|tarde|noite)\b/gu;
const periodLabels: Record<string, string> = { manha: "morning", tarde: "afternoon", noite: "evening" };

const slotDay = (slot: string) => slot.slice(0, 10);
const slotTime = (slot: string) => slot.slice(11);
const weekdayOf = (dayKey: string) => weekdays[new Date(`${dayKey}T12:00:00-03:00`).getUTCDay()];

/**
 * Lê dia, período e horário de um texto da cliente. O dia só é aceito quando
 * casa com exatamente um dia da grade: "terça" vira data porque a grade cobre
 * sete dias e cada dia da semana aparece uma única vez.
 */
export function readSchedulingIntent(text: string, grid: readonly string[]): SchedulingIntent {
  const normalized = normalize(text);
  const days = [...new Set(grid.map(slotDay))];
  const intent: SchedulingIntent = { dayKey: null, period: null, time: null };

  const dates = [...normalized.matchAll(datePattern)];
  const named = [...normalized.matchAll(weekdayPattern)];
  if (dates.length === 1) {
    const [, day, month, year] = dates[0];
    const matched = days.filter((key) => key.slice(5) === `${month.padStart(2, "0")}-${day.padStart(2, "0")}`
      && (!year || key.startsWith(year)));
    if (matched.length === 1) intent.dayKey = matched[0];
  } else if (!dates.length && named.length === 1) {
    const matched = days.filter((key) => weekdayOf(key) === named[0][1]);
    if (matched.length === 1) intent.dayKey = matched[0];
  }

  const periodsFound = [...new Set([...normalized.matchAll(periodPattern)].map((match) => periodLabels[match[1]]))];
  if (periodsFound.length === 1) intent.period = periodsFound[0];

  const clocks = parseClockTokens(normalized);
  // Vários horários na mesma mensagem não são uma escolha: a cliente ainda está comparando.
  if (clocks?.length === 1) intent.time = clocks[0].time;
  return intent;
}

/** Mescla sem apagar: um campo só muda quando a mensagem nova o informa. */
export function mergeSchedulingIntent(previous: SchedulingIntent, incoming: SchedulingIntent): SchedulingIntent {
  const merged = {
    dayKey: incoming.dayKey ?? previous.dayKey,
    period: incoming.period ?? previous.period,
    time: incoming.time ?? previous.time,
  };
  // Trocar o dia invalida um horário escolhido para o dia anterior.
  if (incoming.dayKey && previous.dayKey && incoming.dayKey !== previous.dayKey && !incoming.time) merged.time = null;
  // O horário explícito manda sobre o período pedido antes.
  if (merged.time && merged.period && evaluationSlotPeriod(merged.time) !== merged.period) {
    return incoming.time ? { ...merged, period: evaluationSlotPeriod(merged.time) } : { ...merged, time: null };
  }
  return merged;
}

/**
 * O dia da escolha. Uma oferta de um único dia já carrega o dia: respondendo
 * "o horário das 18h" a "no dia 14/12 temos 10h, 14h ou 18h", a cliente
 * escolheu por inteiro e pedir o dia de novo é repetir o que ela respondeu.
 */
export function schedulingDayKey(state: Pick<SchedulingState, "dayKey" | "offeredSlots">): string | null {
  if (state.dayKey) return state.dayKey;
  const days = new Set(state.offeredSlots.map(slotDay));
  return days.size === 1 ? [...days][0] : null;
}

/**
 * Converte a escolha acumulada em um horário da grade. Exige dia e horário:
 * período sozinho continua pedindo esclarecimento, nunca vira reserva.
 */
export function resolveSchedulingSlot(state: SchedulingState, grid: readonly string[], now: Date): string | null {
  // Sem oferta viva não há negociação em curso: um dia e um horário soltos no
  // histórico não autorizam reserva.
  const dayKey = schedulingDayKey(state);
  if (!state.offeredSlots.length || !dayKey || !state.time) return null;
  if (state.offerExpiresAt && state.offerExpiresAt.getTime() <= now.getTime()) return null;
  const slot = `${dayKey}T${state.time}`;
  // A grade manda sobre a oferta: a cliente pode escolher um dia que ainda não
  // tinha sido ofertado, desde que o horário exista e continue livre.
  return grid.includes(slot) ? slot : null;
}

/** O campo que ainda falta, para perguntar só isso em vez de repetir o pedido inteiro. */
export function missingSchedulingField(state: SchedulingIntent): "day" | "time" | null {
  if (!state.dayKey) return "day";
  if (!state.time) return "time";
  return null;
}
