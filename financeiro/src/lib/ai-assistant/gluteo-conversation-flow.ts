import { explicitAliceTopic } from "@/lib/ai-assistant/promotion-validity";
import { isAliceUnit } from "#lib/ai-assistant/scope";
import { sbcConversationPresentation } from "@/lib/ai-assistant/conversation-presentation";
import { readAliceContextDialogue, readAliceContinuityControls } from "@/lib/alice/context-controls";
import { isSbcSubtleVolume } from "@/lib/alice/sbc-volume-preference";

const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const volumeQuestion = "Me conta, você busca um ganho de volume médio ou grande, mais marcante?";

// "Grande mais marcante" e "de médio a grande" são respostas completas, mesmo com dois níveis juntos.
const levelAnswer = /^(?=.*\b(?:medi[oa]|moderad[oa]|grande|maior|marcante|discret[oa]|pequen[oa]|sutil|natural|proporcional)\b)(?:(?:eu|quero|queria|prefiro|busco|gostaria|acho|seria|pode|ser|que|fique|sim|oi|um|uma|uns|algo|mais|bem|de|do|da|para|pra|pro|a|ao|o|e|no|na|com|ganho|volume|resultado|bumbum|marcado|medi[oa]|moderad[oa]|grande|maior|marcante|discret[oa]|pequen[oa]|sutil|natural|proporcional|k+|rs+|por favor|obrigad[oa]|nao|nem|talvez|ou)(?:\s+|$))+$/u;
const isLevelAnswer = (text: string) => levelAnswer.test(text.replace(/[^\p{L}\s]+/gu, " ").replace(/\s+/gu, " ").trim());
const asksVolume = (text: string) => /\b(?:medio|moderado)\b/u.test(text) && /\b(?:grande|maior|marcante)\b/u.test(text) && text.includes("?");

export function sbcGluteoConversationFlow(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const prompt = input as Record<string, unknown>;
  if (!isAliceUnit(prompt.UNIDADE)) return null;
  const dialogue = readAliceContextDialogue(input);
  const campaign = typeof prompt.CAMPANHA === "string" ? prompt.CAMPANHA : "";
  const lastClient = dialogue.findLast((item) => item.role === "cliente");
  if (!/\bgluteos?\b/u.test(normalize(campaign || lastClient?.text || ""))) return null;

  const team = dialogue.filter((item) => item.role === "atendente");
  const { introduced, introduction } = sbcConversationPresentation(input)!;
  const clientMessages = dialogue.filter((item) => item.role === "cliente");
  // Uma campanha antiga não invalida uma mudança de assunto ou correção de objetivo.
  const correction = clientMessages.findLastIndex(item => {
    const text = normalize(item.text);
    const topic = explicitAliceTopic(text);
    return Boolean(topic && topic !== "Glúteo Perfeito")
      || /\b(?:nao (?:quero|busco|preciso de) (?:mais )?(?:ganhar |aumentar |aumento de |ganho de )?volume|sem (?:ganho de )?volume)(?:$|[.,!?]|\s+(?:quero|prefiro|e sim|so|apenas|mas))|\b(?:so|apenas|somente) (?:a )?flacidez\b/u.test(text);
  });
  const relevant = clientMessages.slice(correction + 1);
  const subtle = (text: string) => isSbcSubtleVolume(text, prompt.UNIDADE, campaign);
  const preference = relevant.findLast((item) => {
    if (subtle(item.text)) return true;
    const text = normalize(item.text);
    return /\b(?:medio|moderado|grande|maior|marcante|discreto|pequeno|sutil|natural)\b/u.test(text)
      && (/\b(?:volum\w*|bumbum|resultado|ganho)\b/u.test(text) || isLevelAnswer(text));
  });
  // Uma negação ou dúvida mais recente não confirma a preferência anterior.
  const volumeKnown = preference ? subtle(preference.text) || !/\b(?:nao|nem|talvez|duvida|ou)\b|\?/u.test(normalize(preference.text))
    : correction < 0 && Boolean(readAliceContinuityControls(input)?.resultLevelKnown);
  const hasVolumeGoal = Boolean(preference || relevant.some((item) => /\b(?:volum\w*|aument\w*|projecao)\b/u.test(normalize(item.text))));
  const asked = dialogue.findIndex((item) => item.role === "atendente" && asksVolume(normalize(item.text)));
  const awaitingVolume = asked >= 0 && dialogue.at(-1)?.role === "atendente";
  // A pergunta é feita uma vez. Se a resposta não foi reconhecida, o modelo lê a fala em vez de perguntar de novo.
  const volumeAnswered = !volumeKnown && asked >= 0 && dialogue.slice(asked + 1).some((item) => item.role === "cliente" && item.text.trim());
  const pending = Array.isArray(prompt.MENSAGENS_RECENTES_SEM_RESPOSTA) ? prompt.MENSAGENS_RECENTES_SEM_RESPOSTA : [];
  const target = prompt.MENSAGEM_ALVO && typeof prompt.MENSAGEM_ALVO === "object" ? prompt.MENSAGEM_ALVO : null;
  const questions = [...pending, ...(target ? [target] : [])]
    .map((item) => item && typeof item.text === "string" ? item.text : "");
  if (!questions.length) questions.push(lastClient?.text || "");
  const directQuestion = questions.some((text) => {
    const normalized = normalize(text);
    return /\b(?:preco|valor|quanto|custa|duracao|pagamento|pagar|pix|boleto|cartao|parcel\w*|marca|produto|composicao|como funciona)\b/u.test(normalized)
      || (/\?/u.test(normalized) && !/vim pel[oa]|mais informacoes sobre isso/u.test(normalized));
  });
  return { introduced, volumeKnown, needsVolumeDiscovery: hasVolumeGoal && !volumeKnown && !volumeAnswered, volumeAnswered, awaitingVolume, directQuestion, introduction, volumeQuestion };
}

