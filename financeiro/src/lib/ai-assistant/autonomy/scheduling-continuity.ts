import { sbcConversationPresentation } from "@/lib/ai-assistant/conversation-presentation";
import { sbcOpeningQuestion } from "./sbc-return-policy.ts";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { aliceEvaluationAllowedPeriods } from "@/lib/ai-assistant/evaluation-offer-policy";
import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { getEvaluationScheduleUnitConfigByUnit } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { asksOnlyMissingBookingChoice, isSbcBookingChoiceClarification, sbcSchedulingChoiceReply } from "@/lib/ai-assistant/sbc-scheduling-exchange";
import { readSchedulingIntent, type SchedulingState } from "@/lib/ai-assistant/scheduling-state";
import { saoPauloDateKey } from "#lib/date-filter";
import { addDaysToDateKey } from "#lib/evaluation-availability";
import { evaluationTemporalReference } from "@/lib/ai-assistant/evaluation-reply-segments";
import { evaluationReplyAffirms } from "@/lib/ai-assistant/evaluation-confirmation";
import { aliceAutonomyOfferedSlots } from "@/lib/ai-assistant/autonomy/content-policy";

const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}|\p{Cf}/gu, "").toLowerCase();
export const asksAboutPriceOrPayment = /\b(?:precos?|valor(?:es)?|orcamento|quanto (?:custa|fica|sai|e|que e)|parcel\w*|cartao|pagamento|pix|boleto|juros|desconto|(?:quantas|qtas) vezes|passar o calor)\b/u;

export function isSbcSchedulingPromptBody(body: string) {
  const text = normalize(body);
  return body.includes("?") && /\b(?:avaliacao|agendar|agendamento|horario|periodo)\b/u.test(text);
}

export function isAliceSbcSchedulingPrompt(message: { fromMe: boolean; body: string; respondedBy?: string | null;
  respondedByName?: string | null } | undefined) {
  return Boolean(message?.fromMe && !message.respondedBy && normalize(message.respondedByName || "") === "alice"
    && (isSbcSchedulingPromptBody(message.body) || asksOnlyMissingBookingChoice(message.body)));
}

/** Falas de um mesmo bloco só completam a escolha quando todas respondem, em texto, ao que a Alice perguntou. */
export function answersSchedulingPrompt(history: AliceAutonomousContext["messages"], pending: AliceAutonomousContext["messages"]) {
  const prompt = history.findLast(message => message.fromMe);
  return pending.length > 0 && pending.length <= 8 && isAliceSbcSchedulingPrompt(prompt)
    && pending.every(message => !message.fromMe && message.type === "text" && !message.body.includes("?")
      && !asksAboutPriceOrPayment.test(normalize(message.body))
      && (!message.quotedMessageId || message.quotedMessageId === prompt?.messageId
        || isAliceSbcSchedulingPrompt(history.findLast(item => item.messageId === message.quotedMessageId))));
}

// A atendente pode complementar a oferta com as formas de pagamento. O aceite pode ser do boleto,
// por isso recuperamos uma pergunta de reserva, sem tratar esse bloco como autorização para gravar.
function beforePaymentDetails(history: AliceAutonomousContext["messages"], last: number) {
  let index = last;
  const author = history[last]?.respondedBy;
  while (author && index > 0 && last - index < 3) {
    const message = history[index];
    const text = normalize(message.body);
    const previous = history[index - 1];
    if (!previous.fromMe || previous.respondedBy !== author || !message.timestamp || !previous.timestamp
      || +history[last].timestamp - +previous.timestamp > 5 * 60_000
      || message.type !== "text" || !["sent", "delivered", "read", "played"].includes(message.status)
      || !/\b(?:parcel\w+|cartao|boleto|pix|credito)\b/u.test(text)
      || /[?]|\b(?:nao|agend\w*|cancel\w*|avaliacao|reserv\w*|horario|confirm\w*|remarc\w*)\b/u.test(text)
      || evaluationTemporalReference.test(text)) break;
    index--;
  }
  return history[index];
}

