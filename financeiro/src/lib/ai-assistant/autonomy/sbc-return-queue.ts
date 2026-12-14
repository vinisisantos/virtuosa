import { normalizedPhoneKeySql } from "@/lib/whatsapp/phone-sql";
import { Prisma } from "@prisma/client";
import { ALICE_AUTONOMY_INSTANCE_ID as SBC } from "@/lib/ai-assistant/autonomy/policy";
import type { ReturnTopic } from "@/lib/ai-assistant/autonomy/sbc-return-policy";

type Database = Pick<Prisma.TransactionClient, "$queryRaw">;
const activation = Prisma.sql`JOIN "AppSetting" s ON s.key='sbc_alice_returns_v1' AND s.value='enabled'
  AND c."createdAt">=s."createdAt"`;

// O histórico em memória pode ser truncado. Só a primeira entrada real pode entrar no teste.
export async function activeSbcTrial(db: Database, conversationId: string, sourceId: string) {
  const rows = await db.$queryRaw<unknown[]>(Prisma.sql`
    SELECT 1 FROM "WhatsAppConversation" c ${activation}
    JOIN "WhatsAppMessage" m ON m."conversationId"=c.id AND m.id=${sourceId}
    WHERE c.id=${conversationId} AND c."instanceId"=${SBC} AND NOT m."fromMe"
      AND m.timestamp>=s."createdAt" AND NOT EXISTS (
        SELECT 1 FROM "WhatsAppMessage" p WHERE p."conversationId"=c.id AND p.id<>m.id
          AND p.type NOT IN ('secretEncryptedMessage','pinInChatMessage'))
  `);
  return rows.length === 1;
}

type Registration = {
  conversationId: string;
  instanceId: string;
  sourceId: string;
  outboundId: string;
  sentAt: Date;
  topic: ReturnTopic | null;
  trial: "short" | "control" | null;
};

