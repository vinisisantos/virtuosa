import { saoPauloDateKey } from "#lib/date-filter";
import { sbcEvaluationTimeWindow } from "#lib/ai-assistant/sbc-evaluation-preferences";
import { sbcRequestedEvaluationOffer } from "#lib/ai-assistant/sbc-requested-evaluation-offer";
import { administrativeTopics } from "@/lib/ai-assistant/autonomy/administrative-reply";
import { osascoFacialOpening } from "../../facial-osasco.ts";
import { explicitAliceTopic, latestAliceCampaignOpening } from "@/lib/ai-assistant/promotion-validity";
import { classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { asksOtherProcedure } from "#lib/ai-assistant/sbc-other-procedure";
import { osascoEvaluationInquiryReply } from "#lib/ai-assistant/autonomy/osasco-agenda";
import { aliceWorkerCapacitySql } from "#lib/ai-assistant/autonomy/unit-window";
import { ALICE_INSTANCE_IDS, ALICE_SBC_INSTANCE_IDS, aliceMayAttend, aliceOnlyInChosenConversations, autonomousUnit,
  LEADS_OSASCO_INSTANCE_ID, weekendStart } from "@/lib/ai-assistant/autonomy/unit-window";
import { canResumeAfterPresenceRequest } from "@/lib/ai-assistant/autonomy/sbc-presence-resume";
import { followsPregnancyTriage, triageEvaluationRequest } from "@/lib/ai-assistant/autonomy/sbc-triage-evaluation";
import { teamRepliedByPhone } from "@/lib/ai-assistant/autonomy/phone-reply";
import { trackUnansweredSource } from "@/lib/ai-assistant/autonomy/unanswered";
import { canResumeAfterSbcBooking } from "@/lib/ai-assistant/autonomy/sbc-after-booking";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { markCompletedAliceRepliesRead } from "@/lib/ai-assistant/autonomy/answered-read";
import { loadAliceAutonomyConfig } from "@/lib/ai-assistant/autonomy/config";
import { currentAliceAppointment } from "@/lib/alice/current-appointment";
import { phoneLookupKey } from "@/lib/phone";
import { manualOnlyPhoneKey } from "@/lib/manual-only-contact";
import { selectSbcSchedulingExchange } from "@/lib/ai-assistant/sbc-scheduling-exchange";
import { aliceMediaTextContext } from "@/lib/ai-assistant/autonomy/media-text";
import { ALICE_AUTONOMY_WORKER_STATE_KEY } from "@/lib/ai-assistant/autonomy/scheduler";
import { ALICE_AUTONOMY_CONFIG_KEY, ALICE_AUTONOMY_INSTANCE_ID, ALICE_AUTONOMY_LEASE_MS, aliceAutonomyAvailableAt,
  ALICE_AUTONOMY_RECOVERY_WINDOW_MS, aliceAutonomyConversationEligible, aliceCanContinueAfterSoftHandoff, aliceRetryAttemptLimit } from "@/lib/ai-assistant/autonomy/policy";

/** Frase pronta dos anúncios ("Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?"). Texto a mais não conta. */
const AD_OPENING = /^\s*(?:ol[aá]|oi)[!,. ]+(?:eu )?vim pel[oa] [^?!\n]{3,50}?\s*,\s*(?:e )?(?:posso ter|quero|gostaria de saber) mais (?:informa[cç][oõ]es)?(?: ?sobre isso)?\s*[?!.]*\s*$/iu;

/** Paradas em que a Alice não conseguiu redigir ou concluir a resposta, sem assunto de saúde nem envio incerto. */
const UNANSWERED_STOPS = new Set(["repeated_choice_clarification", "presentation_not_separable", "unproven_booking"]);

export async function isAliceAutonomyActive(params: { conversationId: string; instanceId: string }, database = prisma) {
  if (!aliceMayAttend(params.instanceId)) return false;
  const config = await loadAliceAutonomyConfig(database, params.instanceId);
  if (!config.enabled) return false;
  const conversation = await database.whatsAppConversation.findFirst({
    where: { id: params.conversationId, instanceId: params.instanceId },
    select: { instanceId: true, status: true, blockedAt: true, archivedAt: true, commercialPaused: true, aiMode: true, instance: { select: { unit: true } } },
  });
  return Boolean(conversation && conversation.instance.unit === autonomousUnit(params.instanceId) && aliceAutonomyConversationEligible(conversation));
}

export async function pauseAliceForHuman(conversationId: string, database = prisma, instanceId: string = ALICE_AUTONOMY_INSTANCE_ID) {
  if (!autonomousUnit(instanceId)) return 0;
  return database.$transaction((tx) => pauseForHumanInTransaction(conversationId, instanceId, tx));
}

async function pauseForHumanInTransaction(conversationId: string, instanceId: string, tx: Prisma.TransactionClient) {
  // Responder depois de escolher Manual não pode converter uma pausa explícita em temporária.
  const paused = await tx.whatsAppConversation.updateMany({
    where: { id: conversationId, instanceId, OR: [
      { aiMode: "agent" }, { aiModeUpdatedBy: null },
      { aiModeUpdatedBy: { in: ["human-takeover", "alice-handoff", "alice-weekend-ended", "alice-global-pause"] } },
    ] },
    data: { aiMode: "manual", aiModeUpdatedAt: new Date(), aiModeUpdatedBy: "human-takeover" },
  });
  if (paused.count) await tx.aliceAutonomousTurn.updateMany({
    where: { conversationId, instanceId, status: { in: ["queued", "processing"] } },
    data: { status: "skipped", completedAt: new Date(), messagesJson: Prisma.JsonNull, claimToken: null, error: "human_takeover" },
  });
  return paused.count;
}

type EnqueueAliceTurn = {
  conversationId: string; instanceId: string; sourceMessageId: string; timestamp: Date; origin: "inbound" | "backlog";
  trackUnanswered?: boolean;
  resumeHumanPauseBy?: string; resumeBookingBy?: string; resumeHistoricalPriceBy?: string; resumeScheduleBy?: string; resumeSoftFailureBy?: string;
  resumeClinicalFearBy?: string; resumeEmptyEnvelopeBy?: string; resumeMediaTextBy?: string;
};

export async function enqueueAliceAutonomousTurn(params: EnqueueAliceTurn, database = prisma, now = new Date()) {
  if (!aliceMayAttend(params.instanceId, now, params.timestamp) || (params.instanceId === LEADS_OSASCO_INSTANCE_ID && params.origin !== "inbound")) return { queued: false, reason: "scope" };
  const config = await loadAliceAutonomyConfig(database, params.instanceId);
  if (!config.enabled || !config.activatedAt) return { queued: false, reason: "disabled" };
  const activatedAt = new Date(config.activatedAt);
  return database.$transaction(async (tx) => {
    await lockAliceQueue(params.conversationId, tx);
    return enqueueAliceTurnInTransaction(params, tx, activatedAt, now);
  }, { timeout: 10_000 });
}

export async function lockAliceQueue(conversationId: string, tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`alice-turn:${conversationId}`}))`;
}

/** Ambos os chamadores serializam por conversa com lockAliceQueue antes da seleção da fonte. */
export async function enqueueAliceTurnInTransaction(params: EnqueueAliceTurn, tx: Prisma.TransactionClient,
  activatedAt: Date, now: Date) {
    const unit = autonomousUnit(params.instanceId);
    if (!unit || (unit === "Osasco" && params.origin !== "inbound")) return { queued: false, reason: "scope" };
    const [conversation, source] = await Promise.all([
      tx.whatsAppConversation.findFirst({ where: { id: params.conversationId, instanceId: params.instanceId }, select: {
        instanceId: true, status: true, blockedAt: true, archivedAt: true, commercialPaused: true, aiMode: true, aiModeUpdatedAt: true, aiModeUpdatedBy: true,
        contact: { select: { phone: true } }, instance: { select: { unit: true } },
      } }),
      tx.whatsAppMessage.findFirst({ where: { id: params.sourceMessageId, conversationId: params.conversationId, fromMe: false,
        status: { not: "deleted" }, NOT: { type: "secretEncryptedMessage", body: "" } },
        select: { id: true, timestamp: true, createdAt: true, type: true, body: true } }),
    ]);
    if (!conversation || conversation.instance.unit !== unit || !source || source.timestamp.getTime() > now.getTime() + 30_000) return { queued: false, reason: "invalid_source" };
    // A entrada automática exige mensagem da própria janela. Só a equipe pode trazer uma pendência anterior.
    const beforeWindow = !aliceMayAttend(params.instanceId, now, source.timestamp);
    if (beforeWindow && !(params.resumeHumanPauseBy && aliceMayAttend(params.instanceId, now))) return { queued: false, reason: "invalid_source" };
    const policyPhoneKey = manualOnlyPhoneKey(conversation.contact.phone);
    if (policyPhoneKey && await tx.client.findFirst({ where: { manualOnlyPhoneKey: policyPhoneKey }, select: { id: true } })) {
      return { queued: false, reason: "manual_only" };
    }
    if (params.origin === "inbound" && (source.timestamp < activatedAt || source.createdAt < activatedAt)) {
      return { queued: false, reason: "before_activation" };
    }
    const latest = await tx.whatsAppMessage.findFirst({
      where: { conversationId: params.conversationId, fromMe: false, status: { not: "deleted" },
        NOT: { type: "secretEncryptedMessage", body: "" } },
      select: { id: true }, orderBy: [{ timestamp: "desc" }, { id: "desc" }],
    });
    if (latest?.id !== source.id) return { queued: false, reason: "superseded" };
    if (!aliceAutonomyConversationEligible({ ...conversation, aiMode: "agent" })) return { queued: false, reason: "conversation_paused" };
    if (aliceOnlyInChosenConversations(params.instanceId)) {
      if (conversation.aiMode !== "agent" && !["alice-handoff", "alice-global-pause"].includes(conversation.aiModeUpdatedBy || "")) {
        return { queued: false, reason: "not_chosen" };
      }
      if (conversation.aiModeUpdatedAt
        && await teamRepliedByPhone({ conversationId: params.conversationId, since: conversation.aiModeUpdatedAt }, tx, now)) {
        await pauseForHumanInTransaction(params.conversationId, params.instanceId, tx);
        return { queued: false, reason: "human_takeover" };
      }
    }
    // Sugestões e Manual explícito continuam sob controle humano.
    let canResumeConversation = false;
    const afterHandoff = conversation.aiMode === "manual" && conversation.aiModeUpdatedBy === "alice-handoff" && params.origin === "inbound";
    const nextTopic = afterHandoff && source.type === "text"
      ? latestAliceCampaignOpening([{ ...source, fromMe: false }], now, source.timestamp, unit)?.name || explicitAliceTopic(source.body) : null;
    const newCommercialQuestion = afterHandoff && source.type === "text"
      && Boolean(nextTopic || unit === "SBC" && AD_OPENING.test(source.body) || administrativeTopics([source.body]))
      && !classifyAliceHandoff({ unit, campaignName: nextTopic, incomingMessages: [source.body] });
    const otherProcedure = afterHandoff && source.type === "text" && asksOtherProcedure(source.body)
      && !classifyAliceHandoff({ unit, incomingMessages: [source.body] });
    if (unit === "SBC" && afterHandoff) {
      const priorTurn = await tx.aliceAutonomousTurn.findFirst({ where: { conversationId: params.conversationId, instanceId: params.instanceId },
        select: { sourceMessageId: true, status: true, error: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
      if (priorTurn && priorTurn.sourceMessageId !== source.id && ["needs_human", "failed"].includes(priorTurn.status)
        && (aliceCanContinueAfterSoftHandoff(priorTurn.error || "")
          || priorTurn.error === "unsupported_procedure" && (newCommercialQuestion || otherProcedure))) {
        const escalated = await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } });
        canResumeConversation = !escalated;
      } else if (priorTurn?.status === "needs_human" && priorTurn.error === "clinical_safety"
        && priorTurn.sourceMessageId !== source.id && source.type === "text" && triageEvaluationRequest(source.body)) {
        // A revisão clínica continua ativa. Só retomamos para a resposta administrativa desta sequência.
        const history = await tx.whatsAppMessage.findMany({ where: { conversationId: params.conversationId, status: { not: "deleted" } },
          select: { id: true, fromMe: true, body: true, type: true, timestamp: true, status: true, quotedMessageId: true,
            respondedBy: true, respondedByName: true }, orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 3 });
        canResumeConversation = followsPregnancyTriage(history.reverse(), source.id, now, priorTurn.sourceMessageId);
      } else if (priorTurn && priorTurn.sourceMessageId !== source.id && ["needs_human", "failed"].includes(priorTurn.status)
        && priorTurn.error === "booking_requires_review" && source.type === "text" && source.body.trim()) {
        const [contact, escalated] = await Promise.all([
          tx.whatsAppConversation.findFirst({ where: { id: params.conversationId, instanceId: params.instanceId },
            select: { contact: { select: { phone: true } } } }),
          tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } }),
        ]);
        const phone = contact?.contact.phone;
        const scope = { conversationId: params.conversationId, instanceId: params.instanceId, unidade: "SBC" as const };
        if (!escalated && phone && (phoneLookupKey(phone)?.length || 0) >= 10 && await currentAliceAppointment(scope, phone, tx)) {
          // Uma avaliação já confirmada libera perguntas gerais; nova negociação de horário continua com a equipe.
          const history = await tx.whatsAppMessage.findMany({ where: { conversationId: params.conversationId, status: { not: "deleted" },
            NOT: { type: "secretEncryptedMessage", body: "" } },
            select: { id: true, body: true, fromMe: true, status: true, type: true, respondedByName: true, respondedBy: true,
              timestamp: true, createdAt: true }, orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 });
          canResumeConversation = !selectSbcSchedulingExchange(history.reverse());
        }
      }
    }
    if (unit === "SBC" && newCommercialQuestion && !canResumeConversation) {
      // Voltar por outro anúncio ou perguntar valor abre um assunto novo. Uma parada antiga da própria Alice,
      // sem nada enviado, não pode calar esse retorno. Quem a equipe assumiu continua em "human-takeover".
      const stopped = await tx.aliceAutonomousTurn.findFirst({ where: { conversationId: params.conversationId, instanceId: params.instanceId,
        status: { in: ["needs_human", "failed"] } }, select: { sourceMessageId: true, error: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
      canResumeConversation = Boolean(stopped && stopped.sourceMessageId !== source.id && UNANSWERED_STOPS.has(stopped.error || ""))
        && !await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } });
    }
    if (unit === "SBC" && afterHandoff && !canResumeConversation && conversation.aiModeUpdatedAt) {
      canResumeConversation = await canResumeAfterPresenceRequest(tx, { conversationId: params.conversationId,
        instanceId: params.instanceId, handedOffAt: conversation.aiModeUpdatedAt, source });
    }
    if (conversation.aiMode === "manual" && conversation.aiModeUpdatedBy === "human-takeover"
      && conversation.aiModeUpdatedAt && params.origin === "inbound" && source.timestamp > conversation.aiModeUpdatedAt) {
      const lastTeam = await tx.whatsAppMessage.findFirst({ where: { conversationId: params.conversationId, fromMe: true,
        timestamp: { gt: conversation.aiModeUpdatedAt }, status: { notIn: ["deleted","failed","error"] } },
        orderBy: [{ timestamp: "desc" }, { id: "desc" }], select: { messageId: true, respondedBy: true, timestamp: true, status: true } });
      // A hora da mensagem, não a da execução do worker, determina se houve uma nova entrada após a pausa.
      if (lastTeam?.respondedBy && ["sent", "delivered", "read", "played"].includes(lastTeam.status)
        && source.type === "text" && source.body.trim() && +source.timestamp - +lastTeam.timestamp >= 5 * 60_000
        && !classifyAliceHandoff({ unit, incomingMessages: [source.body] })) {
        canResumeConversation = !await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId,
          unidade: unit, escalarHumano: true }, select: { id: true } });
      } else if (unit === "SBC" && lastTeam && !lastTeam.respondedBy && lastTeam.timestamp <= source.timestamp) {
        const request = await tx.automationLog.findFirst({ where: { result: "success", automation: { unit: "SBC", triggerType: "evaluation_confirmation_request" },
          AND: [{ triggerData: { path: ["confirmationMessageId"], equals: lastTeam.messageId } },
            { triggerData: { path: ["conversationId"], equals: params.conversationId } }, { triggerData: { path: ["instanceId"], equals: params.instanceId } }] }, select: { id: true } });
        if (request) canResumeConversation = !await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } });
        else canResumeConversation = await canResumeAfterSbcBooking(tx, {
          conversationId: params.conversationId, instanceId: params.instanceId, phone: conversation.contact.phone,
          pausedAt: conversation.aiModeUpdatedAt, lastMessageId: lastTeam.messageId, source, now,
        });
      }
    }
    if (unit === "Osasco" && afterHandoff && source.type === "text") {
      const prior = await tx.aliceAutonomousTurn.findFirst({ where: { conversationId: params.conversationId, instanceId: params.instanceId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { sourceMessageId: true, error: true, status: true } });
      if (prior && prior.sourceMessageId !== source.id && prior.status === "needs_human" && newCommercialQuestion
        && ["osasco_team_review", "unsupported_procedure", "model_requested"].includes(prior.error || "")) {
        canResumeConversation = !await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId,
          unidade: unit, escalarHumano: true }, select: { id: true } });
      } else if (prior && prior.sourceMessageId !== source.id && prior.status === "needs_human"
        && ["osasco_team_review", "model_requested"].includes(prior.error || "")) {
        const recent = await tx.whatsAppMessage.findMany({ where: { conversationId: params.conversationId, status: { not: "deleted" },
          NOT: { type: "secretEncryptedMessage", body: "" } }, orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 12,
          select: { id: true, fromMe: true, body: true, status: true, type: true, timestamp: true, respondedBy: true,
            respondedByName: true, quotedMessageId: true, messageId: true } });
        const history = recent.reverse();
        const pending = history.slice(history.findLastIndex(message => message.fromMe) + 1);
        const knownRequest = pending.every(message => message.type === "text") && (osascoEvaluationInquiryReply(pending.map(message => message.body), [])
          || sbcEvaluationTimeWindow(history, now, []));
        if (history.at(-1)?.id === source.id && knownRequest) {
          canResumeConversation = !await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "Osasco",
            escalarHumano: true }, select: { id: true } });
        }
      }
    }
    if (unit === "Osasco" && conversation.aiModeUpdatedBy === "human-takeover" && conversation.aiModeUpdatedAt) {
      const start = weekendStart(now);
      canResumeConversation ||= !!start && conversation.aiModeUpdatedAt < start;
    }
    const canEnroll = conversation.aiMode === "manual"
      && ((unit === "Osasco" && conversation.aiModeUpdatedBy === "alice-weekend-ended") || conversation.aiModeUpdatedBy === "alice-global-pause" || (!conversation.aiModeUpdatedAt && !conversation.aiModeUpdatedBy)
        || canResumeConversation);
    if (conversation.aiMode !== "agent" && canEnroll) {
      const enrolled = await tx.whatsAppConversation.updateMany({
        where: { id: params.conversationId, instanceId: params.instanceId, aiMode: conversation.aiMode, aiModeUpdatedAt: conversation.aiModeUpdatedAt },
        data: { aiMode: "agent", aiModeUpdatedAt: now, aiModeUpdatedBy: "alice-autonomy" },
      });
      if (!enrolled.count) return { queued: false, reason: "human_takeover" };
      conversation.aiMode = "agent";
    }
    if (!aliceAutonomyConversationEligible(conversation)) {
      if (params.trackUnanswered) await trackUnansweredSource(tx, params, source.timestamp);
      return { queued: false, reason: "conversation_paused" };
    }
    await tx.aliceAutonomousTurn.updateMany({
      where: { conversationId: params.conversationId, sourceMessageId: { not: source.id }, status: { in: ["queued", "processing"] } },
      data: { status: "skipped", completedAt: now, messagesJson: Prisma.JsonNull, claimToken: null, error: "new_customer_message" },
    });
    const turn = await tx.aliceAutonomousTurn.upsert({
      where: { conversationId_sourceMessageId: { conversationId: params.conversationId, sourceMessageId: source.id } },
      create: { id: randomUUID(), unit, conversationId: params.conversationId, instanceId: params.instanceId, sourceMessageId: source.id,
        origin: params.origin, availableAt: aliceAutonomyAvailableAt(source.createdAt, now, params.origin === "backlog"),
        // Faz a Alice reler pela data original: "amanhã" escrito na sexta não vira reserva para domingo.
        ...(beforeWindow ? { replyRecoveryAt: now } : {}) }, update: {},
      select: { id: true, status: true, error: true, origin: true, attempts: true, firstSentAt: true,
        replyRecoveryAt: true, generationStartedAt: true, nextMessageIndex: true, providerMessageIds: true, appointmentId: true },
    });
    if (params.trackUnanswered) await trackUnansweredSource(tx, params, source.timestamp);
    const sourceCutoff = new Date(now.getTime() - ALICE_AUTONOMY_RECOVERY_WINDOW_MS);
    const recentSource = source.timestamp >= sourceCutoff && source.createdAt >= sourceCutoff;
    // Um turno de outra janela não passa pela trava de envio; a equipe recebe o aviso em vez de uma fila sem resposta.
    const canResumeHumanPause = unit === "Osasco" ? !beforeWindow : (params.origin === "inbound" && recentSource
      && source.type === "text" && Boolean(source.body.trim()));
    if (canResumeHumanPause && params.resumeHumanPauseBy && conversation.aiModeUpdatedBy === params.resumeHumanPauseBy
      && turn.status === "skipped" && turn.error === "human_takeover") {
      // Uma pausa durante a primeira geração também pode anteceder o envio.
      // Recalcular a oferta a partir do diálogo, sem reutilizar a resposta interrompida.
      let interruptedOffer = false;
      if (unit === "SBC" && turn.attempts === 1 && turn.generationStartedAt
        && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0 && /\bjaneiro\b/iu.test(source.body)
        && saoPauloDateKey(source.timestamp) === saoPauloDateKey(now)) {
        const recent = await tx.whatsAppMessage.findMany({
          where: { conversationId: params.conversationId, status: { not: "deleted" } },
          select: { id: true, type: true, body: true, timestamp: true, fromMe: true, status: true,
            respondedBy: true, respondedByName: true, messageId: true, quotedMessageId: true },
          orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 4,
        });
        interruptedOffer = recent[0]?.id === source.id && Boolean(sbcRequestedEvaluationOffer(recent.reverse(), now)?.slots.length);
      }
      const resumed = await tx.$executeRaw`
        UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,
          "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now)},"updatedAt"=${now}
          ${unit === "SBC" ? Prisma.sql`, "replyDueAt"=NULL` : Prisma.empty}
        WHERE t.id=${turn.id} AND t."instanceId"=${params.instanceId}
          AND t.status='skipped' AND t.error='human_takeover' AND t.origin='inbound'
          AND ((t.attempts=0 AND t."generationStartedAt" IS NULL)
            OR (${interruptedOffer} AND t.unit='SBC' AND t.attempts=1 AND t."usageRecorded"
              AND t."generationStartedAt" IS NOT NULL AND t."completedAt" >= t."generationStartedAt"))
          AND t."claimToken" IS NULL
          AND t."firstSentAt" IS NULL AND t."nextMessageIndex"=0 AND t."providerMessageIds"='[]'::jsonb
          AND t."appointmentId" IS NULL AND (t."messagesJson" IS NULL OR t."messagesJson"='null'::jsonb)
          ${unit === "SBC" ? Prisma.sql`AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage"
            WHERE "conversationId"=t."conversationId" AND status<>'deleted'
              AND NOT (type='secretEncryptedMessage' AND btrim(body)='')
            ORDER BY timestamp DESC,id DESC LIMIT 1)` : Prisma.empty}
          AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
          AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId" AND m.unidade=${unit} AND m."escalarHumano")`;
      if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
    }
    if (unit === "Osasco") {
      if (!beforeWindow && params.resumeHumanPauseBy && conversation.aiModeUpdatedBy === params.resumeHumanPauseBy
        && source.type === "text" && turn.origin === "inbound" && ["needs_human","failed"].includes(turn.status)
        && (["osasco_team_review","model_requested","schedule_option_expired_or_invalid"].includes(turn.error || "")
          || turn.error === "unsupported_procedure" && turn.status === "needs_human" && turn.attempts === 1
            && !turn.generationStartedAt && (administrativeTopics([source.body]) || osascoFacialOpening(unit, source.body)))) {
        const resumed = await tx.$executeRaw`
          UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,
            "messagesJson"=NULL,"availableAt"=${now},"updatedAt"=${now}
          WHERE t.id=${turn.id} AND t.status=${turn.status} AND t.error=${turn.error} AND t."instanceId"=${params.instanceId}
            AND t."claimToken" IS NULL AND t."firstSentAt" IS NULL AND t."nextMessageIndex"=0
            AND t."providerMessageIds"='[]'::jsonb AND t."appointmentId" IS NULL
            AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
              AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp DESC,id DESC LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
            AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId" AND m.unidade='Osasco' AND m."escalarHumano")`;
        if (resumed === 1) return { queued:true, turnId:turn.id, reason:"queued" };
      }
      return { queued: turn.status === "queued", turnId: turn.id, reason: turn.status };
    }
    if (params.resumeMediaTextBy && conversation.aiModeUpdatedBy === params.resumeMediaTextBy
      && ["image", "associatedChildMessage"].includes(source.type) && !source.body.trim()
      && params.origin === "inbound" && turn.origin === "inbound" && turn.status === "needs_human"
      && turn.error === "model_requested" && turn.attempts === 1 && !turn.generationStartedAt && !turn.firstSentAt
      && !turn.appointmentId && turn.nextMessageIndex === 0 && Array.isArray(turn.providerMessageIds)
      && turn.providerMessageIds.length === 0 && source.timestamp >= new Date(now.getTime() - ALICE_AUTONOMY_RECOVERY_WINDOW_MS)
      && source.createdAt >= new Date(now.getTime() - ALICE_AUTONOMY_RECOVERY_WINDOW_MS)) {
      const [history, escalation] = await Promise.all([
        tx.whatsAppMessage.findMany({ where: { conversationId: params.conversationId, status: { not: "deleted" },
          NOT: { type: "secretEncryptedMessage", body: "" } },
          select: { id: true, type: true, body: true, fromMe: true, timestamp: true, createdAt: true },
          orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 }),
        tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } }),
      ]);
      if (!escalation && aliceMediaTextContext(history.reverse(), source.id)) {
        const resumed = await tx.$executeRaw`
          UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
            "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now)},"messagesJson"=NULL,"updatedAt"=${now}
          WHERE t.id=${turn.id} AND t.status='needs_human' AND t.error='model_requested' AND t.origin='inbound'
            AND t.attempts=1 AND t."claimToken" IS NULL AND t."generationStartedAt" IS NULL
            AND t."firstSentAt" IS NULL AND t."appointmentId" IS NULL AND t."nextMessageIndex"=0
            AND t."providerMessageIds"='[]'::jsonb AND (t."messagesJson" IS NULL OR t."messagesJson"='null'::jsonb)
            AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
              AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='')
              ORDER BY timestamp DESC,id DESC LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
            AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId" AND m.unidade='SBC' AND m."escalarHumano")`;
        if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
      }
    }
    const resumeBooking = turn.error === "booking_requires_review" && params.resumeBookingBy;
    const resumePrice = turn.error === "price_after_booking" && params.resumeHistoricalPriceBy;
    const resumeSchedule = turn.error === "schedule_option_expired_or_invalid" && params.resumeScheduleBy;
    // Uma saída rejeitada pelas guardas pode ser regenerada após ação explícita, sem liberar retomada automática.
    // A retomada por espera que gerou texto e nada enviou também: era o único beco sem saída depois da segunda tentativa.
    const resumeFailedRecovery = turn.error === "sbc_unanswered_requires_team" && turn.attempts === 2
      && Boolean(turn.replyRecoveryAt && turn.generationStartedAt);
    const resumeRejectedOutput = (["unproven_booking", "presentation_not_separable"].includes(turn.error || "") || resumeFailedRecovery)
      && turn.origin === "inbound" && params.origin === "inbound";
    const resumeSoftFailure = (aliceCanContinueAfterSoftHandoff(turn.error || "") || resumeRejectedOutput)
      && params.resumeSoftFailureBy;
    const resumeAttemptLimit = resumeFailedRecovery ? 2 : aliceRetryAttemptLimit(turn.error, turn.attempts);
    const resumeClinicalFear = turn.error === "clinical_safety" && params.resumeClinicalFearBy;
    const resumeEmptyEnvelope = turn.error === "new_customer_message" ? params.resumeEmptyEnvelopeBy : undefined;
    const operator = resumeBooking || resumePrice || resumeSchedule || resumeSoftFailure || resumeClinicalFear || resumeEmptyEnvelope;
    let resumeBookingChoice = false;
    if (resumeBooking && params.origin === "inbound" && recentSource && source.type === "text" && source.body.trim()
      && turn.attempts <= 1 && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0
      && !turn.generationStartedAt && Array.isArray(turn.providerMessageIds) && turn.providerMessageIds.length === 0) {
      const history = await tx.whatsAppMessage.findMany({ where: { conversationId: params.conversationId, status: { not: "deleted" },
        NOT: { type: "secretEncryptedMessage", body: "" } },
        select: { id: true, body: true, fromMe: true, status: true, type: true, respondedByName: true, respondedBy: true,
          timestamp: true, createdAt: true }, orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 });
      const exchange = selectSbcSchedulingExchange(history.reverse(), now);
      if (exchange?.reply.id === source.id) {
        const [escalated, ledger] = await Promise.all([
          tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } }),
          tx.aliceAutoSchedule.findUnique({ where: { conversationId_replyMessageId: { conversationId: params.conversationId, replyMessageId: source.id } }, select: { id: true } }),
        ]);
        resumeBookingChoice = !escalated && !ledger;
        if (resumeBookingChoice && exchange.slot) {
          const contact = await tx.whatsAppConversation.findFirst({ where: { id: params.conversationId, instanceId: params.instanceId },
            select: { contact: { select: { phone: true } } } });
          const phone = contact?.contact.phone;
          resumeBookingChoice = Boolean(phone && (phoneLookupKey(phone)?.length || 0) >= 10
            && !await currentAliceAppointment({ conversationId: params.conversationId, instanceId: params.instanceId, unidade: "SBC" }, phone, tx));
        }
      }
    }
    const explicitRecovery = Boolean(resumeSchedule || resumeBookingChoice || resumeClinicalFear || resumeEmptyEnvelope
      || (resumeSoftFailure && ["inbound", "backlog"].includes(params.origin))
      || (params.origin === "backlog" && (resumeBooking || resumePrice)));
    const recoverableTurnStatus = ["needs_human", "failed"].includes(turn.status)
      || (turn.status === "skipped" && resumeEmptyEnvelope);
    if (recoverableTurnStatus && explicitRecovery && operator && conversation.aiModeUpdatedBy === operator) {
      if (resumeEmptyEnvelope && params.origin === "inbound" && turn.origin === "inbound" && recentSource
        && source.type === "text" && source.body.trim() && turn.attempts === 0 && !turn.firstSentAt
        && !turn.generationStartedAt && turn.nextMessageIndex === 0 && !turn.appointmentId
        && Array.isArray(turn.providerMessageIds) && turn.providerMessageIds.length === 0) {
        const [emptyEnvelope, escalation] = await Promise.all([
          tx.whatsAppMessage.findFirst({ where: { conversationId: params.conversationId, fromMe: false,
            status: { not: "deleted" }, type: "secretEncryptedMessage", body: "", timestamp: { gt: source.timestamp } }, select: { id: true } }),
          tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } }),
        ]);
        if (!emptyEnvelope || escalation) return { queued: false, turnId: turn.id, reason: "not_resumable" };
        const resumed = await tx.$executeRaw`
          UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
            "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now)},"messagesJson"=NULL,"updatedAt"=${now}
          WHERE t.id=${turn.id} AND t.status='skipped' AND t.error='new_customer_message' AND ${recentSource}
            AND t.origin='inbound' AND t.attempts=0 AND t."claimToken" IS NULL AND t."nextMessageIndex"=0
            AND t."firstSentAt" IS NULL AND t."generationStartedAt" IS NULL AND t."providerMessageIds"='[]'::jsonb
            AND t."appointmentId" IS NULL AND (t."messagesJson" IS NULL OR t."messagesJson"='null'::jsonb)
            AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
              AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='')
              ORDER BY timestamp DESC,id DESC LIMIT 1)
            AND EXISTS (SELECT 1 FROM "WhatsAppMessage" empty WHERE empty."conversationId"=t."conversationId"
              AND empty."fromMe"=FALSE AND empty.status<>'deleted' AND empty.type='secretEncryptedMessage'
              AND btrim(empty.body)='' AND empty.timestamp>${source.timestamp})
            AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")`;
        if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
      }
      if (resumeBookingChoice) {
        const resumed = await tx.$executeRaw`
          UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
            "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now)},"messagesJson"=NULL,"updatedAt"=${now}
          WHERE t.id=${turn.id} AND t.status IN ('needs_human','failed') AND t.error='booking_requires_review'
            AND ${recentSource} AND t.attempts<=1 AND t."claimToken" IS NULL
            AND t."nextMessageIndex"=0 AND t."firstSentAt" IS NULL AND t."generationStartedAt" IS NULL
            AND t."providerMessageIds"='[]'::jsonb AND t."appointmentId" IS NULL
            AND (t."messagesJson" IS NULL OR t."messagesJson"='null'::jsonb)
            AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
              AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp DESC,id DESC LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
            AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId"
              AND m.unidade='SBC' AND m."escalarHumano")`;
        if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
      }
      if (resumeSchedule && recentSource && source.type === "text" && source.body.trim() && turn.attempts <= 1) {
        const resumed = await tx.$executeRaw`
          UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
            "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now, params.origin === "backlog")},"messagesJson"=NULL,"updatedAt"=${now}
          WHERE t.id=${turn.id} AND t.status IN ('needs_human','failed') AND t.error='schedule_option_expired_or_invalid' AND ${recentSource}
            AND t.attempts<=1
            AND t."claimToken" IS NULL AND t."nextMessageIndex"=0 AND t."firstSentAt" IS NULL
            AND t."generationStartedAt" IS NOT NULL AND t."providerMessageIds"='[]'::jsonb AND t."appointmentId" IS NULL
            AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
              AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp DESC,id DESC LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
            AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId"
              AND m.unidade='SBC' AND m."escalarHumano")`;
        if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
      }
      if (resumeClinicalFear && recentSource && source.type === "text" && source.body.trim()
        && turn.attempts <= 1 && !turn.firstSentAt && !turn.generationStartedAt && turn.nextMessageIndex === 0
        && !turn.appointmentId && Array.isArray(turn.providerMessageIds) && turn.providerMessageIds.length === 0) {
        const activeEscalation = await tx.leadMemory.findFirst({ where: { conversationId: params.conversationId,
          unidade: "SBC", escalarHumano: true }, select: { id: true } });
        if (activeEscalation) return { queued: false, turnId: turn.id, reason: "clinical_safety" };
        const resumed = await tx.$executeRaw`
          UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
            "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now, params.origin === "backlog")},"messagesJson"=NULL,"updatedAt"=${now}
          WHERE t.id=${turn.id} AND t.status IN ('needs_human','failed') AND t.error='clinical_safety'
            AND t.attempts<=1 AND t."claimToken" IS NULL AND t."nextMessageIndex"=0 AND t."firstSentAt" IS NULL
            AND t."generationStartedAt" IS NULL AND t."providerMessageIds"='[]'::jsonb AND t."appointmentId" IS NULL
            AND t."messagesJson" IS NULL
            AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
              AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp DESC,id DESC LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
            AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId"
              AND m.unidade='SBC' AND m."escalarHumano")`;
        if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
      }
      // Uma resposta operacional barrada pelas guardas é rejeitada antes de
      // qualquer geração: exigir geração aqui deixava o turno sem retomada.
      const rejectedBeforeGeneration = resumeRejectedOutput && !turn.generationStartedAt;
      if (resumeSoftFailure && ["inbound", "backlog"].includes(params.origin) && recentSource && source.type === "text" && source.body.trim()
        && turn.attempts <= resumeAttemptLimit && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0
        && (turn.generationStartedAt || rejectedBeforeGeneration) && Array.isArray(turn.providerMessageIds) && turn.providerMessageIds.length === 0) {
        const [contact, memory] = await Promise.all([
          tx.whatsAppConversation.findFirst({ where: { id: params.conversationId, instanceId: params.instanceId },
            select: { contact: { select: { phone: true } } } }),
          tx.leadMemory.findFirst({ where: { conversationId: params.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } }),
        ]);
        const phone = contact?.contact.phone;
        const scope = { conversationId: params.conversationId, instanceId: params.instanceId, unidade: "SBC" as const };
        if (!memory && phone && (phoneLookupKey(phone)?.length || 0) >= 10 && !(await currentAliceAppointment(scope, phone, tx))) {
          const resumed = await tx.$executeRaw`
            UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
              "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now, params.origin === "backlog")},"messagesJson"=NULL,"updatedAt"=${now}
            WHERE t.id=${turn.id} AND t.status IN ('needs_human','failed') AND t.error=${turn.error}
              AND t.attempts<=${resumeAttemptLimit} AND t."claimToken" IS NULL AND t."nextMessageIndex"=0 AND t."firstSentAt" IS NULL
              ${rejectedBeforeGeneration ? Prisma.sql`AND t."generationStartedAt" IS NULL`
                : Prisma.sql`AND t."generationStartedAt" IS NOT NULL`}
              AND t."providerMessageIds"='[]'::jsonb AND t."appointmentId" IS NULL
              AND (${!resumeRejectedOutput || rejectedBeforeGeneration} OR t."messagesJson" IS NULL OR t."messagesJson"='null'::jsonb)
              AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
                AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp DESC,id DESC LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")`;
          if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
        }
      }
      if (resumeRejectedOutput) return { queued: false, turnId: turn.id, reason: turn.status };
      if (resumePrice) {
        const contact = await tx.whatsAppConversation.findFirst({ where: { id: params.conversationId, instanceId: params.instanceId },
          select: { contact: { select: { phone: true } } } });
        const phone = contact?.contact.phone;
        const scope = { conversationId: params.conversationId, instanceId: params.instanceId, unidade: "SBC" as const };
        if (!phone || (phoneLookupKey(phone)?.length || 0) < 10 || await currentAliceAppointment(scope, phone, tx)) {
          return { queued: false, turnId: turn.id, reason: "booking_not_excluded" };
        }
      }
      // Reutiliza a linha única da fonte, nunca uma remessa incerta. O bloqueio de preço
      // pode vir depois de uma geração paga, mas deve ter ocorrido antes da primeira saída.
      const resumed = await tx.$executeRaw`
        UPDATE "AliceAutonomousTurn" t SET status='queued',error=NULL,"completedAt"=NULL,"claimedAt"=NULL,
          "availableAt"=${aliceAutonomyAvailableAt(source.createdAt, now, true)},"updatedAt"=${now}
        WHERE t.id=${turn.id} AND t.status='needs_human' AND t.error=${turn.error}
          AND t."claimToken" IS NULL AND t."nextMessageIndex"=0 AND t."firstSentAt" IS NULL AND t."appointmentId" IS NULL
          AND (t."generationStartedAt" IS NULL OR t.error='price_after_booking') AND t."providerMessageIds"='[]'::jsonb
          ${resumePrice ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "LeadMemory" m WHERE m."conversationId"=t."conversationId"
            AND m.unidade='SBC' AND m."escalarHumano")` : Prisma.empty}
          AND NOT EXISTS (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")
          AND t."sourceMessageId"=(SELECT id FROM "WhatsAppMessage" WHERE "conversationId"=t."conversationId"
            AND status<>'deleted' AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp DESC,id DESC LIMIT 1)`;
      if (resumed === 1) return { queued: true, turnId: turn.id, reason: "queued" };
    }
    return { queued: turn.status === "queued", turnId: turn.id, reason: turn.status };
}

export async function claimAliceAutonomousTurn(database = prisma, target?: { id: string; from: "activation" | "continuation" }) {
  const token = randomUUID();
  return database.$transaction(async (tx) => {
    const gate = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM "AppSetting" WHERE key = ${ALICE_AUTONOMY_CONFIG_KEY} FOR UPDATE SKIP LOCKED`);
    if (!gate.length) return null;
    // Uma instrução nova após o lock renova o snapshot antes de conferir a ocupação por conversa e unidade.
    const rows = await tx.$queryRaw<import("@prisma/client").AliceAutonomousTurn[]>(Prisma.sql`
    WITH candidate AS (
      SELECT q.id FROM "AliceAutonomousTurn" q
      WHERE q.status = 'queued' AND q."availableAt" <= NOW() AND (q."instanceId" IN (${Prisma.join([...ALICE_SBC_INSTANCE_IDS])}) OR
        (q."instanceId" = ${LEADS_OSASCO_INSTANCE_ID} AND q.unit='Osasco' AND q.origin='inbound'
         AND EXTRACT(ISODOW FROM now() AT TIME ZONE 'America/Sao_Paulo') IN (6,7)))
        ${target ? Prisma.sql`AND q.id=${target.id}` : Prisma.empty}
        ${target?.from === "continuation" ? Prisma.sql`AND q."nextMessageIndex">0` : Prisma.empty}
        ${target?.from === "activation" ? Prisma.sql`AND q."instanceId" IN (${Prisma.join([...ALICE_SBC_INSTANCE_IDS])}) AND q.unit='SBC'
          AND NOT EXISTS (SELECT 1 FROM "AppSetting" WHERE key=${ALICE_AUTONOMY_WORKER_STATE_KEY}
            AND NULLIF(value::jsonb->>'blockedUntil','')::timestamptz>NOW())` : Prisma.empty}
        AND ${Prisma.raw(aliceWorkerCapacitySql("q"))}
      ORDER BY CASE WHEN q."nextMessageIndex">0 THEN 0 WHEN q.origin='inbound' THEN 1 ELSE 2 END,
        q."availableAt", q."createdAt", q.id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE "AliceAutonomousTurn" q
    SET status='processing', "claimToken"=${token}, "claimedAt"=NOW(), "startedAt"=COALESCE(q."startedAt",NOW()), attempts=q.attempts+1, "updatedAt"=NOW()
    FROM candidate WHERE q.id=candidate.id RETURNING q.*`);
    return rows[0] ? { turn: rows[0], token } : null;
  });
}

