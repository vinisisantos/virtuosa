import { aliceMayAttend, aliceOnlyInChosenConversations, autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { teamRepliedByPhone } from "@/lib/ai-assistant/autonomy/phone-reply";
import type { AliceAutonomousTurn } from "@prisma/client";
import { prisma } from "@/lib/db";
import { loadCrossedAliceReplies } from "@/lib/ai-assistant/autonomy/crossed-replies";
import { loadAliceAutonomyConfig } from "@/lib/ai-assistant/autonomy/config";
import { ALICE_AUTONOMY_LEASE_MS, aliceAutonomyConversationEligible } from "@/lib/ai-assistant/autonomy/policy";

export class AliceAutonomyStopped extends Error {
  constructor() { super("conversation_changed_before_send"); }
}

export async function validateAliceAutonomousTurn(
  turn: AliceAutonomousTurn, token: string, status: "processing" | "sending", database = prisma,
) {
  if (!aliceMayAttend(turn.instanceId, new Date(), turn.createdAt) || !(await loadAliceAutonomyConfig(database, turn.instanceId)).enabled) return false;
  const [current, conversation, messages] = await Promise.all([
    database.aliceAutonomousTurn.findFirst({ where: { id: turn.id, claimToken: token, status,
      conversationId: turn.conversationId, instanceId: turn.instanceId, sourceMessageId: turn.sourceMessageId,
      claimedAt: { gte: new Date(Date.now() - ALICE_AUTONOMY_LEASE_MS) } }, select: { id: true } }),
    database.whatsAppConversation.findFirst({ where: { id: turn.conversationId, instanceId: turn.instanceId }, select: {
      instanceId: true, aiMode: true, aiModeUpdatedAt: true, status: true, blockedAt: true, archivedAt: true, commercialPaused: true,
      instance: { select: { status: true, unit: true } }, commercialHolds: { select: { dealId: true }, take: 1 },
    } }),
    database.whatsAppMessage.findMany({ where: { conversationId: turn.conversationId, status: { not: "deleted" },
      NOT: { type: "secretEncryptedMessage", body: "" } },
      select: { id: true, messageId: true, fromMe: true, respondedBy: true, respondedByName: true },
      orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30 }),
  ]);
  if (!current || !conversation || !aliceAutonomyConversationEligible(conversation)
    || conversation.instance.status !== "connected" || conversation.instance.unit !== autonomousUnit(turn.instanceId) || conversation.commercialHolds.length) return false;
  if (aliceOnlyInChosenConversations(turn.instanceId) && conversation.aiModeUpdatedAt
    && await teamRepliedByPhone({ conversationId: turn.conversationId, since: conversation.aiModeUpdatedAt }, database)) return false;
  const own = Array.isArray(turn.providerMessageIds) ? turn.providerMessageIds : [];
  const latestCustomer = messages.findIndex(message => !message.fromMe);
  if (latestCustomer < 0 || messages[latestCustomer].id !== turn.sourceMessageId) return false;
  const others = messages.slice(0, latestCustomer).filter(message => !own.includes(message.messageId)
    && message.respondedByName !== "Automação de recepção");
  if (!others.length) return true;
  const crossed = await loadCrossedAliceReplies(others, turn.conversationId, turn.sourceMessageId, database);
  return others.every(message => crossed.some(reply => reply.messageId === message.messageId));
}
