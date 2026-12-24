import { followsPregnancyTriage, triageEvaluationReply } from "@/lib/ai-assistant/autonomy/sbc-triage-evaluation";
import { sbcLipoTrial, SHORT_LIPO_OPENING, returnTopic } from "@/lib/ai-assistant/autonomy/sbc-return-policy";
import { activeSbcTrial, recordSbcReturn } from "@/lib/ai-assistant/autonomy/sbc-return-queue";
import { aliceCustomerBoundary } from "@/lib/ai-assistant/autonomy/customer-boundary";
import { asksForTeamMember, TEAM_TRANSFER_REPLY } from "@/lib/ai-assistant/team-member-request";
import { schedulingDateConflictReply } from "@/lib/ai-assistant/evaluation-choice-parser";
import { saoPauloDateKey } from "#lib/date-filter";
import { SBC_EVALUATION_NAME_QUESTION, SBC_PENDING_NAME_QUESTION } from "#lib/ai-assistant/evaluation-name-reply";
import { prepareSbcAttendanceReply } from "@/lib/ai-assistant/autonomy/attendance-reply";
import { sbcCommercialReply } from "@/lib/ai-assistant/autonomy/sbc-commercial-reply";
import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { sendAliceAutomationImage, sendAutomationText } from "@/lib/whatsapp/automation-sender";
import { ALICE_ATTENDANT_NAME } from "@/lib/whatsapp/inbox-attendant";
import { routeAliceHandoff } from "@/lib/ai-assistant/handoff";
import { osascoDayOptions, osascoEvaluationInquiryReply } from "#lib/ai-assistant/autonomy/osasco-agenda";
import { aliceMayAttend, autonomousUnit, LEADS_OSASCO_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/unit-window";
import { looksLikeSchedulingExchange, type AliceAutoScheduleResult } from "@/lib/ai-assistant/auto-schedule";
import { loadAliceAutonomyConfig, aliceAutonomyRuntimeStatus } from "@/lib/ai-assistant/autonomy/config";
import { loadAliceAutonomousContext, type AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { generateAliceAutonomousReply, type AutonomousGeneration } from "@/lib/ai-assistant/autonomy/generate";
import { resumeDueSbcReply } from "@/lib/ai-assistant/autonomy/unanswered";
import { claimAliceAutonomousTurn, recoverAliceAutonomousTurns } from "@/lib/ai-assistant/autonomy/queue";
import { validateAliceAutonomousTurn, AliceAutonomyStopped } from "@/lib/ai-assistant/autonomy/guard";
import { finishAliceAutonomousTurn, notifyAliceAutonomousHandoff, type AliceHandoffReceipt } from "@/lib/ai-assistant/autonomy/lifecycle";
import { ALICE_AUTONOMY_COMPLEMENT_MS, aliceAutonomyRequiresHumanOwnership, aliceAutonomyResponseClaimsBooking,
  aliceImpliesRegisteredEvaluation, aliceTreatsPastVisitAsToday } from "@/lib/ai-assistant/autonomy/policy";
import { aliceAutonomyOfferedSlots, aliceAutonomySchedulingTextValid, aliceAutonomySchedulingFailure } from "@/lib/ai-assistant/autonomy/content-policy";
import { readAliceTurnPayload, legacyAliceTurnPayload, guardAliceTurn, auditAliceGuardEvents, type AliceTurnPayload } from "@/lib/alice/turn-payload";
import { getOrCreateMemory, recordAliceSentMessage } from "@/lib/alice/memory";
import { applyCurrentAliceMemory } from "@/lib/alice/runtime-memory";
import { currentAliceAppointment, type AliceMemoryRuntime } from "@/lib/alice/runtime-context";
import { prepareAliceAudioTurn, REQUEST_WRITTEN_AUDIO } from "@/lib/alice/audio/prepare";
import { markCompletedAliceRepliesRead } from "@/lib/ai-assistant/autonomy/answered-read";
import { AliceContextError } from "@/lib/alice/build-context";
import { localEvaluationSlots } from "@/lib/ai-assistant/autonomy/schedule";
import { loadAliceSchedulingState, recordAliceSchedulingChoice, recordAliceSchedulingOffer, recordAliceSchedulingPrompt } from "@/lib/ai-assistant/scheduling-state-repository";
import { sanitizeAiAssistantText } from "@/lib/ai-assistant/privacy";
import { aliceFearPolicy } from "@/lib/alice/fear-policy";
import { sbcOutOfHoursReply } from "@/lib/ai-assistant/autonomy/out-of-hours";
import { asksOnlyMissingBookingChoice, clarifySbcTime, sbcTimeAnswer, isSbcBookingChoiceClarification, SBC_BOOKING_CHOICE_CLARIFICATION, sbcSchedulingChoiceReply,
  thanksForQuotedEvaluationAddress } from "@/lib/ai-assistant/sbc-scheduling-exchange";
import { sbcRequestedEvaluationOffer } from "@/lib/ai-assistant/sbc-requested-evaluation-offer";
import { ALICE_UNREAD_MEDIA_INSTRUCTION } from "@/lib/ai-assistant/autonomy/media-text";
import { sbcReportedTimePreference, sbcReportedTimeReply } from "@/lib/ai-assistant/autonomy/reported-appointment";
import { buildSbcEvaluationOptions, sbcEvaluationOptionsOn } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { answersSchedulingPrompt, asksAboutPriceOrPayment, isSbcSchedulingPromptBody, repliesAboutScheduling,
  sbcSchedulingContinuityReply, recoverUnprovenBooking } from "@/lib/ai-assistant/autonomy/scheduling-continuity";
import type { SchedulingState } from "@/lib/ai-assistant/scheduling-state";
import { sameDayAdPromotionReply } from "@/lib/ai-assistant/promotion-validity";
import { administrativeReply, resumedAddressReply } from "@/lib/ai-assistant/autonomy/administrative-reply";
import { aliceMentionsOtherUnit, aliceUnitReply, asksAboutOtherUnit } from "#lib/ai-assistant/unit-conversation";
import { isAliceUnit } from "#lib/ai-assistant/scope";
import { ALICE_MAX_MESSAGE_PARTS } from "@/lib/alice/message-parts";
import { aliceLocalHandoffReply, classifyAliceHandoff, declaresMinorAge, sbcGlutealDiabetesReply, hasActivePostoperativeDrain, hasUnclearPregnancyReference, SBC_PREGNANCY_CONTEXT_QUESTION } from "@/lib/ai-assistant/safety";
import { sbcEndolaserAdReply } from "@/lib/ai-assistant/autonomy/endolaser-reply";
import { sbcGluteosPriceReply } from "@/lib/ai-assistant/autonomy/gluteos-price-reply";
import { osascoFacialReply } from "./facial-reply";
import { isOsascoFacialOffer } from "../../facial-osasco.ts";
import { isFacialCatalog, aliceCatalogCaption, loadAliceCatalogPhotos, prepareAliceCatalogImage, readAliceCatalogPhotos,
  requestedAliceCatalog } from "@/lib/ai-assistant/autonomy/catalog-photos";

type BookingFollowup = { kind: "booking_followup"; version: 1; questions: string[]; startTime: string;
  payload?: AliceTurnPayload; messages?: string[] };

function readBookingFollowup(value: unknown): BookingFollowup | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (data.kind !== "booking_followup" || data.version !== 1 || typeof data.startTime !== "string"
    || !Number.isFinite(Date.parse(data.startTime)) || !Array.isArray(data.questions) || !data.questions.length
    || data.questions.length > 8 || data.questions.some((question) => typeof question !== "string" || !question.trim() || question.length > 1_200)) return null;
  const payload = readAliceTurnPayload(data.payload);
  const messages = Array.isArray(data.messages) && data.messages.every((message) => typeof message === "string") ? data.messages as string[] : undefined;
  return { kind: "booking_followup", version: 1, questions: data.questions as string[], startTime: data.startTime,
    ...(payload ? { payload } : {}), ...(messages ? { messages } : {}) };
}

function bookingFollowupContext(context: AliceAutonomousContext, followup: BookingFollowup): AliceAutonomousContext {
  const questions = followup.questions.map((text) => ({ text: sanitizeAiAssistantText(text, [context.contactName || ""]) }));
  const fear = aliceFearPolicy({ UNIDADE: context.prompt.UNIDADE, CONVERSA: [{ role: "cliente", text: questions.map((question) => question.text).join("\n") }],
    MENSAGENS_RECENTES_SEM_RESPOSTA: questions });
  const memoryRuntime = context.memoryRuntime ? { ...context.memoryRuntime, guard: { ...context.memoryRuntime.guard,
    fear: context.memoryRuntime.guard.fear?.requiresHuman ? context.memoryRuntime.guard.fear : fear || context.memoryRuntime.guard.fear } } : undefined;
  return { ...context, ...(memoryRuntime ? { memoryRuntime } : {}), bookingFollowup: true, prompt: { ...context.prompt, ...(context.prompt.UNIDADE === "Osasco" ? { HORARIOS_OSASCO: [] } : { HORARIOS_SBC: [] }),
    DUVIDAS_APOS_AGENDAMENTO: { dataRegistrada: followup.startTime, confirmacao: "submitted" },
    MENSAGENS_RECENTES_SEM_RESPOSTA: questions,
    ULTIMA_MENSAGEM_CLIENTE: { id: context.source.id, text: questions.map((question) => question.text).join("\n") },
    // A escolha pode ter vindo junto de foto sem legenda, que a Alice não interpreta.
    ...(context.messages.slice(-12).some((message) => !message.fromMe && !message.body.trim()
      && ["image", "associatedChildMessage"].includes(message.type))
      ? { ANEXOS_NAO_INTERPRETADOS: { instruction: ALICE_UNREAD_MEDIA_INSTRUCTION } } : {}) } };
}

export type AliceAutonomyDependencies = {
  database: typeof prisma;
  now: () => Date;
  runtimeStatus: typeof aliceAutonomyRuntimeStatus;
  loadConfig: typeof loadAliceAutonomyConfig;
  loadContext: typeof loadAliceAutonomousContext;
  validate: typeof validateAliceAutonomousTurn;
  prepareAudio: typeof prepareAliceAudioTurn;
  generate: typeof generateAliceAutonomousReply;
  send: typeof sendAutomationText;
  sendImage: typeof sendAliceAutomationImage;
  loadCatalogPhotos: typeof loadAliceCatalogPhotos;
  prepareCatalogImage: typeof prepareAliceCatalogImage;
  handoff: typeof routeAliceHandoff;
  schedule?: (params: { req: NextRequest; turn: AliceAutonomousTurn; context: AliceAutonomousContext; claimToken: string;
    schedulingState?: SchedulingState | null }) => Promise<AliceAutoScheduleResult>;
};

const defaults: AliceAutonomyDependencies = {
  database: prisma, now: () => new Date(), runtimeStatus: aliceAutonomyRuntimeStatus, loadConfig: loadAliceAutonomyConfig,
  loadContext: loadAliceAutonomousContext, validate: validateAliceAutonomousTurn, generate: generateAliceAutonomousReply,
  send: sendAutomationText, sendImage: sendAliceAutomationImage, handoff: routeAliceHandoff,
  loadCatalogPhotos: loadAliceCatalogPhotos, prepareCatalogImage: prepareAliceCatalogImage,
  prepareAudio: prepareAliceAudioTurn,
};

export async function processAliceAutonomousTurn(
  claim: { turn: AliceAutonomousTurn; token: string }, req: NextRequest, overrides: Partial<AliceAutonomyDependencies> = {},
) {
  const deps = { ...defaults, ...overrides };
  const { database, now } = deps;
  const { turn, token } = claim;
  let bookingFollowup = readBookingFollowup(turn.messagesJson);
  const deadline = Date.now() + 55_000;
  let memoryRuntime: AliceMemoryRuntime | undefined;
  const finish = (status: "skipped" | "needs_human" | "uncertain" | "failed", reason: string, handoffReceipt?: AliceHandoffReceipt) =>
    finishAliceAutonomousTurn({ turn, token, status, reason, database, now: now(), handoffReceipt });
  const completeAccepted = (firstSentAt?: Date, confirmation?: AliceHandoffReceipt) => database.$transaction(async (tx) => {
    const completed = await tx.aliceAutonomousTurn.updateMany({
      where: { id: turn.id, claimToken: token, status: "processing" },
      data: { status: "sent", ...(firstSentAt && { firstSentAt }), completedAt: now(),
        ...(confirmation && { providerMessageIds: [confirmation.messageId], nextMessageIndex: 1 }),
        claimToken: null, messagesJson: Prisma.JsonNull, error: null },
    });
    if (completed.count) await markCompletedAliceRepliesRead(tx, [turn.id]);
    return completed.count ? "sent" : "skipped";
  });
  const auditRejectedGeneration = async (reason: string) => {
    try {
      await database.auditLog.create({ data: { userName: "Alice", action: "alice_generation_rejected", entity: "AliceAutonomousTurn",
        entityId: turn.id, unit: turn.unit, details: JSON.stringify({ version: 1, reason }) } });
    } catch { console.error("[AliceAutonomy] generation audit unavailable"); }
  };
  const human = async (reason: "clinical_safety" | "unsupported_procedure" | "model_requested", error: string = reason,
    handoffReceipt?: AliceHandoffReceipt) => {
    // Manter o encaminhamento existente em Osasco sem perder o motivo específico da geração.
    if (turn.instanceId === LEADS_OSASCO_INSTANCE_ID && reason === "model_requested" && !bookingFollowup
      && (!aliceAutonomyRequiresHumanOwnership("needs_human", error) || error === "unproven_booking")) {
      await auditRejectedGeneration(error);
      error = "osasco_team_review";
    }
    if (bookingFollowup && reason !== "clinical_safety" && !error.startsWith("customer_")) error = "booking_followup_requires_review";
    if (memoryRuntime && reason === "clinical_safety") await applyCurrentAliceMemory(memoryRuntime.scope, turn.sourceMessageId,
      { escalarHumano: true, motivoEscalonamento: reason }, database);
    if (await finish("needs_human", error, handoffReceipt) && aliceAutonomyRequiresHumanOwnership("needs_human", error)
      && error !== "schedule_option_expired_or_invalid") {
      await notifyAliceAutonomousHandoff(turn, reason, deps.handoff);
    }
    return "needs_human";
  };
  const auditSchedulingFailure = async (stage: "initial" | "retry_budget" | "retry_error" | "retry_invalid", reason: string | null, continuation = false) => {
    try {
      await database.auditLog.create({ data: { userName: "Alice", action: "alice_scheduling_rejected", entity: "AliceAutonomousTurn",
        entityId: turn.id, unit: turn.unit, details: JSON.stringify({ version: 1, stage, reason, continuation }) } });
    } catch { console.error("[AliceAutonomy] scheduling audit unavailable"); }
  };
  const scheduleFailure = async (stage: "retry_budget" | "retry_error" | "retry_invalid", reason: string | null = null) => {
    await auditSchedulingFailure(stage, reason);
    if (turn.instanceId === LEADS_OSASCO_INSTANCE_ID) return human("model_requested", "osasco_team_review");
    return await finish("failed", "schedule_option_expired_or_invalid") ? "failed" : "skipped";
  };
  const generationTotals = { inputTokens: 0, outputTokens: 0, generationMs: 0, costMicroUsd: 0,
    cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  let generationUsageRecorded = !turn.generationStartedAt || turn.usageRecorded;
  let retriedFearFormat = false;
  const recordGenerationMetrics = async (metrics: Omit<AutonomousGeneration,
    "messages" | "needsHuman" | "proposal" | "generationFailure">) => {
    generationTotals.inputTokens += metrics.inputTokens;
    generationTotals.outputTokens += metrics.outputTokens;
    generationTotals.generationMs += metrics.generationMs;
    generationTotals.costMicroUsd += metrics.costMicroUsd;
    generationTotals.cacheReadInputTokens += metrics.cacheReadInputTokens;
    generationTotals.cacheCreationInputTokens += metrics.cacheCreationInputTokens;
    generationUsageRecorded &&= metrics.usageRecorded;
    await database.aliceAutonomousTurn.update({ where: { id: turn.id }, data: {
      model: metrics.model, usageRecorded: generationUsageRecorded,
      costMicroUsd: turn.costMicroUsd + generationTotals.costMicroUsd,
      inputTokens: turn.inputTokens + generationTotals.inputTokens,
      outputTokens: turn.outputTokens + generationTotals.outputTokens,
      generationMs: turn.generationMs + generationTotals.generationMs,
      cacheReadInputTokens: turn.cacheReadInputTokens + generationTotals.cacheReadInputTokens,
      cacheCreationInputTokens: turn.cacheCreationInputTokens + generationTotals.cacheCreationInputTokens,
    } });
  };
  const recordSentProgress = async (sent: AliceHandoffReceipt, conversationStatus: string,
    nextMessages: Prisma.InputJsonValue | null, otherQuestions = false) => {
    const ids = Array.isArray(turn.providerMessageIds) ? turn.providerMessageIds : [];
    const status = nextMessages ? "queued" : otherQuestions ? "needs_human" : "sent";
    const recorded = await database.$transaction(async (tx) => {
      const transition = await tx.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "sending" }, data: {
        status, claimToken: null, claimedAt: null, nextMessageIndex: turn.nextMessageIndex + 1,
        providerMessageIds: [...ids, sent.messageId], firstSentAt: turn.firstSentAt || sent.sentAt,
        availableAt: new Date(sent.sentAt.getTime() + ALICE_AUTONOMY_COMPLEMENT_MS),
        messagesJson: nextMessages ?? Prisma.JsonNull, completedAt: nextMessages ? null : now(),
        error: status === "needs_human" ? "catalog_other_questions_require_review" : null,
      } });
      if (!transition.count) return false;
      await tx.whatsAppConversation.updateMany({
        where: { id: turn.conversationId, instanceId: turn.instanceId, aiMode: "agent", status: conversationStatus },
        data: { lastOutboundAt: sent.sentAt, ...(conversationStatus === "waiting_response" && status !== "needs_human" ? { status: "open" } : {}) },
      });
      if (status === "sent") await markCompletedAliceRepliesRead(tx, [turn.id]);
      return true;
    });
    if (!recorded) return "skipped";
    if (status === "needs_human") await notifyAliceAutonomousHandoff(turn, "model_requested", deps.handoff);
    return status;
  };
  let externalSendStarted = false;
  let clinicalReply: string | null = null;
  let catalogActive = false;
  try {
    if (!await deps.validate(turn, token, "processing", database)) { await finish("skipped", "conversation_changed"); return "skipped"; }
    const audio = await deps.prepareAudio(turn, database, now());
    // Na retomada, um áudio que não pôde ser lido vira um pedido por escrito em vez de outra parada sem resposta.
    const unreadableAudio = audio === "review" && turn.unit === "SBC" && Boolean(turn.replyRecoveryAt)
      && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0 && turn.messagesJson === null;
    if (audio === "review" && !unreadableAudio) return human("model_requested", "audio_requires_review");
    if (audio === "prepared" || audio === "waiting") {
      if (!await deps.validate(turn, token, "processing", database)) { await finish("skipped", "conversation_changed_during_audio"); return "skipped"; }
      const deferred = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" },
        data: { status: "queued", claimToken: null, claimedAt: null, availableAt: new Date(now().getTime() + (audio === "waiting" ? 10_000 : 0)) } });
      return deferred.count ? "queued" : "skipped";
    }
    const loadedContext = await deps.loadContext(turn, database, now());
    if (!loadedContext) { await finish("skipped", "context_changed"); return "skipped"; }
    if (bookingFollowup && (!turn.appointmentId || !turn.firstSentAt || turn.nextMessageIndex < 1
      || !Array.isArray(turn.providerMessageIds) || turn.providerMessageIds.length !== turn.nextMessageIndex)) return human("model_requested", "invalid_booking_followup");
    const responseIndex = bookingFollowup ? turn.nextMessageIndex - 1 : turn.nextMessageIndex;
    let context = bookingFollowup ? bookingFollowupContext(loadedContext, bookingFollowup) : loadedContext;
    memoryRuntime = context.memoryRuntime;
    // A memória pode resumir o pedido ou incluir partes já enviadas. Verificar o bloco original antes de qualquer atalho.
    const original = loadedContext.catalogHistory || loadedContext.messages;
    const untilSource = original.slice(0, original.findIndex(message => message.id === turn.sourceMessageId) + 1);
    const lastAnswer = untilSource.findLastIndex(message => message.fromMe
      && message.respondedByName !== "Automação de recepção" && !["failed", "error", "deleted"].includes(message.status));
    const inputs = untilSource.slice(lastAnswer + 1).filter(message => !message.fromMe);
    const boundary = aliceCustomerBoundary(inputs.length ? inputs : [loadedContext.source]);
    if (boundary === "customer_declined") {
      await finish("skipped", boundary);
      return "skipped";
    }
    if (boundary) return human("model_requested", boundary);
    if (turn.unit === "Osasco" && untilSource.some(message => !message.fromMe && declaresMinorAge(message.body))) {
      return human("clinical_safety", "minor_requires_review");
    }
    // Informação conferida pela operação para esta mensagem específica da fila auditada.
    const reviewed = turn.replyRecoveryInfo?.trim();
    const reviewedInfo = turn.unit === "SBC" && turn.replyRecoveryAt && reviewed && reviewed.length <= 1200
      && !aliceAutonomyResponseClaimsBooking([reviewed]) ? reviewed : null;
    const askWritten = audio === "ask_text" || unreadableAudio;
    if (askWritten && (turn.unit !== "SBC" || turn.error === "sbc_recovery_team_review"
      || context.memoryRuntime?.guard.fear || bookingFollowup
      || (unreadableAudio ? Boolean(context.handoffReason && context.handoffReason !== "model_requested")
          || !inputs.some(message => ["audio", "ptt"].includes(message.type))
        : context.handoffReason !== "model_requested" || !["audio", "ptt"].includes(context.source.type) || inputs.length !== 1)
      || untilSource[lastAnswer]?.body.includes(REQUEST_WRITTEN_AUDIO))) {
      return human(context.handoffReason || "model_requested", "audio_requires_review");
    }
    const pending = context.messages.slice(context.messages.findLastIndex((message) => message.fromMe) + 1);
    const unitQuestion = !bookingFollowup && !turn.firstSentAt && !turn.appointmentId && !turn.nextMessageIndex
      && !context.handoffReason && !memoryRuntime?.guard.fear && pending.at(-1)?.id === context.source.id
      && isAliceUnit(turn.unit) && asksAboutOtherUnit(turn.unit, pending.map(message => message.body))
      ? aliceUnitReply(turn.unit, context.prompt) : null;
    const answersPrompt = answersSchedulingPrompt(context.messages, pending);
    const availableSlots = localEvaluationSlots(turn.unit, context.prompt);
    const localSchedule = autonomousUnit(turn.instanceId) === turn.unit && context.prompt.UNIDADE === turn.unit;
    const lastPrompt = context.messages.findLast(m => m.fromMe);
    const timeAnswer = turn.unit === "SBC" ? sbcTimeAnswer(lastPrompt, pending) : null;
    let schedulingState: SchedulingState | null = null;
    let timeClarification: string | null = null;
    if (localSchedule && !unitQuestion && !bookingFollowup && !context.handoffReason && !memoryRuntime?.guard.fear
      && !memoryRuntime?.guard.appointment && !context.prompt.DADOS_AGENDA_ATUAIS
      && context.source.type === "text" && pending.at(-1)?.id === context.source.id && (answersPrompt || timeAnswer)) {
      // Pergunta de horário não é aceite. Consultar a negociação sem gravar uma escolha.
      const readOnly = timeAnswer && (timeAnswer.question || !timeAnswer.hour);
      try {
        schedulingState = readOnly
          ? await loadAliceSchedulingState(turn.conversationId, database, turn.instanceId)
          : await recordAliceSchedulingChoice({
              conversationId: turn.conversationId, instanceId: turn.instanceId,
              grid: availableSlots ?? buildSbcEvaluationOptions(now(), 8), replies: pending,
              sbcPrompt: turn.unit === "SBC" ? { message: lastPrompt, now: now() } : undefined,
            }, database);
      } catch (error) {
        console.error("[AliceAutonomy] Escolha de agenda não pôde ser acumulada:", error);
      }
      if (timeAnswer) timeClarification = clarifySbcTime(timeAnswer, lastPrompt, pending, schedulingState, now());
    }
    const savedCatalog = readAliceCatalogPhotos(turn.messagesJson);
    // O lote salvo indica quais fotos faltam. A autorização depende da triagem de cada continuação.
    if (savedCatalog && (context.handoffReason === "clinical_safety" || memoryRuntime?.guard.fear?.requiresHuman)) {
      return human("clinical_safety");
    }
    if (savedCatalog && isFacialCatalog(savedCatalog) && !isOsascoFacialOffer(turn.unit, context.prompt.CAMPANHA)) {
      return human("unsupported_procedure");
    }
    if (savedCatalog && context.handoffReason === "unsupported_procedure") return human("unsupported_procedure");
    const catalogRequest = turn.origin === "inbound" && turn.messagesJson === null && !reviewedInfo && !unitQuestion
      && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0 && !bookingFollowup
      && turn.error !== "sbc_recovery_team_review"
      && (!context.handoffReason || context.handoffReason === "model_requested") && !memoryRuntime?.guard.fear?.requiresHuman
      ? requestedAliceCatalog(context) : null;
    catalogActive = Boolean(savedCatalog || catalogRequest);
    if (catalogActive) {
      const catalog = savedCatalog || (catalogRequest && await deps.loadCatalogPhotos(catalogRequest));
      if (!catalog) return human("model_requested", "catalog_photos_unavailable");
      const ids = Array.isArray(turn.providerMessageIds) ? turn.providerMessageIds : [];
      const index = turn.nextMessageIndex;
      const photo = catalog.photos[index];
      if (!photo || ids.length !== index || Boolean(turn.firstSentAt) !== (index > 0) || turn.appointmentId) {
        return human("model_requested", "invalid_catalog_progress");
      }
      const image = await deps.prepareCatalogImage(photo);
      const locked = await database.aliceAutonomousTurn.updateMany({
        where: { id: turn.id, claimToken: token, status: "processing" },
        data: { status: "sending", messagesJson: catalog },
      });
      if (!locked.count) return "skipped";
      const sent = await deps.sendImage({
        dbInstance: context.conversation.instance, conversationId: turn.conversationId,
        contactPhone: context.conversation.contact.phone, lastKnownJid: context.conversation.lastKnownJid,
        message: index === 0 || isFacialCatalog(catalog) ? aliceCatalogCaption(catalog.catalog, photo.pathname) : "", image,
        respondedByName: ALICE_ATTENDANT_NAME, aliceAutonomous: true, requireProviderMessageId: true, providerTimeoutMs: 15_000,
        beforeSend: async () => {
          if (memoryRuntime && (await getOrCreateMemory(memoryRuntime.scope, {}, database)).escalarHumano) {
            throw new AliceAutonomyStopped();
          }
          if (!await deps.validate(turn, token, "sending", database) || Date.now() > deadline - 16_000) throw new AliceAutonomyStopped();
          externalSendStarted = true;
        },
      });
      // A entrega de mídia é comprovada pelo turno. A memória de apresentação exige uma saída de texto.
      const remaining = index + 1 < catalog.photos.length ? catalog : null;
      return await recordSentProgress(sent, context.conversation.status, remaining, catalog.hasOtherQuestions);
    }
    const diabetesReply = context.handoffReason === "clinical_safety" && turn.unit === "SBC" && context.source.type === "text"
      && pending.length && pending.every(m => !m.fromMe && m.type === "text") && pending.at(-1)?.id === turn.sourceMessageId
      ? sbcGlutealDiabetesReply("SBC", pending.map(m => m.body), [...context.messages.map(m => m.body).reverse(), String(context.prompt.CAMPANHA || "")]) : null;
    const sendHandoffReply = async (reason: "clinical_safety" | "unsupported_procedure" | "model_requested",
      body: string, error = "sbc_unanswered_requires_team") => {
      if (aliceMentionsOtherUnit(turn.unit, [body])) return human(reason, "unit_mismatch");
      const locked = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" }, data: { status: "sending" } });
      if (!locked.count) return "skipped";
      const receipt = await deps.send({ dbInstance: context.conversation.instance, conversationId: turn.conversationId,
        contactPhone: context.conversation.contact.phone, lastKnownJid: context.conversation.lastKnownJid, message: body,
        respondedByName: ALICE_ATTENDANT_NAME, aliceAutonomous: true, requireProviderMessageId: true, providerTimeoutMs: 15_000,
        beforeSend: async () => {
          if (!await deps.validate(turn, token, "sending", database)) throw new AliceAutonomyStopped();
          externalSendStarted = true;
        } });
      if (memoryRuntime) await recordAliceSentMessage(memoryRuntime.scope, receipt.messageRowId, database);
      return human(reason, error, receipt);
    };
    if (turn.unit === "SBC" && context.handoffReason === "clinical_safety" && turn.origin === "inbound"
      && turn.attempts === 1 && turn.messagesJson === null && !turn.firstSentAt && !turn.appointmentId
      && turn.nextMessageIndex === 0 && !bookingFollowup && !reviewedInfo && context.source.type === "text"
      && inputs.at(-1)?.id === context.source.id && !context.prompt.ANEXOS_NAO_INTERPRETADOS) {
      if (!context.appointment && !memoryRuntime?.guard.appointment && !context.prompt.DADOS_AGENDA_ATUAIS
        && inputs.length <= 2 && followsPregnancyTriage(untilSource, context.source.id, now())) {
        const reply = await triageEvaluationReply(context.source.body, now(), database);
        if (reply) return await sendHandoffReply("clinical_safety", reply, "clinical_safety");
      }
      if (inputs.length === 1 && !context.source.quotedMessageId && hasUnclearPregnancyReference(context.source.body, "SBC")) {
        return await sendHandoffReply("clinical_safety", SBC_PREGNANCY_CONTEXT_QUESTION, "clinical_safety");
      }
    }
    const firstRecoveryReply = turn.unit === "SBC" && turn.replyRecoveryAt && !turn.firstSentAt && !turn.appointmentId
      && !bookingFollowup && turn.nextMessageIndex === 0;
    const trackReturn = !unitQuestion && turn.unit === "SBC" && context.conversation.contact?.unit === "SBC"
      && turn.origin === "inbound" && !turn.appointmentId && !context.approvedHealthReply
      && !bookingFollowup && !turn.replyRecoveryAt && !context.handoffReason && !context.mediaTextContext
      && !context.memoryRuntime?.guard.appointment && !context.memoryRuntime?.guard.fear && !context.prompt.DADOS_AGENDA_ATUAIS;
    const group = trackReturn && !turn.firstSentAt && !turn.nextMessageIndex && !turn.messagesJson ? sbcLipoTrial(context) : null;
    const trial = group && await activeSbcTrial(database, turn.conversationId, turn.sourceMessageId).catch(() => false) ? group : null;
    const commercialReply = askWritten ? REQUEST_WRITTEN_AUDIO : unitQuestion ?? (
      turn.error === "sbc_recovery_team_review" ? null : trial === "short" ? SHORT_LIPO_OPENING
        : context.approvedHealthReply?.body || osascoFacialReply(context) || administrativeReply(context) || sbcCommercialReply(context)
    );
    if (firstRecoveryReply && !commercialReply && (turn.error === "sbc_recovery_team_review" || context.handoffReason)) {
      const incoming = pending.some(m => m.id === context.source.id) ? pending : [context.source];
      const currentClinical = classifyAliceHandoff({ unit: "SBC", incomingMessages: incoming.map(m => m.body) }) === "clinical_safety";
      const reason = context.handoffReason === "clinical_safety" && !currentClinical
        ? "model_requested" : context.handoffReason || "model_requested";
      const unreadMedia = context.source.type !== "text" && !context.source.body.trim();
      const body = reviewedInfo || diabetesReply || (reason === "clinical_safety" ? aliceLocalHandoffReply(reason)
        : unreadMedia ? "Vi que você enviou um arquivo. Pode me dizer por escrito o que gostaria de saber sobre ele?" : null);
      return body ? await sendHandoffReply(reason, body) : human(reason, "sbc_unanswered_requires_team");
    }
    if (diabetesReply && turn.origin === "inbound" && turn.attempts === 1 && turn.messagesJson === null
      && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0 && !bookingFollowup) {
      return await sendHandoffReply("clinical_safety", diabetesReply, "clinical_safety");
    }
    // Uma escolha relativa de ontem deve ser relida com a data original antes de movimentar a agenda.
    const staleScheduling = Boolean(turn.replyRecoveryAt && saoPauloDateKey(context.source.timestamp) !== saoPauloDateKey(now()));
    const outcome = staleScheduling || reviewedInfo || unitQuestion ? null : await prepareSbcAttendanceReply({ turn, token, context, now: now() });
    // Na retomada, a pergunta repetida dá lugar a uma resposta escrita a partir da conversa.
    if (outcome?.kind === "handoff" && !(firstRecoveryReply && outcome.reason === "repeated_reschedule_clarification")) return human("model_requested", outcome.reason);
    const attendance = outcome?.kind === "reply" ? outcome.reply : undefined;
    if (attendance) {
      if (aliceMentionsOtherUnit(turn.unit, [attendance.body])) return human("model_requested", "unit_mismatch");
      const receipt = await deps.send({ dbInstance: context.conversation.instance, conversationId: turn.conversationId,
        contactPhone: context.conversation.contact.phone, lastKnownJid: context.conversation.lastKnownJid,
        message: attendance.body, respondedByName: ALICE_ATTENDANT_NAME, aliceAutonomous: true,
        requireProviderMessageId: true, providerTimeoutMs: 15_000,
        beforeSend: async () => {
          if (!await deps.validate(turn, token, "sending", database)) throw new AliceAutonomyStopped();
          const current = await database.agendamento.findFirst({ where: { id: attendance.appointmentId, unit: turn.unit,
            status: attendance.status, startTime: new Date(attendance.startTime) }, select: { id: true } });
          if (!current) throw new AliceAutonomyStopped();
          externalSendStarted = true;
        },
      });
      const followup = attendance.questions.length > 0;
      const saved = await database.$transaction(async tx => {
        const changed = await tx.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "sending" }, data: {
          status: followup ? "queued" : "sent", firstSentAt: receipt.sentAt, providerMessageIds: [receipt.messageId], nextMessageIndex: 1,
          claimToken: null, claimedAt: null, error: null, completedAt: followup ? null : now(), availableAt: new Date(+receipt.sentAt + ALICE_AUTONOMY_COMPLEMENT_MS),
          messagesJson: followup ? { kind: "booking_followup", version: 1, startTime: attendance.startTime, questions: attendance.questions } : Prisma.JsonNull,
        } });
        if (changed.count && !followup) await markCompletedAliceRepliesRead(tx, [turn.id]);
        return changed.count;
      });
      return !saved ? "skipped" : followup ? "queued" : "sent";
    }
    const needsWrittenAudio = context.prompt.UNIDADE === "Osasco" && context.handoffReason === "model_requested"
      && ["audio", "ptt"].includes(context.source.type);
    const canClarifyAdImage = context.handoffReason === "model_requested"
      && context.prompt.ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE === true
      && context.source.type === "image" && !context.source.body.trim();
    if (context.handoffReason === "clinical_safety"
      && turn.origin === "inbound" && turn.attempts === 1 && turn.messagesJson === null
      && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0 && !bookingFollowup
      && pending.at(-1)?.id === context.source.id && context.source.type === "text") {
      if (pending.some((message) => message.type === "text" && hasActivePostoperativeDrain(message.body))) {
        clinicalReply = aliceLocalHandoffReply("clinical_safety");
      } else if (turn.unit !== "SBC" && pending.length === 1 && hasUnclearPregnancyReference(context.source.body)) clinicalReply = SBC_PREGNANCY_CONTEXT_QUESTION;
    }
    const osascoInquiry = availableSlots && !bookingFollowup && !context.prompt.DADOS_AGENDA_ATUAIS
      && (!context.handoffReason || context.handoffReason === "model_requested") && !staleScheduling
      && pending.at(-1)?.id === context.source.id && pending.every(message => message.type === "text")
      ? osascoEvaluationInquiryReply(pending.map(message => message.body), availableSlots, context.prompt, now()) : null;
    if (context.handoffReason && !canClarifyAdImage && !clinicalReply && !needsWrittenAudio && !osascoInquiry && !commercialReply) return human(context.handoffReason);
    let payload: AliceTurnPayload | null = bookingFollowup?.payload || readAliceTurnPayload(turn.messagesJson);
    let messages = payload?.proposal.resposta || bookingFollowup?.messages || (Array.isArray(turn.messagesJson) ? turn.messagesJson.filter((value): value is string => typeof value === "string") : []);
    if (turn.messagesJson !== null && !messages.length && !bookingFollowup) return human("model_requested", "invalid_persisted_sequence");
    // Turnos antigos passam pelas travas, mas não recebem resumo inventado nem nova geração.
    if (memoryRuntime && messages.length && !payload) payload = legacyAliceTurnPayload(messages);
    if (payload && !memoryRuntime) return human("model_requested", "memory_path_disabled");
    const requestedOffer = !staleScheduling && !context.handoffReason && !bookingFollowup && !context.memoryRuntime?.guard.fear?.requiresHuman
      && !context.memoryRuntime?.guard.appointment && !context.prompt.DADOS_AGENDA_ATUAIS
      && context.messages.at(-1)?.id === context.source.id ? sbcRequestedEvaluationOffer(context.messages, now(), availableSlots) : null;
    const reportedTime = !staleScheduling && !bookingFollowup && context.messages.at(-1)?.id === context.source.id
      ? sbcReportedTimePreference(context, now()) : null;
    const requestedDaySlots = reportedTime?.day ? sbcEvaluationOptionsOn(reportedTime.day, now()) : requestedOffer && (messages.length === 0 || messages.length === 1 && messages[0] === requestedOffer.body)
      ? requestedOffer.slots : undefined;
    const prepareOperationalReply = (reply: string | string[]) => {
      messages = Array.isArray(reply) ? reply : [reply];
      if (memoryRuntime) payload = { version: 1, persistMemory: false, proposal: { resposta: messages,
        memoria: { resumo: "Resposta operacional sem atualização de fatos da cliente." },
        seApresentouNestaResposta: false, escalarHumano: false, confidence: "high", usedKnowledge: [] } };
    };
    const recoverBooking = (reason?: string) => {
      if (reason !== "unproven_booking" || turn.nextMessageIndex || turn.firstSentAt || turn.appointmentId
        || bookingFollowup || staleScheduling) return false;
      const reply = recoverUnprovenBooking(context, now(), schedulingState);
      if (!reply || aliceAutonomyResponseClaimsBooking([reply]) || !aliceAutonomySchedulingTextValid([reply], now(), context.prompt)) return false;
      prepareOperationalReply(reply);
      return true;
    };
    const claimsUnprovenBooking = () => aliceAutonomyResponseClaimsBooking(messages.slice(responseIndex))
      || !bookingFollowup && !context.prompt.DADOS_AGENDA_ATUAIS && aliceImpliesRegisteredEvaluation(messages.slice(responseIndex));
    let retriedReply = false;
    /** Uma única segunda redação: agenda afirmada sem prova, apresentação repetida ou, na retomada, revisão pedida. Devolve false sem nova resposta. */
    const rewriteReply = async (reason?: string) => {
      const retryBudgetMs = deadline - Date.now() - 20_000;
      const askedReview = Boolean(firstRecoveryReply && reason?.startsWith("human_review"));
      const repeatedIntro = reason === "presentation_not_separable";
      if (reason !== "unproven_booking" && !repeatedIntro && !askedReview || retriedReply || retriedFearFormat || turn.nextMessageIndex || turn.firstSentAt
        || turn.appointmentId || bookingFollowup || context.handoffReason || context.memoryRuntime?.guard.fear || retryBudgetMs < 5_000
        || !await deps.validate(turn, token, "processing", database)) return false;
      retriedReply = true;
      let retry: AutonomousGeneration;
      try {
        retry = await deps.generate({ ...context, bookingClaimRetry: !repeatedIntro, resumeRetry: askedReview, presentationRetry: repeatedIntro }, undefined, AbortSignal.timeout(retryBudgetMs));
      } catch { return false; }
      await recordGenerationMetrics(retry);
      if (retry.needsHuman || retry.unitRedirect || !retry.messages.length || memoryRuntime && !retry.proposal
        || aliceMentionsOtherUnit(turn.unit, retry.messages)) return false;
      messages = retry.messages;
      if (memoryRuntime && retry.proposal) payload = { version: 1, proposal: retry.proposal };
      const saved = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" },
        data: { messagesJson: payload || messages } });
      return saved.count > 0;
    };
    const treatsPastAsToday = (texts: string[]) => staleScheduling && turn.nextMessageIndex === 0 && aliceTreatsPastVisitAsToday(texts);
    // Um compromisso ainda por vir e sem registro precisa da equipe; este último recurso só cobre dias que já passaram.
    const addressFallback = firstRecoveryReply && staleScheduling ? resumedAddressReply(context) : null;
    const saveOperationalReply = async (reply: string | string[]) => {
      prepareOperationalReply(reply);
      const saved = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" },
        data: { messagesJson: payload || messages, usageRecorded: turn.usageRecorded || !turn.generationStartedAt } });
      return saved.count > 0;
    };
    if (messages.length && isAliceUnit(turn.unit) && (unitQuestion || aliceMentionsOtherUnit(turn.unit, messages.slice(responseIndex)))) {
      if (turn.firstSentAt || turn.nextMessageIndex || bookingFollowup || turn.appointmentId) return human("model_requested", "unit_mismatch");
      if (!await saveOperationalReply(aliceUnitReply(turn.unit, context.prompt))) return "skipped";
    } else if (firstRecoveryReply && reviewedInfo) {
      if (!await saveOperationalReply(reviewedInfo)) return "skipped";
    } else if (commercialReply && !messages.length && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0) {
      if (!await saveOperationalReply(commercialReply)) return "skipped";
    } else if (clinicalReply) {
      if (!await saveOperationalReply(clinicalReply)) return "skipped";
    } else if (!messages.length && !bookingFollowup && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0) {
      let operationalReply: string | null = null;
      if (!context.handoffReason && !context.memoryRuntime?.guard.fear?.requiresHuman
        && context.source.id === pending.at(-1)?.id && thanksForQuotedEvaluationAddress(context.messages)) {
        operationalReply = "Por nada! 😊";
      } else if (!context.memoryRuntime?.guard.appointment && !context.prompt.DADOS_AGENDA_ATUAIS) {
        const reportedReply = reportedTime && (memoryRuntime || !await currentAliceAppointment({
          conversationId: turn.conversationId, instanceId: turn.instanceId, unidade: "SBC",
        }, context.conversation.contact.phone, database)) ? sbcReportedTimeReply(reportedTime, now()) : null;
        const canContinueSavedSchedule = localSchedule && context.source.type === "text" && answersPrompt
          && !pending.some(message => /\b(?:endere[cç]o|localiza[cç][aã]o|onde fica)\b/iu.test(message.body));
        const conflict = localSchedule && !staleScheduling && !context.handoffReason && !memoryRuntime?.guard.fear
          && pending.at(-1)?.id === context.source.id && pending.every(message => message.type === "text" && !message.quotedMessageId
            && !asksAboutPriceOrPayment.test(message.body.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase())
            && !/\b(?:endere[cç]o|localiza[cç][aã]o|onde fica)\b/iu.test(message.body))
          ? schedulingDateConflictReply(pending.map(m => m.body).join("\n"), availableSlots ?? buildSbcEvaluationOptions(now())) : null;
        const conflictReply = conflict && !aliceAutonomySchedulingTextValid([conflict], now(), context.prompt)
          ? "O dia da semana e a data são diferentes. Qual data você prefere para a avaliação?" : conflict;
        const missingChoice = canContinueSavedSchedule
          ? sbcSchedulingChoiceReply(schedulingState, context.source.id, now(),
            context.messages.findLast(message => message.fromMe)?.body) : null;
        const savedChoiceReply = missingChoice && availableSlots && schedulingState?.dayKey && schedulingState.period && !schedulingState.time
          ? osascoDayOptions(schedulingState.dayKey, schedulingState.period, availableSlots, context.prompt, now())
          : missingChoice;
        // Uma data além da semana não entra no estado salvo, que voltaria a perguntar o dia já informado.
        const datedOffer = !availableSlots && requestedOffer?.day && requestedOffer.slots.length ? requestedOffer.body : null;
        operationalReply = needsWrittenAudio ? "Pode me contar por escrito o que você disse no áudio? Assim consigo te responder por aqui."
          : canClarifyAdImage ? "Qual informação você quer confirmar sobre a imagem que enviou?"
          : conflictReply || reportedReply || timeClarification || datedOffer || savedChoiceReply || osascoInquiry || requestedOffer?.body || (!staleScheduling && sbcOutOfHoursReply(context, now())) || sameDayAdPromotionReply(context.prompt)
            || sbcEndolaserAdReply(context, pending) || sbcGluteosPriceReply(context, pending);
      }
      if (operationalReply && !await saveOperationalReply(operationalReply)) return "skipped";
    }
    if (context.handoffReason && !messages.length) return human(context.handoffReason);
    if (!messages.length) {
      // Com avaliação já marcada, um novo dia e horário é remarcação e segue para a conversa normal.
      const allowDirectRequest = !context.memoryRuntime?.guard.appointment && !context.prompt.DADOS_AGENDA_ATUAIS;
      if (!staleScheduling && allowDirectRequest && !bookingFollowup && !context.memoryRuntime?.guard.fear?.requiresHuman
        && looksLikeSchedulingExchange(context.messages, {
          allowDirectRequest, allowNameReply: true, allowNameLocationQuestion: turn.unit === "SBC", availableSlots,
          state: schedulingState,
        }, now())) {
        if (!deps.schedule) return human("model_requested", "trusted_booking_unavailable");
        // O serviço de agenda pode enviar a confirmação antes de devolver seu resultado.
        externalSendStarted = true;
        const booking = await deps.schedule({ req, turn, context, claimToken: token, schedulingState });
        externalSendStarted = booking.status === "booked";
        if (booking.status === "review") {
          try {
            await database.auditLog.create({ data: { userName: "Alice", action: "alice_booking_rejected", entity: "AliceAutonomousTurn",
              entityId: turn.id, unit: turn.unit, details: JSON.stringify({ version: 1, reason: booking.reason }) } });
          } catch { console.error("[AliceAutonomy] booking audit unavailable"); }
          const nameQuestion = turn.unit === "SBC" ? SBC_PENDING_NAME_QUESTION : SBC_EVALUATION_NAME_QUESTION;
          const question = booking.missingClientName ? nameQuestion : booking.procedureQuestion;
          if (!question) return human("model_requested", "booking_requires_review");
          if (!await saveOperationalReply(question)) return "skipped";
        }
        if (booking.status === "choice_required") {
          // Repetir o mesmo pedido não ajuda a cliente; a segunda dúvida seguida vai para a equipe.
          const question = booking.choiceQuestion || SBC_BOOKING_CHOICE_CLARIFICATION;
          const lastQuestion = context.messages.findLast((message) => message.fromMe)?.body;
          if (question === lastQuestion || isSbcBookingChoiceClarification(lastQuestion) && isSbcBookingChoiceClarification(question)) {
            if (!firstRecoveryReply) return human("model_requested", "repeated_choice_clarification");
          } else if (!await saveOperationalReply(question)) return "skipped";
        }
        if (booking.status === "booked") {
          const ledger = await database.aliceAutoSchedule.findUnique({
            where: { conversationId_replyMessageId: { conversationId: turn.conversationId, replyMessageId: turn.sourceMessageId } },
            select: { appointmentId: true },
          });
          const linked = await database.aliceAutonomousTurn.updateMany({
            where: { id: turn.id, claimToken: token, status: "processing" }, data: { appointmentId: ledger?.appointmentId || null },
          });
          if (!linked.count) {
            // A equipe assumiu ou a cliente escreveu depois da gravação. A avaliação existe: guardar a prova do envio
            // no turno encerrado ou, sem confirmação enviada, deixar a pendência com a equipe. Nunca reenviar.
            const receipt = booking.confirmationMessage;
            const sentReceipt = booking.confirmation === "submitted" && receipt?.messageId ? receipt : null;
            await database.aliceAutonomousTurn.updateMany({
              where: { id: turn.id, conversationId: turn.conversationId, claimToken: null, status: "skipped" },
              data: { appointmentId: ledger?.appointmentId || null,
                ...(sentReceipt && { firstSentAt: sentReceipt.sentAt, providerMessageIds: [sentReceipt.messageId], nextMessageIndex: 1 }) },
            });
            if (booking.confirmation !== "submitted") {
              try {
                await database.auditLog.create({ data: { userName: "Alice", action: "alice_booking_confirmation_pending", entity: "AliceAutonomousTurn",
                  entityId: turn.id, unit: turn.unit, details: JSON.stringify({ version: 1, appointmentId: ledger?.appointmentId || null }) } });
              } catch { console.error("[AliceAutonomy] booking audit unavailable"); }
              await notifyAliceAutonomousHandoff(turn, "model_requested", deps.handoff);
            }
            return "skipped";
          }
          const state = booking.confirmation === "submitted" ? "sent" : "uncertain";
          if (state === "uncertain") {
            if (await finish("uncertain", "booking_confirmation_uncertain")) await notifyAliceAutonomousHandoff(turn, "model_requested", deps.handoff);
            return state;
          }
          if (booking.pendingQuestions?.length) {
            const receipt = booking.confirmationMessage;
            bookingFollowup = { kind: "booking_followup", version: 1, questions: booking.pendingQuestions, startTime: booking.startTime };
            if (!receipt?.messageId || !receipt.messageRowId || !Number.isFinite(receipt.sentAt.getTime())) {
              return human("model_requested", "booking_followup_receipt_missing");
            }
            // A confirmação é uma saída deste turno. Registrar seu ID mantém o guard estrito no complemento.
            const queued = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" }, data: {
              status: "queued", claimToken: null, claimedAt: null, firstSentAt: receipt.sentAt,
              providerMessageIds: [receipt.messageId], nextMessageIndex: 1, messagesJson: bookingFollowup,
              availableAt: new Date(receipt.sentAt.getTime() + ALICE_AUTONOMY_COMPLEMENT_MS),
            } });
            return queued.count ? "queued" : "skipped";
          }
          return await completeAccepted(now(), booking.confirmationMessage);
        }
      }
      if (!messages.length) {
        const generating = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" },
          data: { generationStartedAt: now(), usageRecorded: false } });
        if (!generating.count) return "skipped";
        if (Date.now() >= deadline - 20_000) return human("model_requested", "worker_budget_exhausted");
        const generated = await deps.generate(context, undefined, AbortSignal.timeout(Math.max(1, deadline - Date.now() - 20_000)));
        const { messages: generatedMessages, needsHuman, proposal, generationFailure, ...metrics } = generated;
        // O custo pertence ao turno mesmo quando uma intervenção durante a geração cancela a resposta.
        await recordGenerationMetrics(metrics);
        // Quem já comprou e procura alguém pelo nome é avisado da transferência, em vez de ficar sem resposta.
        if (needsHuman && (!generationFailure || generationFailure === "human_review_requested") && asksForTeamMember(inputs)
          && !bookingFollowup && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0) {
          return await sendHandoffReply("model_requested", TEAM_TRANSFER_REPLY, "customer_requested_human");
        }
        if (needsHuman || !generatedMessages.length) {
          if (recoverBooking(generationFailure)) await auditSchedulingFailure("initial", generationFailure || null, true);
          else if (!await rewriteReply(generationFailure)) {
            if (firstRecoveryReply) await auditRejectedGeneration(generationFailure || "generation_requires_review");
            if (addressFallback) prepareOperationalReply(addressFallback);
            else return human("model_requested", firstRecoveryReply ? "sbc_unanswered_requires_team" : generationFailure || "generation_requires_review");
          }
        } else if (isAliceUnit(turn.unit) && (generated.unitRedirect || aliceMentionsOtherUnit(turn.unit, generatedMessages))) {
          // A proposta descartada não pode atualizar a memória nem gerar um segundo envio.
          prepareOperationalReply(aliceUnitReply(turn.unit, context.prompt));
        } else {
          messages = generatedMessages;
          if (memoryRuntime) {
            if (!proposal) return human("model_requested", "structured_proposal_missing");
            payload = { version: 1, proposal };
          }
        }
        const saved = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" }, data: {
          messagesJson: bookingFollowup ? { ...bookingFollowup, ...(payload ? { payload } : { messages }) } : payload || messages,
        } });
        if (!saved.count) return "skipped";
      }
    }
    if (memoryRuntime && payload) {
      const memory = await getOrCreateMemory(memoryRuntime.scope, {}, database);
      memoryRuntime.guard.presentationAt = memory.apresentacaoFeitaEm;
      memoryRuntime.guard.appointment = await currentAliceAppointment(memoryRuntime.scope, context.conversation.contact.phone, database);
      let guarded = guardAliceTurn(payload, memoryRuntime, responseIndex);
      await auditAliceGuardEvents(turn.id, turn.unit, guarded.events, database);
      if (guarded.status === "handoff" && guarded.reason === "fear_format" && turn.unit === "SBC"
        && !bookingFollowup && !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0) {
        // O complemento pode já estar salvo, mesmo que o webhook ainda não tenha substituído este turno.
        if (!await deps.validate(turn, token, "processing", database)) throw new AliceAutonomyStopped();
        const retryBudgetMs = deadline - Date.now() - 20_000;
        if (retryBudgetMs >= 5_000 && !turn.messagesJson && payload.persistMemory !== false && !memory.escalarHumano
          && !context.handoffReason && memoryRuntime.guard.fear?.kind !== "thinking"
          && guardAliceTurn(payload, { ...memoryRuntime, guard: { ...memoryRuntime.guard, fear: null } }, 0).status === "ready") {
          retriedFearFormat = true;
          const retry = await deps.generate({ ...context, fearFormatRetry: true }, undefined, AbortSignal.timeout(retryBudgetMs));
          await recordGenerationMetrics(retry);
          if (!await deps.validate(turn, token, "processing", database)) throw new AliceAutonomyStopped();
          if (retry.needsHuman || !retry.messages.length || !retry.proposal) {
            return human("model_requested", retry.generationFailure || "generation_requires_review");
          }
          payload = { version: 1, proposal: retry.proposal };
          guarded = guardAliceTurn(payload, memoryRuntime, 0);
          await auditAliceGuardEvents(turn.id, turn.unit, guarded.events, database);
          if (guarded.status === "ready") {
            const saved = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" },
              data: { messagesJson: guarded.payload } });
            if (!saved.count) return "skipped";
          }
        }
      }
      if (guarded.status === "handoff" && recoverBooking(guarded.reason)) {
        if (!await saveOperationalReply(messages[0])) return "skipped";
        guarded = guardAliceTurn(payload, memoryRuntime, responseIndex);
      } else if (guarded.status === "handoff" && await rewriteReply(guarded.reason)) {
        guarded = guardAliceTurn(payload, memoryRuntime, responseIndex);
        await auditAliceGuardEvents(turn.id, turn.unit, guarded.events, database);
      }
      if (guarded.status === "ready" && treatsPastAsToday(guarded.payload.proposal.resposta) && await rewriteReply("unproven_booking")) {
        guarded = guardAliceTurn(payload, memoryRuntime, responseIndex);
      }
      if (guarded.status === "handoff" && addressFallback) {
        if (!await saveOperationalReply(addressFallback)) return "skipped";
        guarded = guardAliceTurn(payload, memoryRuntime, responseIndex);
      }
      if (guarded.status === "handoff") return human("model_requested", guarded.reason);
      if (guarded.status === "skip") {
        if (bookingFollowup) return human("model_requested", "booking_followup_empty");
        if (turn.nextMessageIndex > 0 && turn.firstSentAt) {
          return await completeAccepted();
        }
        await finish("skipped", guarded.reason); return "skipped";
      }
      payload = guarded.payload;
      messages = payload.proposal.resposta;
    } else if (claimsUnprovenBooking()) {
      // Lotes legados podem ter sido gerados por uma versão anterior.
      if (recoverBooking("unproven_booking")) {
        if (!await saveOperationalReply(messages[0])) return "skipped";
      } else if (!await rewriteReply("unproven_booking") || claimsUnprovenBooking()) {
        if (!addressFallback) return human("model_requested", "unproven_booking");
        if (!await saveOperationalReply(addressFallback)) return "skipped";
      }
    }
    let message = messages[responseIndex];
    if (!message || messages.length > (memoryRuntime ? ALICE_MAX_MESSAGE_PARTS : 2) || message.length > 1_200) return human("model_requested", "invalid_message_sequence");
    if (bookingFollowup && messages.some(part => /\b\d{1,2}\/\d{1,2}\b/u.test(part) && /\b\d{1,2}(?:h|:\d{2})/iu.test(part))) {
      return human("model_requested", "booking_followup_new_offer");
    }
    const schedulingFailure = aliceAutonomySchedulingFailure(turn.nextMessageIndex === 0 ? messages : [message], now(), context.prompt, requestedDaySlots);
    if (schedulingFailure) {
      if (bookingFollowup) return human("model_requested", "booking_followup_invalid_content");
      const agendaContinuation = !turn.firstSentAt && !turn.appointmentId && turn.nextMessageIndex === 0
        ? sbcSchedulingContinuityReply(context, now(), schedulingState) : null;
      const continuation = addressFallback || agendaContinuation;
      // Fora da agenda, a explicação é refeita sem horários; a pergunta de agenda fica só como último recurso.
      const continueNow = !addressFallback && Boolean(agendaContinuation) && repliesAboutScheduling(context);
      await auditSchedulingFailure("initial", schedulingFailure, continueNow);
      const regenerateWithoutSlots = async () => {
        const retryBudgetMs = deadline - Date.now() - 20_000;
        if (retriedFearFormat || turn.nextMessageIndex > 0 || turn.firstSentAt || retryBudgetMs < 5_000) {
          return { stage: "retry_budget" } as const;
        }
        if (!await deps.validate(turn, token, "processing", database)) {
          await finish("skipped", "conversation_changed_before_schedule_retry");
          return "skipped";
        }
        // Osasco valida até o dia da semana pela grade local. A recuperação de SBC pede uma resposta sem horários.
        const retryContext = { ...context, schedulingRetry: true, bookingClaimRetry: retriedReply || Boolean(staleScheduling),
          prompt: context.prompt.UNIDADE === "Osasco" ? context.prompt : { ...context.prompt, HORARIOS_SBC: [] } };
        let retried: AutonomousGeneration;
        try {
          retried = await deps.generate(retryContext, undefined, AbortSignal.timeout(retryBudgetMs));
        } catch {
          return { stage: "retry_error" } as const;
        }
        const { messages: retryMessages, needsHuman: retryNeedsHuman, proposal: retryProposal,
          generationFailure: retryFailure, ...retryMetrics } = retried;
        await recordGenerationMetrics(retryMetrics);
        // Queda do provedor não é pedido de revisão: com a pergunta de agenda disponível, a cliente não fica sem resposta.
        if (continuation && retryFailure === "provider_unavailable") return { stage: "retry_error" } as const;
        const rejected = retryNeedsHuman || !retryMessages.length;
        if (rejected) {
          if (!recoverBooking(retryFailure)) {
            if (addressFallback) return { stage: "retry_invalid", reason: retryFailure } as const;
            return human("model_requested", retryFailure || "generation_requires_review");
          }
          await auditSchedulingFailure("retry_invalid", retryFailure || null, true);
        } else messages = retryMessages;
        if (memoryRuntime) {
          if (!rejected && retryProposal) payload = { version: 1, proposal: retryProposal };
          if (!payload || !rejected && !retryProposal) return human("model_requested", "structured_proposal_missing");
          const latestMemory = await getOrCreateMemory(memoryRuntime.scope, {}, database);
          memoryRuntime.guard.presentationAt = latestMemory.apresentacaoFeitaEm;
          memoryRuntime.guard.appointment = await currentAliceAppointment(memoryRuntime.scope, context.conversation.contact.phone, database);
          const guarded = guardAliceTurn(payload, memoryRuntime, turn.nextMessageIndex);
          await auditAliceGuardEvents(turn.id, turn.unit, guarded.events, database);
          if (guarded.status === "handoff") return human("model_requested", guarded.reason);
          if (guarded.status === "skip") {
            if (turn.nextMessageIndex > 0 && turn.firstSentAt) return await completeAccepted();
            await finish("skipped", guarded.reason);
            return "skipped";
          }
          payload = guarded.payload;
          messages = payload.proposal.resposta;
        }
        message = messages[responseIndex];
        if (!message || messages.length > (memoryRuntime ? ALICE_MAX_MESSAGE_PARTS : 2) || message.length > 1_200) return human("model_requested", "invalid_message_sequence");
        const finalContext = rejected ? context : retryContext;
        const retryIssue = aliceAutonomySchedulingFailure(turn.nextMessageIndex === 0 ? messages : [message], now(), finalContext.prompt);
        if (retryIssue) return { stage: "retry_invalid", reason: retryIssue } as const;
        context = finalContext;
        const savedRetry = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" },
          data: { messagesJson: payload || messages } });
        if (!savedRetry.count) return "skipped";
        return null;
      };
      const retryOutcome = continueNow ? null : await regenerateWithoutSlots();
      if (typeof retryOutcome === "string") return retryOutcome;
      if (retryOutcome && !continuation) return scheduleFailure(retryOutcome.stage, retryOutcome.reason);
      if (retryOutcome) await auditSchedulingFailure(retryOutcome.stage, retryOutcome.reason ?? null, true);
      if (continuation && (continueNow || retryOutcome)) {
        if (!await deps.validate(turn, token, "processing", database)) {
          await finish("skipped", "conversation_changed_before_schedule_continuity");
          return "skipped";
        }
        if (!await saveOperationalReply(continuation)) return "skipped";
        if (memoryRuntime && payload) {
          const guarded = guardAliceTurn(payload, memoryRuntime, 0);
          await auditAliceGuardEvents(turn.id, turn.unit, guarded.events, database);
          if (guarded.status === "handoff") return human("model_requested", guarded.reason);
          if (guarded.status !== "ready") { await finish("skipped", guarded.reason); return "skipped"; }
          payload = guarded.payload;
          messages = payload.proposal.resposta;
        }
        message = messages[0];
        if (!aliceAutonomySchedulingTextValid(messages, now(), context.prompt)) return scheduleFailure("retry_invalid", "continuity_invalid");
      }
    }
    // Última conferência, depois de qualquer redação: um "hoje" de outro dia nunca vira um "te esperamos".
    if (treatsPastAsToday(messages)) {
      await auditRejectedGeneration("past_visit_as_today");
      if (!addressFallback) return human("model_requested", "sbc_unanswered_requires_team");
      if (!await saveOperationalReply(addressFallback)) return "skipped";
      message = messages[0];
    }
    if (aliceMentionsOtherUnit(turn.unit, messages.slice(responseIndex))) return human("model_requested", "unit_mismatch");
    const sending = await database.aliceAutonomousTurn.updateMany({ where: { id: turn.id, claimToken: token, status: "processing" }, data: { status: "sending" } });
    if (!sending.count) return "skipped";
    const sent = await deps.send({
      dbInstance: context.conversation.instance, conversationId: turn.conversationId,
      contactPhone: context.conversation.contact.phone, lastKnownJid: context.conversation.lastKnownJid,
      message, respondedByName: ALICE_ATTENDANT_NAME, aliceAutonomous: true, requireProviderMessageId: true, providerTimeoutMs: 15_000,
      beforeSend: async () => {
        if (memoryRuntime && payload) {
          const latest = await getOrCreateMemory(memoryRuntime.scope, {}, database);
          const appointment = await currentAliceAppointment(memoryRuntime.scope, context.conversation.contact.phone, database);
          const final = guardAliceTurn(payload, { ...memoryRuntime, guard: { ...memoryRuntime.guard,
            presentationAt: latest.apresentacaoFeitaEm, appointment } }, responseIndex);
          if (latest.escalarHumano || final.status !== "ready" || final.payload.proposal.resposta[responseIndex] !== message) {
            throw new Error("alice_final_guard_changed");
          }
        }
        if (!await deps.validate(turn, token, "sending", database)
          || !aliceAutonomySchedulingTextValid(turn.nextMessageIndex === 0 ? messages : [message], now(), context.prompt, requestedDaySlots)) throw new AliceAutonomyStopped();
        if (Date.now() > deadline - 16_000) throw new AliceAutonomyStopped();
        externalSendStarted = true;
      },
    });
    if (clinicalReply) {
      if (memoryRuntime) await recordAliceSentMessage(memoryRuntime.scope, sent.messageRowId, database);
      return human("clinical_safety", "clinical_safety", sent);
    }

    const hasComplement = responseIndex + 1 < messages.length;
    if (memoryRuntime && payload) {
      await recordAliceSentMessage(memoryRuntime.scope, sent.messageRowId, database);
      if (commercialReply && commercialReply === context.approvedHealthReply?.body) {
        await applyCurrentAliceMemory(memoryRuntime.scope, turn.sourceMessageId, { saudeObservacoes: context.approvedHealthReply.healthNote }, database);
      }
      if (!hasComplement && payload.persistMemory !== false) await applyCurrentAliceMemory(memoryRuntime.scope, turn.sourceMessageId, payload.proposal.memoria, database);
    }
    const continuation = hasComplement
      ? bookingFollowup ? { ...bookingFollowup, ...(payload ? { payload } : { messages }) } : payload || messages
      : null;
    const progress = await recordSentProgress(sent, context.conversation.status, continuation);
    // Nunca repetir uma mensagem aceita se a gravação auxiliar da retomada falhar.
    if (trackReturn && progress !== "skipped" && (trial || !hasComplement)) {
      const topic = hasComplement ? null : returnTopic(message, context.catalogHistory ?? context.messages);
      await recordSbcReturn(database, { conversationId: turn.conversationId, instanceId: turn.instanceId,
        sourceId: turn.sourceMessageId, outboundId: sent.messageRowId, sentAt: sent.sentAt, topic, trial })
        .catch(() => console.error("[Alice SBC] Falha ao registrar acompanhamento comercial"));
    }
    // A oferta passa a viver em uma linha própria: os turnos seguintes leem os
    // horários daqui em vez de reextraí-los do texto já enviado. É dado derivado
    // e fica fora da transação: a mensagem já saiu, e perder o registro apenas
    // devolve o turno seguinte ao comportamento antigo.
    if (progress !== "skipped" && localSchedule) {
      const offeredSlots = aliceAutonomyOfferedSlots([message], now(), context.prompt, requestedDaySlots);
      const recordScheduling = offeredSlots.length
        ? recordAliceSchedulingOffer({ conversationId: turn.conversationId, instanceId: turn.instanceId,
          messageId: sent.messageRowId, slots: offeredSlots, now: now() }, database)
        : isSbcSchedulingPromptBody(message) || asksOnlyMissingBookingChoice(message)
          ? recordAliceSchedulingPrompt({ conversationId: turn.conversationId, instanceId: turn.instanceId,
            messageId: sent.messageRowId, slots: availableSlots ?? buildSbcEvaluationOptions(now(), 8), now: now(),
            completesChoice: asksOnlyMissingBookingChoice(message) }, database)
          : Promise.resolve();
      await recordScheduling.catch((error) => console.error("[AliceAutonomy] Estado de agenda não pôde ser registrado:", error));
    }
    return progress;
  } catch (error) {
    if (!externalSendStarted && error instanceof Error) {
      if (error.message === "alice_history_source_changed") {
        await finish("skipped", "context_changed");
        return "skipped";
      }
      if (error instanceof AliceContextError || error.message === "alice_history_budget_exceeded") {
        return human("model_requested", error instanceof AliceContextError ? error.code : "history_budget_exceeded");
      }
    }
    if (catalogActive && !externalSendStarted && !(error instanceof AliceAutonomyStopped)) {
      return human("model_requested", "catalog_photos_unavailable");
    }
    if (clinicalReply && !externalSendStarted && !(error instanceof AliceAutonomyStopped)) return human("clinical_safety");

    if (bookingFollowup && !(error instanceof AliceAutonomyStopped) && !externalSendStarted) {
      return human("model_requested", "booking_followup_requires_review");
    }
    if (error instanceof AliceAutonomyStopped || !externalSendStarted) {
      const status = error instanceof AliceAutonomyStopped ? "skipped" : "failed";
      if (await finish(status, status === "skipped" ? "conversation_changed_before_send" : "worker_failed_before_send")) {
        if (status === "failed") await notifyAliceAutonomousHandoff(turn, "model_requested", deps.handoff);
      }
      return status;
    }
    if (await finish("uncertain", "provider_send_uncertain_no_retry")) await notifyAliceAutonomousHandoff(turn, "model_requested", deps.handoff);
    return "uncertain";
  }
}

