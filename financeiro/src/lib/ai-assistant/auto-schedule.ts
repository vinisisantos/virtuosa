import { aliceMayAttend, autonomousUnit, OSASCO_WEEKEND_CONFIG_KEY } from "@/lib/ai-assistant/autonomy/unit-window";
import { osascoEvaluationSlots, OSASCO_EVALUATION_MINUTES } from "@/lib/ai-assistant/autonomy/osasco-agenda";
import { after, NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireUnitGuard } from "@/lib/unit-guard";
import { phoneLookupKey } from "@/lib/phone";
import { normalizeAppointmentClientName } from "@/lib/appointment-client-name";
import { shouldUpdateContactName } from "@/lib/whatsapp/contact-name";
import { getEvaluationAssigneeUsers, pipelineEvaluationMarker, upsertPipelineEvaluationAppointment } from "@/lib/evaluation-scheduling";
import { canAccessPipelineDeal, resolvePipelineOwnerScope } from "@/lib/pipeline-owner-scope";
import { getPipelineProcedureSelections } from "@/lib/pipeline/procedure-audit";
import { formatProcedureNames } from "@/lib/pipeline/procedure-names";
import { evaluationProcedureDraft } from "@/lib/evaluation-procedure-draft";
import { campaignFromPrefilledMetaLeadMessage } from "@/lib/campaign-track-mapping";
import { aliceCampaignOpening } from "@/lib/pink-friday-sbc";
import { isDiscardPipelineStage, pipelineStageKeyFromName } from "@/lib/pipeline/stages";
import { pausesCommercialCallbacks } from "@/lib/pipeline/commercial-status";
import { recordPipelineScheduledStageEvent } from "@/lib/pipeline/scheduled-stage-events";
import { sendEvaluationScheduleConfirmation } from "@/lib/whatsapp/evaluation-schedule-confirmation";
import { dispatchEvaluationGroupNotice } from "@/lib/whatsapp/evaluation-group-notice";
import { nameGivenForEvaluation, recentSelfReportedEvaluationName } from "#lib/ai-assistant/evaluation-name-reply";
import { SBC_PROCEDURE_QUESTION, EVALUATION_PROCEDURE_CLARIFICATION, EVALUATION_PROCEDURE_CONFIRMATION, affirmedOptionsQuestion,
  canConfirmProcedureAnswer, describesEvaluationGoal, procedureAnswerName, sbcBookingChoiceQuestion, selectSbcSchedulingExchange } from "@/lib/ai-assistant/sbc-scheduling-exchange";
import { procedureNamedInMessage } from "@/lib/ai-assistant/quoted-message";
import { acceptedCampaignMessage } from "@/lib/ai-assistant/accepted-campaign";
import type { SchedulingState } from "@/lib/ai-assistant/scheduling-state";
import { clearAliceSchedulingState } from "@/lib/ai-assistant/scheduling-state-repository";
import { validateAliceBookingClaim, type AliceBookingClaim } from "@/lib/ai-assistant/autonomy/booking-authorization";
import { ALICE_AUTONOMY_CONFIG_KEY, ALICE_AUTONOMY_LEASE_MS, parseAliceAutonomyConfig } from "@/lib/ai-assistant/autonomy/policy";
import { AI_ASSISTANT_CONFIG_KEY, parseAiAssistantConfig } from "@/lib/ai-assistant/policy";
import { projectAliceAudioHistory } from "@/lib/alice/audio/history";

type RecentMessage = { id: string; body: string; status: string; fromMe: boolean; timestamp: Date; createdAt: Date;
  type?: string; respondedByName?: string | null; respondedBy?: string | null; messageId?: string; quotedMessageId?: string | null };
export type AliceAutoScheduleResult =
  | { status: "not_applicable" }
  | { status: "choice_required"; reason: string; choiceQuestion?: string }
  | { status: "review"; reason: string; missingClientName?: true; procedureQuestion?: string }
  | { status: "booked"; confirmation: "submitted" | "uncertain"; startTime: string;
    pendingQuestions?: string[]; confirmationMessage?: { messageId: string; messageRowId: string; sentAt: Date } };

const review = (reason: string): AliceAutoScheduleResult => ({ status: "review", reason });
const choiceRequired = (reason: string, choiceQuestion?: string): AliceAutoScheduleResult =>
  ({ status: "choice_required", reason, ...(choiceQuestion && { choiceQuestion }) });
