import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { pinkFridaySbcOfferFromPrefilledMessage, pinkFridaySbcPromptOffer } from "@/lib/pink-friday-sbc";

const sessionDuration = /^(?:quanto tempo (?:e|dura) (?:a|uma) sessao|qual (?:e )?a duracao d[ae] (?:uma )?sessao)$/u;
const advertisedPhoto = /^(?:essa|esta|a) foto do anuncio (?:foram necessarias quantas sessoes|e de quantas sessoes)$/u;

export function sbcEndolaserAdReply(context: AliceAutonomousContext, pending: AliceAutonomousContext["messages"]) {
  if (context.handoffReason || context.prompt.ANEXOS_NAO_INTERPRETADOS || context.conversation.instance.unit !== "SBC"
    || pinkFridaySbcPromptOffer(context.prompt)?.key !== "endolaser" || pending.at(-1)?.id !== context.source.id
    || pending.some((message) => message.type !== "text")) return null;

  if (pending.length === 1 && pinkFridaySbcOfferFromPrefilledMessage(context.source.body, "SBC")?.key === "endolaser") {
    return "Oi! 😊 O Endolaser é feito com uma fibra fina que aplica o laser sob a pele. A fibra é introduzida por uma microincisão com anestesia local, sem uso de placas. O calor do laser atua sobre a gordura localizada na região tratada. Qual região você gostaria de avaliar?";
  }

  const questions = pending.flatMap(({ body }) => body.split(/[?\n]+/u))
    .map((text) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  if (!questions.length || !questions.every((question) => sessionDuration.test(question) || advertisedPhoto.test(question))) return null;
  return [
    questions.some((question) => sessionDuration.test(question)) && "Cada sessão pode durar de uma hora a uma hora e meia, conforme a região tratada.",
    questions.some((question) => advertisedPhoto.test(question)) && "O antes e depois do anúncio mostra o resultado de pelo menos cinco sessões. A quantidade de sessões para cada pessoa é definida na avaliação.",
  ].filter(Boolean).join("\n\n");
}