/** Uma resposta descartada nunca fornece o horário. Só a oferta recebida pode embasar a pergunta. */
export function recoverUnprovenBooking(context: AliceAutonomousContext, now: Date, state?: SchedulingState | null) {
  const unit = autonomousUnit(context.conversation.instance?.id);
  if (!unit || context.prompt.UNIDADE !== unit || context.handoffReason || context.bookingFollowup
    || context.memoryRuntime?.guard.fear || context.memoryRuntime?.guard.appointment || context.appointment
    || context.prompt.DADOS_AGENDA_ATUAIS || context.prompt.ANEXOS_NAO_INTERPRETADOS) return null;
  const history = context.catalogHistory || context.messages;
  const index = history.findLastIndex(m => m.fromMe);
  const offer = beforePaymentDetails(history, index);
  const replies = history.slice(index + 1);
  // Sem escolha de horário, a alternativa só pode partir de um pedido simples do lead.
  if (unit === "SBC" && !state && replies.length === 1 && replies[0].id === context.source.id
    && replies[0].type === "text" && !replies[0].quotedMessageId) {
    const body = replies[0].body;
    const initial = index < 0 && !context.memoryRuntime?.guard.presentationAt && !sbcConversationPresentation(context.prompt)?.introduced;
    const intro = initial ? "Olá! Sou a Alice, da Clínica Virtuosa. 😊\n\n" : "";
    const followUp = initial && sbcOpeningQuestion(body);
    if (followUp) return intro + followUp;
    if (/^(?:(?:oi|ola|bom dia|boa tarde|boa noite)[!,. ]+)?(?:eu )?(?:quero|queria|gostaria de|posso) (?:agendar|marcar) (?:uma |a |minha )?avaliacao(?: gratuita)?[?!. ]*$/u.test(normalize(body).trim()))
      return intro + "Qual dia e período você prefere para a avaliação gratuita?";
  }
  const weekdayOffer = offer?.respondedBy && /\b(?:temos|tenho) (?:horario )?disponivel (?:as|para as) /u.test(normalize(offer.body))
    && /\bpode ser\s*\?\s*$/u.test(normalize(offer.body)) && !offer.body.includes("/");
  if (!offer || !offer.timestamp || !["sent", "delivered", "read", "played"].includes(offer.status)
    || !weekdayOffer && !isSbcSchedulingPromptBody(offer.body) || isSbcBookingChoiceClarification(offer.body)
    || /\b(?:cancel\w*|remarc\w*|reagend\w*|confirmad\w*|reservad\w*|agendad\w*|nao|indisponivel|hoje|amanha)\b/u.test(normalize(offer.body))
    || !offer.respondedBy && !isAliceSbcSchedulingPrompt(offer)
    || +offer.timestamp > +now || +now - +offer.timestamp >= 86_400_000
    || !replies.length || replies.at(-1)?.id !== context.source.id
    || replies.some(m => m.type !== "text" || m.quotedMessageId && m.quotedMessageId !== offer.messageId)) return null;
  const partial = sbcSchedulingChoiceReply(state, context.source.id, now, offer.body);
  if (partial && isAliceSbcSchedulingPrompt(offer) && !replies.some(m => m.body.includes("?") || asksAboutPriceOrPayment.test(normalize(m.body)))) {
    return partial;
  }
  const affirmative = replies.map(m => normalize(m.body).replace(/[!.,]+/gu, " ").trim());
  if (!affirmative.every(text => evaluationReplyAffirms(text) || /^(?:ah sim|entao vou querer|estarei la)$/u.test(text))
    || !affirmative.some(evaluationReplyAffirms)) return null;
  let slots = aliceAutonomyOfferedSlots([offer.body], now, context.prompt);
  if (weekdayOffer) {
    const start = saoPauloDateKey(offer.timestamp);
    const days = Array.from({ length: 7 }, (_, offset) => addDaysToDateKey(start, offset));
    const { dayKey, time } = readSchedulingIntent(offer.body, days);
    if (!dayKey || !time) return null;
    slots = [dayKey + "T" + time];
  }
  if (slots.length !== 1) return null;
  const [date, time] = slots[0].split("T");
  const question = "Posso reservar sua avaliação para " + date.split("-").reverse().join("/") + " às " + time.replace(":", "h").replace(/h00$/u, "h") + "?";
  const allowed = aliceAutonomyOfferedSlots([question], now, context.prompt);
  return offer.body.includes(question) || allowed.length !== 1 || allowed[0] !== slots[0] ? null : question;
}

const schedulingTopic = /\b(?:agend\w*|marcar|remarc\w*|horarios?|horas?|avaliac\w*|datas?|quando|segunda|terca|quarta|quinta|sexta|sabados?|domingo|semana|manha|tarde|noite|hoje|amanha|periodo|dias?|vagas?|\d{1,2}\s*h\w*|\d{1,2}:\d{2}|\d{1,2}\/\d{1,2})\b/u;
// "Bom dia" e "boa tarde" citam dia e período sem tratar da agenda.
const greeting = /\b(?:bom\s+dia|boas?\s+(?:tarde|noite)s?)\b/gu;
const otherQuestion = /\?|^(?:e |mas )?(?:como|onde|qual|quais|quanto|quantas?|quantos|o que|porque|por que|queria (?:saber|ver)|tem)\b/u;

