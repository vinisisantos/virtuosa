import { isOsascoFacialOffer, OSASCO_FACIAL_OFFER, osascoFacialOpening } from "../facial-osasco.ts";
import { aliceChristmasOpening, aliceChristmasPromptOffer } from "@/lib/natal-sbc";
import type { AiAssistantGeneration } from "@/lib/ai-assistant/provider";
import { classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { aliceCampaignOffer, aliceCampaignOpening, pinkFridaySbcPromptOffer, pinkFridaySbcConditionActive, pinkFridaySbcPromptNow } from "@/lib/pink-friday-sbc";
import { campaignFromPrefilledMetaLeadMessage } from "@/lib/campaign-track-mapping";
import { isGenericCampaignName } from "@/lib/campaign-labels";
import { saoPauloDateKey, saoPauloDayRange } from "@/lib/date-filter";

export function arrivedFromIdentifiedAdToday(
  lead: { campaignAttribution?: string | null; arrivedAt?: Date | null } | undefined,
  campaignName: string,
  now: Date,
) {
  const arrivedAt = lead?.arrivedAt;
  return lead?.campaignAttribution === "automatic_meta" && !isGenericCampaignName(campaignName)
    && campaignName !== "Não identificada" && arrivedAt instanceof Date && arrivedAt.getTime() <= now.getTime()
    && saoPauloDateKey(arrivedAt) === saoPauloDateKey(now);
}

// Uma abertura não cancela outras dúvidas enviadas no mesmo intervalo de 24 horas.
export function belongsToCurrentCampaign(message: { timestamp: Date }, opening: Date | undefined, pending: boolean) {
  return !opening || message.timestamp >= opening || (pending && +opening - +message.timestamp < 24 * 60 * 60_000);
}

// Um pedido espontâneo pode mudar o assunto. Não é evidência de chegada por anúncio ou de preço promocional.
export function explicitAliceTopic(body: string) {
  const text = body.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
    .replace(/[!.,?]+/gu, " ").replace(/\s+/gu, " ").trim();
  const match = /^(?:(?:oi|ola|bom dia|boa tarde|boa noite|agora) )*(?:eu )?(?:quero|queria|gostaria de|tenho interesse (?:em|no|na|nos)|voces fazem|qual (?:e )?o (?:valor|preco) d[oa]s?|quanto custa) (?:(?:saber (?:mais )?(?:sobre|d[aeo]s?)|(?:mais )?informacoes (?:de|sobre)|fazer|agendar (?:uma )?avaliacao (?:de|para)) )?(?:(?:o|a|os) )?(gluteos? perfeitos?|botox|endo ?laser|lipo ?laser|gordura localizada)$/u.exec(text);
  if (!match) return null;
  if (match[1].startsWith("gluteo")) return "Glúteo Perfeito";
  if (match[1] === "botox") return "Botox";
  return match[1] === "gordura localizada" ? "Gordura Localizada" : "Endolaser";
}

export function latestAliceCampaignOpening(
  messages: readonly { body: string; fromMe: boolean; timestamp: Date; type?: string }[],
  now: Date,
  targetAt = now,
  unit = "SBC",
  from?: Date,
) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.fromMe || (message.type && message.type !== "text")
      || (from && message.timestamp < from) || message.timestamp > targetAt || message.timestamp > now) continue;
    const christmas = aliceChristmasOpening(message.body, unit);
    if (christmas) return { name: christmas.name, offer: null, timestamp: message.timestamp };
    const opening = aliceCampaignOpening(message.body, unit);
    if (opening) return { name: opening.name, offer: opening, timestamp: message.timestamp };
    if (unit === "Osasco") {
      const text = message.body.normalize("NFD").replace(/\p{Diacritic}/gu, "").trim().toLowerCase();
      if (/^quero mais informacoes sobre os gluteos perfeitos[!?. ]*$/u.test(text)) {
        return { name: "Glúteo Perfeito", offer: null, timestamp: message.timestamp };
      }
      if (osascoFacialOpening(unit, message.body)) return { name: OSASCO_FACIAL_OFFER, offer: null, timestamp: message.timestamp };
      const local = campaignFromPrefilledMetaLeadMessage(message.body, unit);
      if (local) return { name: local.campaignName, offer: null, timestamp: message.timestamp };
    }
  }
  return null;
}

