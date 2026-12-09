import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import { after } from "next/server";
import { prisma } from "@/lib/db";
import { withSerializableRetry } from "@/lib/agenda/finalization";
import { scheduledEvaluationStatus } from "@/lib/sbc-evaluation-eve";
import { attendanceIntent, rescheduleOptions } from "@/lib/ai-assistant/sbc-attendance-reply";
import { sbcEvaluationOptionsOn } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { aliceMayAttend, autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { aliceAutonomyConversationEligible } from "@/lib/ai-assistant/autonomy/policy";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { enqueueEvaluationGroupStatusNotice, dispatchEvaluationGroupNotice } from "@/lib/whatsapp/evaluation-group-notice";
import { EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER as action, EVALUATION_DAY_REMINDER_AUTOMATION_TRIGGER as dayReminder, EVALUATION_SCHEDULED_AUTOMATION_TRIGGER as scheduled, getEvaluationScheduleUnitConfigByUnit } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { EVALUATION_NO_RESPONSE_TRIGGER as noResponse } from "@/lib/whatsapp/evaluation-no-response-policy";
import { phoneLookupKey } from "@/lib/phone";
import { AliceAutonomyStopped } from "@/lib/ai-assistant/autonomy/guard";
import { saoPauloDateKey } from "@/lib/date-filter";

const active = ["pendente", "nao_confirmou", "confirmado"];
const object = (value: Prisma.JsonValue | undefined): Prisma.JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
type Params = { turn: AliceAutonomousTurn; token: string; context: AliceAutonomousContext; now: Date };
export type AttendanceReply = { body: string; appointmentId: string; status: string; startTime: string; questions: string[] };
/** Repetir a mesma pergunta não ajuda a cliente: a conversa travada vai para a equipe. */
export type AttendanceOutcome = { kind: "reply"; reply: AttendanceReply } | { kind: "handoff"; reason: string };
const display = (date: Date) => new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo",
  weekday: "long", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);

