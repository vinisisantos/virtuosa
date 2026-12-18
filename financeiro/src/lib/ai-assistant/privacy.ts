function plainText(value: string) {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ");
}

const PERSON_PLACEHOLDER = /(?:\[|\{|<)\s*(?:pessoa|nome(?:\s+da\s+pessoa)?|cliente)\s*(?:\]|\}|>)/giu;

export function resolveAiAssistantContactName(value: string | null | undefined) {
  const normalized = plainText(value || "");
  if (!normalized || normalized.length > 80 || /\d{5,}/.test(normalized)) return null;

  const normalizedComparable = normalized.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  if (/^(?:sem nome|nome desconhecido|contato desconhecido)$/.test(normalizedComparable)) return null;
  const firstName = normalized.match(/^\p{L}[\p{L}\p{M}'’.\-]*/u)?.[0]?.replace(/[.]+$/g, "") || "";
  const comparable = firstName.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  if (/^(?:cliente|contato|desconhecid[oa]|unknown|numero|telefone|lid|osasco|s\.?b\.?c)$/.test(comparable)) return null;
  return firstName.length >= 2 ? firstName : null;
}

export function resolveSbcAliceContactName(value: string | null | undefined) {
  // O CRM legado também usa “Lead WhatsApp” antes de um número formatado.
  if (value && value.replace(/\D/gu, "").length >= 8) return null;
  return resolveAiAssistantContactName(value);
}

export function personalizeAiAssistantResponse(value: string, savedContactName?: string | null) {
  const contactName = resolveAiAssistantContactName(savedContactName);
  let personalized = value.normalize("NFKC").trim();

  personalized = contactName
    ? personalized.replace(PERSON_PLACEHOLDER, contactName)
    : personalized.replace(PERSON_PLACEHOLDER, "");

  personalized = personalized
    .replace(/,\s*([!?])/g, "$1")
    .replace(/[ \t]+([,;:.!?])/g, "$1")
    .replace(/(^|\n)\s*[,;:!?.-]+\s*/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .trim();

  return personalized.replace(/\p{L}/u, (letter) => letter.toLocaleUpperCase("pt-BR"));
}

function redactContactDetails(value: string) {
  return value
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/(?<![\w.+-])[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[documento]")
    .replace(/\+?\d(?:[ ().-]*\d){9,}/g, "[telefone]")
    .replace(/\b(?:9\d{4}[ -]?|\d{4}[ -])\d{4}\b/g, "[telefone]");
}

export function sanitizeAiAssistantText(value: string, names: string[] = []) {
  let sanitized = redactContactDetails(plainText(value));

  for (const name of names.filter((candidate) => candidate.trim().length > 2)) {
    const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    sanitized = sanitized.replace(new RegExp(`\\b${escaped}\\b`, "gi"), "[pessoa]");
  }

  return sanitized.slice(0, 1_000);
}

export function isAiAssistantNamePlaceholder(value: string) {
  return new RegExp(PERSON_PLACEHOLDER.source, "iu").test(value);
}

// O contexto local continua íntegro para triagem, identificação e agenda. Somente a cópia externa é filtrada.
export function providerConversation(input: Record<string, unknown>, contactNames: readonly string[] = []) {
  const contact = input.CONTATO as Record<string, unknown> | undefined;
  const memory = input.MEMORIA_CLIENTE as Record<string, unknown> | undefined;
  const names = new Set<string>();
  for (const candidate of [contact?.nome, memory?.nome, ...contactNames]) {
    if (typeof candidate !== "string" || candidate.length > 256) continue;
    const name = plainText(candidate).replace(/[^\p{L}\p{M}'’ .-]+$/u, "").trim();
    const first = resolveSbcAliceContactName(name);
    if (first) {
      names.add(first);
      if (name.length <= 120) names.add(name);
    }
  }
  const patterns = [...names].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+"));
  const knownName = patterns.length ? new RegExp("(?<![\\p{L}\\p{M}])(?:" + patterns.join("|") + ")(?![\\p{L}\\p{M}])", "giu") : null;
  function redact(value: string) {
    const text = redactContactDetails(value.normalize("NFKC"));
    return knownName ? text.replace(knownName, "[pessoa]") : text;
  }
  const internal = new Set(["id", "conversationId", "targetMessageId", "messageId", "textMessageId", "attachmentMessageIds",
    "instanceId", "phone", "email", "name", "nome", "author", "respondedBy", "respondedByName"]);
  const memoryFields = new Set(["nomeConfirmado", "campanhaOrigem", "procedimentoInteresse", "queixaPrincipal", "nivelResultado",
    "primeiraVez", "precoPerguntado", "precoInformado", "escalarHumano", "perguntasFeitas"]);
  function project(value: unknown, key: string, freeText = false): unknown {
    if (Array.isArray(value)) return value.map(item => project(item, key, freeText));
    if (typeof value === "string") return freeText || key === "text" || key === "CAMPANHA" ? redact(value) : value;
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([field]) => !internal.has(field) && (key !== "MEMORIA_CLIENTE" || memoryFields.has(field))
        && (key !== "CONTATO" || field === "regra" || field === "nomeSalvoDisponivel"))
      .map(([field, item]) => [field, project(item, field, freeText || key === "MEMORIA_CLIENTE")]));
  }
  return project(input, "");
}
