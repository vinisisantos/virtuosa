import { isAliceUnit } from "#lib/ai-assistant/scope";
import { sbcConversationPresentation } from "#lib/ai-assistant/conversation-presentation";
import type { AliceUnit } from "@/lib/ai-assistant/policy";

export function aliceUnitReply(unit: AliceUnit, prompt?: unknown) {
  const city = unit === "SBC" ? "São Bernardo do Campo" : "Osasco";
  const intro = sbcConversationPresentation(prompt)?.introduced === false ? "Olá! Sou a Alice, da Clínica Virtuosa. 😊\n\n" : "";
  return `${intro}Este canal atende apenas a unidade de ${city}. Como posso te ajudar por aqui? 😊`;
}

function normalized(text: string) {
  // Um link do Maps pode conter o endereço codificado.
  try { text = decodeURIComponent(text); } catch { /* Texto livre pode conter % sem codificação. */ }
  return text.normalize("NFD").replace(/[\p{Diacritic}\p{Cf}*_~]/gu, "").toLowerCase()
    .replace(/[+\s]+/gu, " ").trim();
}

const osasco = /\b(?:osasco|elo[yi] candido lopes|uwnrfmct4re3tqvxi|1an6grqskanzqcspj)\b/u;
const sbc = /\b(?:(?:sao|s\.?) *bernardo|s[. ]*b[. ]*c|nacoes unidas|p4uahqizonaze0dxa|5il189u4isd1ibhvs)\b/u;
const otherBranch = /\b(?:(?:outras?|ambas as|nossas|duas|mais de uma|demais|quais|qual das) (?:unidades?|filiais|filial)(?! de (?:botox|toxina|produto))|qual unidade (?:voce |vc )?prefere|temos (?:tambem |mais )?outra clinica|unidade em outra cidade)\b/u;

export function aliceMentionsOtherUnit(unit: unknown, messages: readonly string[]) {
  if (!isAliceUnit(unit)) return false;
  const text = normalized(messages.join(" "));
  return (unit === "SBC" ? osasco : sbc).test(text) || otherBranch.test(text);
}

// A cidade de origem da pessoa não define a unidade de atendimento.
export function asksAboutOtherUnit(unit: unknown, texts: readonly string[]) {
  if (!isAliceUnit(unit)) return false;
  const text = normalized(texts.join(" "))
    .replace(/\b(?:moro|resido|sou|venho|vou sair|trabalho|estou|to) (?:em|de|na|no|aqui em|da|do) (?:cidade de )?(?:osasco|(?:sao|s\.?) *bernardo(?: do campo)?|s[. ]*b[. ]*c)\b/gu, "");
  if (otherBranch.test(text)) return true;
  if (!(unit === "SBC" ? osasco : sbc).test(text)) return false;
  return /\b(?:unidade|clinica|endereco|localizacao|contato|telefone|whats(?:app)?|ficam?|tem|atendem?|atendimento|horarios?|vagas?|avaliacao|agendar|marcar|reagendar|remarcar|valor|preco|fazem|em|para|pra)\b|\?/u.test(text)
    || /^(?:osasco|(?:sao|s\.?) *bernardo(?: do campo)?|s[. ]*b[. ]*c)\.?$/u.test(text);
}

export function promptAsksAboutOtherUnit(prompt: Record<string, unknown>) {
  const pending = prompt.MENSAGENS_RECENTES_SEM_RESPOSTA;
  const messages = prompt.MENSAGEM_ALVO ? [prompt.MENSAGEM_ALVO]
    : Array.isArray(pending) && pending.length ? pending : [prompt.ULTIMA_MENSAGEM_CLIENTE];
  return asksAboutOtherUnit(prompt.UNIDADE, messages.map(item => typeof item?.text === "string" ? item.text : ""));
}

// Só dados que podem ir para o chat. A procedência interna das fichas comerciais pode citar ambas as unidades.
export function draftMentionsOtherUnit(unit: unknown, draft: { content: string; usage: unknown }) {
  const usage = draft.usage as { comparison?: { codex?: unknown; claude?: unknown }; sequence?: unknown } | null;
  const messages = [draft.content];
  for (const candidate of [usage?.comparison?.codex, usage?.comparison?.claude, usage?.sequence]) {
    if (!candidate || typeof candidate !== "object") continue;
    if ("response" in candidate && typeof candidate.response === "string") messages.push(candidate.response);
    if ("messages" in candidate && Array.isArray(candidate.messages)) {
      messages.push(...candidate.messages.filter((item): item is string => typeof item === "string"));
    }
  }
  return aliceMentionsOtherUnit(unit, messages);
}
