import { Prisma } from "@prisma/client";
import type { prisma } from "@/lib/db";
import { saoPauloDateKey } from "#lib/date-filter";
import { addDaysToDateKey } from "@/lib/evaluation-availability";
import { sbcEvaluationOptionsOn } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { evaluationSlotPeriod } from "@/lib/ai-assistant/evaluation-offer-policy";
import { hasUnclearPregnancyReference, SBC_PREGNANCY_CONTEXT_QUESTION } from "@/lib/ai-assistant/safety";

const days = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const periods = { manha: "morning", tarde: "afternoon", noite: "evening" } as const;
type Entry = { id: string; fromMe: boolean; type: string; body: string; timestamp: Date; status: string;
  respondedBy?: string | null; respondedByName?: string | null; quotedMessageId?: string | null };

// Só uma solicitação integral de avaliação, sem pergunta sobre fazer o procedimento.
export function triageEvaluationRequest(body: string) {
  const text = body.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/\s+/gu, " ").trim();
  const match = /^(?:eu )?(?:posso|poderia|consigo|quero|gostaria de) (?:ir|vir|passar|comparecer) (?:na |no |nesta |neste )?(segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)? (?:pela |de |a |na )?(manha|tarde|noite) (?:pra|para) (?:fazer |realizar )?(?:a |minha |a minha )?avaliacao(?: gratuita)?[?!. ]*$/u.exec(text);
  if (!match) return null;
  return { weekday: days.indexOf(match[1]), period: periods[match[2] as keyof typeof periods] };
}

export function followsPregnancyTriage(history: readonly Entry[], sourceId: string, now: Date, priorId?: string) {
  const source = history.at(-1);
  if (!source || source.id !== sourceId || source.fromMe || source.type !== "text" || source.quotedMessageId
    || !triageEvaluationRequest(source.body) || saoPauloDateKey(source.timestamp) !== saoPauloDateKey(now)) return false;
  const previous = history.at(-2);
  if (previous?.fromMe && (previous.respondedBy || previous.respondedByName !== "Alice"
    || previous.body !== SBC_PREGNANCY_CONTEXT_QUESTION || !["sent","delivered","read","played"].includes(previous.status))) return false;
  const concern = previous?.fromMe ? history.at(-3) : previous;
  return !!concern && !concern.fromMe && concern.type === "text" && !concern.quotedMessageId
    && (!priorId || concern.id === priorId) && concern.timestamp <= source.timestamp
    && +source.timestamp - +concern.timestamp < 86_400_000
    && hasUnclearPregnancyReference(concern.body, "SBC");
}

// A avaliação ocupa 60 minutos em SBC. A oferta não grava reserva ou libera o tratamento.
export async function triageEvaluationReply(body: string, now: Date, db: Pick<typeof prisma, "$queryRaw">) {
  const request = triageEvaluationRequest(body);
  if (!request) return null;
  const today = saoPauloDateKey(now);
  const weekday = new Date(today + "T12:00:00Z").getUTCDay();
  const date = addDaysToDateKey(today, (request.weekday - weekday + 7) % 7);
  const slots = sbcEvaluationOptionsOn(date, now).filter(slot => evaluationSlotPeriod(slot.slice(11)) === request.period);
  const unavailable = "Não encontrei um horário livre nesse período. Qual outro dia seria bom para sua avaliação gratuita? A equipe vai acompanhar seu atendimento.";
  if (!slots.length) return unavailable;
  const starts = slots.map(slot => new Date(slot + ":00-03:00"));
  const duration = 60 * 60_000;
  const busy = await db.$queryRaw<{startTime: Date; endTime: Date}[]>(Prisma.sql`
    SELECT "startTime","endTime" FROM "Agendamento" WHERE unit='SBC' AND status NOT IN ('cancelado','cancelada')
      AND "startTime"<${new Date(+starts[starts.length - 1] + duration)} AND "endTime">${starts[0]}`);
  const index = starts.findIndex(start => !busy.some(row => +row.startTime < +start + duration && row.endTime > start));
  if (index < 0) return unavailable;
  const label = date.slice(5).split("-").reverse().join("/");
  const time = slots[index].slice(11).replace(":", "h").replace(/h00$/u, "h");
  return `Para a avaliação gratuita em São Bernardo, temos um horário em ${label} às ${time}. Fica bom para você? A equipe vai acompanhar seu atendimento e a especialista vai avaliar seu caso.`;
}