export async function recoverAliceAutonomousTurns(database = prisma, now = new Date()) {
  const stale = new Date(now.getTime() - ALICE_AUTONOMY_LEASE_MS);
  return database.$transaction(async (tx) => {
    const interrupted = await tx.aliceAutonomousTurn.findMany({
      where: { instanceId: { in: [...ALICE_INSTANCE_IDS] }, status: { in: ["processing", "sending"] }, claimedAt: { lt: stale } },
      select: { id: true, conversationId: true }, take: 25,
    });
    if (!interrupted.length) return { uncertain: 0, failed: 0 };
    const ids = interrupted.map((item) => item.id);
    const recovered = await tx.$queryRaw<{ id: string; conversationId: string; status: string }[]>(Prisma.sql`
      UPDATE "AliceAutonomousTurn" turn SET
        status=CASE WHEN ledger.state='submitted' AND turn."messagesJson"->>'kind'='booking_followup'
          THEN CASE WHEN turn.status='sending' THEN 'uncertain' ELSE 'needs_human' END
          WHEN ledger.state='submitted' THEN 'sent' WHEN ledger.id IS NOT NULL OR turn.status='sending' THEN 'uncertain' ELSE 'failed' END,
        "appointmentId"=COALESCE(ledger."appointmentId",turn."appointmentId"),
        "firstSentAt"=CASE WHEN ledger.state='submitted' THEN COALESCE(turn."firstSentAt",ledger."updatedAt") ELSE turn."firstSentAt" END,
        "completedAt"=${now},"updatedAt"=${now},"claimToken"=NULL,
        "messagesJson"=CASE WHEN ledger.id IS NOT NULL AND ledger.state<>'submitted' OR turn.status='sending' THEN turn."messagesJson" ELSE NULL END,
        error=CASE WHEN ledger.state='submitted' AND turn."messagesJson"->>'kind'='booking_followup'
          THEN CASE WHEN turn.status='sending' THEN 'booking_followup_send_interrupted_no_retry' ELSE 'booking_followup_requires_review' END
          WHEN ledger.state='submitted' THEN NULL WHEN ledger.id IS NOT NULL THEN 'booking_confirmation_interrupted_no_retry'
          WHEN turn.status='sending' THEN 'send_interrupted_no_retry' ELSE 'worker_interrupted_no_retry' END
      FROM (SELECT job.id,booking.id AS "bookingId",booking.state,booking."appointmentId",booking."updatedAt" FROM "AliceAutonomousTurn" job
        LEFT JOIN "AliceAutoSchedule" booking ON booking."conversationId"=job."conversationId" AND booking."replyMessageId"=job."sourceMessageId"
        WHERE job.id IN (${Prisma.join(ids)})) snapshot
      LEFT JOIN "AliceAutoSchedule" ledger ON ledger.id=snapshot."bookingId"
      WHERE turn.id=snapshot.id AND turn.status IN ('processing','sending') AND turn."claimedAt"<${stale}
      RETURNING turn.id,turn."conversationId",turn.status`);
    await markCompletedAliceRepliesRead(tx, recovered.filter((turn) => turn.status === "sent").map((turn) => turn.id));
    const unhealthy = recovered.filter((item) => item.status !== "sent");
    if (unhealthy.length) await tx.$queryRaw(Prisma.sql`
      UPDATE "AliceAudioTranscript" SET status='failed',error='audio_interrupted_no_retry',"completedAt"=${now}
      WHERE "instanceId"=${ALICE_AUTONOMY_INSTANCE_ID} AND status='processing' AND "createdAt"<${stale}
        AND "conversationId" IN (${Prisma.join(unhealthy.map((item) => item.conversationId))}) RETURNING "messageId"`);
    const ownershipRequired = unhealthy.filter((item) => item.status !== "needs_human");
    if (ownershipRequired.length) await tx.whatsAppConversation.updateMany({
      where: { id: { in: ownershipRequired.map((item) => item.conversationId) }, instanceId: { in: [...ALICE_INSTANCE_IDS] }, aiMode: "agent" },
      data: { aiMode: "manual", aiModeUpdatedAt: now, aiModeUpdatedBy: "alice-interrupted" },
    });
    return { uncertain: recovered.filter((item) => item.status === "uncertain").length,
      failed: recovered.filter((item) => ["failed", "needs_human"].includes(item.status)).length };
  });
}
