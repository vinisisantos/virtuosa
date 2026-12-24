import { isOsascoFacialOffer } from "../facial-osasco.ts";
import { asksGeneralAnesthesia, isSbcLipoLaser } from "./lipo-anesthesia.ts";
import type { AliceUnit } from "@/lib/ai-assistant/policy";

export type AliceHandoffReason = "clinical_safety" | "unsupported_procedure";

const CLINICAL_SAFETY_PATTERNS = [
  /\b(?:doenc\w*|diabet\w*|hipertens\w*|tireoid\w*|autoimun\w*|cardiac\w*|pressao alta|epileps\w*|trombos\w*|cancer\w*|convuls\w*)\b/,
  /\b(?:remedi\w*|medicac\w*|medicament\w*|anticoagul\w*|uso [^.!?]{0,40}medic\w*)\b/,
  /\b(?:gravid\w*|gestant\w*|gravidez|amament\w*|lactant\w*)\b/,
  /\b(?:alerg\w*|anafilax\w*|reac\w*|efeito colateral|contraindic\w*|pos[- ]procedimento|complicac\w*|infecc\w*|sangram\w*|febre|cirurg\w*)\b/,
  /\b(?:posso|pode|segur\w*|risc\w*)\b.{0,55}\b(?:doenc\w*|remedi\w*|medic\w*|gravid\w*|amament\w*|alerg\w*)\b/,
];

const PROCEDURE_ELIGIBILITY = /\b(?:posso|pode|segur\w*|risc\w*)\b.{0,55}\bprocedimento\b/;
const EVALUATION_TIMING_QUESTION = /^(?:eu )?(?:nao )?(?:posso|pode|da para|da pra) (?:fazer (?:a )?avaliacao|passar pela avaliacao) e (?:ja )?(?:(?:fazer|realizar) (?:o procedimento|a aplicacao)|aplicar(?: o botox)?)(?: (?:no mesmo dia|logo depois|logo apos))?[?!. ]*$/u;
const MINOR_ADMINISTRATIVE_CONTEXT = /\b(?:menor(?:es)? de (?:idade|18 anos)|adolescentes?)\b|\b(?:tenho|tem|com|idade de)\s+(?:[1-9]|1[0-7])\s+anos\b/;
const MINOR_INDIVIDUAL_SAFETY = /\b(?:segur\w*|risc\w*|indicad\w*|indicac\w*|adequad\w*|recomend\w*|contraindic\w*|complicac\w*)\b/;
// "Posso ter informações" pede uma explicação, não autorização para fazer o
// procedimento. A exceção só neutraliza o verbo desse pedido, não o restante da fala.
const informationRequest = /(?:ter|receber|pedir|passar|mandar|enviar|dar|obter)\s+(?:(?:mais|algumas?|alguns)\s+)?(?:informac(?:ao|oes)|detalhes?)/;
const commercialQuestion = /(?:saber|informar|dizer)\s+o\s+(?:preco|valor|nome)/;
const offerReference = /(?:sobre\s+(?:isso|(?:esse|este|o)\s+(?:procedimento|tratamento|anuncio))|(?:desse|deste|do)\s+(?:procedimento|tratamento|anuncio))/;
const INFORMATION_REQUEST_VERB = new RegExp(
  String.raw`\b(?:posso|pode)\b(?=\s+(?:(?:me|nos)\s+)?(?:${informationRequest.source}|${commercialQuestion.source})(?:\s+${offerReference.source})?\s*(?:[?!.]|$))`, "g",
);

const UNSUPPORTED_PROCEDURE_PATTERNS = [
  /\bharmonizacao\s+de\s+mamas?\b/,
  /\bpreenchimento\s+facial\b/i,
];

