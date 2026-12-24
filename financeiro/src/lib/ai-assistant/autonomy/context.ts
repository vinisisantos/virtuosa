import { OSASCO_FACIAL_OFFER, osascoFacialLead } from "../../facial-osasco.ts";
import { containsAliceIntroduction } from "@/lib/ai-assistant/conversation-presentation";
import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { loadCrossedAliceReplies, placeCrossedReplies } from "@/lib/ai-assistant/autonomy/crossed-replies";
import { EVALUATION_NAME_ALREADY_KNOWN } from "@/lib/ai-assistant/evaluation-name-reply";
import { slotsOnExplicitEvaluationDate } from "@/lib/ai-assistant/sbc-requested-evaluation-offer";
import { addDaysToDateKey } from "#lib/evaluation-availability";
import { saoPauloDateKey } from "#lib/date-filter";
import { currentAliceAppointment } from "@/lib/alice/current-appointment";
import { osascoEvaluationSlots } from "@/lib/ai-assistant/autonomy/osasco-agenda";
import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import { prisma } from "@/lib/db";
import { normalizeAppointmentClientName } from "#lib/appointment-client-name";
import { phoneLookupKey } from "@/lib/phone";
import { teamMemberRequestNote } from "@/lib/ai-assistant/team-member-request";
import { buildAliceConversationKnowledge } from "@/lib/ai-assistant/alice-knowledge";
import { sanitizeAiAssistantText, resolveAiAssistantContactName, resolveSbcAliceContactName } from "@/lib/ai-assistant/privacy";
import { classifyAliceHandoff, unsupportedAliceProcedure } from "@/lib/ai-assistant/safety";
import { buildSbcEvaluationOptions } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { aliceAutonomyConversationEligible } from "@/lib/ai-assistant/autonomy/policy";
import { aliceMemoryEnabled } from "@/lib/alice/runtime-memory";
import { loadAliceMemoryContext, type AliceMemoryRuntime } from "@/lib/alice/runtime-context";
import { projectAliceAudioHistory, isAliceTextInput } from "@/lib/alice/audio/history";
import { quotedMessageContext } from "@/lib/ai-assistant/quoted-message";
import { aliceMediaTextContext } from "@/lib/ai-assistant/autonomy/media-text";
import { sbcChristmasLeadOffer, sbcChristmasOffer } from "@/lib/natal-sbc";
import { isGenericCampaignName } from "@/lib/campaign-labels";
import { fromFacialFillerAd, otherProcedureRequest } from "#lib/ai-assistant/sbc-other-procedure";
import { pinkFridaySbcOffer } from "@/lib/pink-friday-sbc";
import { arrivedFromIdentifiedAdToday, belongsToCurrentCampaign, explicitAliceTopic, latestAliceCampaignOpening } from "@/lib/ai-assistant/promotion-validity";

