import { aliceCustomerBoundary } from "@/lib/ai-assistant/autonomy/customer-boundary";
import { classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { createHash } from "node:crypto";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { ALICE_AUTONOMY_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/policy";
import { sbcConversationPresentation } from "@/lib/ai-assistant/conversation-presentation";

function plain(text: string) {
  return text
    .normalize("NFD")
    .replace(/[\p{M}\p{Cf}*_]/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function isLipoOpening(body: string) {
  return /^(?:(?:ola|oi)[!,. ]+)?(?:eu )?vim pelo lipo laser (?:r\$ ?)?699(?:[,.]00)?[, .!]+(?:posso ter|gostaria de|quero) mais informacoes(?: sobre isso)?[?.! ]*$/u.test(plain(body));
}

export function sbcOpeningQuestion(body: string) {
  if (isLipoOpening(body)) return "Sobre o Lipo Laser, qual região você gostaria de tratar?";
  const text = plain(body).replace(/^(?:oi|ola)[!,. ]+/u, "").replace(/[?!. ]+$/u, "");
  if (/^(?:(?:eu )?vim pelos? gluteos perfeitos[, ]+(?:gostaria de saber mais|posso ter mais informacoes) sobre isso|quero mais informacoes sobre os gluteos perfeitos)$/u.test(text))
    return "Sobre o Glúteos Perfeitos, o que você gostaria de melhorar?";
  return null;
}

export const SHORT_LIPO_OPENING =
  "Oi! Sou a Alice, da Virtuosa de São Bernardo 😊 O Lipo Laser do anúncio custa R$ 699,00 por sessão e por região. Qual região você gostaria de tratar?";

export function sbcLipoTrial(context: AliceAutonomousContext) {
  const { source, conversation, messages, prompt, memoryRuntime } = context;
  if (
    conversation.instanceId !== ALICE_AUTONOMY_INSTANCE_ID ||
    prompt.UNIDADE !== "SBC" ||
    context.handoffReason ||
    context.bookingFollowup ||
    memoryRuntime?.guard.fear ||
    memoryRuntime?.guard.appointment ||
    prompt.ANEXOS_NAO_INTERPRETADOS ||
    prompt.DADOS_AGENDA_ATUAIS ||
    memoryRuntime?.guard.presentationAt ||
    sbcConversationPresentation(prompt)?.introduced ||
    source.type !== "text" ||
    source.quotedMessageId ||
    messages.length !== 1 ||
    messages[0].id !== source.id ||
    source.fromMe
  )
    return null;

  const campaign = plain(String(prompt.CAMPANHA ?? ""));
  if (!["", "lipo laser", "lipo laser 699", "lipo laser 699,00", "nao identificada"].includes(campaign)) return null;
  if (!isLipoOpening(source.body)) return null;
  const bucket = createHash("sha256")
    .update("lipo-sbc-v1:" + conversation.id)
    .digest()[0];
  return bucket < 128 ? ("short" as const) : ("control" as const);
}

const replies = {
  agenda: "Quer que eu confira os horários disponíveis para sua avaliação gratuita? 😊",
  name: "Se quiser seguir com a avaliação, posso conferir a disponibilidade de novo antes de reservar. Ficou alguma dúvida?",
  price: "Ficou alguma dúvida sobre o valor ou sobre o que está incluído? 😊",
  interest: "Se preferir, posso começar explicando como funciona a avaliação gratuita. Quer que eu te conte?",
};
export type ReturnTopic = keyof typeof replies;
export function returnMessage(topic: ReturnTopic) {
  return replies[topic];
}

type History = readonly { type: string; fromMe: boolean; body: string }[];
export function returnTopic(body: string, messages: History): ReturnTopic | null {
  const request = messages.filter((m) => !m.fromMe);
  if (
    !request.length ||
    request.some((m) => m.type !== "text" || aliceCustomerBoundary([m])) ||
    classifyAliceHandoff({ unit: "SBC", incomingMessages: request.map((m) => m.body) })
  )
    return null;
  const incoming = request.map((m) => plain(m.body));
  if (
    /^(?:nao\b|obrigad[ao]\b|obg\b|dispenso\b|agradeco\b|me cham\w* depois\b|depois eu vejo\b|talvez depois\b)/u.test(
      incoming.at(-1) ?? "",
    )
  )
    return null;
  if (
    !incoming.some((s) =>
      /\b(?:quero|interesse|informac\w+|gostaria|valor|quanto|preco|horario\w*|agendar|avaliacao|saber mais|vim pel\w+)\b/u.test(
        s,
      ),
    ) ||
    incoming.some(
      (s) =>
        /\b(?:nao (?:quero|estou interessad[ao]|tenho interesse|me (?:cham\w*|mand\w*)|posso|preciso|desejo)|sem interesse|agora nao|deixa pra la|vou pensar|vou ver|te aviso|entro em contato|desisti|cancel\w*|remarc\w*|reagend\w*|sair|pare|me tire|outro dia)\b/u.test(
          s,
        ) || /^nao[!., ]*$/u.test(s),
    )
  )
    return null;
  const text = plain(body).replace(/https?:\/\/\S+/gu, "");
  if (
    /confirm\w* (?:a |sua |a sua )?(?:presenca|avaliacao)|\b(?:agendada|agendado|marcada|marcado|reagendar|cancelar|reservado|reservada|te esperamos|retorno da equipe|atendimento humano)\b/u.test(
      text,
    )
  )
    return null;
  const question = text.match(/[^.!?]*\?/gu)?.at(-1);
  if (!question) return null;
  if (/\b(?:nome|chama|sobrenome)\b/u.test(question)) return "name";
  if (/\b(?:agenda\w*|marcar|avaliacao|horario\w*|dia|semana|periodo|sabado|manha|tarde|prefere vir)\b/u.test(question))
    return "agenda";
  if (/\b(?:valor\w*|preco|parcel\w*|pagamento)\b/u.test(question)) return "price";
  if (/\b(?:qual|quais|algum|alguma|prefere)\b/u.test(question) && /\b\d{1,2}(?:h\d{0,2}|:\d{2})\b/u.test(text))
    return "agenda";
  if (
    /\b(?:regiao|area|incomoda|objetivo|resultado|primeira vez|melhorar|tratar|busca|volume|interesse|flacidez|gordura localizada|celulite|medidas)\b/u.test(
      question,
    )
  )
    return "interest";
  return null;
}
