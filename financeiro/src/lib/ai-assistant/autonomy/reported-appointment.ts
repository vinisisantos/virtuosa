import type { Prisma } from "@prisma/client";
import { saoPauloDateKey } from "@/lib/date-filter";
import { addDaysToDateKey, evaluationStartSlotKey } from "@/lib/evaluation-availability";
import { chooseRequestedEvaluationSlot } from "@/lib/ai-assistant/evaluation-choice-parser";
import { normalizeEvaluationDate } from "@/lib/ai-assistant/evaluation-reply-segments";
import { sbcEvaluationOptionsOn } from "@/lib/ai-assistant/sbc-scheduling-policy";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { ALICE_AUTONOMY_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/policy";

const normalize = (value: string) => normalizeEvaluationDate(value).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const clock = /\b(?:([01]?\d|2[0-3])(?:h([0-5]\d)?|:([0-5]\d)|\s+horas?)|(?:as|pras)\s+([01]?\d|2[0-3])(?![:h\d]))\b/gu;
const report = /\b(?:(?:(?:meu|minha) )?(?:horario|avaliacao|consulta|agendamento) (?:ja )?(?:(?:esta|ta|foi|estava|ficou) )?(?:marcad[oa]|agendad[oa])|(?:eu )?ja (?:marquei|agendei)|(?:ja )?tenho (?:uma? )?(?:horario|avaliacao|consulta) (?:marcad[oa]|agendad[oa]))\b/u;
const dateWords = /\b(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?\b|\b\d{1,2}\/\d{1,2}(?:\/\d{4})?\b|\b(?:amanha|hoje|dia \d{1,2}(?![\d/]))\b/gu;
const dateQuestion = /^(?:Nao encontrei vaga nesse dia\. )?Voce mencionou (\d{1,2}h(?:\d{2})?)\. Para qual dia devo consultar esse horario\?$/iu;
const readDayQuestion = (text: string) => dateQuestion.exec(normalize(text));
export const isSbcReportedTimeQuestion = (text: string) => Boolean(readDayQuestion(text));
const displayTime = (value: string) => value.replace(":", "h").replace(/h00$/u, "h").replace(/^0(?=\d)/u, "");

export function sbcReportedTimePreference(context: AliceAutonomousContext, now: Date) {
  if (context.prompt.UNIDADE !== "SBC" || context.conversation.instance.id !== ALICE_AUTONOMY_INSTANCE_ID ||
    context.handoffReason || context.bookingFollowup || context.memoryRuntime?.guard.fear || context.memoryRuntime?.guard.appointment ||
    context.prompt.DADOS_AGENDA_ATUAIS || context.source.type !== "text") return null;
  const lastTeam = context.messages.findLastIndex(m => m.fromMe);
  const team = context.messages[lastTeam];
  const pending = context.messages.slice(lastTeam + 1);
  if (!pending.length || pending.at(-1)?.id !== context.source.id || pending.some(m => m.type !== "text" || m.quotedMessageId && m.quotedMessageId !== team?.messageId)) return null;
  const followup = team && !team.respondedBy && /^alice(?: \(automação\))?$/iu.test(team.respondedByName || "") &&
    ["sent", "delivered", "read", "played"].includes(team.status) && team.timestamp && +now - +team.timestamp < 86_400_000
    ? readDayQuestion(team.body) : null;
  const body = normalize(pending.map(m => m.body).join(" ")).replace(/\b(?:as )?duas da tarde\b/gu, "14h");
  if (!followup && !report.test(body)) return null;
  const times = [...body.matchAll(clock)];
  if (times.length > 1 || (!followup && !times.length)) return null;
  const dates: string[] = body.replace(clock, " ").match(dateWords) || [];
  const extra = body.replace(report, " ").replace(clock, " ").replace(dateWords, " ")
    .replace(/\b(?:oi|ola|bom dia|boa tarde|boa noite|sim|dia|a|o|as|para|pra|pras|pro|no|na|em|de|feira|eu|e|meu|minha)\b/gu, " ")
    .replace(/[\s,.!?-]/gu, "");
  if (extra || (!times.length && !dates.length)) return null;
  const match = times[0];
  const [hour, minute] = match ? [match[1] || match[4], match[2] || match[3]] : followup![1].split("h");
  const time = hour.padStart(2, "0") + ":" + (minute || "00");
  // Uma data dada pela cliente no turno imediatamente anterior pode responder à pergunta da Alice sobre a hora.
  if (!dates.length && !followup && team && !team.respondedBy && /^alice/iu.test(team.respondedByName || "") &&
    /(?:qual|que) hor[aá]rio|que horas/iu.test(team.body) && team.timestamp && +now - +team.timestamp < 86_400_000) {
    const prev = context.messages[lastTeam - 1];
    if (prev && !prev.fromMe && prev.type === "text" && prev.timestamp && +now - +prev.timestamp < 86_400_000) {
      const prior = normalize(prev.body);
      if (!prior.replace(dateWords, "").replace(/\b(?:no|na|dia|feira)\b|[\s,.!-]/gu, "")) dates.push(...prior.match(dateWords) || []);
    }
  }
  if (!dates.length) return { time, day: null };
  const today = saoPauloDateKey(context.source.timestamp || now);
  const range = dates.some(ref => /\d/u.test(ref)) ? 32 : 7;
  const possible = Array.from({ length: range }, (_, i) => addDaysToDateKey(today, i) + "T" + time);
  const selected = chooseRequestedEvaluationSlot([dates.join(" ") + " às " + time], possible, today);
  return { time, day: selected?.slice(0, 10) || null };
}

export function sbcReportedOfferDay(body: string) {
  const match = body.match(/^(?:Encontrei uma alternativa ao horário que você pediu\. )?Para [^,]+, (\d{2})\/(\d{2})\/(\d{4}), há vaga para avaliação às \d{1,2}h(?:\d{2})?\. Quer que eu agende\?$/u);
  return match ? match[3] + "-" + match[2] + "-" + match[1] : null;
}

export async function sbcFreeEvaluationSlots(day: string, now: Date, db: Pick<Prisma.TransactionClient, "agendamento">) {
  const grid = sbcEvaluationOptionsOn(day, now);
  if (!grid.length) return [];
  const occupied = await db.agendamento.findMany({
    where: { unit: "SBC", procedimento: { contains: "Avalia", mode: "insensitive" }, status: { notIn: ["cancelado", "falta"] },
      startTime: { gte: new Date(grid[0] + ":00-03:00"), lte: new Date(grid.at(-1)! + ":00-03:00") } },
    select: { startTime: true },
  });
  const taken = new Set(occupied.map(row => evaluationStartSlotKey(row.startTime)));
  return grid.filter(slot => !taken.has(slot));
}

export async function sbcReportedTimeReply(preference: { time: string; day: string | null }, now: Date, db: Pick<Prisma.TransactionClient, "agendamento">) {
  const { day, time } = preference;
  const question = `Você mencionou ${displayTime(time)}. Para qual dia devo consultar esse horário?`;
  if (!day) return question;
  const noSlots = `Não encontrei vaga nesse dia. ${question}`;
  const free = await sbcFreeEvaluationSlots(day, now, db);
  const target = day + "T" + time;
  const distance = (slot: string) => Math.abs(Date.parse(slot + ":00-03:00") - Date.parse(target + ":00-03:00"));
  const nearest = free.sort((a, b) => distance(a) - distance(b))[0];
  if (!nearest) return noSlots;
  const date = day.split("-").reverse().join("/");
  const weekday = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "UTC" }).format(new Date(day + "T12:00:00Z"));
  const intro = nearest === target ? "" : "Encontrei uma alternativa ao horário que você pediu. ";
  return `${intro}Para ${weekday}, ${date}, há vaga para avaliação às ${displayTime(nearest.slice(11))}. Quer que eu agende?`;
}
