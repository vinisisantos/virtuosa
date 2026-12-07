import type { AliceAutonomousTurn } from "@prisma/client";
import type { NextRequest } from "next/server";
import { tryAliceAutoSchedule } from "@/lib/ai-assistant/auto-schedule";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";

export async function scheduleAliceAutonomyAppointment(params: {
  req: NextRequest;
  turn: AliceAutonomousTurn;
  context: AliceAutonomousContext;
  claimToken: string;
}) {
  const claim = { turnId: params.turn.id, claimToken: params.claimToken, sourceMessageId: params.turn.sourceMessageId };
  return tryAliceAutoSchedule({
    req: params.req, unit: params.turn.unit, conversationId: params.turn.conversationId,
    instanceId: params.turn.instanceId, instanceUnit: params.context.conversation.instance.unit,
    contactUnit: params.context.conversation.contact.unit, contactName: params.context.conversation.contact.name,
    phone: params.context.conversation.contact.phone, targetMessageId: params.turn.sourceMessageId,
    availableSlots: Array.isArray(params.context.prompt.HORARIOS_OSASCO)
      ? params.context.prompt.HORARIOS_OSASCO.filter((slot): slot is string => typeof slot === "string") : undefined,
    messages: params.context.messages, safetyHold: Boolean(params.context.handoffReason), autonomyClaim: claim,
  });
}
