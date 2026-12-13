import { CORE_DOCUMENTS } from "@/lib/ai-assistant/alice-knowledge-selection";
import { AiAssistantError } from "@/lib/ai-assistant/policy";
import { buildAliceAssistantRequest, parseGeneration, type AiAssistantUsage } from "@/lib/ai-assistant/provider";

export const CLAUDE_MODEL = "claude-sonnet-4-6";
export const CLAUDE_MAX_OUTPUT_TOKENS = 1024;

export function buildClaudeRequest(input: unknown, contactNames?: readonly string[]) {
  const request = buildAliceAssistantRequest(input, contactNames);
  return {
    model: CLAUDE_MODEL,
    max_tokens: CLAUDE_MAX_OUTPUT_TOKENS,
    system: request.instructions,
    messages: [{ role: "user", content: request.input }],
    output_config: { format: { type: "json_schema", schema: {
      type: "object", additionalProperties: false,
      properties: {
        response: { type: "string" }, messages: { type: "array", items: { type: "string" } }, confidence: { type: "string", enum: ["high", "medium", "low"] },
        needsHuman: { type: "boolean" }, usedKnowledge: { type: "array", items: { type: "string" } },
      },
      required: ["response", "messages", "confidence", "needsHuman", "usedKnowledge"],
    } } },
  };
}

/** Marca somente o prefixo comum da base de SBC. Os dados da conversa ficam na parte variável. */
export function serializeAutonomousClaudeRequest(request: { system: string }, input: unknown) {
  const plain = JSON.stringify(request);
  const prompt = input as { UNIDADE?: string; ATENDIMENTO_AUTONOMO?: boolean;
    BASE_ALICE?: { documents?: { source?: string; content?: string }[] } } | null;
  if (prompt?.UNIDADE !== "SBC" || prompt.ATENDIMENTO_AUTONOMO !== true) return plain;
  const docs = prompt.BASE_ALICE?.documents;
  if (!Array.isArray(docs) || !CORE_DOCUMENTS.every((path, i) => docs[i]?.source === path && typeof docs[i].content === "string")) return plain;
  const marker = "\n<base_privada_aprovada>\n";
  const knowledgeAt = request.system.indexOf(marker);
  if (knowledgeAt < 0) return plain;
  // Procura o conjunto completo serializado para jamais marcar um documento variável por engano.
  const group = JSON.stringify(docs.slice(0, CORE_DOCUMENTS.length)).slice(1, -1);
  const coreAt = request.system.indexOf(group, knowledgeAt + marker.length);
  if (coreAt < 0) return plain;
  const end = coreAt + group.length;
  const body = JSON.stringify({ ...request, system: [
    { type: "text", text: request.system.slice(0, end), cache_control: { type: "ephemeral" } },
    { type: "text", text: request.system.slice(end) },
  ] });
  return Buffer.byteLength(body, "utf8") <= 80_000 ? body : plain;
}

export async function generateClaudeReply(input: unknown, usage: AiAssistantUsage) {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new AiAssistantError("A conexão com Claude não está configurada", 503);
  const payload = JSON.stringify(buildClaudeRequest(input));
  if (Buffer.byteLength(payload, "utf8") > 80_000) {
    throw new AiAssistantError("O contexto da conversa ficou grande demais", 413);
  }
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: payload,
    cache: "no-store",
    signal: AbortSignal.timeout(48_000),
  });
  if (!response.ok) throw new AiAssistantError("O Claude não concluiu a sugestão", 502);
  const result = await response.json();
  usage.input += Number(result.usage?.input_tokens || 0);
  usage.output += Number(result.usage?.output_tokens || 0);
  const text = Array.isArray(result.content)
    ? result.content.filter((block: { type?: string }) => block.type === "text").map((block: { text?: string }) => block.text || "").join("")
    : "";
  try {
    return parseGeneration(JSON.parse(text));
  } catch (error) {
    if (error instanceof AiAssistantError) throw error;
    throw new AiAssistantError("O Claude devolveu uma sugestão inválida", 502);
  }
}