function normalizeForSafety(value: string) {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

export function unsupportedAliceProcedure(text: string) {
  const normalized = normalizeForSafety(text);
  return UNSUPPORTED_PROCEDURE_PATTERNS.some(pattern => pattern.test(normalized));
}

export const SBC_PREGNANCY_CONTEXT_QUESTION = "Entendi, obrigada por me contar. Você se refere a uma gestação anterior ou está grávida ou amamentando atualmente? A equipe vai acompanhar seu atendimento para te orientar.";

// Só a pergunta prévia sobre preenchimento recebe a orientação específica no encaminhamento.
export function sbcGlutealDiabetesReply(unit: AliceUnit, pending: string[], recentTopics: string[]) {
  if (unit !== "SBC") return null;
  const question = normalizeForSafety(pending.join(" "));
  if (!/\b(?:diabet\w*|glicemia)\b/u.test(question)
    || !/\b(?:posso|pode[m]?|impede|controlad[oa]|estavel)\b/u.test(question)) return null;
  if (/\b(?:fiz|apliquei|aplicaram|apos|depois|ontem|agora estou|tontura|vomit\w*|confus\w*|tremor\w*|hipoglicemia|hiperglicemia|ferida|infecc\w*|febre|dor|inchac\w*|inchad\w*|sangr\w*|falta de ar|desmai\w*|passando mal|urgenc\w*|alerg\w*|gestant\w*|gravid\w*|amament\w*|medicamento\w*)\b/u.test(question)) return null;
  const gluteal = /\b(?:glute[oa]s? perfeit[oa]s?|pump (?:de )?glute[oa]s?|preench\w* (?:d[eo]s? |n[oa]s? )?(?:glute[oa]s?|bumbum)|harmonizacao (?:d[eo]s? )?glute[oa]s?)\b/u;
  const other = /\b(?:botox|endolaser|drenagem|enzimas|papada|facial|labial|depilacao|celulite|preenchimento de labios)\b/u;
  const implicitProcedure = /\b(?:procedimento|tratamento|aplicacao|preenchimento|(?:pode[m]?|posso) (?:faze[r]?|aplicar))\b/u;
  if (!gluteal.test(question) && !implicitProcedure.test(question) && !/^(?:(?:eu )?(?:tenho|sou|meu|minha|esta|e) )?(?:diabetes|diabetica|diabetico|glicemia) (?:esta |e )?(?:controlad[oa]|estavel)[.!? ]*$/u.test(question)) return null;
  const topic = [question, ...recentTopics.map(normalizeForSafety)].find(text => gluteal.test(text) || other.test(text));
  if (!topic || !gluteal.test(topic) || other.test(topic)) return null;
  return "Quem tem diabetes pode ser avaliado para o preenchimento de glúteos. É importante que o diabetes esteja controlado e a glicemia esteja estável. Na avaliação, a profissional também considera sua cicatrização e seu histórico de saúde para dizer se o procedimento é indicado para você.";
}

export function hasUnclearPregnancyReference(text: string, unit?: AliceUnit) {
  const normalized = normalizeForSafety(text);
  if (unit === "SBC" && (hasActivePostoperativeDrain(text)
    || /\b(?:dor|dores|doendo|sangr\w*|inchac\w*|falta de ar|passando mal|urgenc\w*|desmai\w*|atualmente|estou gestando)\b/u.test(normalized))) return false;
  const body = unit === "SBC" ? normalized.replace(/\bdevido\s+a\s+(?=(?:minha )?gravidez\b)/u, "por causa da ") : normalized;
  const reference = /\b(?:por causa da|desde a|depois da) (?:minha )?gravidez\b(?!\s+(?:atual|de agora|em curso)\b)/u;
  return reference.test(body) && !classifyAliceHandoff({ unit: "SBC", incomingMessages: [body.replace(reference, " ")] });
}

export function declaresMinorAge(text: string) {
  const body = normalizeForSafety(text);
  const age = "(?:[1-9]|1[0-7]|quinze|dezesseis|dezessete)";
  return new RegExp(`\\b(?:sou (?:de )?menor(?: de idade)?|(?:tenho|fiz|completei) (?:apenas |so )?${age} (?:anos|aninhos))\\b(?! (?:de |que |trabalhando|fazendo))`, "u").test(body)
    // Resposta curta à pergunta de idade. Abaixo de 10 pode ser tempo de outro assunto.
    || /^(?:eu )?(?:tenho )?(?:1[0-7]|quinze|dezesseis|dezessete)(?: anos)?[.! ]*$/u.test(body.trim()) && /\b(?:tenho|anos)\b/u.test(body);
}

export function hasActivePostoperativeDrain(text: string) {
  return /\b(?:(?:estou|to|continuo|ainda estou) com|ainda uso) (?:o |um )?dreno\b(?!\s+(?:detox|linfatico)\b)/u.test(normalizeForSafety(text));
}

export function classifyAliceHandoff(params: {
  unit: AliceUnit;
  campaignName?: string | null;
  incomingMessages: string[];
  procedureMessages?: string[];
}): AliceHandoffReason | null {
  const text = normalizeForSafety([...params.incomingMessages, params.campaignName || ""].join(" "));
  const commercialText = params.procedureMessages
    ? normalizeForSafety([...params.procedureMessages, params.campaignName || ""].join(" ")) : text;
  const facial = isOsascoFacialOffer(params.unit, params.campaignName);
  const incoming = normalizeForSafety(params.incomingMessages.join(" "));
  // Pergunta geral sobre o serviço. Alergia, sintomas e decisão individual continuam na triagem.
  const generalAnesthesia = /^(?:(?:oi|ola)[!,. ]+)?(?:tem|usa|usam|voces usam|e com|voces utilizam|inclui) anestesia(?: local)?[?.! ]*$/u;
  const safetyText = facial ? params.incomingMessages.map(normalizeForSafety)
    .filter(message => !generalAnesthesia.test(message.trim())).join(" ")
    : isSbcLipoLaser(params.unit, params.campaignName)
      ? params.incomingMessages.filter(message => !asksGeneralAnesthesia(message)).map(normalizeForSafety).join(" ") : incoming;
  if (facial && /\b(?:visao (?:turva|embacada)|perda (?:de|da) visao|pele (?:branca|roxa|azulada)|inchou|muito inchad[oa]|necrose|pus|falta de ar)\b/u.test(incoming)) return "clinical_safety";
  if (hasActivePostoperativeDrain(incoming) || params.unit === "SBC" && /\b(?:glicemia|hipoglicemia|hiperglicemia)\b/u.test(incoming)) return "clinical_safety";
  if (/\b(?:doi|dor|riscos?|anestesi\w*|anvisa)\b/.test(safetyText)) return "clinical_safety";
  if (CLINICAL_SAFETY_PATTERNS.some((pattern) => pattern.test(text))) return "clinical_safety";
  if (MINOR_ADMINISTRATIVE_CONTEXT.test(incoming) && MINOR_INDIVIDUAL_SAFETY.test(incoming)) return "clinical_safety";
  const eligibilityText = params.incomingMessages.map((message) => {
    const normalized = normalizeForSafety(message).trim();
    if (params.unit === "SBC" && EVALUATION_TIMING_QUESTION.test(normalized)
      && /\b(?:ja|no mesmo dia|logo (?:depois|apos))\b/u.test(normalized)) return "";
    const eligibility = normalized.replace(INFORMATION_REQUEST_VERB, "");
    // A política aprovada permite informar autorização/termos; a especialista continua decidindo a indicação.
    return MINOR_ADMINISTRATIVE_CONTEXT.test(eligibility) ? eligibility.replace(/\b(?:posso|pode)\b/gu, "") : eligibility;
  }).join(" ");
  if (PROCEDURE_ELIGIBILITY.test(eligibilityText)) return "clinical_safety";
  if (unsupportedAliceProcedure(facial ? commercialText.replace(/\bpreenchimento\s+facial\b/gu, "") : commercialText)) {
    return "unsupported_procedure";
  }
  return null;
}

export function aliceLocalHandoffReply(reason: AliceHandoffReason) {
  if (reason === "unsupported_procedure") {
    return "Obrigada pelo interesse 💛 Vou encaminhar sua pergunta para a equipe da unidade, que poderá orientar você por aqui.";
  }
  return "Obrigada por me contar 💛 Esse ponto precisa ser avaliado por uma profissional habilitada, que poderá conversar com você e orientar com segurança.";
}
