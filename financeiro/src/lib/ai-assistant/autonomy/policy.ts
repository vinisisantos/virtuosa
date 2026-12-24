import { autonomousUnit, COMERCIAL_SBC_CONFIG_KEY, COMERCIAL_SBC_INSTANCE_ID, LEADS_OSASCO_INSTANCE_ID,
  OSASCO_WEEKEND_CONFIG_KEY } from "@/lib/ai-assistant/autonomy/unit-window";
import { withoutRegisteredEvaluation } from "#lib/ai-assistant/registered-evaluation";
import { LEADS_SBC_INSTANCE_ID } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";

export const ALICE_AUTONOMY_CONFIG_KEY = "alice_autonomous_sbc_v1";
export const ALICE_AUTONOMY_UNIT = "SBC";
export const ALICE_AUTONOMY_INSTANCE_ID = LEADS_SBC_INSTANCE_ID;
export const ALICE_AUTONOMY_MODEL = "claude-sonnet-4-6";
export const ALICE_AUTONOMY_DELAY_MS = 5_000;
const ALICE_BACKLOG_DELAY_MS = 30_000;
export const ALICE_AUTONOMY_COMPLEMENT_MS = 3_000;
export const ALICE_AUTONOMY_LEASE_MS = 120_000;
export const ALICE_AUTONOMY_RECOVERY_WINDOW_MS = 100 * 60 * 60 * 1000;
export const ALICE_AUTONOMY_ACTIVE_STATES = ["queued", "processing", "sending"];

export function aliceAutonomyConfigKey(instanceId?: string) {
  if (instanceId === LEADS_OSASCO_INSTANCE_ID) return OSASCO_WEEKEND_CONFIG_KEY;
  return instanceId === COMERCIAL_SBC_INSTANCE_ID ? COMERCIAL_SBC_CONFIG_KEY : ALICE_AUTONOMY_CONFIG_KEY;
}

export type AliceHumanReviewReason = "human_review_requested" | "human_review_low_confidence";
const HUMAN_REVIEW_ERRORS = new Set(["human_review", "human_review_requested", "human_review_low_confidence"]);

export function aliceHumanReviewReason(proposal: { escalarHumano: boolean; confidence: string }): AliceHumanReviewReason | null {
  if (proposal.escalarHumano) return "human_review_requested";
  return proposal.confidence === "low" ? "human_review_low_confidence" : null;
}

const SOFT_HANDOFF_ERRORS = new Set([
  ...HUMAN_REVIEW_ERRORS, "generation_requires_review", "word_limit", "invalid_message_sequence",
  "structured_proposal_missing", "provider_unavailable", "provider_response_invalid", "provider_incomplete",
  "provider_refusal", "invalid_output", "usage_unavailable", "unexpected_model", "deadline",
  "worker_budget_exhausted", "worker_failed_before_send",
]);

export function aliceAutonomyRequiresHumanOwnership(status: "skipped" | "needs_human" | "uncertain" | "failed", error: string) {
  if (status === "skipped") return false;
  if (status === "uncertain") return true;
  return !aliceCanContinueAfterSoftHandoff(error);
}

export function aliceCanContinueAfterSoftHandoff(error: string) {
  // A avaliação já existe: manter a Alice ativa não autoriza repetir a reserva/confirmação.
  return error === "booking_followup_requires_review" || error === "price_after_booking" || SOFT_HANDOFF_ERRORS.has(error);
}

export function aliceRetryableTurnError(error: string | null | undefined) {
  return Boolean(error && (SOFT_HANDOFF_ERRORS.has(error) || error === "schedule_option_expired_or_invalid"));
}

export function aliceRetryAttemptLimit(error: string | null | undefined, attempts = 0) {
  // Inclui o código legado para preservar a retomada dos registros anteriores.
  if (error && HUMAN_REVIEW_ERRORS.has(error)) return 2;
  // One additional explicit recovery is allowed when that reviewed retry reaches the corrected word-limit guard.
  if (error === "word_limit" && attempts === 3) return 3;
  return 1;
}

export type AliceAutonomyConfig = {
  enabled: boolean;
  activatedAt: string | null;
  instanceId: string;
  backlogAnchorConversationId: string | null;
  initialDelayMs: typeof ALICE_AUTONOMY_DELAY_MS;
  complementDelayMs: 3_000;
  monthlyLimitMicroUsd: null;
};

