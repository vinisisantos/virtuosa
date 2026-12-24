import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AiAssistantError } from "@/lib/ai-assistant/policy";
import { clearAliceEscalationOnResume } from "@/lib/alice/runtime-memory";
import { aliceCanResumeGeneralFear, aliceHealthHistoryRequiresHuman } from "@/lib/alice/fear-policy";
import { aliceMayAttend, autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { ALICE_AUTONOMY_RECOVERY_WINDOW_MS } from "@/lib/ai-assistant/autonomy/policy";
import { enqueueAliceTurnInTransaction, lockAliceQueue } from "@/lib/ai-assistant/autonomy/queue";
import { loadCrossedAliceReplies } from "@/lib/ai-assistant/autonomy/crossed-replies";
import { pendingRefusalText, reopenPendingAliceTurn } from "@/lib/ai-assistant/autonomy/pending-reopen";
import { recoverAlicePeriodNegotiation } from "@/lib/ai-assistant/autonomy/period-negotiation-recovery";
import { isSbcBookingChoiceClarification } from "@/lib/ai-assistant/sbc-scheduling-exchange";

type Enqueued = { queued: boolean; reason: string; turnId?: string };
/** Conclui a retomada pedida pela equipe. Devolve o turno a processar ou null quando não há resposta pendente. */
async function resumePending(turn: Enqueued, tx: Prisma.TransactionClient, now: Date) {
  if (turn.queued) return turn.turnId || null;
  if (["processing", "sending", "sent"].includes(turn.reason)) return null;
  const refusal = turn.turnId ? await reopenPendingAliceTurn(turn.turnId, tx, now)
    : turn.reason === "manual_only" ? "manual_only" : "unknown";
  // Quem encerrou a conversa não espera resposta: a Alice fica pronta para a próxima mensagem.
  if (refusal === "declined") return null;
  if (refusal) throw new AiAssistantError(pendingRefusalText(refusal), 409);
  return turn.turnId || null;
}

type ModeSnapshot = { aiMode: string; aiModeUpdatedBy: string | null; aiModeUpdatedAt: Date | null; instanceId: string };

export function activateAliceConversation(conversationId: string, prior: ModeSnapshot, operator: string, activatedAt: Date,
  expectedSourceMessageId?: string | null, database = prisma, now = new Date()) {
  const unit = autonomousUnit(prior.instanceId);
  if (!unit || !aliceMayAttend(prior.instanceId, now) || !operator) throw new AiAssistantError("Conversa fora do escopo da Alice.", 403);
  return database.$transaction(async (tx) => {
    await lockAliceQueue(conversationId, tx);
    const changed = await tx.whatsAppConversation.updateMany({
      where: { id: conversationId, instanceId: prior.instanceId, aiMode: prior.aiMode, aiModeUpdatedAt: prior.aiModeUpdatedAt,
        aiModeUpdatedBy: prior.aiModeUpdatedBy, blockedAt: null, archivedAt: null, commercialPaused: false,
        status: { notIn: ["closed", "resolved", "lost"] }, commercialHolds: { none: {} },
        instance: { unit, status: "connected" } },
      data: { aiMode: "agent", aiModeUpdatedAt: now, aiModeUpdatedBy: operator },
    });
    if (!changed.count) throw new AiAssistantError("A conversa mudou ou está pausada. Atualize antes de ativar a Alice.", 409);
    const history = {
      where: { conversationId, status: { not: "deleted" }, NOT: { type: "secretEncryptedMessage", body: "" } },
      select: { id: true, messageId: true, timestamp: true, createdAt: true, fromMe: true, type: true, body: true,
        respondedBy: true, respondedByName: true },
      orderBy: [{ timestamp: "desc" }, { id: "desc" }],
    } satisfies Prisma.WhatsAppMessageFindManyArgs;
    let latest = await tx.whatsAppMessage.findFirst(history);
    if (latest?.fromMe && !latest.respondedBy && latest.respondedByName === "Alice") {
      // Uma saída da Alice que cruzou com a mensagem da cliente não a respondeu.
      const recent = await tx.whatsAppMessage.findMany({ ...history, take: 10 });
      const customerIndex = recent.findIndex(message => !message.fromMe);
      const crossed = customerIndex > 0 ? await loadCrossedAliceReplies(recent.slice(0, customerIndex), conversationId,
        recent[customerIndex].id, tx) : [];
      if (crossed.length && crossed.length === customerIndex) latest = recent[customerIndex];
    }
    if (expectedSourceMessageId && (latest?.id !== expectedSourceMessageId || latest.fromMe)) {
      throw new AiAssistantError("A conversa já mudou; a mensagem selecionada não será retomada.", 409);
    }
    if (unit === "Osasco") {
      await clearAliceEscalationOnResume({ conversationId, instanceId: prior.instanceId, unidade: unit }, tx);
      // O clique da equipe também retoma o que ficou pendente antes do fim de semana.
      if (latest && !latest.fromMe && latest.timestamp >= activatedAt) {
        const turn = await enqueueAliceTurnInTransaction({ conversationId, instanceId: prior.instanceId,
          sourceMessageId: latest.id, timestamp: latest.timestamp, origin: "inbound", resumeHumanPauseBy: operator }, tx, activatedAt, now);
        await resumePending(turn, tx, now);
      }
      return null;
    }
    let pendingTurnId: string | null = null;
    if (latest && !latest.fromMe) {
      const existing = await tx.aliceAutonomousTurn.findUnique({
        where: { conversationId_sourceMessageId: { conversationId, sourceMessageId: latest.id } },
        select: { origin: true, status: true, error: true, attempts: true, firstSentAt: true, generationStartedAt: true,
          nextMessageIndex: true, providerMessageIds: true, appointmentId: true, messagesJson: true, claimToken: true },
      });
      // Uma mensagem anterior ao início da operação entra como pendência antiga, mesmo que já tenha um turno.
      const sinceActivation = latest.timestamp >= activatedAt && latest.createdAt >= activatedAt;
      const origin = sinceActivation && existing?.origin !== "backlog" ? "inbound" : "backlog";
      let resumeClinicalFearBy: string | undefined;
      const recoveryCutoff = new Date(now.getTime() - ALICE_AUTONOMY_RECOVERY_WINDOW_MS);
      if (prior.aiMode === "manual" && prior.aiModeUpdatedBy === "alice-handoff" && existing
        && ["needs_human", "failed"].includes(existing.status) && existing.error === "clinical_safety"
        && latest.timestamp >= recoveryCutoff && latest.createdAt >= recoveryCutoff && latest.type === "text" && latest.body.trim()
        && existing.attempts <= 1 && !existing.firstSentAt && !existing.generationStartedAt && existing.nextMessageIndex === 0
        && Array.isArray(existing.providerMessageIds) && existing.providerMessageIds.length === 0
        && !existing.appointmentId && existing.messagesJson === null && !existing.claimToken) {
        const [history, memory] = await Promise.all([
          tx.whatsAppMessage.findMany({ where: { conversationId, status: { not: "deleted" },
            NOT: { type: "secretEncryptedMessage", body: "" } },
            select: { id: true, fromMe: true, timestamp: true, type: true, status: true, body: true },
            orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 }),
          tx.leadMemory.findFirst({ where: { conversationId, unidade: "SBC" }, select: { escalarHumano: true,
            motivoEscalonamento: true, saudeObservacoes: true } }),
        ]);
        const dialogue = history.reverse();
        const lastAcceptedTeamIndex = dialogue.findLastIndex((message) => message.fromMe
          && ["sent", "delivered", "read", "played"].includes(message.status));
        const pending = dialogue.slice(lastAcceptedTeamIndex + 1);
        const incoming = pending.filter((message) => !message.fromMe);
        const memoryEscalationIsStale = memory?.escalarHumano === true && memory.motivoEscalonamento === "clinical_safety"
          && !aliceHealthHistoryRequiresHuman(memory.saudeObservacoes);
        const fearDialogue = pending.map((message) => ({ role: message.fromMe ? "atendente" : "cliente", text: message.body }));
        if (memoryEscalationIsStale && aliceCanResumeGeneralFear(fearDialogue, memory?.saudeObservacoes)
          && pending.length > 0 && pending.every((message) => message.type === "text") && incoming.at(-1)?.id === latest.id) {
          // Uma anotação de procedimentos prévios, sem condição ou reação, não deve manter falso escalonamento clínico.
          await clearAliceEscalationOnResume({ conversationId, instanceId: prior.instanceId, unidade: "SBC" }, tx);
          resumeClinicalFearBy = operator;
        }
      }
      const turn = await enqueueAliceTurnInTransaction({
        conversationId, instanceId: prior.instanceId, sourceMessageId: latest.id, timestamp: latest.timestamp, origin,
        // Qualquer pausa manual conta. A entrada que fica sem resposta é registrada
        // como "human_takeover" mesmo quando quem pausou foi a própria Alice, e
        // exigir "human-takeover" aqui deixava essa mensagem sem retomada possível.
        resumeHumanPauseBy: prior.aiMode === "manual" ? operator : undefined,
        resumeBookingBy: prior.aiMode === "manual" && prior.aiModeUpdatedBy === "alice-handoff" ? operator : undefined,
        resumeHistoricalPriceBy: operator,
        resumeScheduleBy: operator,
        resumeSoftFailureBy: operator,
        resumeClinicalFearBy,
        resumeEmptyEnvelopeBy: operator,
        resumeMediaTextBy: operator,
      }, tx, activatedAt, now);
      pendingTurnId = await resumePending(turn, tx, now);
      if (pendingTurnId) {
        await tx.aliceAutonomousTurn.updateMany({
          where: { id: pendingTurnId, conversationId, instanceId: prior.instanceId, status: "queued", availableAt: { gt: now } },
          data: { availableAt: now },
        });
      }
    }
    if (prior.aiMode === "manual" && prior.aiModeUpdatedBy === operator && latest?.fromMe
      && !latest.respondedBy && latest.respondedByName === "Alice" && isSbcBookingChoiceClarification(latest.body)) {
      pendingTurnId = await recoverAlicePeriodNegotiation(conversationId, operator, tx, now);
    }
    // A alteração do modo e a retomada são atômicas. Em caso de bloqueio, preservamos também a pausa da memória.
    await clearAliceEscalationOnResume({ conversationId, instanceId: prior.instanceId, unidade: "SBC" }, tx);
    return pendingTurnId;
  }, { timeout: 10_000 });
}
