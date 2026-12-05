import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { getPipelineDealIdFromEvaluationNotes } from "@/lib/evaluation-scheduling";
import { phoneLookupKey } from "@/lib/phone";
import {
  ensureEvaluationConfirmationRequestAutomation,
  findEvaluationConfirmationRequestAutomation,
  getEvaluationConfirmationWindowHours,
} from "@/lib/whatsapp/evaluation-confirmation-automation";
import { evaluationConfirmationWindow } from "@/lib/whatsapp/evaluation-confirmation-window";
import {
  claimEvaluationMessageExecution,
  evaluationMessageExecutionKey,
  evaluationMessageWasProtected,
  markEvaluationMessageFailed,
} from "@/lib/whatsapp/evaluation-message-execution";
import {
  EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER,
  buildEvaluationConfirmationRequestMessage,
  getEvaluationScheduleUnitConfig,
  getEvaluationScheduleAutomationMessage,
  type EvaluationScheduleUnitConfig,
} from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { sendAutomationText } from "@/lib/whatsapp/automation-sender";
import { getInstancesForRequest } from "@/lib/whatsapp/instance-resolver";

type AccessibleInstance = Awaited<ReturnType<typeof getInstancesForRequest>>["instances"][number];

export type EvaluationConfirmationContext = {
  instance: Pick<AccessibleInstance, "id" | "name" | "status" | "provider">;
  unitConfig: EvaluationScheduleUnitConfig;
  conversation: {
    id: string;
    instanceId: string;
    lastKnownJid: string | null;
    contact: { phone: string; name: string | null };
  };
  appointment: {
    id: string;
    clientName: string;
    startTime: Date;
  } | null;
  beforeAutomaticSend?: () => Promise<void>;
  prepareConversation?: () => Promise<EvaluationConfirmationContext["conversation"]>;
};

async function confirmationWasSent(automationId: string, appointment: { id: string; startTime: Date }) {
  return evaluationMessageWasProtected({
    automationId,
    action: EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER,
    appointmentId: appointment.id,
    startTime: appointment.startTime,
  });
}

export async function resolveEvaluationConfirmationContext(
  req: Request,
  conversationId: string,
): Promise<EvaluationConfirmationContext | null> {
  const requestedAppointmentId = new URL(req.url).searchParams.get("appointmentId")?.trim() || null;
  const { instances } = await getInstancesForRequest(req);
  const eligibleInstances = instances.filter((candidate) => (
    candidate.canReply === true
    && Boolean(getEvaluationScheduleUnitConfig({
      unit: candidate.unit,
      instanceId: candidate.id,
    }))
  ));
  if (eligibleInstances.length === 0) return null;

  const conversation = await prisma.whatsAppConversation.findFirst({
    where: {
      id: conversationId,
      instanceId: { in: eligibleInstances.map((instance) => instance.id) },
    },
    select: {
      id: true,
      instanceId: true,
      lastKnownJid: true,
      contact: { select: { phone: true, name: true } },
    },
  });
  if (!conversation) return null;
  const instance = eligibleInstances.find((candidate) => candidate.id === conversation.instanceId);
  const unitConfig = getEvaluationScheduleUnitConfig({
    unit: instance?.unit,
    instanceId: instance?.id,
  });
  if (!instance || !unitConfig) return null;

  const phoneKey = phoneLookupKey(conversation.contact.phone);
  const phoneSuffix = phoneKey?.slice(-8) || "";
  if (phoneSuffix.length < 8) {
    return { instance, unitConfig, conversation, appointment: null };
  }

  const appointmentCandidates = await prisma.agendamento.findMany({
    where: {
      ...(requestedAppointmentId ? { id: requestedAppointmentId } : {}),
      unit: unitConfig.unit,
      clientPhone: { contains: phoneSuffix },
      procedimento: { contains: "avalia", mode: "insensitive" },
      status: { in: ["pendente", "nao_confirmou"] },
      startTime: { gt: new Date() },
      notes: { contains: "[pipelineDealId:" },
    },
    select: {
      id: true,
      clientName: true,
      clientPhone: true,
      startTime: true,
      notes: true,
    },
    orderBy: { startTime: "asc" },
    take: 10,
  });
  const exactAppointments = appointmentCandidates.filter((appointment) => (
    phoneLookupKey(appointment.clientPhone) === phoneKey
  ));
  const dealIds = exactAppointments
    .map((appointment) => getPipelineDealIdFromEvaluationNotes(appointment.notes))
    .filter((dealId): dealId is string => Boolean(dealId));
  if (dealIds.length === 0) {
    return { instance, unitConfig, conversation, appointment: null };
  }

  const scheduledDeals = await prisma.salesPipeline.findMany({
    where: {
      id: { in: dealIds },
      unit: unitConfig.unit,
      stage: "agendado",
    },
    select: { id: true },
  });
  const scheduledDealIds = new Set(scheduledDeals.map((deal) => deal.id));
  const appointment = exactAppointments.find((candidate) => {
    const dealId = getPipelineDealIdFromEvaluationNotes(candidate.notes);
    return Boolean(dealId && scheduledDealIds.has(dealId));
  });

  return {
    instance,
    unitConfig,
    conversation,
    appointment: appointment
      ? {
          id: appointment.id,
          clientName: appointment.clientName,
          startTime: appointment.startTime,
        }
      : null,
  };
}

