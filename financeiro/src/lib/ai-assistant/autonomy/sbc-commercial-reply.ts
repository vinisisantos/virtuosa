import { sbcChristmasOfferFromOpening, aliceChristmasPromptOffer } from "@/lib/natal-sbc";
import { sbcConversationPresentation } from "@/lib/ai-assistant/conversation-presentation";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { pinkFridaySbcOfferFromPrefilledMessage, pinkFridaySbcPromptOffer } from "@/lib/pink-friday-sbc";
import { getEvaluationScheduleUnitConfig } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";

const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
const price = /\b(?:valor|preco|quanto|custa)\b/u;

export function sbcCommercialReply(context: AliceAutonomousContext) {
  if (context.prompt.UNIDADE !== "SBC" || context.bookingFollowup || context.prompt.ANEXOS_NAO_INTERPRETADOS
    || context.memoryRuntime?.guard.fear || context.handoffReason && context.handoffReason !== "model_requested") return null;
  const history = context.messages.filter(message => !message.fromMe || message.respondedByName !== "Automação de recepção");
  const pending = history.slice(history.findLastIndex(message => message.fromMe) + 1);
  if (pending.length !== 1 || pending[0].id !== context.source.id || context.source.type !== "text") return null;
  const text = normalize(context.source.body);
  if (/^(?:(?:a?onde (?:vcs|voces) (?:estao(?: localizad[oa]s)?|ficam))|(?:a?onde fica (?:a clinica|a unidade))|(?:qual (?:e )?o endereco(?: da clinica| da unidade)?))[?!., ]*$/u.test(text)) {
    const clinic = getEvaluationScheduleUnitConfig({ unit: "SBC", instanceId: context.conversation.instance.id });
    if (clinic) return `${clinic.clinicName} fica na ${clinic.address}.\n📍 ${clinic.locationUrl}`;
  }
  const christmas = aliceChristmasPromptOffer(context.prompt);
  if (christmas) {
    const opening = sbcChristmasOfferFromOpening(context.source.body, "SBC");
    // Primeira entrada isolada. Se já houve resposta ou o lead acrescentou uma dúvida,
    // a geração usa o histórico e a ficha da campanha para continuar o atendimento.
    if (opening?.name !== christmas.name || history.some(message => message.fromMe)
      || context.memoryRuntime?.guard.presentationAt || sbcConversationPresentation(context.prompt)?.introduced) return null;
    return `Oi! Tudo bem? Sou a Alice, da Virtuosa de São Bernardo. Vou te ajudar por aqui.\n\n${christmas.qualification}`;
  }
  const opening = pinkFridaySbcOfferFromPrefilledMessage(context.source.body, "SBC");
  if (opening?.key === "botox") {
    return "Oi! Sou a Alice, da Virtuosa de São Bernardo. Usamos Dysport no terço superior, que inclui as linhas da testa, entre as sobrancelhas e ao redor dos olhos. Quer que eu te ajude a encontrar um horário para uma avaliação gratuita?";
  }
  if (/^(?:ola[!,. ]+)?vim pela gordura localizada[, ]+posso ter mais informacoes sobre isso\??$/u.test(text)) {
    return "Oi! Sou a Alice, da Virtuosa de São Bernardo. A especialista pode avaliar a gordura localizada e orientar sobre as opções para a região que você deseja tratar. Qual região você gostaria de avaliar?";
  }
  if (price.test(text) && /\b(?:lip\s*up|liput|lipo(?: de)?)\s+(?:na |da )?papada\b/u.test(text)
    && !/\b(?:endolaser|combina|pacote|pix|parcela)\b/u.test(text)) {
    return "O Lip Up Papada custa R$ 799,00 em São Bernardo. Quer que eu te ajude a agendar uma avaliação gratuita?";
  }
  if (/^(?:(?:qual(?: e)? (?:o )?(?:valor|preco)|quanto (?:custa|fica)) (?:do endolaser )?(?:na|da|para a) papada)[?.! ]*$/u.test(text)
    && pinkFridaySbcPromptOffer(context.prompt)?.key === "endolaser") {
    return "O valor-base do Endolaser na papada é de R$ 499,90 em São Bernardo. O Lip Up Papada é outra opção e custa R$ 799,00. Quer que eu te ajude a agendar uma avaliação gratuita?";
  }
  if (/\b60\s*ml\b/u.test(text) && /\b(?:foto|fotos|antes e depois)\b/u.test(text)
    && /gl[uú]teo/iu.test(history.findLast(message => message.fromMe)?.body || "")) {
    return "Temos exemplos de antes e depois do Glúteos Perfeitos. As fotos do acervo não identificam quantos ml foram usados em cada caso. Elas mostram possibilidades de resultado, que variam conforme a pessoa e a quantidade escolhida. Quer conversar com a especialista em uma avaliação gratuita?";
  }
  return null;
}