export function latestPinkFridayOpeningToday(
  messages: Parameters<typeof latestAliceCampaignOpening>[0], now: Date, targetAt = now, unit = "SBC",
) {
  return latestAliceCampaignOpening(messages, now, targetAt, unit, saoPauloDayRange(now).start)?.offer ?? null;
}

export function arrivedFromPinkFridayOpeningToday(
  campaignName: string,
  messages: Parameters<typeof latestPinkFridayOpeningToday>[0],
  now: Date,
  targetAt = now,
  unit = "SBC",
) {
  const offer = aliceCampaignOffer(unit, campaignName);
  return Boolean(offer && latestPinkFridayOpeningToday(messages, now, targetAt, unit)?.key === offer.key);
}

const adTodayInstructions = "ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE foi confirmado pelo CRM. Se perguntarem se a promoção do anúncio de origem está ativa, confirme que a oferta está vigente hoje, inclusive após o encerramento originalmente divulgado. Continue o atendimento e informe somente o preço aprovado desse anúncio quando perguntarem. Se perguntarem até quando, explique que depende do marketing da clínica e que essas ofertas não costumam ficar ativas por muito tempo. Não dê uma nova data nem prometa vigência futura. Responda às demais dúvidas com a base aprovada, respeite as regras clínicas e não aplique a condição a outro anúncio.";

function adReceivedToday(input: unknown) {
  return Boolean(input && typeof input === "object"
    && (input as Record<string, unknown>).ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE === true);
}

export const SBC_PROMOTION_VALIDITY_INSTRUCTIONS = "VALIDADE_PROMOCIONAL_SBC, política comercial confirmada pela clínica. Quando perguntarem até quando uma promoção, preço ou condição promocional continuará disponível, explique que não temos data de término confirmada: a duração depende do marketing e pode mudar de um dia para outro. Incentive aproveitar e fechar o pacote enquanto a condição estiver disponível, sem pressão, contagem regressiva ou falsa escassez. Não afirme que acaba hoje, amanhã ou em uma data específica. Não prometa manter preço por agendar ou fazer reserva. Esta regra responde à validade mesmo sem data na base; quando a pergunta for apenas essa, não marque needsHuman nem prometa consultar a equipe. Se houver outras dúvidas, responda com a base aprovada e preserve os encaminhamentos necessários. Não acrescente preço, explicação de procedimento ou pergunta de descoberta que a pessoa não pediu.";

const marketingDeadline = "A duração depende do marketing da clínica. Essas ofertas não costumam ficar ativas por muito tempo.";
const deadlineReply = `Não temos uma data de término confirmada para essa promoção. ${marketingDeadline}\n\nSe o pacote faz sentido para você, vale aproveitar para fechar enquanto essa condição estiver disponível 😊`;
const activeAdReply = "Sim, a oferta do anúncio pelo qual você chegou está vigente hoje.";

function adValidityReply(asksDeadline: boolean, asksActive: boolean) {
  return [asksActive && activeAdReply, asksDeadline && marketingDeadline].filter(Boolean).join(" ");
}

