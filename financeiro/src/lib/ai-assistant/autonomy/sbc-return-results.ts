import { Prisma } from "@prisma/client";
import { normalizedPhoneKeySql } from "@/lib/whatsapp/phone-sql";
import { ALICE_AUTONOMY_INSTANCE_ID as SBC } from "@/lib/ai-assistant/autonomy/policy";

type Group = {
  variant: "short" | "control";
  exposed: number;
  mature2: number;
  responded2: number;
  mature24: number;
  responded24: number;
  afterNudge24: number;
  evaluations24: number;
  mature72: number;
  evaluations72: number;
};

// Medir desde a primeira saída aceita, mesmo quando a Alice enviou uma segunda mensagem.
export function sbcOpeningResults(db: Pick<Prisma.TransactionClient, "$queryRaw">, asOf = new Date()) {
  return db.$queryRaw<Group[]>(Prisma.sql`
    WITH cohort AS MATERIALIZED (
      SELECT q.variant, q."conversationId" AS id, q."exposedAt" AS start, q."nudgedAt" AS nudge,
        ${normalizedPhoneKeySql(Prisma.sql`p.phone`)} AS phone
      FROM "AliceSbcReturn" q JOIN "WhatsAppConversation" c ON c.id=q."conversationId"
        JOIN "WhatsAppContact" p ON p.id=c."contactId"
      WHERE c."instanceId"=${SBC} AND q.variant IS NOT NULL AND q."exposedAt"<=${asOf}
    ), appointments AS MATERIALIZED (
      SELECT g."createdAt" AS created, ${normalizedPhoneKeySql(Prisma.sql`g."clientPhone"`)} AS phone
      FROM "Agendamento" g WHERE g.unit='SBC' AND g.procedimento ILIKE '%avalia%'
        AND g."createdAt" BETWEEN (SELECT min(start) FROM cohort) AND ${asOf}
    ), measured AS (
      SELECT l.id,l.variant,l.start,l.nudge,answer.reply,min(a.created) AS booked,
        ${asOf}::timestamp-l.start AS age
      FROM cohort l LEFT JOIN appointments a ON length(l.phone)>=10 AND a.phone=l.phone
        AND a.created BETWEEN l.start AND l.start+interval '72 hours'
      LEFT JOIN LATERAL (
        SELECT m.timestamp AS reply FROM "WhatsAppMessage" m
        WHERE m."conversationId"=l.id AND NOT m."fromMe" AND m.timestamp>l.start
          AND m.timestamp<=l.start+interval '24 hours' AND m.status NOT IN ('deleted','error','failed')
          AND m.type NOT IN ('secretEncryptedMessage','pinInChatMessage','reaction','unknown','albumMessage')
        ORDER BY m.timestamp LIMIT 1
      ) answer ON true GROUP BY l.id,l.variant,l.start,l.nudge,answer.reply
    )
    SELECT variant,count(*)::int AS exposed,
      count(*) FILTER(WHERE age>=interval '2 hours')::int AS "mature2",
      count(*) FILTER(WHERE age>=interval '2 hours' AND reply<start+interval '2 hours')::int AS "responded2",
      count(*) FILTER(WHERE age>=interval '24 hours')::int AS "mature24",
      count(*) FILTER(WHERE age>=interval '24 hours' AND reply IS NOT NULL)::int AS "responded24",
      count(*) FILTER(WHERE age>=interval '24 hours' AND reply>nudge)::int AS "afterNudge24",
      count(*) FILTER(WHERE age>=interval '24 hours' AND booked<=start+interval '24 hours')::int AS "evaluations24",
      count(*) FILTER(WHERE age>=interval '72 hours')::int AS "mature72",
      count(*) FILTER(WHERE age>=interval '72 hours' AND booked IS NOT NULL)::int AS "evaluations72"
    FROM measured GROUP BY variant ORDER BY variant`);
}
