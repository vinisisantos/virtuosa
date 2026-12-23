import { Prisma, type AliceAutonomousTurn } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ALICE_AUTONOMY_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/policy";
import { readAlicePrivateAudio, type AliceAudioMedia } from "./media";
import { transcribeAliceAudio } from "./provider";
import { transcribeStoredAliceAudio } from "./transcribe";

type PendingAudio = AliceAudioMedia & { status: string | null; durationMs: number | null; eligible: boolean };
type Dependencies = { readAudio: typeof readAlicePrivateAudio; transcribe: typeof transcribeAliceAudio };
export type AliceAudioPreparation = "ready" | "prepared" | "waiting" | "review" | "ask_text";

export const REQUEST_WRITTEN_AUDIO = "Não consegui entender o áudio. Pode me contar por escrito o que você gostaria de saber?";

/** Prepara no máximo um áudio por invocação; a geração Sonnet ocorre na próxima passagem da fila existente. */
export async function prepareAliceAudioTurn(turn: AliceAutonomousTurn, database = prisma, now = new Date(),
  dependencies: Dependencies = { readAudio: readAlicePrivateAudio, transcribe: transcribeAliceAudio }): Promise<AliceAudioPreparation> {
  if (turn.instanceId !== ALICE_AUTONOMY_INSTANCE_ID || turn.nextMessageIndex > 0) return "ready";
  const rows = await database.$queryRaw<PendingAudio[]>(Prisma.sql`
    SELECT p.id,p."conversationId",p."mediaUrl",p."mediaSizeBytes",a.status,a."durationMs",
      COALESCE(s.value::jsonb->>'enabled'='true' AND p."createdAt">(s.value::jsonb->>'activatedAt')::timestamp
        AND p.timestamp>(s.value::jsonb->>'activatedAt')::timestamp,FALSE) AS eligible
    FROM "WhatsAppMessage" p JOIN "WhatsAppConversation" c ON c.id=p."conversationId"
    JOIN "WhatsAppInstance" i ON i.id=c."instanceId"
    LEFT JOIN "AliceAudioTranscript" a ON a."messageId"=p.id AND a."conversationId"=c.id AND a."instanceId"=i.id
    LEFT JOIN "AppSetting" s ON s.key='alice_audio_sbc_v1'
    WHERE c.id=${turn.conversationId} AND i.id=${turn.instanceId} AND i.unit='SBC' AND c."aiMode"='agent'
      AND p."fromMe"=FALSE AND p.type IN ('audio','ptt') AND p.status<>'deleted'
      AND (p.timestamp,p.id) > COALESCE((SELECT ROW(q.timestamp,q.id) FROM "WhatsAppMessage" q
        WHERE q."conversationId"=c.id AND q."fromMe"=TRUE
          -- O histórico importado até setembro/2026 guarda o status original do WhatsApp (SERVER_ACK, DELIVERY_ACK, READ, PLAYED).
          AND LOWER(q.status) IN ('sent','delivered','read','played','server_ack','delivery_ack')
        ORDER BY q.timestamp DESC,q.id DESC LIMIT 1),ROW('-infinity'::timestamp,''::text))
    ORDER BY p.timestamp,p.id LIMIT 9`);
  if (!rows.length) return "ready";
  if (rows.length > 8 || rows.some(row => !row.eligible)) return "review";
  // Somente a mídia atual, já validada e sem outro áudio pendente, pode gerar um pedido de texto.
  const canAsk = rows.length === 1 && rows[0].id === turn.sourceMessageId && turn.unit === "SBC"
    && turn.origin === "inbound" && !turn.firstSentAt && !turn.appointmentId && !turn.messagesJson;
  if (rows.some(row => row.status === "failed")) return canAsk && rows[0].durationMs ? "ask_text" : "review";
  const audio = rows.find((row) => row.status !== "ready");
  if (!audio) return "ready";
  const result = await transcribeStoredAliceAudio(audio, turn.instanceId, database, now, dependencies);
  if (result === "ask_text" && !canAsk) return "review";
  return result === "pending" ? "waiting" : result;
}
