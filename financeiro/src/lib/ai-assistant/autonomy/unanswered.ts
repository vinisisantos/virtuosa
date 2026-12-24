import { aliceCustomerBoundary } from "@/lib/ai-assistant/autonomy/customer-boundary";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { manualOnlyPhoneKey } from "@/lib/manual-only-contact";
import { loadCrossedAliceReplies, placeCrossedReplies } from "@/lib/ai-assistant/autonomy/crossed-replies";
import { ALICE_AUTONOMY_INSTANCE_ID, aliceAutonomyConversationEligible } from "@/lib/ai-assistant/autonomy/policy";

const WAIT_MS = 3 * 60 * 60 * 1000;
const agreement = "(?:ok(?:ay)?|ta bom|ta otimo|beleza|blz|certo|perfeito|combinado)";
const acknowledgment = new RegExp(`^(?:(?:${agreement}|entendi|(?:muito )?obrigad[oa]|obg|valeu|de nada|tchau)(?:[\\s,.!]+|$))+$`, "u");
const startsWithAgreement = new RegExp(`^${agreement}\\b`, "u");
const questionInvitingAgreement = /\b(?:posso|podemos|pode|quer|gostaria|prefere|consegue|funciona|serve)\b[^.!?]*\?/u;

type Source = { conversationId: string; instanceId: string; sourceMessageId: string };
/** Sob o lock da conversa. Uma nova mensagem preserva o início da espera se a equipe ainda não respondeu. */
export async function trackUnansweredSource(tx: Prisma.TransactionClient, source: Source, timestamp: Date) {
  if (source.instanceId !== ALICE_AUTONOMY_INSTANCE_ID) return;
  const due = new Date(timestamp.getTime() + WAIT_MS);
  await tx.$executeRaw`
    WITH older AS (
      SELECT t.id, t."replyDueAt", m.timestamp, m.id AS mid FROM "AliceAutonomousTurn" t
      JOIN "WhatsAppMessage" m ON m.id=t."sourceMessageId" AND m."conversationId"=t."conversationId"
      WHERE t."instanceId"=${source.instanceId} AND t."conversationId"=${source.conversationId}
        AND t."sourceMessageId"<>${source.sourceMessageId} AND t."replyDueAt" IS NOT NULL
    ), cleared AS (
      UPDATE "AliceAutonomousTurn" SET "replyDueAt"=NULL FROM older
      WHERE "AliceAutonomousTurn".id=older.id RETURNING older.*
    )
    INSERT INTO "AliceAutonomousTurn"(id,"conversationId","instanceId",unit,"sourceMessageId",status,error,"replyDueAt")
    SELECT ${randomUUID()},${source.conversationId},${source.instanceId},'SBC',${source.sourceMessageId},
      'skipped','human_takeover',LEAST(${due},(SELECT MIN(c."replyDueAt") FROM cleared c WHERE NOT EXISTS (
        SELECT 1 FROM "WhatsAppMessage" o WHERE o."conversationId"=${source.conversationId} AND o."fromMe"
          AND (o.timestamp,o.id)>=(c.timestamp,c.mid) AND o.status NOT IN ('deleted','failed','error')
          AND o."respondedByName" IS DISTINCT FROM 'Automação de recepção')))
    ON CONFLICT ("conversationId","sourceMessageId") DO UPDATE SET "replyDueAt"=EXCLUDED."replyDueAt"
      WHERE "AliceAutonomousTurn"."replyRecoveryAt" IS NULL AND "AliceAutonomousTurn"."replyDueAt" IS NULL`;
}

type Message = { id: string; fromMe: boolean; body: string; type: string; respondedByName: string | null };
export function pendingCustomerRequest(messages: Message[], sourceId: string) {
  const visible = messages.filter(m => !(m.fromMe && m.respondedByName === "Automação de recepção"));
  if (visible[0]?.id !== sourceId || visible[0].fromMe) return false;
  const team = visible.findIndex(m => m.fromMe);
  const pending = visible.slice(0, team < 0 ? undefined : team);
  const normalize = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
  // Um pedido de contato humano ou de encerramento deve valer para a sequência inteira.
  if (pending.some(m => /\b(?:fornecemos maquininhas|sou fornecedor|nossa empresa oferece maquinas de pagamento)\b/u.test(normalize(m.body)))) return false;
  if (aliceCustomerBoundary([...pending].reverse())) return false;
  for (const m of pending) {
    const s = normalize(m.body);
    if (m.type === "reaction" || /^[\s\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f!?.,]*$/u.test(s) && m.type === "text") continue;
    const reply = s.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]+/gu, "").trim();
    if (m.type === "text" && acknowledgment.test(reply)) {
      if (startsWithAgreement.test(reply) && team >= 0 && questionInvitingAgreement.test(normalize(visible[team].body))) return true;
      continue;
    }
    return true;
  }
  return false;
}

