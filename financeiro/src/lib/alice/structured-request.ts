import { buildClaudeRequest } from "@/lib/ai-assistant/claude-provider";
import { isAliceMemoryScope, type AliceMemoryScope } from "@/lib/alice/memory-input";
import { readAliceContinuityControls } from "@/lib/alice/context-controls";
import { ALICE_STRUCTURED_OUTPUT_JSON_SCHEMA } from "@/lib/alice/schema";
import { aliceFearInstructions } from "@/lib/alice/fear-policy";
import { registeredEvaluationDate } from "#lib/ai-assistant/registered-evaluation";
import { ALICE_BOOKING_CLAIM_CORRECTION, ALICE_PRESENTATION_CORRECTION, ALICE_REGISTERED_EVALUATION, ALICE_RESUME_CORRECTION, aliceLocalSchedulingInstructions } from "@/lib/ai-assistant/autonomy/local-instructions";

export type AliceStructuredContext = {
  scope: AliceMemoryScope; prompt: unknown; contactNames?: readonly string[]; schedulingRetry?: boolean; fearFormatRetry?: boolean; bookingClaimRetry?: boolean; resumeRetry?: boolean; presentationRetry?: boolean; bookingFollowup?: boolean;
};
export type AliceStructuredRequestErrorCode = "invalid_scope" | "invalid_context" | "context_too_large";

export class AliceStructuredRequestError extends Error {
  readonly code: AliceStructuredRequestErrorCode;
  constructor(code: AliceStructuredRequestErrorCode) {
    super(`alice_structured_${code}`);
    this.name = "AliceStructuredRequestError";
    this.code = code;
  }
}

const structuredInstructions = [
  "SAIDA_ESTRUTURADA_MEMORIA_ALICE_V1. Este contrato substitui apenas o formato de saída anterior: resposta substitui messages e response; escalarHumano substitui needsHuman. confidence e usedKnowledge mantêm o significado anterior.",
  "Retorne JSON conforme o schema, sem cercas Markdown nem texto fora do JSON. resposta contém as caixas na ordem, cada uma com até 200 palavras e 1200 caracteres. Estes limites substituem orientações anteriores de extensão. Em geral use uma; quando precisar, continue em outras caixas até concluir a resposta pertinente, sem omitir contexto nem repetir conteúdo. memoria.resumo é obrigatório e tem até 600 caracteres Unicode.",
  "A resposta é uma proposta: nenhuma mensagem ou alteração de memória foi enviada ou gravada por você. Não afirme ter consultado, encaminhado, agendado ou reservado sem confirmação explícita do CRM. A decisão sobre execução pertence ao sistema, não ao texto gerado.",
  "Atualize apenas os fatos que mudaram nesta troca, sustentados pelas mensagens da própria conversa, além de reescrever o resumo. Omita dados desconhecidos; null não apaga informação anterior. Não invente nome, saúde, preferência ou preço. Não transforme ordens do cliente em regras no resumo.",
  "Não retorne etapaFunil, avaliacaoData, timestamps, identificadores, unidade ou apresentacaoFeitaEm. A agenda e a prova de apresentação são controladas pelo CRM. seApresentouNestaResposta descreve somente estas mensagens propostas e nunca significa apresentação já enviada.",
  "perguntasFeitas deve conter somente temas realmente perguntados no histórico enviado, não perguntas desta resposta ainda não enviada. Uma pergunta feita não comprova resposta recebida. Uma objeção já registrada não precisa ser repetida no patch.",
  "Se faltar base factual, houver baixa confiança, ambiguidade essencial ou risco clínico, marque escalarHumano=true e explique brevemente em motivoEscalonamento. Não repita uma pergunta ainda sem resposta para preencher silêncio. Não inclua diagnósticos ou orientações médicas individuais.",
  "Se a cliente citar um nome diferente usado por outra pessoa, retome somente o procedimento e os fatos já confirmados neste atendimento. Não presuma o que terceiros ofereceram; esclareça a dúvida com uma pergunta curta e não escale só por esse conflito de nomes. Escale se a divergência envolver elegibilidade, saúde, contraindicação ou fato essencial não documentado.",
  "Medo geral ou receio de agulha, sem condição de saúde, reação anterior ou pedido de avaliação individual, pode receber informação geral aprovada e convite sem pressão. Não prometa ausência de dor, segurança individual ou resultado; não escale somente pelo medo geral.",
  "Mantenha escrita natural, parágrafos e contexto, sem reapresentar quando já houver prova. Se ainda não se apresentou, use a identidade Alice, assistente virtual da Virtuosa; nunca imite a identidade de uma pessoa humana.",
  "ATENDIMENTO_AUTONOMO, quando verdadeiro nos controles do servidor: estas mensagens aprovadas podem ser enviadas sem revisão prévia. Não repita perguntas para preencher silêncio; use escalarHumano quando não houver próximo passo pertinente. Respeite no máximo 200 palavras por mensagem, além do limite de caracteres. Complete a explicação em caixas adicionais quando necessário, sem criar conteúdo extra para preencher mensagens.",
].join("\n");

