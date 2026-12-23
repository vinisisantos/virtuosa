import { findQuotedMessage, mentionsOtherTreatment, pointsToQuotedMessage, procedureNamedInMessage } from "#lib/ai-assistant/quoted-message";

type Message = { id: string; body: string; fromMe: boolean; status: string; timestamp: Date; type?: string;
  messageId?: string; quotedMessageId?: string | null };

const DAY_MS = 24 * 60 * 60_000;
const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase()
  .replace(/[^\p{L}\p{N}?]+/gu, " ").replace(/\s+/gu, " ").trim();
const agrees = /^(?:(?:sim|claro|com certeza|quero|eu quero|gostaria|tenho interesse|vamos)(?: |$))+(?:sim |por favor |agendar |marcar )*$/u;
const invitesToEvaluation = /\b(?:agendar|marcar|avaliacao)\b[^?]*\?/u;
const changedMind = /\b(?:nao (?:quero|tenho interesse|gostei|e esse|esse)|desisti|outr[oa]s?|tambem|trocar|mudei|mudar|em vez|ao inves)\b/u;
const received = (message: Message) => ["sent", "delivered", "read", "played"].includes(message.status);
const isText = (message: Message) => !message.type || message.type === "text";

/** A mensagem a que a cliente responde: a que ela marcou ou o último bloco da clínica. */
function answeredText(messages: readonly Message[], index: number) {
  const reply = messages[index];
  if (reply.quotedMessageId) {
    const quoted = findQuotedMessage(reply, messages);
    return quoted?.fromMe && isText(quoted) && received(quoted) ? quoted.body : null;
  }
  const last = messages.slice(0, index).findLastIndex(message => message.fromMe);
  if (last < 0) return null;
  const first = messages.slice(0, last).findLastIndex(message => !message.fromMe) + 1;
  return messages.slice(first, last + 1).filter(message => isText(message) && received(message)).map(message => message.body).join("\n");
}

/**
 * A fala em que a cliente aceitou o tratamento do próprio anúncio depois de a clínica
 * apresentá-lo pelo nome. Cobre conversas longas, em que a abertura "vim pelo…" já saiu
 * do trecho lido. Dúvida, negativa ou outro tratamento depois do aceite volta a perguntar.
 */
export function acceptedCampaignMessage<T extends Message>(messages: readonly T[], offerIndex: number, procedure: string): T | null {
  const offer = messages[offerIndex];
  if (!procedure || !offer) return null;
  for (let index = offerIndex - 1; index >= 0; index--) {
    const reply = messages[index];
    if (reply.fromMe || !isText(reply)) continue;
    if (offer.timestamp.getTime() - reply.timestamp.getTime() >= DAY_MS) return null;
    const presented = answeredText(messages, index);
    const accepted = presented && procedureNamedInMessage(presented, [procedure])
      && (pointsToQuotedMessage(reply.body) || agrees.test(`${normalize(reply.body)} `) && invitesToEvaluation.test(normalize(presented)));
    if (accepted) return reply;
    if (mentionsOtherTreatment(reply.body, procedure) || changesProcedure(reply.body)) return null;
  }
  return null;
}

/** "Outro" e "também" sobre dia ou horário são negociação da agenda, não mudança de tratamento. */
function changesProcedure(body: string) {
  const text = normalize(body);
  return changedMind.test(text) && !/\b(?:dia|hora|horarios?|hoje|hj|amanha|semana|mes|manha|tarde|noite|segunda|terca|quarta|quinta|sexta|sabado)\b/u.test(text);
}
