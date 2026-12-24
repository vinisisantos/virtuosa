import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import { after } from "next/server";
import { prisma } from "@/lib/db";
import { withSerializableRetry } from "@/lib/agenda/finalization";
import { scheduledEvaluationStatus } from "@/lib/sbc-evaluation-eve";
import { alternativeAfterAbsence, announcesAbsence, attendanceIntent, leavesWithoutNewDate, mentionsNextYear, rescheduleOptions } from "@/lib/ai-assistant/sbc-attendance-reply";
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
import { evaluationReplyBlocksBooking, evaluationTemporalReference } from "@/lib/ai-assistant/evaluation-reply-segments";

const active = ["pendente", "nao_confirmou", "confirmado"];
const released = "O horário anterior foi liberado.";
const stillBooked = "Sua avaliação continua marcada para ";
const rescheduleInvitation = "Entendo, imprevistos acontecem 😊 Qual dia e horário seriam melhores para reagendarmos sua avaliação?";
const singleOption = "Entendo 😊 Podemos reagendar sua avaliação para ";
const nextYearIntro = "Sem problema, podemos deixar para janeiro 😊";
const askDay = "Claro! Qual dia fica melhor para você? Assim posso conferir os horários disponíveis.";
const clarifyChange = "Pode me explicar o que você gostaria de fazer com a sua avaliação?";
// Reconhecer respostas a perguntas enviadas antes da troca de abordagem.
const legacyPrompts = new Set(["Você prefere desmarcar a avaliação ou escolher um novo horário?", "Para eu entender, você quer cancelar ou remarcar?"]);
const object = (value: Prisma.JsonValue | undefined): Prisma.JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
type Params = { turn: AliceAutonomousTurn; token: string; context: AliceAutonomousContext; now: Date };
export type AttendanceReply = { body: string; appointmentId: string; status: string; startTime: string; questions: string[] };
/** Repetir a mesma pergunta não ajuda a cliente: a conversa travada vai para a equipe. */
export type AttendanceOutcome = { kind: "reply"; reply: AttendanceReply } | { kind: "handoff"; reason: string };
const display = (date: Date) => new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo",
  weekday: "long", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);

const toSaoPauloTime = (date: Date) => new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo",
  hour: "2-digit", minute: "2-digit" }).format(date);
const asksNewSlot = (body: string) => body.startsWith("Para remarcar sua avaliação,") || body.startsWith("Qual outro dia e horário funciona para você remarcar")
  || body.startsWith(released) || body.startsWith(stillBooked) || body.startsWith(singleOption) || body.startsWith(nextYearIntro)
  || body === rescheduleInvitation || body === askDay;
const mentionsSchedule = (body: string) => evaluationTemporalReference.test(body.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase());

/**
 * A escolha pendente da remarcação sobrevive a perguntas neutras, como o endereço.
 * Qualquer fala da equipe, retirada ou menção a agenda no intervalo encerra o vínculo.
 */
function pendingRescheduleIndex(messages: AliceAutonomousContext["messages"], lastTeamIndex: number, saidAt: Date) {
  for (let index = lastTeamIndex; index >= 0; index--) {
    const message = messages[index];
    if (message.fromMe) {
      if (message.respondedBy || message.respondedByName !== "Alice" || ["failed", "error", "deleted"].includes(message.status)) break;
      if (asksNewSlot(message.body)) return +saidAt - +message.timestamp < 24 * 60 * 60_000 ? index : lastTeamIndex;
    } else if (message.type !== "text" || evaluationReplyBlocksBooking(message.body)
      || attendanceIntent(message.body, true, false) !== "question") break;
    if (mentionsSchedule(message.body)) break;
  }
  return lastTeamIndex;
}

