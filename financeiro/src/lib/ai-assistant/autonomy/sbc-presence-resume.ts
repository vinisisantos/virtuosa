import type { Prisma } from "@prisma/client";
import { attendanceReplyNeedsAlice } from "@/lib/ai-assistant/sbc-attendance-reply";
import { classifyAliceHandoff } from "@/lib/ai-assistant/safety";
import { aliceCustomerBoundary } from "@/lib/ai-assistant/autonomy/customer-boundary";
import { EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER as confirmation } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";

type Params = { conversationId: string; instanceId: string; handedOffAt: Date;
  source: { id: string; type: string; body: string; timestamp: Date } };
/** Revisões que pertencem à equipe, mesmo quando a cliente responde ao pedido de presença. */
const teamReview = ["clinical_safety", "minor_requires_review", "customer_contact_refused", "customer_requested_human", "customer_declined"];

/**
 * A Alice passou a conversa para a equipe e, dias depois, o CRM pediu a presença.
 * Quem responde que não vem, quer outra data ou tem dúvida volta para a Alice.
 * A confirmação pura continua com a equipe, por decisão de 21/12/2026.
 */
export async function canResumeAfterPresenceRequest(tx: Prisma.TransactionClient, params: Params) {
  const { conversationId, instanceId, handedOffAt, source } = params;
  if (source.type !== "text" || !source.body.trim() || source.timestamp <= handedOffAt) return false;
  const lastTeam = await tx.whatsAppMessage.findFirst({ where: { conversationId, fromMe: true,
    timestamp: { gt: handedOffAt }, status: { notIn: ["deleted", "failed", "error"] } },
    orderBy: [{ timestamp: "desc" }, { id: "desc" }], select: { messageId: true, respondedBy: true, timestamp: true } });
  if (!lastTeam || lastTeam.respondedBy || lastTeam.timestamp > source.timestamp) return false;
  const pending = await tx.whatsAppMessage.findMany({ where: { conversationId, fromMe: false,
    timestamp: { gte: lastTeam.timestamp }, status: { not: "deleted" }, NOT: { type: "secretEncryptedMessage", body: "" } },
    orderBy: [{ timestamp: "asc" }, { id: "asc" }], take: 20, select: { type: true, body: true } });
  const bodies = pending.map(message => message.body);
  if (pending.some(message => message.type !== "text") || !attendanceReplyNeedsAlice(bodies)
    || aliceCustomerBoundary(pending) || classifyAliceHandoff({ unit: "SBC", incomingMessages: bodies })) return false;
  const [request, review, escalated] = await Promise.all([
    tx.automationLog.findFirst({ where: { result: "success", automation: { unit: "SBC", triggerType: confirmation },
      AND: [{ triggerData: { path: ["confirmationMessageId"], equals: lastTeam.messageId } },
        { triggerData: { path: ["conversationId"], equals: conversationId } },
        { triggerData: { path: ["instanceId"], equals: instanceId } }] }, select: { id: true } }),
    tx.aliceAutonomousTurn.findFirst({ where: { conversationId, instanceId, status: { in: ["needs_human", "failed"] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { error: true } }),
    tx.leadMemory.findFirst({ where: { conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } }),
  ]);
  return Boolean(request && !escalated && !teamReview.includes(review?.error || ""));
}