const bookingLeaseChanged = new Error("alice_booking_lease_changed_before_confirmation");

function explicitCampaignOpening(text: string, campaign: string) {
  const opening = text.match(/^(?:(?:ola|oi) )?(?:eu )?vim pel[oa]s? (.+?)(?: (?:posso ter mais informacoes sobre isso|gostaria de saber mais sobre isso))?$/u);
  // O valor na abertura não muda o procedimento; não retirar sufixos de variantes como "Lipo Laser 2".
  return opening?.[1].replace(/ (?:r \d+(?: \d+)*|\d+ \d{2})$/u, "") === campaign;
}

// Uma abertura antiga só comprova continuidade quando as falas seguintes da cliente
// seguem a negociação da avaliação. Qualquer assunto desconhecido exige confirmação.
const schedulingReference = /\b(?:semana|segunda|terca|quarta|quinta|sexta|sabado|manha|tarde|noite|horarios?|agendar|avaliacao|\d{1,4}(?:h\d{0,2})?)\b/u;

function continuesEvaluation(text: string) {
  if (/^(?:oi|ola|bom dia|boa tarde|boa noite|oi bom dia|obrigad[oa]|sim|ok|tudo bem|eu ja fiz uma vez)$/u.test(text)) return true;
  return schedulingReference.test(text)
    && text.split(" ").every(word => /^(?:\d{1,4}(?:h\d{0,2})?|[aeo]s?|de|do|da|das|dos|dia|na|no|em|pela|parte|feira|semana|durante|entre|antes|depois|ate|que|vem|proxima|segunda|terca|quarta|quinta|sexta|sabado|manha|tarde|noite|horas?|horarios?|pode|ser|preferia|prefiro|para|pra|mim|quero|posso|consigo|agendar|avaliacao)$/u.test(word));
}

function procedureFromConfirmedCampaign(campaignName: string | null, messages: RecentMessage[], offerId: string,
  allowConfirmedReentry: boolean, unit: string) {
  const candidate = evaluationProcedureDraft({ campaignName });
  const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const campaign = normalize(candidate);
  const index = messages.findIndex((message) => message.id === offerId);
  if (index < 0) return null;
  const incoming = messages.slice(Math.max(0, index - 25), index).filter((message) => !message.fromMe).reverse();
  for (const message of incoming) {
    const text = normalize(message.body);
    if (/\b(?:nao quero|nao tenho interesse|desisti|em vez de|ao inves de|mudei de ideia|trocar (?:o|de) procedimento)\b/u.test(text)) return null;
    const origin = campaignFromPrefilledMetaLeadMessage(message.body, unit);
    const opening = allowConfirmedReentry && (!message.type || message.type === "text") ? aliceCampaignOpening(message.body, unit) : null;
    if (opening || origin || /^(?:(?:ola|oi) )?(?:eu )?vim pel[oa]s? /u.test(text)) {
      const sameEpisode = messages[index].timestamp.getTime() - message.timestamp.getTime() < 24 * 60 * 60_000;
      if (!sameEpisode) {
        const later = messages.slice(messages.indexOf(message) + 1, index);
        const continuedBooking = later.some(part => !part.fromMe && schedulingReference.test(normalize(part.body)));
        if (!allowConfirmedReentry || !origin || normalize(origin.campaignName) !== campaign || !continuedBooking) return null;
        const consistent = later.every(part => {
          if (part.quotedMessageId || (part.type && part.type !== "text")) return false;
          if (!part.fromMe) return continuesEvaluation(normalize(part.body));
          return !part.respondedBy && /^Alice(?: \(automação\))?$/iu.test(part.respondedByName || "")
            && !/\b(?:outro procedimento|outra campanha|em vez de|mudar de procedimento)\b/u.test(normalize(part.body));
        });
        if (!consistent) return null;
      }
      const reentryProcedure = opening && evaluationProcedureDraft({ campaignName: opening.name });
      if (reentryProcedure) return { procedure: reentryProcedure, source: message };
      return campaign.length >= 4 && (origin ? normalize(origin.campaignName) === campaign
        : explicitCampaignOpening(text, campaign))
        ? { procedure: candidate, source: message } : null;
    }
    if (campaign.length >= 4 && message === incoming[0] && (` ${text} `).includes(` ${campaign} `)) return { procedure: candidate, source: message };
  }
  const accepted = allowConfirmedReentry ? acceptedCampaignMessage(messages, index, candidate) : null;
  return accepted ? { procedure: candidate, source: accepted } : null;
}

