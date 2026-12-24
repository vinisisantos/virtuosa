import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { asksAboutPriceOrPayment } from "@/lib/ai-assistant/autonomy/scheduling-continuity";
import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import { prisma } from "@/lib/db";
import { placeCrossedReplies } from "@/lib/ai-assistant/autonomy/crossed-replies";
import { asksGeneralAnesthesia } from "@/lib/ai-assistant/lipo-anesthesia";
import { buildAliceContext, type AliceContextMessage } from "@/lib/alice/build-context";
import { currentAliceAppointment } from "@/lib/alice/current-appointment";
import { getOrCreateMemory, type AliceMemoryScope } from "@/lib/alice/memory";
import { observeAliceHistory } from "@/lib/alice/runtime-memory";
import { aliceFearPolicy, aliceHealthHistoryRequiresHuman } from "@/lib/alice/fear-policy";
import { classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { mentionsHormone, pumpHormoneRestrictionReply } from "@/lib/ai-assistant/pump-hormone";
import { buildAliceKnowledgeContext } from "@/lib/ai-assistant/alice-knowledge";
import { buildSbcEvaluationOptions } from "@/lib/ai-assistant/sbc-scheduling-policy";
import type { AliceGuardContext } from "@/lib/alice/guards";
import type { AliceAutonomousContext, LegacyAliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { projectAliceAudioHistory, isAliceTextInput } from "@/lib/alice/audio/history";
import { sbcChristmasOffer } from "@/lib/natal-sbc";
import { belongsToCurrentCampaign, latestPinkFridayOpeningToday } from "@/lib/ai-assistant/promotion-validity";

export type AliceMemoryRuntime = { scope: AliceMemoryScope; guard: AliceGuardContext };
type HistoryRow = AliceContextMessage & { messageId: string; quotedMessageId: string | null; createdAt: Date; respondedBy: string | null };

export { currentAliceAppointment };

export async function loadAliceMemoryContext(context: LegacyAliceAutonomousContext, turn: AliceAutonomousTurn,
  database = prisma, now = new Date()): Promise<AliceAutonomousContext> {
  const unit = autonomousUnit(turn.instanceId);
  if (!unit || context.prompt.UNIDADE !== unit || context.conversation.id !== turn.conversationId
    || context.conversation.instanceId !== turn.instanceId || unit !== turn.unit) throw new Error("alice_memory_invalid_scope");
  const scope: AliceMemoryScope = { conversationId: turn.conversationId, instanceId: turn.instanceId, unidade: unit };
  // Orçamento antes de transferir corpos: nunca trazer mídia base64 nem truncar histórico silenciosamente.
  const [size] = await database.$queryRaw<{ count: number; bytes: number }[]>(Prisma.sql`
    SELECT count(*)::int AS count, COALESCE(sum(octet_length(p.body)+COALESCE(octet_length(a.text),0)),0)::int AS bytes
    FROM "WhatsAppMessage" p LEFT JOIN "AliceAudioTranscript" a ON a."messageId"=p.id
      AND a."conversationId"=p."conversationId" AND a."instanceId"=${scope.instanceId} AND a.status='ready'
    WHERE p."conversationId"=${scope.conversationId} AND p.status<>'deleted'
      AND NOT (p.type='secretEncryptedMessage' AND btrim(p.body)='')
      AND (p.type='text' OR p.body NOT LIKE 'data:%;base64,%')`);
  if (!size || size.count > 1_000 || size.bytes > 65_000) throw new Error("alice_history_budget_exceeded");
  const rows = await database.$queryRaw<HistoryRow[]>(Prisma.sql`
    SELECT id,"conversationId","messageId","quotedMessageId",CASE WHEN type<>'text' AND body LIKE 'data:%;base64,%' THEN '' ELSE body END AS body,
      type,"fromMe",status,timestamp,"createdAt","respondedByName","respondedBy" FROM "WhatsAppMessage"
    WHERE "conversationId"=${scope.conversationId} AND status<>'deleted'
      AND NOT (type='secretEncryptedMessage' AND btrim(body)='') ORDER BY timestamp,id LIMIT 1001`);
  const history = placeCrossedReplies(await projectAliceAudioHistory(rows, scope.conversationId, scope.instanceId, database),
    context.crossedReplies);
  if (history.length > 1_000) throw new Error("alice_history_budget_exceeded");
  if (history.findLast((message) => !message.fromMe)?.id !== turn.sourceMessageId) throw new Error("alice_history_source_changed");
  const legacyCampaign = typeof context.prompt.CAMPANHA === "string" ? context.prompt.CAMPANHA : "Não identificada";
  const currentOffer = context.explicitTopic || unit === "Osasco" || sbcChristmasOffer(scope.unidade, legacyCampaign)
    ? null : latestPinkFridayOpeningToday(rows, now, context.source.timestamp);
  const campaign = currentOffer?.name || legacyCampaign;
  await getOrCreateMemory(scope, { nome: context.contactName, campanhaOrigem: context.originCampaignName }, database);
  const memory = await observeAliceHistory(scope, history, turn.sourceMessageId, database);
  const appointment = unit === "Osasco" ? context.appointment : await currentAliceAppointment(scope, context.conversation.contact.phone, database);
  const accepted = history.filter((message) => !message.fromMe || ["sent","delivered","read","played"].includes(message.status));
  const lastTeam = accepted.findLastIndex((message) => message.fromMe);
  const pending = accepted.slice(lastTeam + 1).filter((message) => !message.fromMe);
  const unanswered = pending.length ? pending : [context.source];
  const current = unanswered.filter(message => belongsToCurrentCampaign(message, context.campaignOpenedAt, true));
  const arrivedByAdToday = Boolean(currentOffer) || context.prompt.ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE === true;
  const episode = history.filter(m => !m.fromMe && belongsToCurrentCampaign(m, context.campaignOpenedAt, false));
  const knowledge = unit === "Osasco" ? context.prompt.BASE_ALICE : buildAliceKnowledgeContext({ unit, campaignName: campaign,
    messageText: [...current, ...episode.slice(0, 2)].map((message) => message.body)
      .concat(accepted.some(message => mentionsHormone(message.body)) ? "hormônio" : []).join(" "), now, arrivedByAdToday });
  const prompt = { ...buildAliceContext({ scope, memory, history, knowledge: knowledge || {}, campaignName: campaign,
    contactName: context.contactName, evaluationOptions: unit === "Osasco" ? context.prompt.HORARIOS_OSASCO ?? [] : buildSbcEvaluationOptions(now),
    appointment, autonomous: true, now }),
    ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE: arrivedByAdToday,
    ...(context.mediaTextContext ? { ANEXOS_NAO_INTERPRETADOS: context.mediaTextContext } : {}) };
  const detectedFear = aliceFearPolicy(prompt);
  const approvedReply = !memory.escalarHumano && !appointment && unanswered.every(message => message.type === "text")
    ? pumpHormoneRestrictionReply(unit, unanswered.map(message => message.body),
      [...accepted.map(message => message.body).reverse(), campaign]) : null;
  const approvedHealthReply = approvedReply ? { body: approvedReply,
    healthNote: [memory.saudeObservacoes, unanswered.map(message => message.body.trim()).join(" ").slice(0, 300)].filter(Boolean).join("; ") } : null;
  // O texto aprovado já leva o histórico à especialista, sem liberar nem proibir a aplicação.
  const fear = approvedHealthReply ? null : detectedFear && aliceHealthHistoryRequiresHuman(memory.saudeObservacoes)
    ? { ...detectedFear, requiresHuman: true, generalInformationOnly: false } : detectedFear;
  const clinical = classifyAliceHandoff({ unit, campaignName: campaign, incomingMessages: unanswered.map(message => message.body),
    procedureMessages: current.map(message => message.body) });
  // Retira somente os termos do medo geral e repete a triagem: uma doença junto da dúvida nunca é liberada.
  const remainingClinical = fear?.generalInformationOnly ? classifyAliceHandoff({ unit, campaignName: campaign,
    incomingMessages: unanswered.map((message) => message.body.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase()
      .replace(/\b(?:dor|doi|riscos?|reac\w*|rejeic\w*|contraindic\w*)\b/gu, "")) }) : clinical;
  // Quem já relatou alergia, doença ou reação não recebe a resposta geral sobre anestesia.
  const personalAnesthesia = unit === "SBC" && aliceHealthHistoryRequiresHuman(memory.saudeObservacoes)
    && unanswered.some(message => asksGeneralAnesthesia(message.body));
  const handoffReason = memory.escalarHumano || fear?.requiresHuman || personalAnesthesia ? "clinical_safety" as const
    : approvedHealthReply ? null
    : clinical === "clinical_safety" && fear?.generalInformationOnly && !remainingClinical ? null
    : clinical || (unit === "Osasco" ? context.handoffReason : null);
  const resumingSavedParts = unit === "Osasco" && turn.nextMessageIndex > 0 && !context.handoffReason;
  const missingInput = !isAliceTextInput(context.source) && !context.mediaTextContext;
  return { ...context, approvedHealthReply, messages: history.filter((message) => isAliceTextInput(message) && message.body.trim()), prompt,
    handoffReason: handoffReason || (missingInput || (!knowledge && !resumingSavedParts) ? "model_requested" : null),
    memoryRuntime: { scope, guard: { scope, presentationAt: memory.apresentacaoFeitaEm, appointment, priceRequested: current.some(message => asksAboutPriceOrPayment.test(message.body.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase())), contactName: context.contactName, fear } } };
}