export async function prepareSbcAttendanceReply({ turn, token, context, now }: Params): Promise<AttendanceOutcome | null> {
  const instanceId = turn.instanceId;
  const unit = autonomousUnit(instanceId);
  if (!unit || !aliceMayAttend(instanceId, now, context.source.timestamp) || turn.origin !== "inbound" || (context.handoffReason && !(context.handoffReason === "model_requested" && context.source.type === "text")) || context.memoryRuntime?.guard.fear?.requiresHuman
    || context.conversation.instance.unit !== unit || turn.messagesJson !== null || turn.firstSentAt) return null;
  const lastTeamIndex = context.messages.findLastIndex(message => message.fromMe);
  const lastTeam = context.messages[lastTeamIndex];
  const pending = context.messages.slice(lastTeamIndex + 1);
  if (!lastTeam || !pending.length || pending.at(-1)?.id !== turn.sourceMessageId) return null;
  const quote = pending.findLast(message => message.quotedMessageId)?.quotedMessageId;
  const bodies = pending.map(message => message.body.trim());
  const combined = bodies.join(" ").trim();
  const asksBookedTime = /^(?:oi[,! ]+)?(?:qual (?:é |e )?(?:mesmo )?(?:o |a )?(?:dia|data|hor[aá]rio)|que (?:dia|horas?))(?: (?:ficou|é|e|da|do|a|o|minha|meu|mesmo|avaliação|consulta|agendamento|marcad[oa]))*[?!. ]*$/iu.test(combined);
  const agenda = context.messages.filter(message => message.fromMe && message.timestamp <= context.source.timestamp);
  const preliminary = attendanceIntent(combined, true, false);
  const hasReminder = agenda.some(message => message.respondedByName === "Automação de agenda");
  const awaitingChoice = lastTeam.body.startsWith("Para remarcar sua avaliação,") || lastTeam.body.startsWith("Qual outro dia e horário funciona para você remarcar");
  if (!hasReminder && !awaitingChoice && !asksBookedTime && !["reschedule","cancel"].includes(preliminary)
    && !((context.memoryRuntime?.guard.appointment || context.prompt?.DADOS_AGENDA_ATUAIS) && preliminary === "confirm" && /confirm/iu.test(combined))) return null;
  const logs = await prisma.automationLog.findMany({ where: { automation: { unit, triggerType: { in: unit === "SBC" ? [action, scheduled, dayReminder, noResponse] : [action, scheduled, noResponse] } }, result: "success",
    AND: [{ triggerData: { path: ["conversationId"], equals: turn.conversationId } }, { triggerData: { path: ["instanceId"], equals: instanceId } }] },
    select: { id: true, triggerData: true, executedAt: true }, orderBy: { executedAt: "desc" }, take: 10 });
  const sourceDay = saoPauloDateKey(context.source.timestamp);
  const ids = (...values: unknown[]) => values.filter((id): id is string => typeof id === "string");
  /** Identificadores das mensagens de agenda que a clínica enviou neste registro. */
  const agendaMessageIds = (data: Record<string, unknown>) =>
    ids(data.confirmationMessageId, data.bookingMessageId, data.action === noResponse ? data.messageId : undefined);
  /** Só as que perguntam pela presença: responder "sim" a elas é confirmar. */
  const confirmationMessageIds = (data: Record<string, unknown>) =>
    ids(data.confirmationMessageId, data.action === noResponse ? data.messageId : undefined);
  const evidence = logs.flatMap(log => {
    const data = object(log.triggerData);
    if (typeof data.appointmentId !== "string" || typeof data.startTime !== "string") return [];
    const previousPrompt = lastTeam.respondedByName === "Alice" && !lastTeam.respondedBy && object(data.attendance).prompt === lastTeam.body;
    const occurrence = data.appointmentId + ":" + data.startTime;
    const original = new Date(data.startTime);
    if (!Number.isFinite(+original)) return [];
    const onSourceDay = saoPauloDateKey(original) === sourceDay;
    if (unit === "SBC" && data.action === dayReminder) {
      if (!onSourceDay) return [];
      if (previousPrompt && (!quote || quote === lastTeam.messageId)) {
        return [{ log, targeted: true, occurrence }];
      }
      if (preliminary !== "reschedule") return [];
      // Lembretes antigos registram a hora da execução, sem o identificador da mensagem.
      const reminders = agenda.filter(message => message.respondedByName === "Automação de agenda"
        && Math.abs(+message.timestamp - +log.executedAt) <= 60_000);
      if (reminders.length !== 1 || (quote && reminders[0].messageId !== quote)) return [];
      return [{ log, targeted: reminders[0].id === lastTeam.id || !!quote, occurrence }];
    }
    const providerIds = agendaMessageIds(data);
    const targeted = providerIds.includes(quote || lastTeam.messageId)
      || previousPrompt && (!quote || quote === lastTeam.messageId);
    const seen = providerIds.some(id => agenda.some(message => message.messageId === id));
    const explicitToday = unit === "SBC" && onSourceDay && preliminary === "reschedule";
    if (!targeted && (quote || !seen && !explicitToday)) return [];
    return [{ log, targeted, occurrence }];
  });
  const targeted = evidence.filter(item => item.targeted);
  const matches = targeted.length ? targeted : evidence;
  if (new Set(matches.map(item => item.occurrence)).size !== 1) return null;
  const request = matches[0]?.log;
  if (!request) return null;
  const data = object(request.triggerData);
  if (typeof data.appointmentId !== "string" || typeof data.startTime !== "string") return null;
  const appointmentId = data.appointmentId;
  const prior = object(data.attendance);
  const continued = !lastTeam.respondedBy && lastTeam.respondedByName === "Alice" && prior.prompt === lastTeam.body;
  // A cobrança manual de confirmação pergunta pela presença como a confirmação
  // original; responder a ela não era reconhecido e a remarcação não abria.
  const direct = confirmationMessageIds(data).includes(quote || lastTeam.messageId)
    || continued && prior.expectsReply === true;
  const awaiting = continued && prior.awaitingSlot === true;
  let intent = attendanceIntent(combined, direct, awaiting);
  if (unit === "SBC" && direct && !awaiting && bodies.length > 1 && bodies.every(body => attendanceIntent(body, true, false) === "confirm")) intent = "confirm";
  let questions: string[] = [];
  // Uma confirmação clara pode vir seguida de uma dúvida na mesma rajada.
  const parts = combined.split(/(?:[!.;,]\s*|\s+(?:e\s+)?)(?=(?:qual|onde|quanto|como|voces|vocês|preciso levar)\b)/iu);
  if (parts.length > 1 && !/\b(se |mas |por[eé]m|talvez|cancel|remarc|reagend|não |nao )/iu.test(parts.slice(1).join(" "))) {
    const first = attendanceIntent(parts[0], direct, awaiting);
    if (first === "confirm" || first === "cancel") { intent = first; questions = parts.slice(1); }
  }
  if (intent === "question" && !asksBookedTime) return null;
  const reschedulingToday = unit === "SBC" && intent === "reschedule" && saoPauloDateKey(new Date(data.startTime)) === sourceDay;
  if (!direct && !asksBookedTime && lastTeam.messageId !== data.bookingMessageId && !continued && !reschedulingToday
    && intent !== "confirm" && !/\b(?:avaliacao|avaliação|consulta|agendamento)\b/iu.test(combined)) return null;
  const previousSlots = awaiting && Array.isArray(prior.slots) ? prior.slots.filter((slot): slot is string => typeof slot === "string") : [];
  // A remarcação em andamento já liberou a vaga: a avaliação desmarcada precisa
  // seguir visível para o fluxo até a cliente escolher o novo horário.
  const reopening = prior.unmarked === true;
  // Dia e horário que a cliente já informou nesta negociação. Sem isto, "quinta
  // 10/12" depois de um 19h acordado voltava a ofertar a manhã inteira.
  const stored = object(prior.intent as Prisma.JsonValue | undefined);
  const carried = continued ? {
    dayKey: typeof stored.dayKey === "string" ? stored.dayKey : null,
    time: typeof stored.time === "string" ? stored.time : null,
  } : null;
  const result = await withSerializableRetry(async tx => {
    const conversation = await tx.whatsAppConversation.findUnique({ where: { id: turn.conversationId }, select: {
      aiMode: true, status: true, instanceId: true, blockedAt: true, archivedAt: true, commercialPaused: true, commercialHolds: { take: 1, select: { dealId: true } } } });
    const latest = await tx.whatsAppMessage.findFirst({ where: { conversationId: turn.conversationId, status: { not: "deleted" }, NOT: { type: "secretEncryptedMessage", body: "" } },
      orderBy: [{ timestamp: "desc" }, { id: "desc" }], select: { id: true } });
    if (!conversation || conversation.instanceId !== instanceId || !aliceAutonomyConversationEligible(conversation) || conversation.commercialHolds.length || latest?.id !== turn.sourceMessageId) throw new AliceAutonomyStopped();
    const reservation = await tx.agendamento.findFirst({ where: { id: appointmentId, unit, procedimento: { contains: "avalia", mode: "insensitive" },
      startTime: new Date((!quote || (quote !== data.confirmationMessageId && quote !== data.bookingMessageId)) && typeof prior.currentStartTime === "string" ? prior.currentStartTime : data.startTime as string),
      status: { in: reopening ? [...active, "desmarcou"] : active } } });
    if (!reservation || reservation.clientPhone && phoneLookupKey(reservation.clientPhone) !== phoneLookupKey(context.conversation.contact.phone)) return null;
    if (reschedulingToday && !phoneLookupKey(reservation.clientPhone)) return null;
    if (reservation.startTime <= now && (!reschedulingToday || saoPauloDateKey(reservation.startTime) !== saoPauloDateKey(now))) return null;
    let appointment = reservation;
    let body = asksBookedTime ? "Sua avaliação está marcada para " + display(reservation.startTime) + "." : "";
    let slots: string[] = [];
    let noticeId: string | null = null;
    let nextTime: Date | undefined;
    let choice: { dayKey: string | null; time: string | null } | null = carried;
    if (intent === "reschedule") {
      const grid = context.prompt?.HORARIOS_OSASCO;
      const localGrid = unit === "Osasco" ? (Array.isArray(grid) ? grid.filter((slot): slot is string => typeof slot === "string") : []) : undefined;
      const options = rescheduleOptions(combined, previousSlots, now, localGrid, carried ?? undefined);
      const candidates = options.slots.filter(slot => !localGrid || localGrid.includes(slot));
      const duration = +reservation.endTime - +reservation.startTime;
      const wanted = candidates.map(slot => new Date(slot + ":00-03:00")).filter(date => date > now && +date !== +reservation.startTime);
      if (unit === "Osasco" && options.chosen && wanted.length) {
        const day = candidates[0].slice(0, 10);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"alice-evaluation:Osasco:" + day}))`;
      }
      const busy = unit === "Osasco" && wanted.length ? await tx.agendamento.findMany({ where: { unit, id: { not: appointmentId },
        status: { in: active }, procedimento: { contains: "avalia", mode: "insensitive" },
        startTime: { lt: new Date(Math.max(...wanted.map(date => +date)) + duration) },
        endTime: { gt: new Date(Math.min(...wanted.map(date => +date))) } },
        select: { startTime: true, endTime: true } }) : [];
      slots = candidates.filter(slot => {
        const start = +new Date(slot + ":00-03:00");
        return start > +now && start !== +reservation.startTime && !busy.some(row => +row.startTime < start + duration && +row.endTime > start);
      }).slice(0,3);
      choice = { dayKey: options.dayKey, time: options.time };
      // A grade já exclui recesso e horizonte; conferir de novo aqui impede que
      // um caminho futuro grave uma avaliação em dia fechado.
      const open = unit !== "SBC" || slots.length > 0 && sbcEvaluationOptionsOn(slots[0].slice(0, 10), now).includes(slots[0]);
      if (options.chosen && slots.length > 0 && open && (unit !== "Osasco" || slots[0] === candidates[0])) nextTime = new Date(slots[0] + ":00-03:00");
      else body = slots.length ? "Para remarcar sua avaliação, tenho " + slots.map(slot => display(new Date(slot + ":00-03:00"))).join(" ou ") + ". Qual horário você prefere?"
        : "Qual outro dia e horário funciona para você remarcar sua avaliação?";
    }
    // Quem pede remarcação não vem no horário atual: a vaga é liberada na hora e
    // a avaliação só volta ao fluxo normal quando o novo horário é gravado.
    const unmarked = intent === "reschedule" && !nextTime;
    const status = nextTime ? scheduledEvaluationStatus(unit, reservation.procedimento, nextTime, "pendente", now)
      : intent === "confirm" ? "confirmado" : intent === "cancel" || unmarked ? "desmarcou" : reservation.status;
    if (status !== reservation.status || nextTime) {
      appointment = await tx.agendamento.update({ where: { id: appointmentId }, data: { status, ...(nextTime && {
        startTime: nextTime, endTime: new Date(+nextTime + (+reservation.endTime - +reservation.startTime)) }) } });
      const notice = await enqueueEvaluationGroupStatusNotice(tx, { appointment, previousStartTime: reservation.startTime, previousStatus: reservation.status }, now);
      if (notice.status === "skipped" && notice.reason === "missing_procedure") throw new Error("Procedimento da avaliação ausente.");
      noticeId = notice.status === "queued" ? notice.noticeId || null : null;
      await tx.auditLog.create({ data: { action: "update", entity: "evaluation", entityId: appointmentId, userName: "Alice", unit,
        details: JSON.stringify({ eventType: nextTime ? "rescheduled" : intent === "cancel" ? "cancelled" : "status_changed", from: reservation.status, to: status,
          startTimeFrom: reservation.startTime, startTimeTo: appointment.startTime, sourceMessageId: turn.sourceMessageId }) } });
    }
    if (nextTime) body = "Sua avaliação foi remarcada para " + display(nextTime) + ". Até lá!";
    if (intent === "confirm") body = "Sua presença está confirmada para " + display(appointment.startTime) + ". Até lá!";
    if (intent === "cancel") body = "Sua avaliação de " + display(appointment.startTime) + " foi desmarcada. Se quiser escolher outra data, estou por aqui.";
    if (intent === "clarify") body = "Você prefere desmarcar a avaliação ou escolher um novo horário?";
    if (questions.length && questions.every(q => /endere[cç]o|onde fica|localiza[cç][ãa]o/iu.test(q))) {
      body += " O endereço é " + getEvaluationScheduleUnitConfigByUnit(unit)!.address + ".";
      questions = [];
    }
    // Mesma pergunta de novo significa que a Alice não está avançando.
    if (!nextTime && continued && body && body === prior.prompt) return { repeated: true as const };
    const reply = { body, appointmentId, status: appointment.status, startTime: appointment.startTime.toISOString(), questions };
    const saved = await tx.aliceAutonomousTurn.updateMany({ where: { id: turn.id, conversationId: turn.conversationId, instanceId,
      claimToken: token, status: "processing", sourceMessageId: turn.sourceMessageId }, data: { status: "sending", appointmentId } });
    if (!saved.count) throw new AliceAutonomyStopped();
    await tx.automationLog.update({ where: { id: request.id }, data: { triggerData: { ...data, attendance: {
      sourceMessageId: turn.sourceMessageId, prompt: body, currentStartTime: appointment.startTime.toISOString(), expectsReply: intent === "clarify" || intent === "reschedule" && !nextTime, awaitingSlot: intent === "reschedule" && !nextTime, slots,
      // Remarcada, a negociação termina; em curso, a escolha parcial sobrevive ao turno.
      intent: nextTime ? null : choice, unmarked } } as Prisma.InputJsonObject } });
    return { reply, noticeId };
  });
  if (result && "repeated" in result) return { kind: "handoff", reason: "repeated_reschedule_clarification" };
  if (result?.noticeId) {
    const id = result.noticeId;
    try { after(() => dispatchEvaluationGroupNotice(id).then(() => {})); }
    catch { console.error("[Alice] Aviso da avaliação preservado na fila de grupos."); }
  }
  return result?.reply ? { kind: "reply", reply: result.reply } : null;
}
