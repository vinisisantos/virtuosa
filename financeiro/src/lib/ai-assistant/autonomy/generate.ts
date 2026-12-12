import { buildClaudeRequest, serializeAutonomousClaudeRequest } from "@/lib/ai-assistant/claude-provider";
import { parseGeneration, normalizeAiAssistantMessageLayout } from "@/lib/ai-assistant/provider";
import { personalizeAiAssistantResponse } from "@/lib/ai-assistant/privacy";
import { isSbcOpeningSequenceContext } from "@/lib/ai-assistant/message-sequence";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { ALICE_AUTONOMY_MODEL, aliceAutonomyCostMicroUsd, aliceAutonomyResponseClaimsBooking } from "@/lib/ai-assistant/autonomy/policy";
import { generateAliceStructuredReply } from "@/lib/alice/structured-generation";
import type { AliceStructuredOutput } from "@/lib/alice/schema";
import { aliceFearInstructions } from "@/lib/alice/fear-policy";
import { SBC_SCHEDULING_RETRY_INSTRUCTIONS } from "@/lib/ai-assistant/sbc-attendance-hours";
import { splitAliceMessageParts } from "@/lib/alice/message-parts";

export type AutonomousGeneration = {
  messages: string[]; needsHuman: boolean; model: string; inputTokens: number; outputTokens: number;
  cacheReadInputTokens: number; cacheCreationInputTokens: number; costMicroUsd: number; generationMs: number;
  usageRecorded: boolean;
  proposal?: AliceStructuredOutput;
  generationFailure?: string;
};