/** Consome uma única pendência. A reserva da retomada e a mudança de responsável são atômicas. */
export async function resumeDueSbcReply(database = prisma, now = new Date()) {
  return database.$transaction(async tx => {
    const [item] = await tx.$queryRaw<{ id: string; conversationId: string; sourceMessageId: string }[]>(Prisma.sql`
      SELECT id,"conversationId","sourceMessageId" FROM "AliceAutonomousTurn"
      WHERE "instanceId"=${ALICE_AUTONOMY_INSTANCE_ID} AND unit='SBC' AND "replyDueAt"<=${now}
        AND status IN ('skipped','needs_human','failed') ORDER BY "replyDueAt",id LIMIT 1`);
    if (!item) return false;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"alice-turn:" + item.conversationId}))`;
    const [turn] = await tx.$queryRaw<{ safe: boolean }[]>(Prisma.sql`
      UPDATE "AliceAutonomousTurn" t SET "replyDueAt"=NULL, "replyRecoveryAt"=${now}
      WHERE id=${item.id} AND "replyDueAt"<=${now} AND "replyRecoveryAt" IS NULL
        AND status IN ('skipped','needs_human','failed')
      RETURNING ("claimToken" IS NULL AND "firstSentAt" IS NULL AND "nextMessageIndex"=0 AND "providerMessageIds"='[]'::jsonb
        AND "appointmentId" IS NULL AND COALESCE(error,'') NOT LIKE '%uncertain%'
        AND COALESCE(error,'') NOT IN ('customer_contact_refused','customer_requested_human','customer_declined','global_pause','manual_only','send_interrupted_no_retry') AND NOT EXISTS
        (SELECT 1 FROM "AliceAutoSchedule" b WHERE b."conversationId"=t."conversationId" AND b."replyMessageId"=t."sourceMessageId")) AS safe`);
    if (!turn?.safe) return false;
    const scope = { id: item.conversationId, instanceId: ALICE_AUTONOMY_INSTANCE_ID };
    const conversation = await tx.whatsAppConversation.findFirst({ where: scope, select: {
      aiMode: true, aiModeUpdatedAt: true, aiModeUpdatedBy: true, instanceId: true, status: true, blockedAt: true, archivedAt: true, commercialPaused: true,
      instance: { select: { unit: true, status: true } }, contact: { select: { phone: true } }, commercialHolds: { take: 1, select: { dealId: true } },
    } });
    if (!conversation || !aliceAutonomyConversationEligible({ ...conversation, aiMode: "agent" }) || conversation.commercialHolds.length
      || conversation.instance.unit !== "SBC") return false;
    // Só a pausa automática pode expirar. O modo selecionado pela equipe guarda o id do operador.
    if (conversation.aiMode !== "agent" && !(conversation.aiMode === "manual"
      && ["human-takeover", "alice-handoff"].includes(conversation.aiModeUpdatedBy || ""))) return false;
    if (conversation.instance.status !== "connected") {
      await tx.aliceAutonomousTurn.updateMany({ where: { id: item.id }, data: {
        replyRecoveryAt: null, replyDueAt: new Date(now.getTime() + 15 * 60_000),
      } });
      return false;
    }
    const key = manualOnlyPhoneKey(conversation.contact.phone);
    if (key && await tx.client.findFirst({ where: { manualOnlyPhoneKey: key }, select: { id: true } })) return false;
    const history = await tx.whatsAppMessage.findMany({ where: { conversationId: item.conversationId, status: { not: "deleted" },
      NOT: { type: "secretEncryptedMessage", body: "" } }, orderBy: [{ timestamp: "desc" }, { id: "desc" }], take: 30,
      select: { id: true, messageId: true, timestamp: true, fromMe: true, body: true, type: true, respondedBy: true, respondedByName: true } });
    const crossed = await loadCrossedAliceReplies(history.slice(0, history.findIndex(m => m.id === item.sourceMessageId)),
      item.conversationId, item.sourceMessageId, tx);
    const dialogue = placeCrossedReplies([...history].reverse(), crossed).reverse();
    if (!pendingCustomerRequest(dialogue, item.sourceMessageId)) return false;
    const specialistReview = await tx.leadMemory.findFirst({ where: { conversationId: item.conversationId, unidade: "SBC", escalarHumano: true }, select: { id: true } });
    const enrolled = await tx.whatsAppConversation.updateMany({ where: { ...scope, aiMode: conversation.aiMode, aiModeUpdatedAt: conversation.aiModeUpdatedAt, aiModeUpdatedBy: conversation.aiModeUpdatedBy },
      data: { aiMode: "agent", aiModeUpdatedAt: now, aiModeUpdatedBy: "alice-sbc-unanswered" } });
    if (!enrolled.count) return false;
    await tx.aliceAutonomousTurn.updateMany({ where: { id: item.id }, data: {
      status: "queued", availableAt: now, claimedAt: null, completedAt: null, error: specialistReview ? "sbc_recovery_team_review" : null, messagesJson: Prisma.JsonNull,
    } });
    return true;
  });
}