/** A pergunta de agenda só substitui a resposta quando a cliente está mesmo tratando da agenda. */
export function repliesAboutScheduling(context: AliceAutonomousContext) {
  const lastTeam = context.messages.findLastIndex((message) => message.fromMe);
  const pending = context.messages.slice(lastTeam + 1).filter((message) => !message.fromMe)
    .map((message) => normalize(message.body).replace(greeting, " ").trim());
  if (pending.some((text) => schedulingTopic.test(text) || /\b(?:endereco|localizacao)\b/u.test(text))) return true;
  // Vale a última pergunta da equipe: "Qual região?" depois de citar a avaliação não é conversa de agenda.
  // Pedidos sem interrogação ("me confirme um único horário") valem pela mensagem inteira.
  const team = normalize(context.messages[lastTeam]?.body || "").replace(greeting, " ");
  const asked = team.match(/[^.!?\n]+\?/gu)?.at(-1) || team;
  return schedulingTopic.test(asked) && !pending.some((text) => otherQuestion.test(text));
}

/** Continuidade sem opções numéricas; nunca interpreta mídia nem substitui atendimento clínico ou agenda existente. */
export function sbcSchedulingContinuityReply(context: AliceAutonomousContext, now = new Date(), state?: SchedulingState | null) {
  const unit = autonomousUnit(context.conversation.instance?.id);
  if (!unit || context.prompt.UNIDADE !== unit
    || context.handoffReason || context.bookingFollowup || context.memoryRuntime?.guard.fear
    || context.memoryRuntime?.guard.appointment || context.prompt.DADOS_AGENDA_ATUAIS) return null;
  const lastTeam = context.messages.findLastIndex((message) => message.fromMe);
  const pending = context.messages.slice(lastTeam + 1).filter((message) => !message.fromMe);
  if (!pending.length || pending.at(-1)?.id !== context.source.id
    || pending.some((message) => message.type !== "text" || !message.body.trim())) return null;
  const text = normalize(pending.map((message) => message.body).join("\n"));
  // A recuperação por modelo responde à dúvida comercial antes de retomar a agenda.
  if (asksAboutPriceOrPayment.test(text)
    || (context.prompt.ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE === true && /\b(?:promocao|oferta|vigente|validade)\b/u.test(text))) return null;
  const clinic = getEvaluationScheduleUnitConfigByUnit(unit);
  if (!clinic) return null;
  const wantsAddress = /\b(?:endereco|localizacao|onde fica|(?:fica|ficam) (?:onde|aonde))\b/u.test(text);
  const savedChoiceReply = sbcSchedulingChoiceReply(state, context.source.id, now, context.messages[lastTeam]?.body);
  if (savedChoiceReply) return wantsAddress ? `Ficamos na ${clinic.address}.\n\n${savedChoiceReply}` : savedChoiceReply;
  // Uma pergunta específica de horários deve receber opções da grade local, não perder suas preferências em um fallback.
  if (unit === "Osasco" && (!isAliceSbcSchedulingPrompt(context.messages[lastTeam])
    || !/^(?:de |a |pela |na parte da )?(?:manha|tarde|noite|segunda|terca|quarta|quinta|sexta|sabado)(?:[- ]feira)?[.! ]*$/u.test(text.trim()))) return null;
  const periods = aliceEvaluationAllowedPeriods(context.prompt, now);
  if (periods.size === 1) {
    const when = periods.has("morning") ? "de manhã" : periods.has("afternoon") ? "à tarde" : "à noite";
    const hasDay = /\b(?:segunda|terca|quarta|quinta|sexta|sabado|domingo|\d{1,2}\/\d{1,2})\b/u.test(text)
      && !/\bsegunda a sexta\b/u.test(text);
    const question = hasDay ? `Qual horário ${when} funciona para você nesse dia?` : `Qual dia funciona para você fazer a avaliação ${when}?`;
    return wantsAddress ? `Ficamos na ${clinic.address}.\n\n${question}` : question;
  }
  const question = /\b(?:durante a semana|dias uteis|segunda a sexta)\b/u.test(text)
    ? "Qual dia da semana e período ficam melhores para você fazer sua avaliação?"
    : /\bsabado\b/u.test(text) ? "Qual período do sábado fica melhor para você fazer sua avaliação?"
      : /\b(?:segunda|terca|quarta|quinta|sexta)(?:[ -]feira)?\b/u.test(text)
        ? "Qual período fica melhor para você fazer sua avaliação nesse dia?"
        : "Qual dia e período ficam melhores para você fazer sua avaliação?";
  return wantsAddress ? `Ficamos na ${clinic.address}.\n\n${question}` : question;
}