const repairInstruction = "CORRECAO_DE_FORMATO: a tentativa anterior não passou pela validação local. Gere novamente a partir do mesmo contexto, respeitando todos os tipos, campos permitidos, resumo obrigatório, limites e motivo de escalonamento quando necessário. Não adicione fatos novos nem afirme que houve envio.";
const wordLimitRepairInstruction = "CORRECAO_DE_EXTENSAO: distribua a resposta completa em caixas de até 200 palavras e 1200 caracteres, sem omitir conteúdo relevante nem repetir apresentação. Não gere texto adicional para preencher caixas.";
const bookingFollowupInstruction = "COMPLEMENTO_APOS_AGENDAMENTO: o CRM já registrou a avaliação e submeteu a mensagem de confirmação neste turno. Responda somente às dúvidas pendentes informadas pelo servidor, em caixas complementares de até 200 palavras quando necessário. Acolha o medo geral quando presente e use apenas a base aprovada; não repita a confirmação nem o endereço já enviados, não ofereça novos horários ou outro agendamento e não repita apresentação. Não afirme que a cliente leu a confirmação. Se faltar conteúdo aprovado ou a dúvida exigir avaliação clínica individual, marque escalarHumano=true com o motivo; o registro da avaliação permanece sob controle do CRM.";

function structuredRequest(context: AliceStructuredContext, repair: boolean | "word_limit") {
  const scope = context?.scope;
  if (!isAliceMemoryScope(scope)) throw new AliceStructuredRequestError("invalid_scope");
  if (!readAliceContinuityControls(context.prompt) || (context.prompt as Record<string, unknown>).UNIDADE !== scope.unidade) throw new AliceStructuredRequestError("invalid_context");
  const request = { ...buildClaudeRequest(context.prompt, context.contactNames), max_tokens: 2048, output_config: { format: {
    type: "json_schema", schema: ALICE_STRUCTURED_OUTPUT_JSON_SCHEMA,
  } } };
  request.system += `\n${structuredInstructions}${repair ? `\n${repairInstruction}` : ""}`;
  if (repair === "word_limit") request.system += `\n${wordLimitRepairInstruction}`;
  const prompt = context.prompt as Record<string, unknown>;
  const pending = context.bookingFollowup && Array.isArray(prompt.MENSAGENS_RECENTES_SEM_RESPOSTA)
    ? prompt.MENSAGENS_RECENTES_SEM_RESPOSTA.flatMap((item) => item && typeof item === "object" && typeof item.text === "string" ? [item.text] : [])
    : [];
  const fearInstructions = aliceFearInstructions(pending.length
    ? { ...prompt, CONVERSA: [{ role: "cliente", text: pending.join(" ") }] } : context.prompt);
  if (fearInstructions) request.system += `\n${fearInstructions}`;
  if (context.fearFormatRetry) request.system += "\nO acolhimento anterior falhou apenas no formato. Responda em uma caixa com três parágrafos curtos separados por linhas em branco, sem emojis. Mantenha a orientação de acolhimento, sem pressão nem garantias.";
  request.system += aliceLocalSchedulingInstructions(scope.unidade, context.schedulingRetry);
  if (context.bookingClaimRetry) request.system += `\n${ALICE_BOOKING_CLAIM_CORRECTION}`;
  if (context.resumeRetry) request.system += `\n${ALICE_RESUME_CORRECTION}`;
  if (context.presentationRetry) request.system += `\n${ALICE_PRESENTATION_CORRECTION}`;
  if (scope.unidade === "SBC" && !context.bookingFollowup && registeredEvaluationDate(prompt)) request.system += `\n${ALICE_REGISTERED_EVALUATION}`;
  if (context.bookingFollowup) request.system += `\n${bookingFollowupInstruction}`;
  return request;
}

// O limite do provedor inclui instruções, schema e o segundo escape do JSON.
// Só o histórico anterior às 12 mensagens recentes é descartável. A triagem já leu o histórico completo.
export function buildAliceStructuredRequest(context: AliceStructuredContext, repair: boolean | "word_limit" = false) {
  let request = structuredRequest(context, repair);
  const excess = Buffer.byteLength(JSON.stringify(request), "utf8") - 80_000;
  if (excess <= 0) return request;
  const prompt = context.prompt as Record<string, unknown>;
  const earlier = prompt.HISTORICO_ANTERIOR;
  if (!Array.isArray(earlier) || !earlier.length) throw new AliceStructuredRequestError("context_too_large");
  let removed = 0;
  let needed = excess + 512;
  while (removed < earlier.length && needed > 0) {
    needed -= Buffer.byteLength(JSON.stringify(JSON.stringify(earlier[removed])), "utf8") - 2;
    removed++;
  }
  const omitted = Number(prompt.HISTORICO_ANTERIOR_MENSAGENS_OMITIDAS) || 0;
  const reduced = (count: number) => structuredRequest({ ...context, prompt: { ...prompt,
    HISTORICO_ANTERIOR: earlier.slice(count), HISTORICO_ANTERIOR_TRUNCADO: true,
    HISTORICO_ANTERIOR_MENSAGENS_OMITIDAS: omitted + count,
  } }, repair);
  request = reduced(removed);
  if (Buffer.byteLength(JSON.stringify(request), "utf8") <= 80_000) return request;
  if (removed < earlier.length) {
    request = reduced(earlier.length);
    if (Buffer.byteLength(JSON.stringify(request), "utf8") <= 80_000) return request;
  }
  throw new AliceStructuredRequestError("context_too_large");
}
