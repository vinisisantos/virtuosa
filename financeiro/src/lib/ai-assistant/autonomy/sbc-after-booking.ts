import { Prisma } from "@prisma/client";
import { pendingCustomerRequest } from "@/lib/ai-assistant/autonomy/unanswered";
import { phoneLookupKey } from "@/lib/phone";
import { ALICE_ATTENDANT_NAME, inboxMessageAuthorName } from "@/lib/whatsapp/inbox-attendant";
import {
  EVALUATION_SCHEDULED_AUTOMATION_TRIGGER as scheduled,
  EVALUATION_RESCHEDULED_AUTOMATION_TRIGGER as rescheduled,
  EVALUATION_DAY_REMINDER_AUTOMATION_TRIGGER as reminder,
  EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER as confirmation,
} from "@/lib/whatsapp/evaluation-schedule-confirmation-message";

type Params = {
  conversationId: string; instanceId: string; phone: string | null; pausedAt: Date; lastMessageId: string;
  source: { id: string; timestamp: Date }; now: Date;
};
type Receipt = { kind: string; messageId: string; appointmentId: string; startTime: Date; announced: string };

/** Um lembrete pode intermediar a conversa, mas só a reserva da equipe encerra a intervenção. */
export async function canResumeAfterSbcBooking(tx: Prisma.TransactionClient, params: Params) {
  const { conversationId, instanceId, phone, pausedAt, lastMessageId, source, now } = params;
  const key = phoneLookupKey(phone);
  if (!key || key.length < 10 || !lastMessageId || source.timestamp <= pausedAt) return false;

  const receipts = await tx.$queryRaw<Receipt[]>(Prisma.sql`
    SELECT a."triggerType" AS kind, ap.id AS "appointmentId", ap."startTime", l."triggerData"->>'startTime' AS announced,
      CASE a."triggerType"
        WHEN ${scheduled} THEN l."triggerData"->>'bookingMessageId'
        WHEN ${rescheduled} THEN l."triggerData"->>'rescheduleMessageId'
        WHEN ${reminder} THEN l."triggerData"->>'reminderMessageId'
        WHEN ${confirmation} THEN l."triggerData"->>'confirmationMessageId'
      END AS "messageId"
    FROM "AutomationLog" l JOIN "Automation" a ON a.id=l."automationId"
    JOIN "Agendamento" ap ON ap.id=l."triggerData"->>'appointmentId'
    WHERE a.unit='SBC' AND a."triggerType" IN (${scheduled},${rescheduled},${reminder},${confirmation})
      AND l.result='success' AND l."executedAt" > ${pausedAt}
      AND l."triggerData"->>'conversationId'=${conversationId} AND l."triggerData"->>'instanceId'=${instanceId}
      AND ap.unit='SBC' AND ap.procedimento ILIKE '%avalia%' AND ap."endTime" > ${now}
      AND ap.status IN ('pendente','confirmado','nao_confirmou')
      AND regexp_replace(ap."clientPhone",'[^0-9]','','g') IN (${key},${"55" + key})
      AND NOT EXISTS (SELECT 1 FROM "LeadMemory" WHERE "conversationId"=${conversationId} AND unidade='SBC' AND "escalarHumano")
      AND NOT EXISTS (SELECT 1 FROM "PipelineCommercialHold" WHERE "conversationId"=${conversationId})
      AND NOT EXISTS (SELECT 1 FROM "AliceAutonomousTurn" WHERE "conversationId"=${conversationId} AND "sourceMessageId"=${source.id})
    ORDER BY l."executedAt" DESC LIMIT 10`);

  const current = receipts.find(r => r.messageId === lastMessageId && r.startTime.toISOString() === r.announced);
  if (!current || current.kind === confirmation) return false;
  const history = await tx.whatsAppMessage.findMany({
    where: { conversationId, timestamp: { gt: pausedAt }, status: { notIn: ["deleted", "failed", "error"] },
      NOT: { type: "secretEncryptedMessage", body: "" } },
    orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30,
    select: { id: true, messageId: true, fromMe: true, type: true, body: true, respondedBy: true, respondedByName: true, timestamp: true },
  });
  if (!pendingCustomerRequest(history, source.id)) return false;
  const sinceBooking = [];
  for (const message of history) {
    if (!message.fromMe) {
      sinceBooking.push(message);
      continue;
    }
    if (message.respondedBy || inboxMessageAuthorName(message) === ALICE_ATTENDANT_NAME || message.timestamp >= source.timestamp) return false;
    const receipt = receipts.find(r => r.messageId === message.messageId
      && r.appointmentId === current.appointmentId && r.announced === current.announced);
    if (!receipt) return false;
    if (receipt.kind === scheduled || receipt.kind === rescheduled) {
      // O lembrete não resolve um pedido anterior de atendimento humano ou de interrupção.
      return pendingCustomerRequest(sinceBooking, source.id);
    }
  }
  return false;
}
