import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { getEvaluationScheduleUnitConfigByUnit } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { isOsascoFacialOffer } from "../../facial-osasco.ts";
import { sbcLaserInstallmentTerms } from "@/lib/ai-assistant/alice-knowledge-selection";
import { isEvaluationLocationRequest } from "@/lib/ai-assistant/evaluation-reply-segments";
import { sbcConversationPresentation } from "@/lib/ai-assistant/conversation-presentation";
import { sbcOpeningQuestion } from "./sbc-return-policy.ts";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";

const normalize = (body: string) => body.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
  .replace(/[,:\s]+/gu, " ").trim()
  .replace(/^(?:(?:oi|ola|bom dia|boa tarde|boa noite|tudo bem|por favor|pfv|gostaria de saber|quero saber)(?: |$))+/u, "")
  .replace(/ (?:por favor|por fv|pfv|por gentileza)$/u, "");

const address = /^(?:a?onde (?:voces |vcs )?(?:ficam?|estao(?: localizad[oa]s)?|fica localizada)(?: a (?:clinica|unidade|virtuosa))?|(?:voces |vcs )?ficam? a?onde|qual (?:e )?(?:o |a )?(?:endereco|localizacao)(?: da (?:clinica|unidade))?)$/u;
const parking = /^(?:(?:voces |vcs |a clinica )?(?:tem|possuem|ha) )?(?:vaga de )?estacionamento(?: ai| na clinica)?$/u;
const free = /^(?:(?:a )?avaliacao (?:e (?:gratuita|gratis|paga|cobrada|sem custo)|tem (?:algum )?custo|custa quanto)|quanto (?:custa|e) (?:a )?avaliacao|(?:voces |vcs )?cobra[m]? (?:pela |a )avaliacao|qual (?:e )?o valor da avaliacao)$/u;
const payment = /^(?:(?:voce[s]? |vcs? )?(?:oferece[m]? parcelamento|tem parcelamento|parcela[m]?|aceita[m]? cartao(?: de credito)?|da (?:pra|para) parcelar|posso parcelar)(?: (?:para |pra |d)?o (?:procedimento|tratamento))?(?: no cartao)?|(?:quais (?:sao )?(?:as )?)?(?:formas|opcoes|condicoes) de pagamento|como (?:posso pagar|funciona o pagamento))$/u;

// Cada pergunta precisa caber na lista. Uma única dúvida técnica, preço ou condição individual exclui o bloco.
export function administrativeTopics(texts: string[]) {
  const topics = new Set<"address" | "parking" | "free" | "payment">();
  for (const text of texts.flatMap(body => body.split(/[?!.;\n]+/u)).map(normalize)) {
    if (!text) continue;
    for (const part of text.split(/ e (?=(?:tem |voces |vcs |qual |quais |a avaliacao |onde |estacionamento))/u)) {
      if (address.test(part) || isEvaluationLocationRequest(part)) topics.add("address");
      else if (parking.test(part)) topics.add("parking");
      else if (free.test(part)) topics.add("free");
      else if (payment.test(part)) topics.add("payment");
      else return null;
    }
  }
  return topics.size ? topics : null;
}

// A abertura deve ser integral. Nunca descartar uma pergunta ou condição adicional do lead.
function openingAndQuestions([first, ...rest]: string[]) {
  if (!first) return null;
  const [ad, ...tail] = first.split(/(?<=[?!])\s+(?=(?:qual|onde|aonde|endere[cç]o|localiza|como chegar|me (?:passa|manda|envia)))/iu);
  const followUp = sbcOpeningQuestion(ad);
  return followUp ? { followUp, questions: [...tail, ...rest] } : null;
}

