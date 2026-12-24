import { prisma } from "@/lib/db";
import { nameGivenForEvaluation } from "@/lib/ai-assistant/evaluation-name-reply";
import { ALICE_SBC_INSTANCE_IDS } from "@/lib/ai-assistant/autonomy/unit-window";
import { extractLeadName } from "@/lib/whatsapp/lead-name";
import { isAlphanumericProfileName, shouldUpdateContactName } from "@/lib/whatsapp/contact-name";

type NameMessage = Parameters<typeof nameGivenForEvaluation>[0][number] & { id: string };

export async function captureSbcEvaluationContactName(params: {
  conversationId: string;
  instanceId: string;
  sourceMessageId: string;
  contact: { id: string; name: string | null; phone: string };
  text: string;
}, database: Pick<typeof prisma, "$queryRaw" | "$executeRaw"> = prisma, now = new Date()) {
  const { contact, conversationId, instanceId, sourceMessageId, text } = params;
  // O nome dado em resposta à pergunta de cadastro tem precedência sobre um apelido com dígitos.
  const existingName = isAlphanumericProfileName(contact.name?.trim() || "") ? null : contact.name;
  if (!ALICE_SBC_INSTANCE_IDS.includes(instanceId)
    || !shouldUpdateContactName(existingName, extractLeadName(text, { allowBareName: true }), contact.phone)) return false;

  // Ler a pergunta, a resposta e uma eventual reabertura de campanha, mesmo
  // quando a cliente também pediu a localização na mesma sequência.
  const messages = await database.$queryRaw<NameMessage[]>`
    WITH source AS (
      SELECT id, timestamp, "createdAt" FROM "WhatsAppMessage"
      WHERE id=${sourceMessageId} AND "conversationId"=${conversationId} AND NOT "fromMe" AND type='text'
        AND status NOT IN ('deleted','error')
    )
    SELECT m.id, m.body, m."fromMe", m.status, m.type, m.timestamp, m."messageId", m."quotedMessageId"
    FROM source JOIN "WhatsAppMessage" m ON m."conversationId"=${conversationId}
    WHERE (m.timestamp,m."createdAt",m.id)<=(source.timestamp,source."createdAt",source.id)
      AND m.status NOT IN ('deleted','error') AND m.type<>'reaction'
    ORDER BY m.timestamp DESC,m."createdAt" DESC,m.id DESC LIMIT 4
  `;
  if (messages[0]?.id !== sourceMessageId) return false;
  // A janela de identificação é separada da validade de uma oferta de horário.
  const name = nameGivenForEvaluation(messages.reverse(), now, { questionMaxHours: 7 * 24, allowLocationQuestion: true });
  if (!name || !shouldUpdateContactName(existingName, name, contact.phone)) return false;

  // A lista incremental do Inbox usa o timestamp da conversa. Atualize-o
  // junto do contato e adquira as travas na mesma ordem do agendamento.
  const updated = await database.$executeRaw`
    WITH scoped_conversation AS (
      SELECT id, "contactId" FROM "WhatsAppConversation"
      WHERE id=${conversationId} AND "instanceId"=${instanceId} AND "contactId"=${contact.id}
      FOR UPDATE
    ), renamed AS (
      UPDATE "WhatsAppContact" contact SET name=${name}, "updatedAt"=NOW()
      FROM scoped_conversation scope WHERE contact.id=scope."contactId"
        AND contact.phone=${contact.phone} AND contact.name IS NOT DISTINCT FROM ${contact.name}
      RETURNING contact.id
    )
    UPDATE "WhatsAppConversation" c SET "updatedAt"=NOW()
    FROM scoped_conversation scope JOIN renamed ON renamed.id=scope."contactId"
    WHERE c.id=scope.id
  `;
  return updated > 0;
}