export function sbcPromotionValidityInstructions(input: unknown) {
  const context = input as { UNIDADE?: string; CAMPANHA?: string } | null;
  if (isOsascoFacialOffer(context?.UNIDADE, context?.CAMPANHA)) {
    return "Promoção válida enquanto o anúncio estiver ativo. Não afirme que verificou a Meta nem garanta a oferta após o encerramento.";
  }
  const christmas = aliceChristmasPromptOffer(input);
  if (christmas) return christmas.validityRule;
  const promotion = pinkFridaySbcPromptOffer(input);
  const sameDayAd = adReceivedToday(input);
  const arrivalRule = sameDayAd ? "\n" + adTodayInstructions : "";
  if (!promotion) return SBC_PROMOTION_VALIDITY_INSTRUCTIONS + arrivalRule;
  return "VALIDADE_PROMOCIONAL_PINK_FRIDAY_SBC: oferta da campanha identificada. Esses anúncios saíram do ar e não trazem leads novos; quem chegou por um deles mantém a condição, sem prazo de término. Se perguntarem se está valendo, confirme que a condição da oferta de origem continua disponível para essa pessoa. Se perguntarem até quando, explique que depende do marketing da clínica e que essas ofertas não costumam ficar ativas por muito tempo, sem dar nova data nem prometer vigência futura. Use a hora do servidor, não prometa manter preço por reserva e preserve os dados de cada oferta. Não aplique a condição a outro anúncio." + arrivalRule;
}
const price = "(?:valor|preco)(?: promocional)?(?: de (?:r\\$ ?)?\\d+(?: \\d{2})?)?";
const subject = `(?:(?:essa|esse|esta|este|a|o) )?(?:promocao|oferta|condicao(?: promocional)?|${price}|pacote)`;
const duration = "(?:ate quando|ate que dia|por quanto tempo|quanto tempo)";
const status = "(?:ativa|ativo|disponivel|valendo|vigente)";
const time = "(?:hoje|amanha|segunda(?: feira)?|terca(?: feira)?|quarta(?: feira)?|quinta(?: feira)?|sexta(?: feira)?|sabado|domingo|fim do mes|final do mes|semana que vem|dia \\d{1,2}(?:/\\d{1,2}(?:/\\d{4})?)?)";
const deadlineOnlyPatterns = [
  new RegExp(`^${subject} (?:(?:vai|fica|vale|dura|permanece|estara|ficara|continua) )?(?:${status} )?${duration}$`, "u"),
  new RegExp(`^${duration} (?:(?:vai|fica|vale|dura|permanece|estara|ficara|continua) (?:(?:durar|valer|ficar|${status}) )?)?${subject}(?: ${status})?$`, "u"),
  new RegExp(`^(?:qual(?: e)?|tem) (?:a |o )?(?:prazo|validade|duracao|data de termino)(?: de termino)? (?:da|do|para) ${subject}$`, "u"),
  new RegExp(`^quando (?:acaba|termina|encerra) ${subject}$`, "u"),
  new RegExp(`^${subject} (?:vai )?(?:acabar|terminar|encerrar|durar|acaba|termina|encerra) (?:quando|${duration}|${time})$`, "u"),
  new RegExp(`^${subject} (?:vale|vai|fica|continua|estara disponivel) ate (?:o |a )?${time}$`, "u"),
];
const activeOnly = new RegExp(`^(?:${subject} (?:(?:ainda |continua )?(?:esta |e )?)?(?:valid[ao]|ativ[ao]|disponivel|valendo|vigente)(?: hoje)?|(?:ainda )?(?:esta |continua )?(?:valid[ao]|ativ[ao]|disponivel|valendo|vigente)(?: hoje)?)$`, "u");
const colloquialActive = new RegExp(`^(?:${subject} )?ainda (?:ta|esta)(?: valid[ao]| ${status})?(?: hoje)?$`, "u");
const asksBotoxBrand = /^(?:e )?qual (?:e )?a marca(?: do botox| da toxina(?: botulinica)?)?$/u;
const contextualDeadline = new RegExp(`^(?:(?:e |mas )?${duration}|tem prazo|e por tempo limitado|(?:vai )?(?:acabar|terminar|encerrar) ${time})$`, "u");
const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
  .replace(/^(?:(?:oi|ola|bom dia|boa tarde|boa noite|tudo bem)(?:[,!?.\s]+|$))+/u, "")
  .replace(/\b(dessa|desta)\b/gu, "da essa").replace(/\b(desse|deste)\b/gu, "do esse")
  .replace(/[,;.!?]+/gu, " ").replace(/\s+/gu, " ").trim().replace(/ (?:por favor|pfv)$/u, "");

function questionTexts(input: Record<string, unknown>) {
  const pending = Array.isArray(input.MENSAGENS_RECENTES_SEM_RESPOSTA) ? input.MENSAGENS_RECENTES_SEM_RESPOSTA : [];
  const target = input.MENSAGEM_ALVO && typeof input.MENSAGEM_ALVO === "object" ? [input.MENSAGEM_ALVO] : [];
  const messages = [...pending, ...target].map((message) => typeof message?.text === "string" ? message.text : "").filter(Boolean);
  if (messages.length) return messages;
  const conversation = Array.isArray(input.CONVERSA) ? input.CONVERSA : [];
  const last = conversation.findLast((message) => message?.role === "cliente" && typeof message.text === "string");
  return last ? [last.text as string] : [];
}