export async function generateAliceAutonomousReply(context: AliceAutonomousContext, fetcher = fetch,
  signal?: AbortSignal): Promise<AutonomousGeneration> {
  if (context.memoryRuntime) {
    const generated = await generateAliceStructuredReply({ scope: context.memoryRuntime.scope, prompt: context.prompt,
      schedulingRetry: context.schedulingRetry, bookingFollowup: context.bookingFollowup }, { fetcher, signal });
    const { model, inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, generationMs, usageRecorded, knownCostMicroUsd } = generated.metrics;
    const metrics = { model, inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens,
      generationMs: Math.ceil(generationMs), usageRecorded, costMicroUsd: knownCostMicroUsd };
    if (generated.status !== "draft") return { ...metrics, messages: [], needsHuman: true, generationFailure: generated.reason };
    try {
      const proposal = generated.proposal;
      const normalized = normalizeAiAssistantMessageLayout({ response: proposal.resposta[0], messages: proposal.resposta,
        confidence: proposal.confidence, needsHuman: proposal.escalarHumano, usedKnowledge: proposal.usedKnowledge }, true, context.prompt, true);
      const messages = splitAliceMessageParts(normalized.messages.map((message) => personalizeAiAssistantResponse(message, context.contactName)));
      return { ...metrics, messages, needsHuman: normalized.needsHuman,
        proposal: { ...proposal, resposta: messages } };
    } catch { return { ...metrics, messages: [], needsHuman: true, generationFailure: "formatting_requires_review" }; }
  }
  const request = buildClaudeRequest(context.prompt);
  request.system += "\nATENDIMENTO AUTÔNOMO: as mensagens válidas serão enviadas pelo sistema. Use uma ou no máximo duas mensagens, cada uma com até 1.200 caracteres. "
    + "Neste canal a autorização de envio já existe, mas não há revisão humana prévia: as referências anteriores a envio manual pertencem somente ao comparador de sugestões. "
    + "Não repita perguntas já enviadas que ainda aguardam a cliente; nesse caso indique needsHuman=true em vez de enviar uma cobrança ou preencher silêncio. "
    + "Não diga que consultou alguém, encaminhou, anotou ou agendou sem uma confirmação explícita do sistema. "
    + "A agenda só é registrada pelo fluxo do CRM após escolha inequívoca; nunca diga que reservou por conta própria. "
    + "Apresente-se como Alice, assistente virtual da Virtuosa, quando ainda não houver apresentação. Não imite a identidade de uma atendente humana. "
    + "Se não tiver base factual, se houver ambiguidade ou orientação clínica, marque needsHuman=true. Escreva somente a próxima etapa pertinente.";
  if (context.prompt.UNIDADE === "Osasco") {
    request.system += "\nA unidade desta caixa é Osasco. As fichas de anúncios, procedimentos e condições comerciais são as mesmas de SBC. Use os dados locais para atendimento presencial. Se DADOS_AGENDA_ATUAIS indicar uma avaliação, responda ao pedido atual e conserve a reserva até uma alteração registrada pelo CRM. Consulte somente HORARIOS_OSASCO para oferecer até três horários futuros compatíveis, com data DD/MM/AAAA e hora. Considere todas as mensagens recentes e respeite o dia, período ou faixa já escolhidos. Use o endereço e a equipe da unidade de Osasco. A avaliação dura de 30 a 40 minutos. Nunca prometa atendimento em feriado sem confirmação da equipe.";
  }
  if (context.schedulingRetry && context.prompt.UNIDADE === "Osasco") request.system += "\nUse apenas horários pontuais de HORARIOS_OSASCO para o dia e período pedidos, sem misturar faixas de atendimento e opções. Responda também às demais dúvidas. Se não houver opção compatível, pergunte se outro dia funciona.";
  else if (context.schedulingRetry) request.system += `\n${SBC_SCHEDULING_RETRY_INSTRUCTIONS}`;
  if (context.bookingFollowup) {
    request.system += "\nDUVIDAS_APOS_AGENDAMENTO: o CRM já registrou a avaliação e submeteu a confirmação com endereço. Responda somente às dúvidas pendentes em exatamente uma mensagem, usando a base aprovada e o acolhimento necessário. Não repita confirmação ou endereço, não ofereça horários nem outro agendamento. A submissão não comprova entrega ou leitura. Se faltar base ou houver orientação clínica individual, marque needsHuman=true.";
    const questions = context.prompt.MENSAGENS_RECENTES_SEM_RESPOSTA;
    const fear = aliceFearInstructions({ UNIDADE: context.prompt.UNIDADE, CONVERSA: [{ role: "cliente", text: Array.isArray(questions)
      ? questions.map((question) => question && typeof question === "object" && "text" in question ? question.text : "").join("\n") : "" }] });
    if (fear) request.system += `\n${fear}`;
  }
  const body = serializeAutonomousClaudeRequest(request, context.prompt);
  if (Buffer.byteLength(body, "utf8") > 80_000) throw new Error("context_too_large");
  const startedAt = Date.now();
  const response = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": process.env.ANTHROPIC_API_KEY?.trim() || "" },
    body, cache: "no-store", signal: signal ? AbortSignal.any([AbortSignal.timeout(48_000), signal]) : AbortSignal.timeout(48_000),
  });
  if (!response.ok) throw new Error(`provider_http_${response.status}`);
  const result = await response.json();
  const usageRecorded = result.usage && Number.isInteger(result.usage.input_tokens) && result.usage.input_tokens >= 0
    && Number.isInteger(result.usage.output_tokens) && result.usage.output_tokens >= 0;
  const inputTokens = Number(result.usage?.input_tokens || 0);
  const outputTokens = Number(result.usage?.output_tokens || 0);
  const cacheReadInputTokens = Number(result.usage?.cache_read_input_tokens || 0);
  const cacheCreationInputTokens = Number(result.usage?.cache_creation_input_tokens || 0);
  const metrics = { usageRecorded: Boolean(usageRecorded), model: String(result.model || ALICE_AUTONOMY_MODEL), inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens,
    costMicroUsd: aliceAutonomyCostMicroUsd({ input: inputTokens, output: outputTokens, cacheRead: cacheReadInputTokens, cacheCreation: cacheCreationInputTokens }), generationMs: Date.now() - startedAt };
  if (!usageRecorded || metrics.model !== ALICE_AUTONOMY_MODEL || result.stop_reason !== "end_turn") return { ...metrics, messages: [], needsHuman: true };
  try {
    const text = Array.isArray(result.content) ? result.content.filter((item: { type?: string }) => item.type === "text").map((item: { text?: string }) => item.text || "").join("") : "";
    const parsed = parseGeneration(JSON.parse(text));
    const normalized = normalizeAiAssistantMessageLayout(parsed, isSbcOpeningSequenceContext(String(context.prompt.UNIDADE), context.prompt), context.prompt);
    const messages = normalized.messages.map((message) => personalizeAiAssistantResponse(message, context.contactName));
    if (messages.some((message) => !message || message.length > 1_200) || messages.length > 2) return { ...metrics, messages: [], needsHuman: true };
    return { ...metrics, messages, needsHuman: normalized.needsHuman || normalized.confidence === "low" || aliceAutonomyResponseClaimsBooking(messages) };
  } catch {
    return { ...metrics, messages: [], needsHuman: true };
  }
}
