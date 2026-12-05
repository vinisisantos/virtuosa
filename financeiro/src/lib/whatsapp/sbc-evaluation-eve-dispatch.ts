import { prisma } from "@/lib/db";
import { saoPauloDayRange } from "@/lib/date-filter";
import { getPipelineDealIdFromEvaluationNotes } from "@/lib/evaluation-scheduling";
import { createConversationForInstance, findConversationByPhone, validEvaluationPhone } from "@/lib/whatsapp/conversation-starter";
import { sendEvaluationConfirmation } from "@/lib/whatsapp/evaluation-confirmation-handler";
import { findEvaluationConfirmationRequestAutomation } from "@/lib/whatsapp/evaluation-confirmation-automation";
import { evaluationMessageExecutionLogId } from "@/lib/whatsapp/evaluation-message-execution";
import { EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER as action, getEvaluationScheduleUnitConfigByUnit } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";

const appointmentFields = { id: true, startTime: true, clientName: true, clientPhone: true, notes: true } as const;
type Appointment = { id: string; startTime: Date; clientName: string; clientPhone: string | null; notes: string | null };

async function recipient(appointment: Appointment) {
  const dealId = getPipelineDealIdFromEvaluationNotes(appointment.notes);
  const phone = validEvaluationPhone(appointment.clientPhone);
  if (!dealId) return phone;
  const deal = await prisma.salesPipeline.findFirst({ where: { id: dealId, unit: "SBC", stage: "agendado" }, select: { clientId: true } });
  if (!deal || phone) return deal ? phone : null;
  const client = await prisma.client.findFirst({ where: { id: deal.clientId, unit: "SBC" }, select: { phone: true } });
  return validEvaluationPhone(client?.phone);
}

export async function sendSbcEveRequests(now = new Date()) {
  const { start: today, end: tomorrow } = saoPauloDayRange(now);
  const result = { eligible: 0, sent: 0, failed: 0 };
  if (+now < +today + 14 * 3_600_000) return result;
  const unitConfig = getEvaluationScheduleUnitConfigByUnit("SBC")!;
  const where = { unit: "SBC", status: { in: ["pendente", "nao_confirmou"] }, procedimento: { contains: "avalia", mode: "insensitive" as const },
    startTime: { gte: tomorrow, lt: new Date(+tomorrow + 86_400_000) }, createdAt: { lt: today } };
  const candidates = await prisma.agendamento.findMany({ where, select: appointmentFields, orderBy: [{ startTime: "asc" }, { id: "asc" }] });
  if (!candidates.length) return result;
  const automation = await findEvaluationConfirmationRequestAutomation("SBC", prisma, false);
  if (!automation?.isActive) return result;
  const key = (appointment: Appointment) => evaluationMessageExecutionLogId({ action, automationId: automation.id, appointmentId: appointment.id, startTime: appointment.startTime });
  const logs = await prisma.automationLog.findMany({ where: { id: { in: candidates.map(key) } }, select: { id: true, result: true } });
  const prior = new Map(logs.map(log => [log.id, log]));
  const due = candidates.filter(item => !prior.has(key(item)) || prior.get(key(item))?.result === "failed")
    .sort((a,b) => Number(prior.has(key(a))) - Number(prior.has(key(b))));
  result.eligible = due.length;
  if (!due.length) return result;
  const instance = await prisma.whatsAppInstance.findFirst({ where: { id: unitConfig.instanceId, unit: "SBC", status: "connected" },
    select: { id: true, name: true, status: true, provider: true } });
  if (!instance) throw new Error("Caixa de leads de SBC desconectada");
  const request = new Request("https://clinicasgestao.com.br/api/cron/whatsapp-callbacks");
  const deadline = Date.now() + 35_000;
  for (const appointment of due) {
    if (Date.now() >= deadline) break;
    const phone = await recipient(appointment);
    if (!phone) continue;
    const conversation = await findConversationByPhone({ phone, instanceIds: [instance.id] });
    const response = await sendEvaluationConfirmation(request, async () => ({
      instance, unitConfig, appointment,
      conversation: conversation || { id: "", instanceId: instance.id, lastKnownJid: null, contact: { name: appointment.clientName, phone } },
      prepareConversation: conversation ? undefined : () => createConversationForInstance({ instanceId: instance.id, phone, contactName: appointment.clientName, unit: "SBC" }),
      beforeAutomaticSend: async () => {
        const current = await prisma.agendamento.findFirst({ where: { ...where, id: appointment.id, startTime: appointment.startTime }, select: appointmentFields });
        if (!current || await recipient(current) !== phone) throw new Error("A avaliação ou o destinatário mudou antes do envio.");
      },
    }));
    if (!response.ok) result.failed++;
    else if ((await response.json()).status === "sent") result.sent++;
  }
  return result;
}