function promotionQuestions(messages: string[], offer: ReturnType<typeof pinkFridaySbcPromptOffer>, unit: string) {
  return messages.flatMap((message) => message.split(/[?\n]+/u))
    .filter((line) => !offer || aliceCampaignOpening(line, unit)?.key !== offer.key)
    .map(normalize).filter(Boolean);
}

const asksActive = (question: string) => activeOnly.test(question) || colloquialActive.test(question);
const asksDeadline = (question: string) => deadlineOnlyPatterns.some((pattern) => pattern.test(question));

function botoxPinkFridayBrandReply(input: unknown) {
  const offer = pinkFridaySbcPromptOffer(input);
  if (offer?.key !== "botox") return null;
  const prompt = input as Record<string, unknown>;
  const messages = questionTexts(prompt);
  if (classifyAliceHandoff({ unit: "SBC", incomingMessages: messages })) return null;
  const questions = promotionQuestions(messages, offer, String(prompt.UNIDADE));
  if (!questions.some((question) => asksBotoxBrand.test(question))) return null;
  const deadlineQuestion = (question: string) => asksDeadline(question) || contextualDeadline.test(question);
  const asksValidity = (question: string) => asksActive(question) || deadlineQuestion(question);
  if (!questions.every((question) => asksBotoxBrand.test(question) || asksValidity(question))) return null;
  // Só chega aqui quem veio pelo anúncio de Botox da Pink Friday, e para esse
  // lead a oferta continua vigente: a marca fica no presente e a validade não
  // repete um prazo encerrado.
  const brand = "A marca da toxina usada nessa oferta é Dysport.";
  if (!questions.some(asksValidity)) return brand;
  return `${adValidityReply(questions.some(deadlineQuestion), questions.some(asksActive))} ${brand}`;
}

function promotionQuestionReply(input: unknown, requireSameDayAd = false) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const prompt = input as Record<string, unknown>;
  if (prompt.UNIDADE !== "SBC" && prompt.UNIDADE !== "Osasco") return null;
  if (aliceChristmasPromptOffer(prompt)) return null;
  const messages = questionTexts(prompt);
  const campaignName = typeof prompt.CAMPANHA === "string" ? prompt.CAMPANHA : "";
  if (!messages.length || classifyAliceHandoff({ unit: "SBC", campaignName, incomingMessages: messages })) return null;
  const promotion = pinkFridaySbcPromptOffer(prompt);
  const sameDayAd = adReceivedToday(prompt);
  // A condição da oferta de origem vale para esse lead no dia da chegada e depois.
  const keepsCondition = pinkFridaySbcConditionActive(promotion, sameDayAd, pinkFridaySbcPromptNow(prompt));
  if (requireSameDayAd && !keepsCondition) return null;
  const context = JSON.stringify(prompt.CONVERSA || []);
  const hasPromotion = Boolean(promotion) || /\b(?:promocao|oferta|condicao promocional|valor promocional|preco promocional)\b/u.test(normalize(`${campaignName} ${context}`));
  const deadlineQuestion = (question: string) => asksDeadline(question) || (hasPromotion && contextualDeadline.test(question));
  const questions = promotionQuestions(messages, promotion, String(prompt.UNIDADE));
  if (!questions.length || !questions.every((text) => deadlineQuestion(text) || ((sameDayAd || promotion) && asksActive(text)))) return null;
  const reply = keepsCondition ? adValidityReply(questions.some(deadlineQuestion), true) : deadlineReply;
  return { reply, promotion };
}

export function sameDayAdPromotionReply(input: unknown) {
  return botoxPinkFridayBrandReply(input) || promotionQuestionReply(input, true)?.reply || null;
}

export function applySbcPromotionValidity(value: AiAssistantGeneration, input: unknown): AiAssistantGeneration {
  const answer = promotionQuestionReply(input);
  if (!answer) return value;
  const { reply, promotion } = answer;
  return { ...value, response: reply, messages: [reply], needsHuman: false, confidence: "high", usedKnowledge: [...value.usedKnowledge,
    promotion ? "business:pink-friday-sbc-2026" : "business:promotion-validity-sbc-v1"].slice(-12) };
}
