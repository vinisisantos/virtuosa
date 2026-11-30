import { ALICE_KNOWLEDGE } from "@/generated/alice-knowledge";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { PINK_FRIDAY_SBC_PRICES_HEADING, pinkFridaySbcPromptOffer } from "@/lib/pink-friday-sbc";

const volumeQuestion = "Você quer saber o valor do Glúteos Perfeitos de 60 ml ou de 120 ml?";
const priceQuestion = /^(?:e )?(?:qual (?:e )?o )?(?:valor|preco)(?: d[eo]sse (?:procedimento|protocolo)| do gluteos perfeitos)?$/u;
const volumeAnswer = /^(?:(?:o|de|quero o de|quanto custa o de|qual (?:o )?valor (?:do|de)) )?(60|120)(?: ?ml)?$/u;
const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
  .replace(/[!?.]+$/u, "").replace(/\s+/gu, " ").trim();

type Message = AliceAutonomousContext["messages"][number];

function acceptedAliceText(message?: Message) {
  return Boolean(message?.fromMe && !message.respondedBy && /^Alice(?: \(automação\))?$/iu.test(message.respondedByName || "")
    && message.type === "text" && ["sent", "delivered", "read", "played"].includes(message.status));
}

export function sbcPumpTablePrice(prices: string, volume: "60" | "120") {
  const regular = prices.split(PINK_FRIDAY_SBC_PRICES_HEADING)[0];
  const section = regular.split(/^## Exceções oficiais de SBC[^\n]*$/mu)[1]?.split(/^## /mu)[0];
  const line = section?.split("\n").find((entry) => entry.startsWith("- Glúteos Perfeitos Pump 60 ml:"));
  return line?.match(new RegExp(`\\bPump ${volume} ml: preço de tabela \\*\\*(R\\$ [\\d.]+,\\d{2})\\*\\*`, "u"))?.[1] || null;
}

export function sbcGluteosPriceReply(context: AliceAutonomousContext, pending: AliceAutonomousContext["messages"]) {
  if (context.handoffReason || context.prompt.ANEXOS_NAO_INTERPRETADOS || context.conversation.instance.unit !== "SBC"
    || pinkFridaySbcPromptOffer(context.prompt)?.key !== "endolaser"
    || pending.length !== 1 || pending[0].id !== context.source.id || context.source.type !== "text") return null;
  const latestTeamIndex = context.messages.findLastIndex((message) => message.fromMe);
  const latestTeam = context.messages[latestTeamIndex];
  if (!acceptedAliceText(latestTeam)) return null;
  const selectsVolume = latestTeam.body === volumeQuestion;
  const explanation = selectsVolume ? context.messages.slice(0, latestTeamIndex).findLast((message) => message.fromMe) : latestTeam;
  if (!explanation || !acceptedAliceText(explanation)) return null;
  const described = normalize(explanation.body);
  if (!/\bgluteos perfeitos\b/u.test(described) || /\b(?:pink friday|100 ?ml)\b/u.test(described)
    || !/\b60 ?ml\b/u.test(described) || !/\b120 ?ml\b/u.test(described)) return null;

  const request = normalize(context.source.body.trim());
  if (!selectsVolume) return priceQuestion.test(request) ? volumeQuestion : null;
  const volume = request.match(volumeAnswer)?.[1];
  if (volume !== "60" && volume !== "120") return null;
  const documents: readonly { path: string; content: string }[] = ALICE_KNOWLEDGE.documents;
  const price = sbcPumpTablePrice(documents.find(({ path }) => path === "knowledge/prices.md")?.content || "", volume);
  return price ? `O preço de tabela do Glúteos Perfeitos Pump de ${volume} ml em São Bernardo é ${price}. Se quiser, posso te ajudar a agendar uma avaliação gratuita.` : null;
}
