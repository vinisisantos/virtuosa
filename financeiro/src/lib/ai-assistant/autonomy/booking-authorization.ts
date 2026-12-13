import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { phoneLookupKey } from "@/lib/phone";
import { validateAliceAutonomousTurn } from "@/lib/ai-assistant/autonomy/guard";
import { autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";

export type AliceBookingClaim = { turnId: string; claimToken: string; sourceMessageId: string };

type BookingConfirmation = {
  appointmentId?: string;
  status?: string;
  unit: string;
  startTime: Date;
  clientName: string;
  clientPhone?: string | null;
  lastKnownJid: string | null;
};

export async function validateAliceBookingClaim(params: {
  claim: AliceBookingClaim; conversationId: string; instanceId: string;
  booking?: BookingConfirmation;
}) {
  const turn = await prisma.aliceAutonomousTurn.findFirst({ where: {
    id: params.claim.turnId, conversationId: params.conversationId,
    instanceId: params.instanceId, sourceMessageId: params.claim.sourceMessageId,
    claimToken: params.claim.claimToken, status: "processing",
  } });
  if (!turn || !await validateAliceAutonomousTurn(turn, params.claim.claimToken, "processing")) return false;
  const { booking } = params;
  if (!booking) return true;

  const phone = phoneLookupKey(booking.clientPhone);
  if (!booking.appointmentId || !phone || booking.unit !== autonomousUnit(params.instanceId)
    || (booking.status !== "pendente" && booking.status !== "confirmado")) return false;

  // A agenda e o destinatário podem mudar sem nova mensagem. Sem perguntas adicionais,
  // o vínculo da reserva ainda está só em AliceAutoSchedule até o retorno do envio.
  const [current] = await prisma.$queryRaw<{ startTime: Date; clientPhone: string | null; phone: string }[]>(Prisma.sql`
    SELECT a."startTime", a."clientPhone", contact.phone
    FROM "AliceAutonomousTurn" t
    JOIN "AliceAutoSchedule" b ON b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId"
    JOIN "Agendamento" a ON a.id=b."appointmentId" AND a.unit=t.unit
    JOIN "WhatsAppConversation" c ON c.id=t."conversationId" AND c."instanceId"=t."instanceId"
    JOIN "WhatsAppContact" contact ON contact.id=c."contactId"
    WHERE t.id=${turn.id} AND t."claimToken"=${params.claim.claimToken} AND t.status='processing'
      AND t."conversationId"=${params.conversationId} AND t."instanceId"=${params.instanceId}
      AND t."sourceMessageId"=${params.claim.sourceMessageId} AND t.unit=${booking.unit}
      AND (t."appointmentId" IS NULL OR t."appointmentId"=a.id)
      AND b.state='sending' AND a.id=${booking.appointmentId} AND a.status=${booking.status}
      AND a.procedimento='Avaliação' AND a."clientName"=${booking.clientName}
      AND c."aiMode"='agent' AND c."lastKnownJid" IS NOT DISTINCT FROM ${booking.lastKnownJid}
  `);
  return Boolean(current && current.startTime.getTime() === booking.startTime.getTime() && current.startTime.getTime() > Date.now()
    && phoneLookupKey(current.clientPhone) === phone && phoneLookupKey(current.phone) === phone);
}