export function looksLikeSchedulingExchange(messages: RecentMessage[], options: {
  allowHumanOffer?: boolean; allowDirectRequest?: boolean; allowNameReply?: boolean;
  allowNameLocationQuestion?: boolean; availableSlots?: readonly string[]; state?: SchedulingState | null;
} = {}, now = new Date()) {
  return selectSbcSchedulingExchange(messages, now, options) !== null;
}

export async function tryAliceAutoSchedule(params: {
  req: NextRequest;
  unit: string;
  conversationId: string;
  instanceId: string;
  instanceUnit: string | null;
  contactUnit: string | null;
  contactName?: string | null;
  phone: string | null;
  targetMessageId: string | null;
  messages: RecentMessage[];
  safetyHold: boolean;
  availableSlots?: string[];
  autonomyClaim?: AliceBookingClaim;
  /** Escolha acumulada da negociação; só o modo autônomo a mantém. */
  schedulingState?: SchedulingState | null;
}): Promise<AliceAutoScheduleResult> {
  const unit = params.unit;
  const osasco = unit === "Osasco" && params.instanceUnit === unit && Boolean(params.autonomyClaim)
    && autonomousUnit(params.instanceId) === unit && aliceMayAttend(params.instanceId, new Date());
  const sbc = unit === "SBC" && (params.instanceUnit === "SBC" || (params.instanceUnit === "Todas" && params.contactUnit === "SBC"));
  if (params.safetyHold || (!sbc && !osasco)) return { status: "not_applicable" };
  const activationKey = osasco ? OSASCO_WEEKEND_CONFIG_KEY : "alice_auto_schedule_sbc_v1";
  const autonomyKey = osasco ? OSASCO_WEEKEND_CONFIG_KEY : ALICE_AUTONOMY_CONFIG_KEY;
  // Pedido direto da cliente só vale no modo autônomo; nas sugestões a equipe decide.
  const exchangeOptions = { allowNameReply: Boolean(params.autonomyClaim), ...(osasco && { availableSlots: params.availableSlots }),
    allowHumanOffer: !params.autonomyClaim, allowDirectRequest: Boolean(params.autonomyClaim), allowNameLocationQuestion: sbc,
    state: params.autonomyClaim ? params.schedulingState ?? null : null };
  const exchange = selectSbcSchedulingExchange(params.messages, new Date(), exchangeOptions);
  if (!exchange || (params.targetMessageId && params.targetMessageId !== exchange.reply.id)) return { status: "not_applicable" };
  const { offer, reply, replies, slot } = exchange;
  const activation = await prisma.appSetting.findUnique({ where: { key: activationKey }, select: { value: true } });
  let activatedAt: Date;
  try {
    const config = JSON.parse(activation?.value || "{}");
    activatedAt = new Date(config.activatedAt);
    if (config.enabled !== true || !Number.isFinite(activatedAt.getTime())
      || [offer, ...replies].some((message) => message.timestamp <= activatedAt || message.createdAt <= activatedAt)) return { status: "not_applicable" };
  } catch { return { status: "not_applicable" }; }
  if (!slot) {
    return choiceRequired("Peça à cliente que escolha um horário exato antes de agendar.",
      affirmedOptionsQuestion(exchangeOptions.state, replies.map(message => message.body), new Date(), exchangeOptions.availableSlots)
        || sbcBookingChoiceQuestion(exchangeOptions.state));
  }
  if (osasco && !params.availableSlots?.includes(slot)) return { status: "not_applicable" };
  const autonomy = params.autonomyClaim;
  if (autonomy && (autonomy.sourceMessageId !== reply.id || !await validateAliceBookingClaim({
    claim: autonomy, conversationId: params.conversationId, instanceId: params.instanceId,
  }))) return review("A Alice não tem mais autorização para agendar nesta conversa.");
  const guard = autonomy ? null : requireUnitGuard(params.req, { requestedUnit: "SBC" });
  if (guard instanceof NextResponse) return review("Não foi possível verificar a permissão para agendar.");
  try { guard?.enforceUnit("SBC"); } catch { return review("Sem permissão para agendar nesta unidade."); }
  const phoneKey = phoneLookupKey(params.phone);
  if (!phoneKey || !/^\d{10,11}$/.test(phoneKey)) return review("Não foi possível identificar o telefone da cliente.");

  const clients = await prisma.client.findMany({
    where: { unit, isActive: true, phone: { contains: phoneKey.slice(-8) } },
    select: { id: true, name: true, phone: true, campaignName: true }, take: 12,
  });
  const matches = clients.filter((client) => phoneLookupKey(client.phone) === phoneKey);
  if (matches.length !== 1) return review("Não foi possível identificar um único cadastro da cliente.");
  const client = matches[0];
  const savedName = normalizeAppointmentClientName(client.name);
  const savedContactName = sbc && autonomy ? normalizeAppointmentClientName(params.contactName) : null;
  const registeredName = savedName || savedContactName;
  function nameFromHistory(messages: RecentMessage[]) {
    if (!autonomy || registeredName) return null;
    const now = new Date();
    return nameGivenForEvaluation(messages, now, { allowLocationQuestion: sbc }) || (sbc ? recentSelfReportedEvaluationName(messages, now) : null);
  }
  const suppliedName = nameFromHistory(params.messages);
  const clientName = registeredName || suppliedName;
  if (registeredName && exchange.nameAnswer && registeredName.localeCompare(exchange.nameAnswer, "pt-BR", { sensitivity: "base" }) !== 0) {
    return review("O nome informado diverge do cadastro da avaliação.");
  }
  if (!clientName) return { status: "review", reason: "Informe o nome da cliente antes de agendar.", missingClientName: true };

  const [deals, assignees, scope] = await Promise.all([
    prisma.salesPipeline.findMany({ where: { unit, clientId: client.id, closedAt: null, lostReason: null }, take: 3 }),
    getEvaluationAssigneeUsers(unit),
    guard ? resolvePipelineOwnerScope(params.req, guard) : null,
  ]);
  // A lease autoriza somente o cadastro da unidade da conversa exata; não concede
  // acesso HTTP a funis de outro dono ou unidade.
  if (deals.length !== 1 || (!autonomy && (!scope || !(await canAccessPipelineDeal(deals[0], scope))))) return review("Não foi possível identificar uma única oportunidade acessível no funil.");
  const deal = deals[0];
  const verifyNoShow = sbc && autonomy && deal.stage === "agendado";
  if ((deal.stage === "agendado" && !verifyNoShow) || deal.stage === "fechado" || isDiscardPipelineStage(deal.stage)) return review("A oportunidade já está agendada ou encerrada. Confira o funil antes de prosseguir.");
  if (pausesCommercialCallbacks(deal.commercialStatus)) return review("O atendimento está pausado no funil.");
  const defaultOwner = osasco ? await prisma.whatsAppInstance.findUnique({
    where: { id: params.instanceId }, select: { defaultAssigneeId: true },
  }) : null;
  const localAssignees = assignees.filter(user => user.unit === unit);
  const gabrielas = assignees.filter((user) => {
    const name = user.name.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    return /\bgabriela\b/u.test(name) && /\banselmo\b/u.test(name);
  });
  const assignee = osasco
    ? localAssignees.find(user => user.id === deal.assignedTo) || localAssignees.find(user => user.id === defaultOwner?.defaultAssigneeId)
    : gabrielas.length === 1 ? gabrielas[0] : null;
  if (!assignee) return review("Não foi possível identificar a responsável ativa pela avaliação nesta unidade.");
  const procedureNames = (await getPipelineProcedureSelections(prisma, [deal.id])).get(deal.id) || [];
  let answeredProcedure: string | null = null;
  if (exchange.procedureAnswer !== null) {
    // Só registrar o nome de um procedimento reconhecido, nunca uma resposta livre ou negativa.
    const answer = procedureAnswerName(exchange.procedureAnswer);
    const known = [evaluationProcedureDraft({ campaignName: client.campaignName }), ...procedureNames].filter(Boolean);
    answeredProcedure = known.find(name => name.localeCompare(answer, "pt-BR", { sensitivity: "base" }) === 0) || null;
    if (!answeredProcedure && exchange.procedureReference) {
      answeredProcedure = procedureNamedInMessage(exchange.procedureReference, known);
    }
    if (!answeredProcedure && !exchange.procedureReference && answer.length > 1 && answer.length <= 80) {
      const service = await prisma.serviceCatalog.findFirst({ where: { active: true, unit: { in: [unit, "Todas"] },
        name: { equals: answer, mode: "insensitive" } }, select: { name: true } });
      if (service?.name.localeCompare(answer, "pt-BR", { sensitivity: "base" }) === 0) answeredProcedure = service.name;
    }
    if (!answeredProcedure) {
      if (autonomy && exchange.continuationMessages.at(-1)?.body === SBC_PROCEDURE_QUESTION) {
        if (describesEvaluationGoal(exchange.procedureAnswer)) return { status: "review",
          reason: "Objetivo informado sem procedimento identificado.", procedureQuestion: EVALUATION_PROCEDURE_CLARIFICATION };
        if (canConfirmProcedureAnswer(exchange.procedureAnswer)) return { status: "review",
          reason: "Resposta sem procedimento reconhecido no catálogo.", procedureQuestion: EVALUATION_PROCEDURE_CONFIRMATION };
      }
      return review("Confira a resposta sobre o procedimento e o horário já escolhido.");
    }
  }
  const campaignProcedure = procedureNames.length || answeredProcedure ? null
    : procedureFromConfirmedCampaign(client.campaignName, params.messages, offer.id, Boolean(autonomy), unit);
  const procedure = answeredProcedure || formatProcedureNames(procedureNames) || campaignProcedure?.procedure;
  const askProcedure = { status: "review" as const, reason: "Informe o procedimento de interesse antes de agendar.", procedureQuestion: SBC_PROCEDURE_QUESTION };
  if (!procedure && !verifyNoShow) return askProcedure;
  const stages = { select: { id: true, name: true }, orderBy: { position: "asc" as const } };
  const stageSelection = { id: true, stages };
  // A instalação usa o Funil de Vendas de Barueri como funil compartilhado.
  // Somente a oportunidade da unidade verificada acima pode passar por essa exceção.
  const shared = { unit: "Barueri", name: "Funil de Vendas" };
  let pipeline;
  if (deal.pipelineId) {
    pipeline = await prisma.pipeline.findUnique({
      where: { id: deal.pipelineId, ...(autonomy ? { OR: [{ unit }, shared] } : { unit }) },
      select: stageSelection,
    });
  } else if (autonomy && !deal.stageId) {
    let candidates = await prisma.pipeline.findMany({ where: { unit }, select: stageSelection, take: 2 });
    if (!candidates.length) candidates = await prisma.pipeline.findMany({ where: shared, select: stageSelection, take: 2 });
    if (candidates.length === 1) pipeline = candidates[0];
  }
  const scheduledStages = pipeline?.stages.filter(item => pipelineStageKeyFromName(item.name) === "agendado");
  const stage = scheduledStages?.length === 1 ? scheduledStages[0] : null;
  if (!pipeline || !stage) return review("Não foi encontrada a etapa Agendado no funil da cliente.");

  const booked = await prisma.$transaction(async (tx) => {
    if (autonomy) {
      const settings = await tx.$queryRaw<{ key: string; value: string }[]>`
        SELECT "key", "value" FROM "AppSetting" WHERE "key" IN (${autonomyKey},${AI_ASSISTANT_CONFIG_KEY}) ORDER BY "key" FOR SHARE`;
      if (autonomousUnit(params.instanceId) !== unit || !aliceMayAttend(params.instanceId, new Date(), reply.timestamp)
        || !parseAliceAutonomyConfig(settings.find((item) => item.key === autonomyKey)?.value, params.instanceId).enabled
        || !parseAiAssistantConfig(settings.find((item) => item.key === AI_ASSISTANT_CONFIG_KEY)?.value).enabled) return null;
    }
    const lockedConversations = await tx.$queryRaw<{ instanceId: string; contactId: string; aiMode: string; blockedAt: Date | null; archivedAt: Date | null; status: string }[]>`
      SELECT "instanceId", "contactId", "aiMode", "blockedAt", "archivedAt", "status"
      FROM "WhatsAppConversation" WHERE "id" = ${params.conversationId} FOR UPDATE`;
    const locked = lockedConversations[0];
    if (!locked || locked.instanceId !== params.instanceId || locked.aiMode !== (autonomy ? "agent" : "suggestions")
      || locked.blockedAt || locked.archivedAt || ["closed", "resolved", "lost"].includes(locked.status)) return null;
    if (autonomy) {
      const lease = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "AliceAutonomousTurn" WHERE "id"=${autonomy.turnId}
          AND "conversationId"=${params.conversationId} AND "instanceId"=${params.instanceId}
          AND "sourceMessageId"=${reply.id} AND "claimToken"=${autonomy.claimToken}
          AND "status"='processing' AND "claimedAt">=NOW()-(${ALICE_AUTONOMY_LEASE_MS} * interval '1 millisecond') FOR UPDATE`;
      if (!lease.length) return null;
    }
    const instances = await tx.$queryRaw<{ unit: string }[]>`SELECT "unit" FROM "WhatsAppInstance" WHERE "id" = ${locked.instanceId} FOR SHARE`;
    const instance = instances[0];
    if (!instance || instance.unit !== params.instanceUnit) return null;
    const contacts = await tx.$queryRaw<{ phone: string; unit: string | null; name: string | null }[]>`SELECT "phone", "unit", "name" FROM "WhatsAppContact" WHERE "id" = ${locked.contactId} FOR SHARE`;
    if (!contacts[0] || phoneLookupKey(contacts[0].phone) !== phoneKey || (instance.unit === "Todas" && contacts[0].unit !== "SBC")) return null;
    const settings = await tx.$queryRaw<{ value: string }[]>`
      SELECT "value" FROM "AppSetting" WHERE "key" = ${activationKey} FOR SHARE`;
    if (!activation || settings[0]?.value !== activation.value) return null;
    const latestAny = await tx.whatsAppMessage.findFirst({
      where: { conversationId: params.conversationId, status: { not: "deleted" } },
      select: { id: true }, orderBy: [{ timestamp: "desc" }, { id: "desc" }],
    });
    if (latestAny?.id !== reply.id) return null;
    const messages = await tx.whatsAppMessage.findMany({
      where: { conversationId: params.conversationId, status: { not: "deleted" } },
      select: { id: true, body: true, type: true, status: true, fromMe: true, timestamp: true, createdAt: true,
        respondedByName: true, respondedBy: true, messageId: true, quotedMessageId: true },
      orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30,
    });
    const currentMessages = autonomy ? await projectAliceAudioHistory(messages.reverse(), params.conversationId, params.instanceId, tx) : messages.reverse();
    const currentExchange = selectSbcSchedulingExchange(currentMessages, new Date(), exchangeOptions);
    if (!currentExchange || currentExchange.reply.id !== reply.id || currentExchange.offer.id !== offer.id
      || currentExchange.slot !== slot || currentExchange.procedureReference !== exchange.procedureReference
      || currentExchange.asksEvaluationCost !== exchange.asksEvaluationCost
      || JSON.stringify(currentExchange.pendingQuestions) !== JSON.stringify(exchange.pendingQuestions)
      || currentExchange.continuationMessages.length !== exchange.continuationMessages.length
      || currentExchange.continuationMessages.some((message, index) => {
        const original = exchange.continuationMessages[index];
        return message.id !== original.id || message.body !== original.body
          || message.respondedByName !== original.respondedByName || message.respondedBy !== original.respondedBy
          || message.timestamp.getTime() !== original.timestamp.getTime() || message.createdAt.getTime() !== original.createdAt.getTime();
      })
      || currentExchange.replies.length !== replies.length
      || [currentExchange.offer, ...currentExchange.replies].some((message, index) => {
        const original = [offer, ...replies][index];
        return message.id !== original.id || message.body !== original.body
          || (message.quotedMessageId || null) !== (original.quotedMessageId || null)
          || message.respondedByName !== original.respondedByName || message.respondedBy !== original.respondedBy
          || message.timestamp <= activatedAt || message.createdAt <= activatedAt;
      })) return null;
    const previous = await tx.aliceAutoSchedule.findUnique({ where: { conversationId_replyMessageId: { conversationId: params.conversationId, replyMessageId: reply.id } } });
    if (previous) return null;
    const currentClients = await tx.$queryRaw<{ name: string; phone: string | null; unit: string; isActive: boolean; campaignName: string | null }[]>`
      SELECT "name", "phone", "unit", "isActive", "campaignName" FROM "Client" WHERE "id" = ${client.id} FOR UPDATE`;
    const currentClient = currentClients[0];
    if (!currentClient?.isActive || currentClient.unit !== unit || phoneLookupKey(currentClient.phone) !== phoneKey
      || normalizeAppointmentClientName(currentClient.name) !== savedName
      || (sbc && autonomy && !savedName && normalizeAppointmentClientName(contacts[0].name) !== savedContactName)
      || (suppliedName && nameFromHistory(currentMessages) !== suppliedName)
      || (!procedureNames.length && currentClient.campaignName !== client.campaignName)) return null;
    if (campaignProcedure) {
      const verified = procedureFromConfirmedCampaign(currentClient.campaignName, currentMessages, currentExchange.offer.id, Boolean(autonomy), unit);
      if (verified?.source.id !== campaignProcedure.source.id || verified.procedure !== campaignProcedure.procedure) return null;
      const source = await tx.whatsAppMessage.findFirst({
        where: { id: campaignProcedure.source.id, conversationId: params.conversationId, fromMe: false, type: "text", status: { not: "deleted" }, body: campaignProcedure.source.body },
        select: { id: true },
      });
      if (!source) return null;
    }
    const marker = pipelineEvaluationMarker(deal.id);
    let previousNoShowId: string | undefined;
    let evaluationProcedure = procedure;
    if (verifyNoShow) {
      // O funil pode continuar em Agendado depois de uma falta. Só a mesma
      // conversa pode originar uma nova visita, sem editar a que já ocorreu.
      const missed = await tx.$queryRaw<{ id: string; evaluationProcedure: string | null; updatedAt: Date }[]>`
        SELECT a.id, a."evaluationProcedure", a."updatedAt" FROM "Agendamento" a
        JOIN "AliceAutoSchedule" l ON l."appointmentId" = a.id AND l."conversationId" = ${params.conversationId}
        WHERE a.unit = 'SBC' AND a.procedimento ILIKE '%avalia%' AND strpos(a.notes, ${marker}) > 0
          AND a.status = 'nao_compareceu' AND a."endTime" < ${offer.timestamp} AND a."updatedAt" <= ${offer.timestamp}
          AND regexp_replace(a."clientPhone", '[^0-9]', '', 'g') IN (${phoneKey}, ${'55' + phoneKey})
          AND NOT EXISTS (
            SELECT 1 FROM "Agendamento" b
            WHERE b.unit = a.unit AND b.id <> a.id AND b.procedimento ILIKE '%avalia%'
              AND (strpos(b.notes, ${marker}) > 0
                OR (b.status IN ('pendente', 'nao_confirmou', 'confirmado') AND b."endTime" > ${new Date()}
                  AND regexp_replace(b."clientPhone", '[^0-9]', '', 'g') IN (${phoneKey}, ${'55' + phoneKey})))
          )
        LIMIT 2 FOR UPDATE OF a`;
      if (missed.length !== 1) return null;
      previousNoShowId = missed[0].id;
      if (!evaluationProcedure) {
        const invitation = currentMessages.findLast(m => m.fromMe && m.respondedByName === "Automação de agenda"
          && ["sent", "delivered", "read", "played"].includes(m.status)
          && m.timestamp >= missed[0].updatedAt && m.timestamp < offer.timestamp
          && +offer.timestamp - +m.timestamp < 86_400_000
          && /não conseguiu comparecer/iu.test(m.body) && /reagendar/iu.test(m.body));
        const original = missed[0].evaluationProcedure?.trim();
        const campaign = evaluationProcedureDraft({ campaignName: currentClient.campaignName });
        if (!invitation || !original || original !== campaign || currentMessages.some(m => !m.fromMe
          && m.timestamp > invitation.timestamp && /(?:outr[oa] (?:procedimento|tratamento|avaliação)|mudei de ideia|em vez de|não quero|trocar de)/iu.test(m.body))) {
          return { askProcedure: true as const };
        }
        evaluationProcedure = original;
      }
    } else {
      const existing = await tx.agendamento.findFirst({
        where: { unit, procedimento: { contains: "avalia", mode: "insensitive" }, notes: { contains: marker } },
        select: { id: true },
      });
      if (existing) return null;
    }
    if (osasco) {
      const day = slot.slice(0, 10);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"alice-evaluation:Osasco:" + day}))`;
      if (!(await osascoEvaluationSlots(tx, new Date(), day)).includes(slot) || !aliceMayAttend(params.instanceId, new Date())) return null;
    }
    const changed = await tx.salesPipeline.updateMany({
      where: { id: deal.id, clientId: client.id, unit, pipelineId: deal.pipelineId, stageId: deal.stageId, updatedAt: deal.updatedAt, closedAt: null, lostReason: null },
      data: { stage: "agendado", stageId: stage.id, clientName, ...(deal.pipelineId ? {} : { pipelineId: pipeline.id }) },
    });
    if (!changed.count) return null;
    const appointment = await upsertPipelineEvaluationAppointment({
      deal: { id: deal.id, clientName, unit, notes: deal.notes },
      clientPhone: params.phone, startTime: new Date(`${slot}:00-03:00`),
      assigneeUserId: assignee.id, ...(osasco ? { durationMinutes: OSASCO_EVALUATION_MINUTES } : {}), evaluationProcedure, sourceInstanceId: params.instanceId,
      rejectExistingAppointment: true, previousNoShowId,
    }, tx);
    if (!verifyNoShow) await recordPipelineScheduledStageEvent(tx, { dealId: deal.id, clientName, unit, userName: guard?.userName || "Alice" });
    await tx.client.updateMany({ where: { id: client.id, unit }, data: { stage: "em_andamento", ...(!savedName && { name: clientName }) } });
    const contactNameToSave = suppliedName || (sbc && autonomy
      && shouldUpdateContactName(contacts[0].name, savedName, contacts[0].phone) ? savedName : null);
    if (contactNameToSave && !normalizeAppointmentClientName(contacts[0].name)) {
      await tx.whatsAppContact.updateMany({ where: { id: locked.contactId, name: contacts[0].name }, data: { name: contactNameToSave } });
    }
    await tx.aliceAutoSchedule.create({ data: {
      conversationId: params.conversationId, offerMessageId: offer.id, replyMessageId: reply.id,
      appointmentId: appointment.id, state: "sending",
    } });
    if (autonomy) {
      // O vínculo e a pendência precisam sobreviver se a equipe assumir ou o worker cair antes da confirmação.
      const linked = await tx.aliceAutonomousTurn.updateMany({ where: { id: autonomy.turnId, claimToken: autonomy.claimToken,
        status: "processing", conversationId: params.conversationId, sourceMessageId: reply.id }, data: {
        appointmentId: appointment.id, ...(exchange.pendingQuestions.length ? { messagesJson: { kind: "booking_followup", version: 1,
          questions: exchange.pendingQuestions, startTime: appointment.startTime.toISOString() } } : {}),
      } });
      if (!linked.count) throw bookingLeaseChanged;
    }
    return { appointment, clientName };
  }, { timeout: 20_000 }).catch((error: unknown) => {
    if (error === bookingLeaseChanged) return null;
    throw error;
  });
  if (!booked) return review("A conversa ou a agenda mudou, ou já existe uma avaliação. Confira antes de agendar.");
  if ("askProcedure" in booked) return askProcedure;

  if (booked.appointment.evaluationGroupNoticeId) {
    const noticeId = booked.appointment.evaluationGroupNoticeId;
    try { after(async () => { await dispatchEvaluationGroupNotice(noticeId); }); }
    catch (error) { console.error("[Alice] Aviso de grupo permaneceu na fila:", error); }
  }
  const confirmation = await sendEvaluationScheduleConfirmation({
    request: params.req, unit, instanceId: params.instanceId, conversationId: params.conversationId,
    appointmentId: booked.appointment.id, appointmentStatus: booked.appointment.status,
    clientName: booked.clientName, clientPhone: params.phone, startTime: booked.appointment.startTime, allowAuthorizedSbcInstance: unit === "SBC",
    requireProviderMessageId: true,
    autonomyClaim: autonomy,
    evaluationCostQuestion: exchange.asksEvaluationCost,
  });
  const confirmationState = confirmation.status === "sent" ? "submitted" : "uncertain";
  try {
    await prisma.aliceAutoSchedule.updateMany({
      where: { conversationId: params.conversationId, replyMessageId: reply.id, state: "sending" },
      data: { state: confirmationState },
    });
    // Reserva feita: a negociação acabou e o estado não deve sobreviver a ela.
    await clearAliceSchedulingState(params.conversationId).catch(() => {});
    return { status: "booked", confirmation: confirmationState, startTime: booked.appointment.startTime.toISOString(),
      pendingQuestions: exchange.pendingQuestions, confirmationMessage: confirmation.receipt };
  } catch (error) {
    console.error("[Alice] Resultado da confirmação não pôde ser registrado:", error);
    return { status: "booked", confirmation: "uncertain", startTime: booked.appointment.startTime.toISOString() };
  }
}