async function loadLegacyAliceContext(turn: AliceAutonomousTurn, database = prisma, now = new Date()) {
  const unit = autonomousUnit(turn.instanceId);
  if (!unit) return null;
  const conversation = await database.whatsAppConversation.findFirst({
    where: { id: turn.conversationId, instanceId: turn.instanceId },
    select: {
      id: true, instanceId: true, status: true, blockedAt: true, archivedAt: true, commercialPaused: true, aiMode: true,
      lastKnownJid: true, contact: { select: { name: true, phone: true, unit: true } },
      instance: { select: { id: true, name: true, unit: true, status: true, provider: true } },
      commercialHolds: { select: { dealId: true }, take: 1 },
    },
  });
  if (!conversation || !aliceAutonomyConversationEligible(conversation) || conversation.instance.unit !== unit
    || conversation.instance.status !== "connected" || conversation.commercialHolds.length) return null;
  const rows = (await database.whatsAppMessage.findMany({
    where: { conversationId: turn.conversationId, status: { not: "deleted" } },
    select: { id: true, messageId: true, quotedMessageId: true, body: true, type: true, fromMe: true, timestamp: true, createdAt: true, status: true,
      respondedByName: true, respondedBy: true },
    orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30,
  })).reverse();
  const received = await projectAliceAudioHistory(rows, turn.conversationId, turn.instanceId, database);
  const source = received.findLast((message) => !message.fromMe);
  if (!source || source.id !== turn.sourceMessageId) return null;
  const ownMessages = Array.isArray(turn.providerMessageIds) ? turn.providerMessageIds.filter((id): id is string => typeof id === "string") : [];
  const sourceIndex = received.findIndex((message) => message.id === source.id);
  const others = received.slice(sourceIndex + 1).filter((message) => message.fromMe
    && !ownMessages.includes(message.messageId) && message.respondedByName !== "Automação de recepção");
  const crossedReplies = await loadCrossedAliceReplies(others, turn.conversationId, source.id, database);
  if (others.some((message) => !crossedReplies.some(reply => reply.messageId === message.messageId))) return null;
  const messages = placeCrossedReplies(received, crossedReplies);
  const bookingFollowup = turn.messagesJson && typeof turn.messagesJson === "object" && !Array.isArray(turn.messagesJson)
    && turn.messagesJson.kind === "booking_followup";
  const continuation = turn.nextMessageIndex > 0 && turn.messagesJson !== null && !bookingFollowup;
  const phoneKey = phoneLookupKey(conversation.contact.phone);
  const resumingPhotos = unit === "Osasco" && turn.messagesJson && typeof turn.messagesJson === "object"
    && !Array.isArray(turn.messagesJson) && turn.messagesJson.catalog === "preenchimento-osasco";
  const clients = phoneKey && (!continuation || resumingPhotos) ? await database.client.findMany({
    where: { unit, isActive: true, phone: { contains: phoneKey.slice(-8) } },
    select: { name: true, phone: true, tags: true, campaignName: true, campaignId: true, campaignAttribution: true, arrivedAt: true }, take: 12,
  }) : [];
  const matches = clients.filter((client) => phoneLookupKey(client.phone) === phoneKey);
  const lead = matches.length === 1 ? matches[0] : undefined;
  const christmasLead = sbcChristmasLeadOffer(unit, lead?.campaignName, lead?.campaignId);
  const originCampaignName = christmasLead?.name
    || pinkFridaySbcOffer(unit, lead?.campaignName, lead?.campaignId)?.name || lead?.campaignName || "Não identificada";
  const facial = osascoFacialLead(unit, lead);
  // Uma abertura antiga (ex. Endolaser de novembro) não substitui a atribuição atual por ID.
  const facialSince = facial ? new Date(+source.timestamp - 24 * 60 * 60_000) : undefined;
  const opening = latestAliceCampaignOpening(rows, now, source.timestamp, unit, facialSince);
  const sameDayOpening = Boolean(opening && saoPauloDateKey(opening.timestamp) === saoPauloDateKey(now));
  const christmasOpening = sbcChristmasOffer(unit, opening?.name);
  const unclassified = originCampaignName === "Não identificada" || isGenericCampaignName(originCampaignName);
  const subject = rows.findLast(m => !m.fromMe && m.type === "text" && !m.quotedMessageId
    && (!facialSince || m.timestamp >= facialSince) && (!opening || m.timestamp > opening.timestamp)
    && m.timestamp <= source.timestamp && explicitAliceTopic(m.body));
  const topic = subject && (unsupportedAliceProcedure(originCampaignName)
    || rows.some(m => !m.fromMe && m.timestamp < subject.timestamp && unsupportedAliceProcedure(m.body)))
    ? explicitAliceTopic(subject.body) : null;
  const adCampaignName = topic || (facial ? opening?.name || OSASCO_FACIAL_OFFER : null) || christmasLead?.name
    || (opening && (unit === "Osasco" || sameDayOpening || (christmasOpening && unclassified)) ? opening.name : originCampaignName);
  // O preenchimento do rosto é da equipe em SBC. Quem veio por ele e pede outro procedimento da base é atendido sem oferta de origem.
  const otherRequest = unit === "SBC" && fromFacialFillerAd(adCampaignName) ? otherProcedureRequest(messages.filter(isAliceTextInput)) : null;
  const campaignName = otherRequest ? "Não identificada" : adCampaignName;
  const topicStart = otherRequest?.timestamp || (topic ? subject?.timestamp : opening?.timestamp || facialSince);
  const arrivedByAdToday = !topic && !otherRequest && (sameDayOpening
    || arrivedFromIdentifiedAdToday(matches.length === 1 ? matches[0] : undefined, originCampaignName, now));
  const crmName = matches.length === 1 ? normalizeAppointmentClientName(matches[0].name) : null;
  const resolveName = unit === "SBC" ? resolveSbcAliceContactName : resolveAiAssistantContactName;
  const contactName = resolveName(crmName) || resolveName(conversation.contact.name);
  const contactNames = [conversation.contact.name || "", crmName || ""];
  const names = [...contactNames, ...messages.map((message) => message.respondedByName || "")];
  const textMessages = messages.filter((message) => isAliceTextInput(message) && message.body.trim()).slice(-12);
  const lastTeam = textMessages.findLastIndex((message) => message.fromMe);
  const pending = textMessages.slice(lastTeam + 1).filter((message) => !message.fromMe);
  const incoming = messages.filter((message) => !message.fromMe);
  // Um anúncio novo muda o assunto comercial, mas não apaga o histórico de segurança clínica.
  const procedureMessages = incoming.filter(message => belongsToCurrentCampaign(message, topicStart, pending.includes(message)));
  const introduced = messages.some(message => message.fromMe && message.type === "text"
    && ["sent", "delivered", "read", "played"].includes(message.status) && containsAliceIntroduction(message.body));
  const mediaTextContext = aliceMediaTextContext(messages, source.id);
  const marked = (message: typeof messages[number]) => quotedMessageContext(message, messages, (quoted) => sanitizeAiAssistantText(quoted.body, names));
  const handoffReason = continuation ? null : !isAliceTextInput(source) && !mediaTextContext ? "model_requested" as const
    : classifyAliceHandoff({ unit, campaignName, incomingMessages: incoming.map(message => message.body),
      procedureMessages: procedureMessages.map(message => message.body) });
  const knowledge = handoffReason || continuation ? null : await buildAliceConversationKnowledge({
    unit, campaignName, messageText: (pending.length ? pending : [source]).map((message) => message.body).join(" "), now, arrivedByAdToday,
  }, textMessages.map(message => message.body).join("\n"));
  const teamMemberNote = handoffReason || continuation ? null
    : await teamMemberRequestNote(pending.length ? pending : [source], conversation.contact.phone, database);
  const appointment = unit === "Osasco" && !handoffReason && !continuation
    ? await currentAliceAppointment({ conversationId: conversation.id, instanceId: turn.instanceId, unidade: unit }, conversation.contact.phone, database) : null;
  let localSlots: string[] = [];
  if (unit === "Osasco" && !handoffReason) {
    localSlots = await osascoEvaluationSlots(database, now);
    const datedRequest = messages.findLast(m => !m.fromMe && /\b\d{1,2}\/\d{1,2}\b/u.test(m.body));
    const candidate = datedRequest && slotsOnExplicitEvaluationDate(datedRequest.body, datedRequest, now)[0]?.slice(0, 10);
    if (candidate && candidate > addDaysToDateKey(saoPauloDateKey(now), 6)) {
      localSlots.push(...await osascoEvaluationSlots(database, now, candidate));
    }
  }
  return {
    conversation, messages, crossedReplies, source, mediaTextContext, originCampaignName,
    contactName, contactNames, appointment, campaignOpenedAt: topicStart, explicitTopic: topic,
    handoffReason: handoffReason || (!knowledge && !continuation ? "model_requested" as const : null),
    prompt: {
      BASE_ALICE: knowledge, UNIDADE: unit, CAMPANHA: sanitizeAiAssistantText(campaignName, names),
      ...(appointment ? { DADOS_AGENDA_ATUAIS: { estado: appointment.state, data: appointment.date.toISOString(),
        dataLocal: new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" }).format(appointment.date),
        futura: appointment.date > now } } : {}),
      ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE: arrivedByAdToday,
      TEMPO_CONVERSA: { agora: now.toISOString(), fusoHorario: "America/Sao_Paulo" },
      ...(unit === "Osasco" ? { HORARIOS_OSASCO: localSlots } : { HORARIOS_SBC: buildSbcEvaluationOptions(now) }), CONTATO: { nomeSalvoDisponivel: Boolean(contactName), ...(contactName ? { regra: EVALUATION_NAME_ALREADY_KNOWN } : {}) },
      ...(turn.replyRecoveryAt ? { RETOMADA_POR_ESPERA: "Releia as mensagens pendentes à luz da data em que foram escritas. Responda à dúvida com os fatos da unidade. Se uma data pedida já passou, ofereça consultar uma nova data. Se faltar uma informação, pergunte somente o necessário. Continue do ponto combinado com a equipe em CONVERSA, sem recomeçar o atendimento. Se a pessoa citar um compromisso que não consta em DADOS_AGENDA_ATUAIS, não o confirme nem o negue e não repita a hora; se esse horário já passou, peça desculpas pela demora e pergunte se conseguiu comparecer. A falta desse registro não exige escalarHumano." } : {}),
      ...(teamMemberNote ? { PEDIDO_POR_PESSOA: teamMemberNote } : {}),
      MENSAGEM_ALVO: null, ULTIMA_MENSAGEM_CLIENTE: { id: source.id, text: sanitizeAiAssistantText(source.body, names), ...marked(source) },
      MENSAGENS_RECENTES_SEM_RESPOSTA: pending.map((message) => ({ id: message.id, text: sanitizeAiAssistantText(message.body, names), ...marked(message) })),
      CONVERSA: textMessages.map((message) => ({ role: message.fromMe ? "atendente" : "cliente", text: sanitizeAiAssistantText(message.body, names),
        ...(message.audioTranscribed ? { origem: "transcricao_audio" } : {}), ...marked(message) })),
      ATENDIMENTO_AUTONOMO: true, APRESENTACAO_ALICE_ENVIADA: introduced,
      ...(mediaTextContext ? { ANEXOS_NAO_INTERPRETADOS: mediaTextContext } : {}),
    } as Prisma.InputJsonObject,
  };
}