export async function runAliceAutonomousBatch(req: NextRequest, overrides: Partial<AliceAutonomyDependencies> = {}) {
  const deps = { ...defaults, ...overrides };
  const config = await deps.loadConfig(deps.database);
  if (!config.enabled && !(aliceMayAttend(LEADS_OSASCO_INSTANCE_ID, deps.now())
    && (await deps.loadConfig(deps.database, LEADS_OSASCO_INSTANCE_ID)).enabled)) return { enabled: false, processed: 0, outcomes: [] as string[] };
  const runtime = deps.runtimeStatus();
  if (!runtime.ready) return { enabled: true, processed: 0, outcomes: [], blockers: runtime.blockers };
  const recovered = await recoverAliceAutonomousTurns(deps.database, deps.now());
  const outcomes: string[] = [];
  // Um modelo por invocação limita CPU, concorrência externa e ocupação do pool.
  if (config.enabled) await resumeDueSbcReply(deps.database, deps.now());
  const claim = await claimAliceAutonomousTurn(deps.database);
  if (claim) outcomes.push(await processAliceAutonomousTurn(claim, req, deps));
  const continuation = claim && outcomes[0] === "queued" ? await deps.database.aliceAutonomousTurn.findFirst({
    where: { id: claim.turn.id, status: "queued", nextMessageIndex: { gt: 0 } }, select: { id: true, availableAt: true },
  }) : null;
  return { enabled: true, processed: outcomes.length, outcomes, recovered, continuation };
}