function hiddenConfirmation(reason: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ visible: false, alreadySent: false, reason, ...extra });
}

type ContextResolver = () => Promise<EvaluationConfirmationContext | NextResponse | null>;

export async function getEvaluationConfirmation(resolve: ContextResolver) {
  try {
    const context = await resolve();
    if (context instanceof NextResponse) return context;
    if (!context) return hiddenConfirmation("not_applicable");
    if (!context.appointment) return hiddenConfirmation("not_scheduled");

    const automation = await findEvaluationConfirmationRequestAutomation(context.unitConfig.unit, prisma, false);
    if (automation && !automation.isActive) return hiddenConfirmation("automation_inactive");

    const windowHours = getEvaluationConfirmationWindowHours(automation?.triggerConfig);
    const window = evaluationConfirmationWindow({
      startTime: context.appointment.startTime,
      windowHours,
    });
    const alreadySent = automation
      ? await confirmationWasSent(automation.id, context.appointment)
      : false;

    return NextResponse.json({
      visible: window.state === "available",
      alreadySent,
      reason: window.state,
      appointmentId: context.appointment.id,
      startTime: context.appointment.startTime.toISOString(),
      eligibleAt: window.eligibleAt.toISOString(),
      windowHours,
      startsConversation: !context.conversation.id,
      instanceName: context.unitConfig.instanceDisplayName,
      phone: context.conversation.contact.phone,
      connected: context.instance.status === "connected",
    });
  } catch (error) {
    console.error("[Evaluation Confirmation Eligibility API Error]:", error);
    return NextResponse.json({ error: "Erro ao verificar a confirmação da avaliação" }, { status: 500 });
  }
}