/** Último recurso ao retomar um pedido de outro dia: quem pediu o endereço o recebe mesmo sem redação aceita. */
export function resumedAddressReply(context: AliceAutonomousContext) {
  if (context.handoffReason || context.memoryRuntime?.guard.fear || context.bookingFollowup || context.prompt.ANEXOS_NAO_INTERPRETADOS) return null;
  const unit = autonomousUnit(context.conversation.instance.id);
  const clinic = unit === context.prompt.UNIDADE ? getEvaluationScheduleUnitConfigByUnit(unit) : null;
  const pending = context.messages.slice(context.messages.findLastIndex(m => m.fromMe) + 1);
  if (!clinic || pending.at(-1)?.id !== context.source.id || pending.some(m => m.type !== "text")) return null;
  const text = pending.map(m => m.body).join(" ").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  if (!/\b(?:endereco|localizacao|onde (?:fica|voces|vcs))\b/u.test(text)) return null;
  const commitment = !context.memoryRuntime?.guard.appointment && !context.prompt.DADOS_AGENDA_ATUAIS && /\b(?:agendad[oa]|marcad[oa])\b/u.test(text);
  return [`Desculpe a demora para responder. A ${clinic.clinicName} fica na ${clinic.address}.\n📍 ${clinic.locationUrl}`,
    ...(commitment ? ["Por aqui não consigo ver o horário que você mencionou. Você conseguiu comparecer?"] : [])].join("\n\n");
}

export function administrativeReply(context: AliceAutonomousContext) {
  if (context.bookingFollowup || context.memoryRuntime?.guard.fear || context.prompt.ANEXOS_NAO_INTERPRETADOS
    || context.handoffReason === "clinical_safety" || context.source.type !== "text") return null;
  const unit = context.prompt.UNIDADE;
  if (unit !== "SBC" && unit !== "Osasco") return null;
  const clinic = autonomousUnit(context.conversation.instance.id) === unit ? getEvaluationScheduleUnitConfigByUnit(unit) : null;
  if (!clinic) return null;
  const history = context.catalogHistory || context.messages;
  const last = history.findLastIndex(m => m.fromMe && m.respondedByName !== "Automação de recepção"
    && ["sent", "delivered", "read", "played"].includes(m.status));
  const pending = history.slice(last + 1).filter(m => !m.fromMe);
  if (pending.at(-1)?.id !== context.source.id || pending.some(m => m.type !== "text" || !m.body.trim())) return null;
  const texts = pending.map(m => m.body);
  const opening = unit === "SBC" && last === -1 && !context.handoffReason && !context.prompt.DADOS_AGENDA_ATUAIS
    && !context.memoryRuntime?.guard.appointment && !pending.some(m => m.quotedMessageId) ? openingAndQuestions(texts) : null;
  const topics = administrativeTopics(opening?.questions ?? texts);
  if (opening && !topics?.has("address")) return null;
  if (!topics) return null;
  const replies = [];
  if (topics.has("free")) replies.push("A avaliação é gratuita e sem compromisso. 😊");
  if (topics.has("payment")) {
    if (isOsascoFacialOffer(unit, context.prompt.CAMPANHA)) return null;
    const terms = !context.handoffReason && sbcLaserInstallmentTerms(context.prompt);
    const card = terms
      ? `Para o Lipo Laser de tabela, é possível parcelar em ${terms} de crédito a partir de R$ 1.000,00. Abaixo desse valor, a parcela mínima costuma ser de R$ 100,00.`
      : "Você pode parcelar no cartão de crédito. O número de parcelas depende da oferta.";
    replies.push(card + " Também aceitamos Pix e débito. O boleto parcelado está sujeito à análise de crédito.");
  }
  if (topics.has("address")) replies.push("A " + clinic.clinicName + " fica na " + clinic.address + ".\n📍 " + clinic.locationUrl);
  if (topics.has("parking")) replies.push(unit === "SBC" ? "Temos três vagas em frente à clínica."
    : "Sobre o estacionamento em Osasco, a equipe da unidade precisa confirmar a disponibilidade.");
  if (opening) {
    if (!context.memoryRuntime?.guard.presentationAt && !sbcConversationPresentation(context.prompt)?.introduced)
      replies.unshift("Olá! Sou a Alice, da Clínica Virtuosa. 😊");
    replies.push(opening.followUp);
  }
  return replies.join("\n\n");
}
