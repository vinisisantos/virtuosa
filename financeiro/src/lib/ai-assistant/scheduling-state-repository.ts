import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sbcSchedulingParts, spokenDateKey, type SbcSchedulingPrompt, type SchedulingReply } from "#lib/ai-assistant/sbc-scheduling-exchange";
import { readEvaluationRequest } from "#lib/ai-assistant/evaluation-choice-parser";
import { splitDirectEvaluationReplies } from "#lib/ai-assistant/evaluation-reply-segments";
import { mergeSchedulingIntent, readSchedulingIntent, type SchedulingIntent, type SchedulingState }
  from "@/lib/ai-assistant/scheduling-state";

type Database = Prisma.TransactionClient | typeof prisma;

/** A oferta vale um dia, igual à janela que o seletor já aplica às mensagens. */
export const ALICE_SCHEDULING_OFFER_TTL_MS = 24 * 60 * 60_000;

const empty: SchedulingState = { dayKey: null, period: null, time: null, offerMessageId: null,
  offeredSlots: [], offerExpiresAt: null, filledFromMessageId: null };

export async function loadAliceSchedulingState(conversationId: string, database: Database = prisma, instanceId?: string): Promise<SchedulingState> {
  const row = await database.aliceSchedulingState.findUnique({ where: { conversationId } });
  if (row && instanceId && row.instanceId !== instanceId) return empty;
  return row ? { dayKey: row.dayKey, period: row.period, time: row.time, offerMessageId: row.offerMessageId,
    offeredSlots: row.offeredSlots, offerExpiresAt: row.offerExpiresAt, filledFromMessageId: row.filledFromMessageId } : empty;
}

/** Uma oferta nova reabre a negociação: a escolha anterior deixa de valer. */
export async function recordAliceSchedulingOffer(params: {
  conversationId: string; instanceId: string; messageId: string; slots: readonly string[]; now: Date;
}, database: Database = prisma) {
  if (!params.slots.length) return;
  const data = { instanceId: params.instanceId, offerMessageId: params.messageId, offeredSlots: [...params.slots],
    offerExpiresAt: new Date(params.now.getTime() + ALICE_SCHEDULING_OFFER_TTL_MS),
    dayKey: null, period: null, time: null, filledFromMessageId: null };
  await database.aliceSchedulingState.upsert({ where: { conversationId: params.conversationId },
    create: { conversationId: params.conversationId, ...data }, update: data });
}

/** Registra uma pergunta de preferência e mantém as escolhas parciais ainda válidas. */
export async function recordAliceSchedulingPrompt(params: {
  conversationId: string; instanceId: string; messageId: string; slots: readonly string[]; now: Date;
  /** A pergunta só pede o campo que falta: a negociação ativa segue com a oferta e o prazo originais. */
  completesChoice?: boolean;
}, database: Database = prisma) {
  if (!params.slots.length) return;
  const current = await loadAliceSchedulingState(params.conversationId, database, params.instanceId);
  const active = Boolean(current.offerMessageId && current.offerExpiresAt
    && current.offerExpiresAt.getTime() > params.now.getTime());
  if (active && params.completesChoice) return;
  const daySlots = current.dayKey ? params.slots.filter((slot) => slot.startsWith(`${current.dayKey}T`)) : [];
  const selectedSlotStillValid = !current.dayKey || daySlots.some((slot) => !current.time || slot.endsWith(current.time));
  const preserve = active && selectedSlotStillValid;
  const data = { instanceId: params.instanceId, offerMessageId: params.messageId, offeredSlots: [...params.slots],
    offerExpiresAt: new Date(params.now.getTime() + ALICE_SCHEDULING_OFFER_TTL_MS),
    dayKey: preserve ? current.dayKey : null,
    period: preserve ? current.period : null,
    time: preserve ? current.time : null,
    filledFromMessageId: preserve ? current.filledFromMessageId : null };
  await database.aliceSchedulingState.upsert({ where: { conversationId: params.conversationId },
    create: { conversationId: params.conversationId, ...data }, update: data });
}

/**
 * Acumula a escolha a partir das mensagens da cliente que ainda não foram lidas.
 * Devolve o estado já mesclado, para o mesmo valor servir à seleção deste turno.
 */
export async function recordAliceSchedulingChoice(params: {
  conversationId: string; instanceId: string; grid: readonly string[];
  replies: readonly SchedulingReply[];
  sbcPrompt?: SbcSchedulingPrompt;
}, database: Database = prisma): Promise<SchedulingState> {
  const current = await loadAliceSchedulingState(params.conversationId, database, params.instanceId);
  if (!current.offerMessageId) return current;
  // Validar o conjunto antes de gravar. Em "domingo" + "10h", ignorar a
  // primeira parte tornaria a segunda um aceite do dia da oferta anterior.
  const parsed = splitDirectEvaluationReplies(params.sbcPrompt
    ? sbcSchedulingParts(params.sbcPrompt.message, params.replies, current, params.sbcPrompt.now)
    : params.replies.map(reply => reply.body));
  const choice = !parsed.blocked && readEvaluationRequest(parsed.selections, params.grid,
    params.sbcPrompt && spokenDateKey(params.replies, params.sbcPrompt.now));
  if (!choice || choice.time && choice.time === parsed.rejectedTime) return current;
  const { period } = readSchedulingIntent(choice.text, params.grid);
  const read: SchedulingIntent = { dayKey: choice.dayKey, period, time: choice.time };
  if (!read.dayKey && !read.period && !read.time) return current;
  const intent = mergeSchedulingIntent(current, read);
  const filledFromMessageId = params.replies.at(-1)!.id;
  if (intent.dayKey === current.dayKey && intent.period === current.period && intent.time === current.time
    && filledFromMessageId === current.filledFromMessageId) return current;
  const updated = { ...current, ...intent, filledFromMessageId };
  await database.aliceSchedulingState.update({ where: { conversationId: params.conversationId, instanceId: params.instanceId },
    data: { dayKey: updated.dayKey, period: updated.period, time: updated.time, filledFromMessageId } });
  return updated;
}

/** Depois da reserva a negociação acabou; o histórico fica no agendamento. */
export async function clearAliceSchedulingState(conversationId: string, database: Database = prisma) {
  await database.aliceSchedulingState.deleteMany({ where: { conversationId } });
}