export function parseAliceAutonomyConfig(value: string | null | undefined, instanceId = ALICE_AUTONOMY_INSTANCE_ID as string): AliceAutonomyConfig {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(value || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed;
  } catch {}
  const activatedAt = typeof raw.activatedAt === "string" && Number.isFinite(Date.parse(raw.activatedAt))
    ? new Date(raw.activatedAt).toISOString() : null;
  return {
    enabled: raw.enabled === true && Boolean(autonomousUnit(instanceId)) && raw.instanceId === instanceId && Boolean(activatedAt),
    activatedAt,
    instanceId,
    backlogAnchorConversationId: typeof raw.backlogAnchorConversationId === "string" ? raw.backlogAnchorConversationId : null,
    initialDelayMs: ALICE_AUTONOMY_DELAY_MS,
    complementDelayMs: ALICE_AUTONOMY_COMPLEMENT_MS,
    monthlyLimitMicroUsd: null,
  };
}

export function aliceAutonomyAvailableAt(receivedAt: Date, now = new Date(), backlog = false) {
  return new Date(backlog ? now.getTime() + ALICE_BACKLOG_DELAY_MS
    : Math.max(now.getTime(), receivedAt.getTime() + ALICE_AUTONOMY_DELAY_MS));
}

export function aliceAutonomyConversationEligible(conversation: {
  instanceId: string; status: string; blockedAt: Date | null; archivedAt: Date | null;
  commercialPaused: boolean; aiMode: string;
}, instanceId = conversation.instanceId) {
  return Boolean(autonomousUnit(instanceId)) && conversation.instanceId === instanceId
    && conversation.aiMode === "agent" && !conversation.blockedAt && !conversation.archivedAt
    && !conversation.commercialPaused && !["closed", "resolved", "lost"].includes(conversation.status);
}

export function aliceAutonomyCostMicroUsd(usage: {
  input: number; output: number; cacheRead?: number; cacheCreation?: number;
}) {
  return Math.ceil(usage.input * 3 + usage.output * 15 + (usage.cacheRead || 0) * 0.3 + (usage.cacheCreation || 0) * 3.75);
}

// Remarcada e reagendada entram aqui: o modelo anunciou "sua avaliação está
// remarcada para quinta às 19h" sem nenhuma remarcação gravada na agenda.
const done = "(?:agendad[oa]|reservad[oa]|confirmad[oa]|registrad[oa]|marcad[oa]|remarcad[oa]|reagendad[oa])";
const booked = "(?:avaliacao|horario|agendamento|reserva)";
/**
 * Formas que anunciam a reserva sem nomear a avaliação. "Então fica confirmado:
 * quinta-feira, 10/12" saiu para uma cliente sem nenhuma avaliação gravada
 * porque a lista exigia um substantivo antes do particípio.
 */
const claimsBookingWithoutSubject = new RegExp(
  `\\b(?:(?:fica|ficou|esta|ta|tudo) (?:tudo )?${done}|deixei ${done}|${done} (?:para|pra|no dia|dia)\\b)\\b`, "u");

const plainClaim = (messages: string[]) => messages.join("\n").normalize("NFD").replace(/[\p{Diacritic}\p{Cf}*_~]/gu, "").toLowerCase();
const claimClauses = (text: string) => text.split(/(?<=[.!?])\s+|\n+/u)
  .filter(clause => !clause.includes("?") && !/^\s*(?:se |caso |quando |assim que )/u.test(clause));

// Cancelar e trocar também são fatos da agenda: só o servidor os anuncia, depois de gravar.
const agendaItem = "(?:avaliacao|horario|agendamento|reserva|consulta|vaga)";
const agendaChange = new RegExp([
  `\\b${agendaItem} (?:ja )?(?:esta|foi|ficou) (?:ja )?(?:cancelad|desmarcad|alterad|mudad|trocad|transferid|adiad|antecipad|garantid)[oa]\\b`,
  `\\b(?:sua|seu) ${agendaItem} (?:de|do|da|das|para|no|na|dia) [^.!?\\n]{1,40} (?:foi|ficou) (?:cancelad|desmarcad|alterad|mudad|trocad|transferid)[oa]\\b`,
  `(?<!\\bnao )\\b(?:cancelei|cancelamos|desmarquei|desmarcamos|alterei|alteramos|mudei|mudamos|troquei|trocamos|transferi|transferimos|adiei|antecipei|garanti) (?:(?:a|o) )?(?:(?:sua|seu) )?${agendaItem}\\b`,
  "\\b(?:coloquei|inclui|adicionei) [^.!?\\n]{0,40}\\bna agenda\\b",
].join("|"), "u");

