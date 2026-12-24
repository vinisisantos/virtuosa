import type { Prisma } from "@prisma/client";

const ECHO_WITHOUT_AUTHOR_MS = 60_000;

/**
 * Na Comercial a equipe responde pelo aparelho, sem passar pela rota do CRM que pausa a Alice.
 * Uma saída sem autoria depois da ativação é da equipe, salvo o eco de um envio da Alice ainda em curso.
 */
export async function teamRepliedByPhone(params: { conversationId: string; since: Date },
  database: Pick<Prisma.TransactionClient, "whatsAppMessage" | "aliceAutonomousTurn">, now = new Date()) {
  const reply = await database.whatsAppMessage.findFirst({
    where: { conversationId: params.conversationId, fromMe: true, respondedBy: null, respondedByName: null,
      timestamp: { gt: params.since }, status: { notIn: ["deleted", "failed", "error"] },
      type: { notIn: ["secretEncryptedMessage", "reaction"] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { createdAt: true },
  });
  if (!reply) return false;
  if (+now - +reply.createdAt >= ECHO_WITHOUT_AUTHOR_MS) return true;
  return !await database.aliceAutonomousTurn.findFirst({
    where: { conversationId: params.conversationId, status: { in: ["processing", "sending"] } }, select: { id: true },
  });
}
