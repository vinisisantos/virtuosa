import { Prisma } from "@prisma/client";
import { aliceMayAttend } from "@/lib/ai-assistant/autonomy/unit-window";
import { classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { otherProcedureRequest } from "#lib/ai-assistant/sbc-other-procedure";
import { aliceHealthHistoryRequiresHuman } from "@/lib/alice/fear-policy";

const FINISHED = ["needs_human", "failed", "skipped"];
/** Assuntos que a equipe precisa responder antes de a Alice voltar. A chave é o erro gravado no turno. */
const TEAM_FIRST: Record<string, PendingRefusal> = {
  clinical_safety: "clinical", minor_requires_review: "clinical",
  customer_requested_human: "person_requested", customer_contact_refused: "contact_refused",
  unsupported_procedure: "unsupported",
};
export type PendingRefusal = "clinical" | "person_requested" | "contact_refused" | "unsupported" | "uncertain_send"
  | "booking" | "declined" | "manual_only" | "outside_window" | "unknown";

const refusalText: Record<Exclude<PendingRefusal, "declined">, string> = {
  clinical: "A mensagem pendente traz um assunto de saúde. Responda por aqui e ative a Alice em seguida.",
  person_requested: "Esta pessoa pediu atendimento da equipe. Responda por aqui e ative a Alice em seguida.",
  contact_refused: "Esta pessoa pediu para não receber mensagens. A Alice não foi ativada.",
  unsupported: "O procedimento pedido não está na base da Alice. Responda por aqui e ative a Alice em seguida.",
  uncertain_send: "Um envio anterior pode ter chegado. Confira no WhatsApp, responda por aqui e ative a Alice em seguida.",
  booking: "Há um agendamento ligado a esta mensagem. Confira a agenda, responda por aqui e ative a Alice em seguida.",
  manual_only: "O cadastro deste contato permite apenas atendimento da equipe.",
  outside_window: "Confira a mensagem pendente: ela é de outro fim de semana. Responda por aqui e ative a Alice em seguida.",
  unknown: "A Alice não retomou a mensagem pendente. Responda por aqui e ative a Alice em seguida.",
};
export const pendingRefusalText = (reason: Exclude<PendingRefusal, "declined">) => refusalText[reason];

/**
 * O alerta de saúde fica gravado na conversa. Depois que alguém da equipe respondeu, ele só vale
 * se o que a pessoa escreveu em seguida também tratar de saúde.
 */
async function teamAnsweredHealthConcern(turn: { conversationId: string; sourceMessageId: string; unit: string }, tx: Prisma.TransactionClient) {
  const recent = await tx.whatsAppMessage.findMany({ where: { conversationId: turn.conversationId, status: { notIn: ["deleted", "failed", "error"] },
    NOT: { type: "secretEncryptedMessage", body: "" } },
    select: { id: true, fromMe: true, type: true, body: true, respondedBy: true }, orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 });
  const answer = recent.findIndex(message => message.fromMe);
  const pending = recent.slice(0, Math.max(answer, 0));
  return Boolean(recent[answer]?.respondedBy) && pending.some(message => message.id === turn.sourceMessageId)
    && pending.every(message => message.type === "text" && message.body.trim() && !aliceHealthHistoryRequiresHuman(message.body))
    && classifyAliceHandoff({ unit: turn.unit === "Osasco" ? "Osasco" : "SBC", incomingMessages: pending.map(message => message.body) }) !== "clinical_safety";
}

/** Em SBC, quem veio por um procedimento fora da base e agora pede outro que a Alice atende pode ser retomado. */
async function asksSupportedProcedure(turn: { conversationId: string; unit: string }, tx: Prisma.TransactionClient) {
  if (turn.unit !== "SBC") return false;
  const recent = await tx.whatsAppMessage.findMany({ where: { conversationId: turn.conversationId, type: "text",
    status: { notIn: ["deleted", "failed", "error"] } }, select: { fromMe: true, body: true, timestamp: true },
    orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 });
  return otherProcedureRequest(recent.reverse()) !== null;
}

/**
 * O clique da equipe reabre qualquer mensagem encerrada sem envio, seja qual for o erro ou o número de tentativas.
 * Só roda por ação explícita e sob lockAliceQueue. A resposta barrada é descartada e a conversa é relida.
 */
export async function reopenPendingAliceTurn(turnId: string, tx: Prisma.TransactionClient, now: Date): Promise<PendingRefusal | null> {
  const turn = await tx.aliceAutonomousTurn.findFirst({ where: { id: turnId }, select: { id: true, conversationId: true, instanceId: true,
    unit: true, sourceMessageId: true, status: true, error: true, createdAt: true, claimToken: true, firstSentAt: true,
    nextMessageIndex: true, providerMessageIds: true, appointmentId: true } });
  if (!turn) return "unknown";
  const error = turn.error || "";
  if (turn.status === "uncertain" || error.includes("uncertain") || turn.firstSentAt || turn.nextMessageIndex !== 0
    || !Array.isArray(turn.providerMessageIds) || turn.providerMessageIds.length) return "uncertain_send";
  if (error === "customer_declined") return "declined";
  const healthAnswered = error === "clinical_safety" && await teamAnsweredHealthConcern(turn, tx);
  const supportedNow = error === "unsupported_procedure" && await asksSupportedProcedure(turn, tx);
  if (TEAM_FIRST[error] && !healthAnswered && !supportedNow) return TEAM_FIRST[error];
  if (!FINISHED.includes(turn.status) || turn.claimToken) return "unknown";
  // A trava de envio compara a janela com a criação do turno: reabrir um de outra janela não responderia ninguém.
  if (!aliceMayAttend(turn.instanceId, now, turn.createdAt)) return "outside_window";
  const [booking, escalated] = await Promise.all([
    tx.aliceAutoSchedule.findUnique({ where: { conversationId_replyMessageId: { conversationId: turn.conversationId,
      replyMessageId: turn.sourceMessageId } }, select: { id: true } }),
    tx.leadMemory.findFirst({ where: { conversationId: turn.conversationId, unidade: turn.unit, escalarHumano: true }, select: { id: true } }),
  ]);
  if (booking || turn.appointmentId) return "booking";
  if (escalated && !healthAnswered && !await teamAnsweredHealthConcern(turn, tx)) return "clinical";
  const reopened = await tx.aliceAutonomousTurn.updateMany({
    where: { id: turn.id, status: turn.status, claimToken: null, firstSentAt: null, nextMessageIndex: 0, appointmentId: null },
    // replyRecoveryAt faz a Alice reler pela data em que a mensagem foi escrita e não tratar um horário vencido como escolha.
    data: { status: "queued", error: null, completedAt: null, claimedAt: null, messagesJson: Prisma.JsonNull,
      availableAt: now, replyDueAt: null, replyRecoveryAt: now, updatedAt: now },
  });
  return reopened.count === 1 ? null : "unknown";
}
