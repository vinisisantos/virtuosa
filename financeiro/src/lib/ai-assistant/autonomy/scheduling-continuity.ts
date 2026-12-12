import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { aliceEvaluationAllowedPeriods } from "@/lib/ai-assistant/evaluation-offer-policy";
import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { getEvaluationScheduleUnitConfig } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { sbcSchedulingChoiceReply } from "@/lib/ai-assistant/sbc-scheduling-exchange";
import type { SchedulingState } from "@/lib/ai-assistant/scheduling-state";

const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}|\p{Cf}/gu, "").toLowerCase();
export const asksAboutPriceOrPayment = /\b(?:precos?|valor(?:es)?|orcamento|quanto (?:custa|fica|sai|e|que e)|parcel\w*|cartao|pagamento|pix|boleto|juros|desconto|(?:quantas|qtas) vezes|passar o calor)\b/u;

export function isSbcSchedulingPromptBody(body: string) {
  const text = normalize(body);
  return body.includes("?") && /\b(?:avaliacao|agendar|agendamento|horario|periodo)\b/u.test(text);
}

export function isAliceSbcSchedulingPrompt(message: { fromMe: boolean; body: string; respondedBy?: string | null;
  respondedByName?: string | null } | undefined) {
  return Boolean(message?.fromMe && !message.respondedBy && normalize(message.respondedByName || "") === "alice"
    && isSbcSchedulingPromptBody(message.body));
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
  const clinic = getEvaluationScheduleUnitConfig({ unit, instanceId: context.conversation.instance.id });
  if (!clinic) return null;
  const wantsAddress = /\b(?:endereco|localizacao|onde fica|(?:fica|ficam) (?:onde|aonde))\b/u.test(text);
  const savedChoiceReply = sbcSchedulingChoiceReply(state, context.source.id, now);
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
