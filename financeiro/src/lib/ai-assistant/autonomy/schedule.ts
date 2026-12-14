import type { AliceAutonomousTurn } from "@prisma/client";
import type { NextRequest } from "next/server";
import { tryAliceAutoSchedule } from "@/lib/ai-assistant/auto-schedule";
import { buildSbcEvaluationOptions } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { recordAliceSchedulingChoice } from "@/lib/ai-assistant/scheduling-state-repository";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import type { SchedulingState } from "@/lib/ai-assistant/scheduling-state";

// Uma grade de Osasco ausente equivale a zero vagas. Nunca voltar à grade livre de SBC.
export function localEvaluationSlots(unit: string, prompt: AliceAutonomousContext["prompt"]) {
  if (unit === "SBC") return undefined;
  if (unit !== "Osasco" || prompt.UNIDADE !== unit || !Array.isArray(prompt.HORARIOS_OSASCO)) return [];
  return prompt.HORARIOS_OSASCO.filter((slot): slot is string => typeof slot === "string");
}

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
  const availableSlots = localEvaluationSlots(params.turn.unit, params.context.prompt);
  const lastTeamIndex = params.context.messages.findLastIndex((message) => message.fromMe);
  const replies = params.context.messages.slice(lastTeamIndex + 1)
    .filter((message) => !message.fromMe && message.body.trim());
  // Camada aditiva: se o estado não puder ser lido, a reserva segue pelo
  // caminho antigo em vez de a cliente ficar sem resposta.
  const schedulingState = params.schedulingState ?? await recordAliceSchedulingChoice({
    conversationId: params.turn.conversationId, instanceId: params.turn.instanceId,
    grid: availableSlots ?? buildSbcEvaluationOptions(new Date(), 8), replies,
    sbcPrompt: params.turn.unit === "SBC" ? { message: params.context.messages[lastTeamIndex], now: new Date() } : undefined,
  }).catch((error) => {
    console.error("[AliceAutonomy] Escolha de agenda não pôde ser acumulada:", error);
    return null;
  });
  return tryAliceAutoSchedule({
    req: params.req, unit: params.turn.unit, conversationId: params.turn.conversationId,
    instanceId: params.turn.instanceId, instanceUnit: params.context.conversation.instance.unit,
    contactUnit: params.context.conversation.contact.unit, contactName: params.context.conversation.contact.name,
    phone: params.context.conversation.contact.phone, targetMessageId: params.turn.sourceMessageId,
    availableSlots,
    messages: params.context.messages, safetyHold: Boolean(params.context.handoffReason), autonomyClaim: claim,
    schedulingState,
  });
}
