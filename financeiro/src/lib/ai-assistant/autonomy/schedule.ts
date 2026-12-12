import type { AliceAutonomousTurn } from "@prisma/client";
import type { NextRequest } from "next/server";
import { tryAliceAutoSchedule } from "@/lib/ai-assistant/auto-schedule";
import { buildSbcEvaluationOptions } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { recordAliceSchedulingChoice } from "@/lib/ai-assistant/scheduling-state-repository";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import type { SchedulingState } from "@/lib/ai-assistant/scheduling-state";

export async function scheduleAliceAutonomyAppointment(params: {
  req: NextRequest;
  turn: AliceAutonomousTurn;
  context: AliceAutonomousContext;
  claimToken: string;
  schedulingState?: SchedulingState | null;
}) {
  const claim = { turnId: params.turn.id, claimToken: params.claimToken, sourceMessageId: params.turn.sourceMessageId };
  // Dia e horário podem chegar em mensagens separadas. Acumular a escolha antes
  // de tentar reservar evita repetir a pergunta que a cliente acabou de responder.
  // Piloto restrito a SBC, que é a unidade com grade própria em `buildSbcEvaluationOptions`.
  const lastTeamIndex = params.context.messages.findLastIndex((message) => message.fromMe);
  const replies = params.context.messages.slice(lastTeamIndex + 1)
    .filter((message) => !message.fromMe && message.body.trim());
  // Camada aditiva: se o estado não puder ser lido, a reserva segue pelo
  // caminho antigo em vez de a cliente ficar sem resposta.
  const schedulingState = params.turn.unit !== "SBC" ? null : params.schedulingState ?? await recordAliceSchedulingChoice({
    conversationId: params.turn.conversationId, instanceId: params.turn.instanceId,
    grid: buildSbcEvaluationOptions(new Date(), 8), replies,
  }).catch((error) => {
    console.error("[AliceAutonomy] Escolha de agenda não pôde ser acumulada:", error);
    return null;
  });
  return tryAliceAutoSchedule({
    req: params.req, unit: params.turn.unit, conversationId: params.turn.conversationId,
    instanceId: params.turn.instanceId, instanceUnit: params.context.conversation.instance.unit,
    contactUnit: params.context.conversation.contact.unit, contactName: params.context.conversation.contact.name,
    phone: params.context.conversation.contact.phone, targetMessageId: params.turn.sourceMessageId,
    availableSlots: Array.isArray(params.context.prompt.HORARIOS_OSASCO)
      ? params.context.prompt.HORARIOS_OSASCO.filter((slot): slot is string => typeof slot === "string") : undefined,
    messages: params.context.messages, safetyHold: Boolean(params.context.handoffReason), autonomyClaim: claim,
    schedulingState,
  });
}
