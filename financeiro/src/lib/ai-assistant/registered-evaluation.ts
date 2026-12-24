import { parseClockTokens } from "#lib/ai-assistant/clock-parser";

const weekdays = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const plain = (text: string) => text.normalize("NFD").replace(/[\p{Diacritic}\p{Cf}*_~]/gu, "").toLowerCase();
const statesEvaluation = /\bavaliacao\b[^?]*\b(?:agendada|marcada|registrada|reservada)\b/u;
// Uma frase que também muda a agenda, fala de outro atendimento ou promete algo continua sujeita à trava.
const otherClaim = /[?]|\b(?:procedimento|sessao|sessoes|remarc\w*|reagend\w*|cancel\w*|desmarc\w*|mud\w*|alter\w*|troc\w*|transfer\w*|adi(?:ei|ad\w*)|antecip\w*|confirm\w*|vou|vamos|acabei|agora|hoje|amanha|ou|agendei|marquei|reservei|registrei)\b/u;

/** Data da avaliação que o CRM comprova para esta conversa. */
export function registeredEvaluationDate(prompt: unknown): Date | null {
  const agenda = prompt && typeof prompt === "object" ? (prompt as Record<string, unknown>).DADOS_AGENDA_ATUAIS : null;
  const value = agenda && typeof agenda === "object" ? (agenda as Record<string, unknown>).data : null;
  const date = typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(+date) ? date : null;
}

function matchesRegistered(clause: string, registered: Date) {
  const text = plain(clause);
  if (!statesEvaluation.test(text) || otherClaim.test(text)) return false;
  const local = new Date(+registered - 3 * 3_600_000).toISOString();
  const dates = [...text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)];
  const clocks = parseClockTokens(text);
  const named = [...text.matchAll(/\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)\b/gu)];
  return dates.length === 1 && Boolean(clocks) && clocks!.length <= 1
    && `${dates[0][2].padStart(2, "0")}-${dates[0][1].padStart(2, "0")}` === local.slice(5, 10)
    && (!dates[0][3] || dates[0][3] === local.slice(0, 4))
    && clocks!.every(clock => clock.time === local.slice(11, 16))
    && named.every(day => day[1] === weekdays[new Date(`${local.slice(0, 10)}T12:00:00Z`).getUTCDay()]);
}

/** Retira só as frases que repetem, com a data exata, a avaliação já gravada. O restante passa pelas travas. */
export function withoutRegisteredEvaluation(text: string, registered: Date | null | undefined) {
  if (!registered) return text;
  return text.split(/((?<=[.!?])\s+|\n+)/u).map(part => matchesRegistered(part, registered) ? " " : part).join("");
}