export async function sendEvaluationConfirmation(req: Request, resolve: ContextResolver) {
  let automation: Awaited<ReturnType<typeof ensureEvaluationConfirmationRequestAutomation>> | null = null;
  let context: EvaluationConfirmationContext | null = null;
  let claimedLogId: string | null = null;
  let automaticDispatchStarted = false;

  try {
    const resolved = await resolve();
    if (resolved instanceof NextResponse) return resolved;
    context = resolved;
    if (!context?.appointment) {
      return NextResponse.json({ error: "Não há uma avaliação agendada para confirmar nesta conversa." }, { status: 409 });
    }

    automation = await ensureEvaluationConfirmationRequestAutomation(
      context.unitConfig.unit,
      req.headers.get("x-user-name") || "Sistema",
    );
    if (!automation.isActive) {
      return NextResponse.json({ error: "A automação de confirmação está desativada." }, { status: 409 });
    }

    const windowHours = getEvaluationConfirmationWindowHours(automation.triggerConfig);
    const window = evaluationConfirmationWindow({
      startTime: context.appointment.startTime,
      windowHours,
    });
    // O botão usa a janela configurável. O lote já selecionou o próximo dia civil de SBC.
    if (window.state === "expired" || (window.state === "too_early" && !context.beforeAutomaticSend)) {
      return NextResponse.json({
        error: `A confirmação só pode ser enviada nas ${windowHours} hora${windowHours === 1 ? "" : "s"} anteriores à avaliação.`,
      }, { status: 409 });
    }
    if (context.instance.status !== "connected") {
      return NextResponse.json({
        error: `A instância ${context.unitConfig.instanceDisplayName} não está conectada.`,
      }, { status: 409 });
    }

    if (await confirmationWasSent(automation.id, context.appointment)) {
      return NextResponse.json({
        status: "already_sent",
        appointmentId: context.appointment.id,
        startTime: context.appointment.startTime.toISOString(),
      });
    }

    const messageTemplate = getEvaluationScheduleAutomationMessage(automation.steps)
      || context.unitConfig.confirmationRequestTemplate;
    const message = buildEvaluationConfirmationRequestMessage({
      unit: context.unitConfig.unit,
      clientName: context.appointment.clientName,
      startTime: context.appointment.startTime,
      template: messageTemplate,
    });

    const executionKey = evaluationMessageExecutionKey(
      context.appointment.id,
      context.appointment.startTime,
    );
    const triggerData = {
      topic: "AGENDA",
      action: EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER,
      appointmentId: context.appointment.id,
      executionKey,
      conversationId: context.conversation.id,
      instanceId: context.instance.id,
      unit: context.unitConfig.unit,
      startTime: context.appointment.startTime.toISOString(),
      source: context.beforeAutomaticSend ? "automatic" : "manual",
    };
    const claim = await claimEvaluationMessageExecution({
      automationId: automation.id,
      action: EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER,
      appointmentId: context.appointment.id,
      startTime: context.appointment.startTime,
      contactPhone: context.conversation.contact.phone,
      contactName: context.appointment.clientName,
      triggerData,
    });
    if (claim.status === "already_sent") {
      return NextResponse.json({
        status: "already_sent",
        appointmentId: context.appointment.id,
        startTime: context.appointment.startTime.toISOString(),
      });
    }
    claimedLogId = claim.logId;

    // Só materializa a conversa depois da reserva compartilhada com o cron.
    if (context.prepareConversation) {
      context.conversation = await context.prepareConversation();
      triggerData.conversationId = context.conversation.id;
    }

    const beforeAutomaticSend = context.beforeAutomaticSend;
    const sent = await sendAutomationText({
      dbInstance: context.instance,
      conversationId: context.conversation.id,
      contactPhone: context.conversation.contact.phone,
      lastKnownJid: context.conversation.lastKnownJid,
      message,
      respondedByName: "Automação de agenda",
      requireProviderMessageId: Boolean(beforeAutomaticSend),
      beforeSend: beforeAutomaticSend ? async () => {
        await beforeAutomaticSend();
        automaticDispatchStarted = true;
      } : undefined,
    });

    try {
      await prisma.$transaction([
        prisma.automation.update({
          where: { id: automation.id },
          data: {
            executionCount: { increment: 1 },
            lastExecutedAt: new Date(),
          },
        }),
        prisma.automationLog.update({
          where: { id: claim.logId },
          data: {
            triggerData: { ...triggerData, confirmationMessageId: sent.messageId, confirmationSentAt: sent.sentAt.toISOString() },
            result: "success",
            error: null,
          },
        }),
      ]);
    } catch (logError) {
      console.error("[Evaluation Confirmation] Mensagem enviada sem atualizar o histórico:", logError);
    }

    return NextResponse.json({
      status: "sent",
      conversationId: context.conversation.id,
      targetInstanceId: context.instance.id,
      appointmentId: context.appointment.id,
      startTime: context.appointment.startTime.toISOString(),
    });
  } catch (error) {
    console.error("[Evaluation Confirmation Send API Error]:", error);
    if (claimedLogId && automaticDispatchStarted) {
      // Uma falha após iniciar o HTTP pode ocorrer depois de o WhatsApp aceitar a mensagem.
      // A reserva continua protegida para que nem o cron nem o botão repitam o disparo.
      await prisma.automationLog.update({ where: { id: claimedLogId }, data: {
        error: "Envio automático com resultado incerto. Conferir o WhatsApp antes de reenviar.",
      } }).catch(() => {});
    } else if (claimedLogId) {
      await markEvaluationMessageFailed(claimedLogId, error);
    } else if (automation) {
      await prisma.automationLog.create({
        data: {
          automationId: automation.id,
          contactPhone: context?.conversation.contact.phone || null,
          contactName: context?.appointment?.clientName || context?.conversation.contact.name || null,
          triggerData: {
            topic: "AGENDA",
            action: EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER,
            appointmentId: context?.appointment?.id || null,
            conversationId: context?.conversation.id || null,
            instanceId: context?.instance.id || null,
            unit: context?.unitConfig.unit || null,
            startTime: context?.appointment?.startTime.toISOString() || null,
          },
          result: "failed",
          error: error instanceof Error ? error.message.slice(0, 1000) : "Erro desconhecido",
        },
      }).catch(() => {});
    }
    return NextResponse.json({ error: "Não foi possível enviar a confirmação da avaliação." }, { status: 500 });
  }
}
