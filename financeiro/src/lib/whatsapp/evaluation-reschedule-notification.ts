import { prisma } from "@/lib/db";
import { phoneLookupKey } from "@/lib/phone";
import { findConversationByPhone } from "@/lib/whatsapp/conversation-starter";
import { ensureEvaluationRescheduleAutomation } from "@/lib/whatsapp/evaluation-reschedule-automation";
import { markEvaluationMessageSuccess } from "@/lib/whatsapp/evaluation-message-execution";
import {
  DEFAULT_EVALUATION_RESCHEDULED_TEMPLATE,
  EVALUATION_RESCHEDULED_AUTOMATION_TRIGGER,
  buildEvaluationRescheduledMessage,
  getEvaluationScheduleAutomationMessage,
  getEvaluationScheduleUnitConfigByUnit,
} from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { sendAutomationText } from "@/lib/whatsapp/automation-sender";

export type EvaluationRescheduleNotificationResult = {
  status: "not_applicable" | "already_sent" | "in_progress" | "sent" | "failed";
};

type Reschedule = {
  unit: string;
  appointmentId: string;
  clientName: string;
  clientPhone: string | null;
  previousStartTime: Date;
  startTime: Date;
  updatedAt: Date;
  createdBy?: string | null;
};

const LOG_PREFIX = "evaluation-reschedule:";

async function verifyReschedule(params: Reschedule, contactPhone: string) {
  const current = await prisma.agendamento.findUnique({
    where: { id: params.appointmentId },
    select: { unit: true, status: true, clientPhone: true, startTime: true, updatedAt: true },
  });
  if (!current || current.unit !== params.unit
    || !["pendente", "confirmado", "nao_confirmou"].includes(current.status)
    || current.updatedAt.getTime() !== params.updatedAt.getTime()
    || current.startTime.getTime() !== params.startTime.getTime()
    || current.startTime.getTime() <= Date.now()
    || phoneLookupKey(current.clientPhone) !== phoneLookupKey(contactPhone)) {
    throw new Error("A avaliação mudou antes do aviso de remarcação. Confira a agenda.");
  }
}

class ConcurrentReschedule extends Error {}

export async function sendEvaluationRescheduleNotification(params: Reschedule): Promise<EvaluationRescheduleNotificationResult> {
  const unitConfig = getEvaluationScheduleUnitConfigByUnit(params.unit);
  if (!unitConfig || params.previousStartTime.getTime() === params.startTime.getTime()) {
    return { status: "not_applicable" };
  }
  if (!params.clientPhone || !/^\d{10,11}$/.test(phoneLookupKey(params.clientPhone) || "")) return { status: "failed" };

  const previousStartTime = params.previousStartTime.toISOString();
  const startTime = params.startTime.toISOString();
  const executionKey = `${params.appointmentId}:${previousStartTime}:${startTime}`;
  const version = params.updatedAt.toISOString();
  // A mesma troca A → B pode ocorrer de novo após uma volta a A. A versão vem da gravação da agenda.
  const logId = `${LOG_PREFIX}${params.appointmentId}:${version}:${startTime}`;
  const triggerData = {
    topic: "AGENDA", action: EVALUATION_RESCHEDULED_AUTOMATION_TRIGGER,
    appointmentId: params.appointmentId, executionKey, previousStartTime, startTime, version,
    instanceId: unitConfig.instanceId, unit: unitConfig.unit, conversationId: null as string | null,
  };
  let automationId: string | undefined;
  let claimed = false;
  let savedMessageRowId: string | undefined;
  try {
    const automation = await ensureEvaluationRescheduleAutomation(unitConfig.unit, params.createdBy);
    automationId = automation.id;
    if (!automation.isActive) return { status: "not_applicable" };

    // Respeitar recibos anteriores à introdução do identificador por versão.
    const legacy = await prisma.automationLog.findFirst({
      where: {
        automationId, result: "success", NOT: { id: { startsWith: LOG_PREFIX } },
        executedAt: { gte: params.updatedAt }, triggerData: { path: ["executionKey"], equals: executionKey },
      },
      select: { id: true },
    });
    if (legacy) return { status: "already_sent" };

    const [instance, conversation] = await Promise.all([
      prisma.whatsAppInstance.findUnique({
        where: { id: unitConfig.instanceId },
        select: { id: true, name: true, provider: true, status: true },
      }),
      findConversationByPhone({ phone: params.clientPhone, instanceIds: [unitConfig.instanceId] }),
    ]);
    if (!instance || instance.status !== "connected") {
      throw new Error(`A instância ${unitConfig.instanceDisplayName} não está conectada.`);
    }
    if (!conversation || conversation.instanceId !== instance.id) {
      throw new Error(`Conversa não encontrada na ${unitConfig.instanceDisplayName}.`);
    }
    triggerData.conversationId = conversation.id;
    const message = buildEvaluationRescheduledMessage({
      unit: unitConfig.unit, clientName: params.clientName, startTime: params.startTime,
      template: getEvaluationScheduleAutomationMessage(automation.steps) || DEFAULT_EVALUATION_RESCHEDULED_TEMPLATE,
    });

    const sent = await sendAutomationText({
      dbInstance: instance, conversationId: conversation.id, contactPhone: conversation.contact.phone,
      lastKnownJid: conversation.lastKnownJid, message, respondedByName: "Automação de agenda",
      requireProviderMessageId: true,
      beforeSend: async () => {
        await verifyReschedule(params, conversation.contact.phone);
        try {
          await prisma.automationLog.create({
            data: { id: logId, automationId: automation.id, contactPhone: conversation.contact.phone,
              contactName: params.clientName, triggerData, result: "processing" },
            select: { id: true },
          });
          claimed = true;
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
            throw new ConcurrentReschedule();
          }
          throw error;
        }
      },
    });

    // O recibo independe da atualização do contador. Uma falha local nunca libera a chave para reenvio.
    savedMessageRowId = sent.messageRowId;
    await markEvaluationMessageSuccess(logId, {
      ...triggerData, ...(unitConfig.unit === "SBC" && { rescheduleMessageId: sent.messageId }),
    });
    await prisma.automation.update({
      where: { id: automation.id },
      data: { executionCount: { increment: 1 }, lastExecutedAt: new Date() },
    }).catch(() => console.error("[Evaluation Reschedule] Falha ao atualizar contador de avisos."));
    return { status: "sent" };
  } catch (error) {
    if (error instanceof ConcurrentReschedule) {
      const previous = await prisma.automationLog.findUnique({
        where: { id: logId }, select: { result: true },
      }).catch(() => null);
      if (previous?.result === "success") return { status: "already_sent" };
      return { status: previous?.result === "processing" ? "in_progress" : "failed" };
    }
    if (claimed) {
      await prisma.automationLog.updateMany({
        where: { id: logId, result: "processing" },
        data: { result: "failed", triggerData: { ...triggerData, deliveryUncertain: true,
          ...(savedMessageRowId && { savedMessageRowId }) },
          error: "Envio iniciado sem confirmação local. Verifique a conversa antes de reenviar." },
      }).catch(() => console.error("[Evaluation Reschedule] Conferir aviso em processamento."));
    } else if (automationId) {
      await prisma.automationLog.create({
        data: { automationId, contactPhone: params.clientPhone, contactName: params.clientName,
          triggerData, result: "failed", error: error instanceof Error ? error.message.slice(0, 1000) : "Erro antes do envio" },
      }).catch(() => console.error("[Evaluation Reschedule] Falha ao registrar aviso não iniciado."));
    }
    return { status: "failed" };
  }
}
