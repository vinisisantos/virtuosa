import type { prisma } from "@/lib/db";

type Outgoing = { messageId: string; fromMe: boolean; respondedBy: string | null; respondedByName: string | null };
/** Saída da Alice que cruzou com uma mensagem nova: responde à fonte do próprio turno, não à mensagem recém-chegada. */
export type CrossedReply = { messageId: string; sourceMessageId: string; complete: boolean };

const sentByAlice = (message: Outgoing) => message.fromMe && !message.respondedBy && message.respondedByName === "Alice";

/**
 * Entre a última conferência e a entrega cabe uma mensagem da cliente. A saída fica depois dela no histórico
 * e parecia uma resposta ou intervenção. Só consulta o banco quando existe uma saída da Alice nessa posição.
 */
export async function loadCrossedAliceReplies(outgoing: readonly Outgoing[], conversationId: string, sourceMessageId: string,
  database: Pick<typeof prisma, "aliceAutonomousTurn">): Promise<CrossedReply[]> {
  const ids = new Set(outgoing.filter(sentByAlice).map(message => message.messageId));
  if (!ids.size) return [];
  const turns = await database.aliceAutonomousTurn.findMany({ where: { conversationId, sourceMessageId: { not: sourceMessageId } },
    select: { sourceMessageId: true, status: true, providerMessageIds: true }, orderBy: { createdAt: "desc" }, take: 5 });
  return turns.flatMap(turn => (Array.isArray(turn.providerMessageIds) ? turn.providerMessageIds : [])
    .filter((id): id is string => typeof id === "string" && ids.has(id))
    .map(messageId => ({ messageId, sourceMessageId: turn.sourceMessageId, complete: turn.status === "sent" })));
}

/**
 * Recoloca cada saída cruzada junto da mensagem que ela respondeu. Uma sequência interrompida não respondeu nada:
 * vai para antes de todo o bloco, que continua pendente. O horário acompanha a posição, porque a leitura é cronológica.
 */
export function placeCrossedReplies<T extends { id: string; messageId?: string; fromMe: boolean; timestamp: Date }>(
  messages: readonly T[], crossed: readonly CrossedReply[]): T[] {
  let ordered = [...messages];
  for (const reply of crossed) {
    const moved = ordered.find(message => message.fromMe && message.messageId === reply.messageId);
    if (!moved) continue;
    const rest = ordered.filter(message => message !== moved);
    const answered = rest.findIndex(message => message.id === reply.sourceMessageId);
    if (answered < 0) continue;
    const blockStart = rest.slice(0, answered).findLastIndex(message => message.fromMe) + 1;
    const index = reply.complete ? answered + 1 : blockStart;
    const timestamp = new Date(+rest[reply.complete ? answered : blockStart].timestamp + (reply.complete ? 1 : -1));
    ordered = [...rest.slice(0, index), { ...moved, timestamp }, ...rest.slice(index)];
  }
  return ordered;
}