const agendaReference = /\b(?:hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|\d{1,2}\/\d{1,2}|\d{1,2}h(?:\d{2})?|\d{1,2}:\d{2})\b/u;
/** Só faz sentido para quem tem avaliação registrada; sem registro, é uma confirmação sem prova. */
export function aliceImpliesRegisteredEvaluation(messages: string[]) {
  return claimClauses(plainClaim(messages)).some(clause =>
    /\b(?:te esperamos|esperamos (?:voce|por voce)|te espero|te aguardamos)\b/u.test(clause) && agendaReference.test(clause)
    || /^\s*(?:(?:prontinho|pronto|perfeito|certo)[,! ]+)?confirmad[oa]\s*[!.]/u.test(clause)
    || /\b(?:esta|consta|ficou) na (?:nossa )?agenda\b/u.test(clause));
}

/** Resposta a uma mensagem de outro dia que trata o compromisso vencido como se ainda fosse acontecer hoje. */
export function aliceTreatsPastVisitAsToday(messages: string[]) {
  const coming = "(?:vindo|vem|vir|venha|vira|chegar|chegando|comparecer|ver voce|receber voce)";
  const expected = new RegExp(`\\b(?:te|lhe) (?:esper(?:amos|o)|aguard(?:amos|o)|vemos|vejo)\\b|\\b(?:esperamos|aguardamos) (?:voce|por voce)\\b`
    + `|\\b${coming}\\b[^.!?\\n]{0,30}\\bhoje\\b|\\bhoje\\b[^.!?\\n]{0,30}\\b${coming}\\b|\\bate (?:logo|mais tarde|daqui a pouco)\\b`, "u");
  return claimClauses(plainClaim(messages)).some(clause => expected.test(clause));
}

/** `registered` é a avaliação gravada no CRM: repetir a data exata dela é um fato, não uma reserva anunciada. */
export function aliceAutonomyResponseClaimsBooking(messages: string[], registered?: Date | null) {
  const text = plainClaim(messages.map(message => withoutRegisteredEvaluation(message, registered)));
  if (claimClauses(text).some(clause => agendaChange.test(clause))) return true;
  if (new RegExp(`\\b(?:agendei|agendamos|reservei|reservamos|remarquei|remarcamos|reagendei|reagendamos`
    + `|confirmamos sua (?:avaliacao|presenca)`
    + `|${booked} (?:ja )?(?:esta |foi |ficou |esta tudo )?${done})\\b`, "u").test(text)) return true;
  if (claimsBookingWithoutSubject.test(text)) return true;
  // “Posso registrar?” oferece o horário. “Vou registrar” assume a reserva sem recibo.
  return text.split(/(?<=[.!?])\s+|\n+/u).some(clause => {
    if (/^\s*(?:se |quando |assim que )/u.test(clause)) return false;
    const verbs = "(?:registrar|agendar|reservar|marcar|remarcar|reagendar)";
    const commitment = new RegExp(`\\b(?:(?<!nao )(?:vou|vamos) (?:te )?${verbs}`
      + `|registrei|registramos|marquei|marcamos|remarquei|remarcamos|reagendei|reagendamos|anotei)`
      + ` (?:(?:a sua|o seu|sua|seu|a|o|esse|essa|este|esta) )?${booked}\\b`, "u");
    // "Vamos remarcar sua avaliação?" é pergunta, não anúncio de reserva.
    if (commitment.test(clause) && !(clause.includes('?')
      && new RegExp(`\\bvamos (?:te )?${verbs}\\b`, "u").test(clause))) return true;
    return /\b(?:esta|ficou|foi) (?:ja )?anotad[oa]\b/u.test(clause)
      && /\b(?:horario|avaliacao|agendamento|\d{1,2}h(?:\d{2})?|\d{1,2}:\d{2})\b/u.test(clause)
      && !/\bpreferencia\b/u.test(clause);
  });
}
