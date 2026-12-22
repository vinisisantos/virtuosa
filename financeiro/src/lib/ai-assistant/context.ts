import { prisma } from "@/lib/db";
import { getInstancesForRequest } from "@/lib/whatsapp/instance-resolver";
import { resolveInboxConversationUnit } from "@/lib/whatsapp/conversation-unit";
import { loadAiAssistantConfig } from "@/lib/ai-assistant/config";
import { EVALUATION_NAME_ALREADY_KNOWN } from "@/lib/ai-assistant/evaluation-name-reply";
import { buildAliceConversationKnowledge } from "@/lib/ai-assistant/alice-knowledge";
import { isAliceUnit } from "@/lib/ai-assistant/scope";
import { requireAliceLiveRuntime } from "@/lib/ai-assistant/runtime";
import { sbcGlutealDiabetesReply, classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { pumpHormoneRestrictionReply } from "@/lib/ai-assistant/pump-hormone";
import { quotedMessageContext } from "@/lib/ai-assistant/quoted-message";
import { AiAssistantError, aiAssistantDigest } from "@/lib/ai-assistant/policy";
import { resolveAiAssistantContactName, sanitizeAiAssistantText } from "@/lib/ai-assistant/privacy";
import { saoPauloDateKey } from "#lib/date-filter";
import { osascoEvaluationSlots } from "@/lib/ai-assistant/autonomy/osasco-agenda";
import { buildSbcEvaluationOptions } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { sbcChristmasOffer } from "@/lib/natal-sbc";
import { arrivedFromPinkFridayOpeningToday, latestAliceCampaignOpening } from "@/lib/ai-assistant/promotion-validity";

type ContextMessage = {
  id: string;
  messageId: string;
  quotedMessageId: string | null;
  body: string;
  fromMe: boolean;
  timestamp: Date;
  createdAt: Date;
  status: string;
  respondedByName: string | null;
  respondedBy?: string | null;
};

export async function loadAccessibleAliceConversation(req: Request, conversationId: string, requireReply = true) {
  const { instances } = await getInstancesForRequest(req);
  const accessible = new Map(instances.map((instance) => [instance.id, instance]));
  const conversation = await prisma.whatsAppConversation.findFirst({
    where: { id: conversationId, instanceId: { in: [...accessible.keys()] } },
    select: {
      id: true,
      instanceId: true,
      aiMode: true,
      aiModeUpdatedAt: true,
      aiModeUpdatedBy: true,
      blockedAt: true,
      archivedAt: true,
      status: true,
      assignedTo: true,
      assignedToName: true,
      contact: { select: { name: true, phone: true, unit: true } },
      instance: { select: { id: true, unit: true, userId: true } },
    },
  });
  if (!conversation) throw new AiAssistantError("Conversa não encontrada", 404);
  const instance = accessible.get(conversation.instanceId);
  if (requireReply && instance?.canReply === false) {
    throw new AiAssistantError("Esta caixa está disponível somente para consulta", 403);
  }
  const requestUnit = new URL(req.url).searchParams.get("unit");
  const unit = resolveInboxConversationUnit(conversation.instance.unit, requestUnit, conversation.contact.unit);
  if (!isAliceUnit(unit)) {
    throw new AiAssistantError("Alice está disponível somente para conversas de SBC e Osasco", 403);
  }
  if (conversation.blockedAt || conversation.archivedAt || ["closed", "resolved", "lost"].includes(conversation.status)) {
    throw new AiAssistantError("Esta conversa não está elegível para sugestões", 409);
  }
  return { conversation, unit };
}

export async function loadAliceSuggestionContext(params: {
  req: Request;
  conversationId: string;
  userId: string;
  campaignName?: string | null;
  targetMessageId?: string | null;
}) {
  const { conversation, unit } = await loadAccessibleAliceConversation(params.req, params.conversationId);
  const messages = (await prisma.whatsAppMessage.findMany({
    where: {
      conversationId: conversation.id,
      type: "text",
      status: { not: "deleted" },
      body: { not: "" },
    },
    select: { id: true, body: true, fromMe: true, timestamp: true, createdAt: true, status: true, respondedByName: true, respondedBy: true,
      messageId: true, quotedMessageId: true },
    orderBy: [{ timestamp: "desc" }, { id: "desc" }],
    take: 12,
  })).reverse() as ContextMessage[];
  const latest = messages.at(-1);
  if (!latest) throw new AiAssistantError("A conversa ainda não possui mensagens de texto.", 409);

  const targetMessage = params.targetMessageId
    ? await prisma.whatsAppMessage.findFirst({
      where: {
        id: params.targetMessageId,
        conversationId: conversation.id,
        fromMe: false,
        type: "text",
        status: { not: "deleted" },
        body: { not: "" },
      },
      select: { id: true, body: true, fromMe: true, timestamp: true, createdAt: true, status: true, respondedByName: true, respondedBy: true,
        messageId: true, quotedMessageId: true },
    }) as ContextMessage | null
    : null;
  if (params.targetMessageId && !targetMessage) {
    throw new AiAssistantError("A mensagem selecionada não está mais disponível para resposta.", 409);
  }
  const latestCustomerMessage = [...messages].reverse().find((message) => !message.fromMe);
  if (!targetMessage && !latestCustomerMessage) {
    throw new AiAssistantError("Não foi encontrada uma mensagem recente da cliente para analisar.", 409);
  }

  const names = [
    conversation.contact.name || "",
    ...messages.map((message) => message.respondedByName || ""),
    targetMessage?.respondedByName || "",
  ];
  const marked = (message: ContextMessage) => quotedMessageContext(message, messages, (quoted) => sanitizeAiAssistantText(quoted.body, names));
  const dialogue = messages.map((message) => ({
    role: message.fromMe ? "atendente" : "cliente",
    text: sanitizeAiAssistantText(message.body, names),
    ...marked(message),
  }));
  let lastTeamMessageIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].fromMe) {
      lastTeamMessageIndex = index;
      break;
    }
  }
  const pendingRawMessages = messages.slice(lastTeamMessageIndex + 1).filter((message) => !message.fromMe);
  const pendingMessages = pendingRawMessages.map((message) => ({
    id: message.id,
    text: sanitizeAiAssistantText(message.body, names),
    ...marked(message),
  }));
  const sanitizedTargetMessage = targetMessage ? {
    id: targetMessage.id,
    text: sanitizeAiAssistantText(targetMessage.body, names),
    ...marked(targetMessage),
  } : null;
  const sanitizedLatestCustomerMessage = latestCustomerMessage ? {
    id: latestCustomerMessage.id,
    text: sanitizeAiAssistantText(latestCustomerMessage.body, names),
    ...marked(latestCustomerMessage),
  } : null;
  const now = new Date();
  const opening = latestAliceCampaignOpening(messages, now, targetMessage?.timestamp, unit);
  const currentOffer = unit === "Osasco" || sbcChristmasOffer(unit, opening?.name) ? opening : null;
  const campaignName = sbcChristmasOffer(unit, params.campaignName)?.name || currentOffer?.name
    || sanitizeAiAssistantText(params.campaignName || "", names).slice(0, 160);
  const safetyMessages = [
    ...pendingRawMessages.map((message) => message.body),
    ...(targetMessage ? [targetMessage.body] : []),
    ...(!pendingRawMessages.length && latestCustomerMessage
      ? [latestCustomerMessage.body] : []),
  ];
  const handoffReason = classifyAliceHandoff({ unit, campaignName, incomingMessages: safetyMessages });
  const recentTopics = [...messages.filter(m => !targetMessage || m.timestamp <= targetMessage.timestamp).map(m => m.body).reverse(), campaignName];
  const clinicalReply = handoffReason === "clinical_safety"
    ? sbcGlutealDiabetesReply(unit, safetyMessages, recentTopics) || pumpHormoneRestrictionReply(unit, safetyMessages, recentTopics) : null;
  const config = await loadAiAssistantConfig();
  if (!config.enabled) throw new AiAssistantError("Alice está pausada nas configurações", 503);

  const contactName = resolveAiAssistantContactName(conversation.contact.name);
  const arrivedByAdToday = currentOffer ? saoPauloDateKey(currentOffer.timestamp) === saoPauloDateKey(now)
    : arrivedFromPinkFridayOpeningToday(campaignName, messages, now, targetMessage?.timestamp, unit);
  const sourceFingerprint = aiAssistantDigest({
    clinicalReply,
    promptRevision: "unidade-da-conversa-v1",
    arrivedByAdToday,
    campaignName,
    messages: messages.map((message) => [message.id, message.body, message.fromMe, message.timestamp.toISOString()]),
    targetMessage: targetMessage ? [targetMessage.id, targetMessage.body, targetMessage.timestamp.toISOString()] : null,
  });

  let aliceKnowledge = null;
  if (!handoffReason) {
    requireAliceLiveRuntime();
    aliceKnowledge = await buildAliceConversationKnowledge({
      unit,
      campaignName,
      now,
      arrivedByAdToday,
      messageText: [
        ...pendingMessages,
        ...(sanitizedTargetMessage ? [sanitizedTargetMessage] : []),
        ...(!pendingMessages.length && !sanitizedTargetMessage && sanitizedLatestCustomerMessage
          ? [sanitizedLatestCustomerMessage] : []),
      ].map((message) => message.text).join(" "),
    }, dialogue.map(message => message.text).join("\n"));
    if (!aliceKnowledge) throw new AiAssistantError("A base privada da Alice não está disponível neste momento", 503);
  }

  return {
    conversation,
    unit,
    latestMessageId: latest.id,
    targetMessageId: targetMessage?.id || null,
    recentMessages: messages,
    sourceFingerprint,
    contactName,
    handoffReason,
    clinicalReply,
    config,
    prompt: handoffReason ? null : {
      BASE_ALICE: aliceKnowledge,
      UNIDADE: unit,
      ...(unit === "SBC" ? { HORARIOS_SBC: buildSbcEvaluationOptions(now) } : { HORARIOS_OSASCO: await osascoEvaluationSlots(prisma, now) }),
      ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE: arrivedByAdToday,
      CAMPANHA: campaignName || "Não identificada",
      TEMPO_CONVERSA: { agora: now.toISOString(), fusoHorario: "America/Sao_Paulo" },
      CONTATO: { nomeSalvoDisponivel: Boolean(contactName), ...(contactName ? { regra: EVALUATION_NAME_ALREADY_KNOWN } : {}) },
      MENSAGEM_ALVO: sanitizedTargetMessage,
      ULTIMA_MENSAGEM_CLIENTE: sanitizedLatestCustomerMessage,
      MENSAGENS_RECENTES_SEM_RESPOSTA: pendingMessages,
      CONVERSA: dialogue,
    },
  };
}