export function sbcGluteoFlowInstructions(input: unknown) {
  const flow = sbcGluteoConversationFlow(input);
  if (!flow) return null;
  return [
    "Fluxo de Glúteos da campanha, com prioridade sobre o convite genérico após a queixa.",
    "Uma recepção institucional automática não é apresentação pessoal da Alice. Considere apenas mensagens realmente enviadas pela equipe, nunca rascunhos.",
    flow.introduced ? "A Alice já se apresentou no contexto. Não se apresente novamente." : "A Alice ainda não se apresentou. A primeira mensagem deve apenas apresentá-la como atendente da Virtuosa, que dará seguimento ao atendimento. Use [pessoa] como vocativo, sem inventar nome.",
    flow.volumeKnown
      ? "A cliente já descreveu o volume desejado. Não pergunte novamente. Explique brevemente como a oferta documentada pode se relacionar ao volume e às demais queixas informadas, sem prometer resultado ou indicação individual; só depois dessa explicação convide para avaliação, se apropriado."
      : flow.volumeAnswered
        ? "A pergunta sobre volume médio ou grande já foi feita e a cliente respondeu depois dela. Não repita a pergunta. Interprete o que ela disse com as próprias palavras dela e continue: responda à dúvida atual ou explique brevemente como a oferta documentada se relaciona ao objetivo, sem prometer resultado ou indicação individual; só depois dessa explicação convide para avaliação, se apropriado. Se ela mudou de objetivo, siga o objetivo novo."
      : flow.needsVolumeDiscovery
        ? "O volume desejado ainda não foi informado. Primeiro pergunte se busca volume médio ou grande/mais marcante e aguarde a resposta. Não explique produto, marca, composição, benefícios ou quantidades e não convide para agendamento nesta etapa. Não volte a perguntar qual queixa priorizar quando ela já informou volume e flacidez."
        : "Ainda não foi informado interesse em ganho de volume. Não presuma esse objetivo; considere a queixa real da cliente e, se ela ainda não contou, pergunte o que deseja melhorar.",
    "Se houver pergunta direta, responda primeiro com a base aprovada sem ignorá-la; depois retome a etapa pendente sem convite prematuro. Encaminhamento clínico sempre prevalece.",
    "Quando apresentação e pergunta forem necessárias, retorne duas mensagens separadas em messages, para seleção e envio manual. Nunca inclua travessão ou dois-pontos artificiais.",
  ].join("\n");
}
