import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import { prisma } from "@/lib/db";
import { routeAliceHandoff } from "@/lib/ai-assistant/handoff";
import { aliceAutonomyRequiresHumanOwnership } from "@/lib/ai-assistant/autonomy/policy";

export type AliceHandoffReceipt = { messageId: string; sentAt: Date };

export async function finishAliceAutonomousTurn(params: {
  turn: AliceAutonomousTurn; token: string; status: "skipped" | "needs_human" | "uncertain" | "failed";
  reason: string; database?: typeof prisma; now?: Date; handoffReceipt?: AliceHandoffReceipt;
}) {
  const database = params.database || prisma;
  const now = params.now || new Date();
  const receipt = params.handoffReceipt;
  return database.$transaction(async (tx) => {
    const updated = await tx.aliceAutonomousTurn.updateMany({
      where: { id: params.turn.id, instanceId: params.turn.instanceId, claimToken: params.token, status: { in: ["processing", "sending"] } },
      data: { status: params.status, completedAt: now, messagesJson: params.status === "uncertain" ? undefined : Prisma.JsonNull, claimToken: null, error: params.reason,
        ...(receipt && { firstSentAt: receipt.sentAt, nextMessageIndex: 1, providerMessageIds: [receipt.messageId] }) },
    });
    const recoverableScheduleOffer = params.reason === "schedule_option_expired_or_invalid";
    if (updated.count && aliceAutonomyRequiresHumanOwnership(params.status, params.reason) && !recoverableScheduleOffer) {
      await tx.whatsAppConversation.updateMany({
        where: { id: params.turn.conversationId, instanceId: params.turn.instanceId, aiMode: "agent" },
        data: { aiMode: "manual", aiModeUpdatedAt: now, aiModeUpdatedBy: "alice-handoff", ...(receipt && { lastOutboundAt: receipt.sentAt }) },
      });
      await tx.aliceAutonomousTurn.updateMany({
        where: { conversationId: params.turn.conversationId, id: { not: params.turn.id }, status: "queued" },
        data: { status: "skipped", completedAt: now, messagesJson: Prisma.JsonNull, error: "conversation_requires_human" },
      });
    }
    return updated.count > 0;
  });
}

export async function notifyAliceAutonomousHandoff(
  turn: AliceAutonomousTurn, reason: "clinical_safety" | "unsupported_procedure" | "model_requested", handoff = routeAliceHandoff,
) {
  // A falha da notificação nunca autoriza retomar ou repetir o envio externo.
  const unit = autonomousUnit(turn.instanceId);
  if (!unit) return;
  try {
    await handoff({ conversationId: turn.conversationId, instanceId: turn.instanceId, sourceMessageId: turn.sourceMessageId, unit, reason });
  } catch { console.error("[AliceAutonomy] internal handoff unavailable"); }
}