export async function recordSbcReturn(db: Database, r: Registration) {
  if (r.instanceId !== SBC || (!r.topic && !r.trial)) return;
  // Uma resposta anterior à tentativa muda a pergunta de referência. Após tentar o envio, não reabrir o ciclo.
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "AliceSbcReturn" AS q ("conversationId","sourceId","outboundId","sentAt",topic,
      variant,"exposedAt",state,"dueAt")
    SELECT c.id,m.id,a.id,${r.sentAt},${r.topic},${r.trial},${r.trial ? r.sentAt : null}::timestamp,
      ${r.topic ? "pending" : "observed"},${r.topic ? new Date(+r.sentAt + 7200000) : null}::timestamp
    FROM "WhatsAppConversation" c ${activation}
    JOIN "WhatsAppMessage" m ON m."conversationId"=c.id AND m.id=${r.sourceId} AND NOT m."fromMe"
    JOIN "WhatsAppMessage" a ON a."conversationId"=c.id AND a.id=${r.outboundId}
    WHERE c.id=${r.conversationId} AND c."instanceId"=${SBC} AND m.timestamp>=s."createdAt"
      AND a."fromMe" AND a."respondedByName"='Alice' AND a."respondedBy" IS NULL
    ON CONFLICT ("conversationId") DO UPDATE SET
      "sourceId"=EXCLUDED."sourceId", "outboundId"=EXCLUDED."outboundId", "sentAt"=EXCLUDED."sentAt",
      topic=EXCLUDED.topic, state=EXCLUDED.state, "dueAt"=EXCLUDED."dueAt", "updatedAt"=CURRENT_TIMESTAMP
    WHERE q.state IN ('pending','observed') AND q.step=2 AND q."attemptedAt" IS NULL
      AND q."sentAt"<EXCLUDED."sentAt" AND EXCLUDED.topic IS NOT NULL
    RETURNING "conversationId"`);
}

export type PendingReturn = {
  id: string;
  outboundId: string;
  sentAt: Date;
  step: number;
  topic: ReturnTopic;
  entry: Date;
  recipient: string | null;
  name: string;
  phone: string;
  jid: string | null;
  eligible: boolean;
};

// Mesmas provas na seleção e imediatamente antes do envio. Jamais buscar pelo ID externo isolado.
export function pendingSbcReturns(db: Database, now: Date, claimed?: PendingReturn) {
  const phone = normalizedPhoneKeySql(Prisma.sql`p.phone`);
  const filter = claimed
    ? Prisma.sql`q."conversationId"=${claimed.id} AND q.state='dispatching'
    AND q."outboundId"=${claimed.outboundId} AND q.step=2`
    : Prisma.sql`q.state='pending' AND q."dueAt"<=${now}`;
  // Revalidar os avisos ainda abertos pelas mesmas regras, mesmo entre etapas ou após 72h.
  const notices = claimed
    ? Prisma.empty
    : Prisma.sql`
    UNION ALL
    SELECT q.*,false AS due FROM "Notification" n
    JOIN "AliceSbcReturn" q ON q."conversationId"=substr(n.id,length('alice-sbc-return:')+1)
    WHERE n.type='ALICE_SBC_RETURN' AND NOT n."isRead" AND n.unit='SBC'
      AND n.id='alice-sbc-return:' || q."conversationId"
      AND NOT EXISTS (SELECT 1 FROM due WHERE due."conversationId"=q."conversationId")`;
  const dismiss = claimed
    ? Prisma.empty
    : Prisma.sql`, dismissed AS (
    UPDATE "Notification" n SET "isRead"=true FROM checked r
    WHERE n.type='ALICE_SBC_RETURN' AND NOT n."isRead" AND n.unit='SBC'
      AND n.id='alice-sbc-return:' || r.id
      AND (r.eligible IS NOT TRUE OR n."userId" IS DISTINCT FROM r.recipient)
  )`;
  return db.$queryRaw<PendingReturn[]>(Prisma.sql`
    WITH due AS MATERIALIZED (
      SELECT q.*,true AS due FROM "AliceSbcReturn" q WHERE ${filter}
      ORDER BY q."dueAt", q."conversationId" LIMIT 24
    ), batch AS (
      SELECT * FROM due ${notices}
    ), checked AS MATERIALIZED (
    SELECT q.due, q."dueAt", q."conversationId" AS id, q."outboundId",q."sentAt",q.step,q.topic,
      m.timestamp AS entry,i.name,p.phone,c."lastKnownJid" AS jid,
      staff.id AS recipient,
      (s.value='enabled' AND staff.id IS NOT NULL AND c."createdAt">=s."createdAt" AND m.timestamp>=s."createdAt"
      AND c."instanceId"=${SBC} AND i.unit='SBC' AND p.unit='SBC' AND i.status='connected' AND i.provider='evolution'
      AND c."aiMode"='agent' AND c.status IN ('open','waiting_response')
      AND (c."aiModeUpdatedAt" IS NULL OR c."aiModeUpdatedAt"<=q."sentAt")
      AND c."blockedAt" IS NULL AND c."archivedAt" IS NULL AND NOT c."commercialPaused"
      AND c."callbackQueueStatus"<>'suppressed_closed_package'
      AND length(${phone})>=10 AND COALESCE(c."lastKnownJid",'') !~ '@(g[.]us|broadcast|newsletter)$'
      AND NOT m."fromMe" AND m.status NOT IN ('deleted','error','failed')
      AND a."fromMe" AND a."respondedByName"='Alice' AND a."respondedBy" IS NULL
      AND a.status IN ('read','delivered','played') AND a.type='text'
      AND (q."nudgeId" IS NULL OR EXISTS (SELECT 1 FROM "WhatsAppMessage" n
        WHERE n."conversationId"=c.id AND n.id=q."nudgeId" AND n."fromMe"
          AND n."respondedByName"='Alice' AND n.status IN ('read','delivered','played','sent')))
      AND NOT EXISTS (SELECT 1 FROM "WhatsAppMessage" x WHERE x."conversationId"=c.id
        AND x.id<>a.id AND x.id IS DISTINCT FROM q."nudgeId"
        AND x.type NOT IN ('secretEncryptedMessage','pinInChatMessage')
        AND (x.timestamp>=a.timestamp OR x."createdAt">a."createdAt"
          OR (NOT x."fromMe" AND x.id<>m.id AND x.timestamp>m.timestamp)
          OR (x."fromMe" AND x."respondedByName" IS DISTINCT FROM 'Alice'
            AND x."respondedByName" IS DISTINCT FROM 'Automação de recepção')))
      AND NOT EXISTS (SELECT 1 FROM "PipelineCommercialHold" h WHERE h."conversationId"=c.id)
      AND NOT EXISTS (SELECT 1 FROM "WhatsAppConversationFollowUp" f WHERE f."conversationId"=c.id AND f.status='scheduled')
      AND NOT EXISTS (SELECT 1 FROM "AliceAutonomousTurn" t WHERE t."conversationId"=c.id
        AND t."instanceId"=c."instanceId" AND (t.status IN ('queued','processing','sending','uncertain','needs_human') OR t."appointmentId" IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM "Agendamento" g WHERE g.unit='SBC' AND g.procedimento ILIKE '%avalia%'
        AND (g."createdAt">=c."createdAt" OR g."endTime">=${now})
        AND ${normalizedPhoneKeySql(Prisma.sql`g."clientPhone"`)}=${phone})
      AND NOT EXISTS (SELECT 1 FROM "Client" cl WHERE cl."manualOnlyPhoneKey"=${phone})
      AND NOT EXISTS (SELECT 1 FROM "Client" cl
        WHERE right(regexp_replace(COALESCE(cl.phone,''),'[^0-9]','','g'),8)=right(${phone},8)
        AND ${normalizedPhoneKeySql(Prisma.sql`cl.phone`)}=${phone} AND (
          cl."manualOnly" OR (cl."originUnit"='SBC' AND cl.unit<>'SBC')
          OR EXISTS (SELECT 1 FROM "SalesPipeline" d WHERE d."clientId"=cl.id AND d.unit='SBC' AND d.stage='fechado')
          OR EXISTS (SELECT 1 FROM "Package" pk WHERE pk."clientId"=cl.id AND pk.unit='SBC' AND pk.status IN ('ativo','concluido'))))
      ) AS eligible
    FROM batch q JOIN "WhatsAppConversation" c ON c.id=q."conversationId"
    JOIN "WhatsAppInstance" i ON i.id=c."instanceId" JOIN "WhatsAppContact" p ON p.id=c."contactId"
    LEFT JOIN "AppSetting" s ON s.key='sbc_alice_returns_v1'
    LEFT JOIN "WhatsAppMessage" m ON m.id=q."sourceId" AND m."conversationId"=c.id
    LEFT JOIN "WhatsAppMessage" a ON a.id=q."outboundId" AND a."conversationId"=c.id
    LEFT JOIN LATERAL (
      SELECT u.id FROM "User" u WHERE u."isActive" AND (u.role='ADMINISTRADOR' OR u.permissions->>'crm'='true')
        AND (u.unit='SBC' OR u.permissions->>'unitSBC'='true')
        AND (u.id=i."userId" OR EXISTS (SELECT 1 FROM "WhatsAppInstanceMember" w
          WHERE w."instanceId"=i.id AND w."userId"=u.id AND w."isActive" AND w.role IN ('AGENT','MANAGER','AGENT_SHARED')))
      ORDER BY CASE WHEN u.id=c."assignedTo" THEN 1 WHEN u.id=i."defaultAssigneeId" THEN 2
        WHEN u.id=i."userId" THEN 3 ELSE 4 END,u.id LIMIT 1
    ) staff ON TRUE
    ) ${dismiss}
    SELECT * FROM checked WHERE due
    ORDER BY ("sentAt"<=${new Date(+now - 86400000)}) DESC, entry, id`);
}

export async function transitionReturn(
  db: Database,
  row: PendingReturn,
  now: Date,
  next: "dispatching" | "stopped" | "uncertain" | 24 | 48 | 72 | "done",
  options: { claimed?: boolean; receipt?: { messageRowId: string; sentAt: Date }; notify?: number } = {},
) {
  const due = typeof next === "number" ? new Date(+row.sentAt + next * 3600000) : null;
  const id = "alice-sbc-return:" + row.id;
  const link = "/crm/inbox?targetInstanceId=" + SBC + "&conversationId=" + encodeURIComponent(row.id);
  const notice = options.notify;
  const text =
    notice === 72
      ? "Revise a conversa e encerre o acompanhamento se não houver interesse."
      : notice === 48
        ? "Confira a dúvida pendente e a disponibilidade antes de oferecer uma avaliação."
        : "Confira o interesse informado antes de retomar a conversa.";
  const changes = await db.$queryRaw<unknown[]>(Prisma.sql`
    WITH changed AS (
      UPDATE "AliceSbcReturn" SET state=${due ? "pending" : String(next)},step=${typeof next === "number" ? next : row.step},
        "dueAt"=${due}::timestamp, "updatedAt"=${now},
        "attemptedAt"=COALESCE("attemptedAt",${next === "dispatching" ? now : null}::timestamp),
        "nudgeId"=COALESCE("nudgeId",${options.receipt?.messageRowId ?? null}::text),
        "nudgedAt"=COALESCE("nudgedAt",${options.receipt?.sentAt ?? null}::timestamp)
      WHERE "conversationId"=${row.id} AND "outboundId"=${row.outboundId}
        AND state=${options.claimed ? "dispatching" : "pending"} AND step=${row.step} RETURNING 1
    ), alert AS (
      INSERT INTO "Notification"(id,"userId",unit,type,title,message,icon,link,"isRead","createdAt")
      SELECT ${id},${row.recipient},'SBC','ALICE_SBC_RETURN',${"Lead sem resposta há " + notice + "h"},${text},
        'notifications',${link},false,${now} FROM changed WHERE ${Boolean(notice && row.recipient)}
      ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,"createdAt"=EXCLUDED."createdAt",
        "userId"=EXCLUDED."userId","isRead"=false WHERE "Notification".type='ALICE_SBC_RETURN'
    ), withdrawn AS (
      UPDATE "Notification" SET "isRead"=true WHERE id=${id} AND type='ALICE_SBC_RETURN'
        AND ${next === "stopped"} AND EXISTS(SELECT 1 FROM changed)
    ) SELECT * FROM changed`);
  return changes.length === 1;
}