export type LegacyAliceAutonomousContext = NonNullable<Awaited<ReturnType<typeof loadLegacyAliceContext>>>;
export type AliceAutonomousContext = LegacyAliceAutonomousContext & { memoryRuntime?: AliceMemoryRuntime;
  schedulingRetry?: boolean; fearFormatRetry?: boolean; bookingClaimRetry?: boolean; resumeRetry?: boolean; presentationRetry?: boolean; bookingFollowup?: boolean;
  approvedHealthReply?: { body: string; healthNote: string } | null; catalogHistory?: LegacyAliceAutonomousContext["messages"] };

export async function loadAliceAutonomousContext(turn: AliceAutonomousTurn, database = prisma,
  now = new Date()): Promise<AliceAutonomousContext | null> {
  const context = await loadLegacyAliceContext(turn, database, now);
  const unit = autonomousUnit(turn.instanceId);
  if (!context || !unit || !aliceMemoryEnabled(unit)) return context;
  const enriched = { ...await loadAliceMemoryContext(context, turn, database, now), catalogHistory: context.messages };
  const { RETOMADA_POR_ESPERA, PEDIDO_POR_PESSOA } = context.prompt;
  return { ...enriched, prompt: { ...enriched.prompt, ...(turn.replyRecoveryAt ? { RETOMADA_POR_ESPERA } : {}),
    ...(PEDIDO_POR_PESSOA ? { PEDIDO_POR_PESSOA } : {}) } };
}