export async function prepareSbcAttendanceReply({ turn, token, context, now }: Params): Promise<AttendanceOutcome | null> {
  const instanceId = turn.instanceId;
  const unit = autonomousUnit(instanceId);
  if (!unit || !aliceMayAttend(instanceId, now, context.source.timestamp) || turn.origin !== "inbound" || (context.handoffReason && !(context.handoffReason === "model_requested" && context.source.type === "text")) || context.memoryRuntime?.guard.fear?.requiresHuman
    || context.conversation.instance.unit !== unit || turn.messagesJson !== null || turn.firstSentAt) return null;
  const lastTeamIndex = context.messages.findLastIndex(message => message.fromMe);
  const pending = context.messages.slice(lastTeamIndex + 1);
  const quote = pending.findLast(message => message.quotedMessageId)?.quotedMessageId;
  const promptIndex = pendingRescheduleIndex(context.messages, lastTeamIndex, context.source.timestamp);
  const resumed = promptIndex !== lastTeamIndex && (!quote || quote === context.messages[promptIndex].messageId);
  const lastTeam = context.messages[resumed ? promptIndex : lastTeamIndex];
  if (!lastTeam || !pending.length || pending.at(-1)?.id !== turn.sourceMessageId) return null;
  const bodies = pending.map(message => message.body.trim());
  const combined = bodies.join(" ").trim();
  const asksBookedTime = /^(?:oi[,! ]+)?(?:qual (?:é |e )?(?:mesmo )?(?:o |a )?(?:dia|data|hor[aá]rio)|que (?:dia|horas?))(?: (?:ficou|é|e|da|do|a|o|minha|meu|mesmo|avaliação|consulta|agendamento|marcad[oa]))*[?!. ]*$/iu.test(combined);
  const agenda = context.messages.filter(message => message.fromMe && message.timestamp <= context.source.timestamp);
  const preliminary = attendanceIntent(combined, true, false);
  const hasReminder = agenda.some(message => message.respondedByName === "Automação de agenda");
  // "Não vou conseguir ir, eu aviso depois": ausência clara, sem pedido de nova data.
  const leaving = unit === "SBC" && preliminary === "question" && leavesWithoutNewDate(combined);
  const absenceAfterNotice = (preliminary === "unavailable" || leaving) && (lastTeam.respondedByName === "Automação de agendamento"
    || /(?:sua confirma[çc][ãa]o|sua presen[çc]a)/iu.test(lastTeam.body));
  const awaitingChoice = asksNewSlot(lastTeam.body) || lastTeam.body === clarifyChange || legacyPrompts.has(lastTeam.body);
  if (!hasReminder && !absenceAfterNotice && !awaitingChoice && !asksBookedTime && !["reschedule","availability","cancel"].includes(preliminary)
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
      if (preliminary !== "reschedule" && preliminary !== "availability" && preliminary !== "unavailable" && !leaving) return [];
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
  // Outra avaliação registrada depois da pergunta substitui a troca que estava em aberto.
  if (resumed && logs.some(log => log.executedAt > lastTeam.timestamp && object(log.triggerData).appointmentId !== data.appointmentId)) return null;
  const appointmentId = data.appointmentId;
  const prior = object(data.attendance);
  const continued = !lastTeam.respondedBy && lastTeam.respondedByName === "Alice" && prior.prompt === lastTeam.body
    && (!quote || quote === lastTeam.messageId);
  // Um aceite curto só confirma presença se a pergunta foi sobre presença.
  const direct = confirmationMessageIds(data).includes(quote || lastTeam.messageId);
  // Avisos de agendamento e lembretes do dia aceitam uma ausência explícita,
  // mas não transformam um "sim" em confirmação de presença.
  const linkedNotice = typeof data.bookingMessageId === "string" && data.bookingMessageId === (quote || lastTeam.messageId)
    || (data.action === dayReminder && targeted.length > 0);
  const awaiting = continued && prior.awaitingSlot === true;
  // A equipe pode desmarcar pela tela enquanto a Alice espera a nova data.
  const unmarkedByTeam = unit === "SBC" && awaiting && prior.unmarked !== true && Boolean(await prisma.agendamento.findFirst({
    where: { id: appointmentId, unit, status: { in: ["desmarcou"] },
      startTime: new Date(typeof prior.currentStartTime === "string" ? prior.currentStartTime : data.startTime) }, select: { id: true } }));
  const reopening = prior.unmarked === true || unmarkedByTeam;
  const previousSlots = awaiting && Array.isArray(prior.slots) ? prior.slots.filter((slot): slot is string => typeof slot === "string") : [];
  let intent = attendanceIntent(combined, direct, awaiting);
  if (linkedNotice && preliminary === "unavailable" && !awaiting && !/^n[ãa]o[.! ]*$/iu.test(combined)) intent = preliminary;
  const absent = unit === "SBC" && announcesAbsence(bodies.join("\n"), new Date(data.startTime), context.source.timestamp, direct);
  if (leaving && absent && intent === "question" && (direct || linkedNotice || awaiting)) intent = "cancel";
  const ambiguousAfterAside = resumed && !quote && lastTeam.body.startsWith(singleOption);
  if (awaiting && preliminary === "confirm" && (previousSlots.length !== 1 || ambiguousAfterAside)) intent = "question";
  if (unit === "SBC" && direct && !awaiting && bodies.length > 1 && bodies.every(body => attendanceIntent(body, true, false) === "confirm")) intent = "confirm";
  let questions: string[] = [];
  // Uma confirmação clara pode vir seguida de uma dúvida na mesma rajada.
  const parts = combined.split(/(?:[!.;,]\s*|\s+(?:e\s+)?)(?=(?:qual|onde|quanto|como|voces|vocês|preciso levar)\b)/iu);
  if (parts.length > 1 && !/\b(se |mas |por[eé]m|talvez|cancel|remarc|reagend|não |nao )/iu.test(parts.slice(1).join(" "))) {
    const first = attendanceIntent(parts[0], direct, awaiting);
    // A pergunta de taxa pode condicionar o próprio pedido de cancelamento.
    if (first === "confirm" || first === "cancel" && intent !== "question") {
      intent = first;
      questions = parts.slice(1);
    }
  }
  const ambiguousAnswer = continued && prior.expectsReply === true && intent === "question" && preliminary === "confirm";
  if (intent === "question" && !asksBookedTime && !ambiguousAnswer) return null;
  const alternative = intent === "unavailable" ? alternativeAfterAbsence(combined) : null;
  const choosingSlot = intent === "reschedule" || intent === "availability" || !!alternative;
  const reschedulingToday = unit === "SBC" && choosingSlot && saoPauloDateKey(new Date(data.startTime)) === sourceDay;
  if (!direct && !asksBookedTime && lastTeam.messageId !== data.bookingMessageId && !continued && !reschedulingToday
    && !(linkedNotice && intent === "unavailable")
    && intent !== "confirm" && !/\b(?:avaliacao|avaliação|consulta|agendamento)\b/iu.test(combined)) return null;
  // Citar o lembrete antigo não autoriza reativar uma ocorrência já liberada.
  if (reopening && !continued && intent === "confirm") return null;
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
      status: { in: reopening ? ["desmarcou"] : active } } });
    if (!reservation || reservation.clientPhone && phoneLookupKey(reservation.clientPhone) !== phoneLookupKey(context.conversation.contact.phone)) return null;
    if (reschedulingToday && !phoneLookupKey(reservation.clientPhone)) return null;
    if (reservation.startTime <= now && (!reschedulingToday || saoPauloDateKey(reservation.startTime) !== saoPauloDateKey(now))) return null;
    let appointment = reservation;
    const keepChoosing = (awaiting || reopening) && (asksBookedTime || ambiguousAnswer || intent === "confirm" || intent === "clarify");
    let body = asksBookedTime && !reopening ? "Sua avaliação está marcada para " + display(reservation.startTime) + "." : "";
    let slots: string[] = [];
    let noticeId: string | null = null;
    let nextTime: Date | undefined;
    let offersNextYear = false;
    let choice: { dayKey: string | null; time: string | null } | null = carried;
    if (choosingSlot) {
      const grid = context.prompt?.HORARIOS_OSASCO;
      const localGrid = unit === "Osasco" ? (Array.isArray(grid) ? grid.filter((slot): slot is string => typeof slot === "string") : []) : undefined;
      const options = rescheduleOptions(alternative ?? combined, previousSlots, now, localGrid, carried ?? undefined, context.source.timestamp);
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
      const usualTime = toSaoPauloTime(reservation.startTime);
      const nextYear = unit === "SBC" && mentionsNextYear(alternative ?? combined) && candidates.length > 1 && !options.chosen;
      const keepsUsualTime = nextYear && !/\b(?:manh[ãa]|noite)\b|\b(?:de|a|à|pela) tarde\b/iu.test(combined);
      const preferred = keepsUsualTime ? candidates.map(slot => {
        const usual = slot.slice(0, 11) + usualTime;
        return sbcEvaluationOptionsOn(slot.slice(0, 10), now).includes(usual) ? usual : slot;
      }) : candidates;
      slots = preferred.filter(slot => {
        const start = +new Date(slot + ":00-03:00");
        return start > +now && start !== +reservation.startTime && !busy.some(row => +row.startTime < start + duration && +row.endTime > start);
      }).slice(0,3);
      choice = { dayKey: options.dayKey, time: options.time };
      offersNextYear = nextYear && slots.length > 0;
      // A grade já exclui recesso e horizonte; conferir de novo aqui impede que
      // um caminho futuro grave uma avaliação em dia fechado.
      const open = unit !== "SBC" || slots.length > 0 && sbcEvaluationOptionsOn(slots[0].slice(0, 10), now).includes(slots[0]);
      if (intent === "reschedule" && options.chosen && slots.length > 0 && open && (unit !== "Osasco" || slots[0] === candidates[0])) nextTime = new Date(slots[0] + ":00-03:00");
      else if (nextYear && slots.length) body = "Tenho " + slots.map(slot => display(new Date(slot + ":00-03:00"))).join("; ").replace(/; (?=[^;]*$)/u, " ou ")
        + ". Qual fica melhor para você? Se preferir outro dia de janeiro, é só me dizer.";
      else body = slots.length ? "Para remarcar sua avaliação, tenho " + slots.map(slot => display(new Date(slot + ":00-03:00"))).join(" ou ") + ". Qual horário você prefere?"
        : "Qual outro dia e horário funciona para você remarcar sua avaliação?";
    }
    // Em SBC, quem avisa que não vem libera a vaga na hora, mesmo sem dizer outra
    // data (decisão de 24/12/2026). Consultar alternativas ou recusar só os horários
    // oferecidos mantém a reserva ativa até a nova escolha.
    const awaitingSlot = !nextTime && (intent === "unavailable" || choosingSlot || keepChoosing);
    const releasedByAbsence = awaitingSlot && !reopening && intent === "unavailable" && absent && !previousSlots.length;
    const unmarked = awaitingSlot && (reopening || preliminary === "reschedule" || releasedByAbsence);
    const confirming = intent === "confirm" && !keepChoosing;
    const status = nextTime ? scheduledEvaluationStatus(unit, reservation.procedimento, nextTime, "pendente", now)
      : confirming ? "confirmado" : intent === "cancel" || unmarked ? "desmarcou" : reservation.status;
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
    if (confirming) body = "Sua presença está confirmada para " + display(appointment.startTime) + ". Até lá!";
    if (intent === "cancel") body = "Sua avaliação de " + display(appointment.startTime) + " foi desmarcada. Se quiser escolher outra data, estou por aqui.";
    if (intent === "unavailable" && !slots.length) body = rescheduleInvitation;
    if (alternative && slots.length === 1) body = singleOption + display(new Date(slots[0] + ":00-03:00")) + "?";
    if (intent === "clarify" || ambiguousAnswer) body = clarifyChange;
    if (keepChoosing && ambiguousAnswer && !reopening && !previousSlots.length) {
      body = askDay;
    } else if (keepChoosing) {
      slots = previousSlots;
      body = reopening ? released : stillBooked + display(reservation.startTime) + ".";
      if (slots.length === 1 && ambiguousAfterAside) body += " Quer mudar para " + display(new Date(slots[0] + ":00-03:00")) + "?";
      else body += slots.length ? " Qual dos horários que enviei você prefere?" : " Qual novo dia e horário você prefere?";
    } else if (releasedByAbsence) {
      // O convite já foi feito antes de a ausência ficar clara: não repetir a mesma frase.
      if (body === prior.prompt) body = askDay;
    } else if (unmarked) body = released + " " + body;
    if (offersNextYear) body = nextYearIntro + " " + body;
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
      sourceMessageId: turn.sourceMessageId, prompt: body, currentStartTime: appointment.startTime.toISOString(),
      expectsReply: intent === "clarify" || ambiguousAnswer || awaitingSlot, awaitingSlot, slots,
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
