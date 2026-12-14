import { isOsascoFacialOffer, osascoFacialOpening, OSASCO_FACIAL_DOCUMENT } from "../../facial-osasco.ts";
import type { AliceAutonomousContext } from "./context";
import { facialPhotoDecision, FACIAL_PHOTO_QUESTION } from "./catalog-photos.ts";

export const FACIAL_GREETING = "Olá! Tudo bem? 😊 Sou a Alice, assistente virtual da Clínica Virtuosa de Osasco. Que bom que você se interessou pelo nosso Preenchimento Facial! 💗";
export const FACIAL_QUESTION = "Me conta, qual região você gostaria de valorizar com o preenchimento? Os lábios, as olheiras ou o bigode chinês? E o que mais te incomoda nessa região hoje?";

export function hasFacialOffer(context: AliceAutonomousContext) {
  const base = context.prompt.BASE_ALICE as { documents?: { source?: string }[] } | null;
  return isOsascoFacialOffer(context.prompt.UNIDADE, context.prompt.CAMPANHA)
    && Array.isArray(base?.documents) && base.documents.some(d => d?.source === OSASCO_FACIAL_DOCUMENT);
}

export function osascoFacialReply(context: AliceAutonomousContext): string[] | null {
  if (!hasFacialOffer(context) || context.handoffReason || context.bookingFollowup || context.memoryRuntime?.guard.fear
    || context.prompt.ANEXOS_NAO_INTERPRETADOS || context.source.type !== "text") return null;
  const history = (context.catalogHistory || context.messages).filter(m => !m.fromMe ||
    m.respondedByName !== "Automação de recepção" && !["failed", "error", "deleted"].includes(m.status));
  const pending = history.slice(history.findLastIndex(m => m.fromMe) + 1);
  if (pending.at(-1)?.id !== context.source.id) return null;
  const photos = facialPhotoDecision(context);
  if (photos && !photos.regions.length && !photos.hasOtherQuestions) return [FACIAL_PHOTO_QUESTION];
  if (pending.length !== 1 || !osascoFacialOpening(context.prompt.UNIDADE, context.source.body)) return null;
  if (context.memoryRuntime?.guard.appointment || context.prompt.DADOS_AGENDA_ATUAIS) return null;
  const introduced = context.memoryRuntime?.guard.presentationAt || context.prompt.APRESENTACAO_ALICE_ENVIADA
    || history.some(m => m.fromMe && m.respondedByName === "Alice" && /\bsou a alice\b/iu.test(m.body));
  return introduced ? [FACIAL_QUESTION] : [FACIAL_GREETING, FACIAL_QUESTION];
}
