import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ALICE_AUTONOMY_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/policy";
import { readAlicePrivateAudio, inspectAliceAudio, type AliceAudioMedia } from "./media";
import { transcribeAliceAudio } from "./provider";

export type AudioDependencies = { readAudio: typeof readAlicePrivateAudio; transcribe: typeof transcribeAliceAudio };
export const audioDependencies: AudioDependencies = { readAudio: readAlicePrivateAudio, transcribe: transcribeAliceAudio };

// Uma ocorrência por sequência. Áudio incompreensível ou fora dos limites não é indisponibilidade.
async function notifySbcAudioFailure(database: typeof prisma, instanceId: string) {
  const ownerId = process.env.ALICE_OWNER_USER_ID?.trim();
  if (!ownerId || instanceId !== ALICE_AUTONOMY_INSTANCE_ID) return;
  await database.$queryRaw(Prisma.sql`
    WITH recent AS (
      SELECT "messageId", row_number() OVER (ORDER BY "completedAt" DESC, "createdAt" DESC, "messageId" DESC) AS position,
        status='failed' AND "durationMs" IS NOT NULL AND
          (starts_with(error,'audio_provider_') OR error='audio_processing_failed') AS technical
      FROM "AliceAudioTranscript"
      WHERE "instanceId"=${instanceId} AND "completedAt" IS NOT NULL
    ), boundary AS (
      SELECT "messageId" FROM recent WHERE technical IS NOT TRUE ORDER BY position LIMIT 1
    )
    INSERT INTO "Notification"(id,"userId",unit,type,title,message,icon)
    SELECT 'alice-audio-' || md5(u.id || ':' || ${instanceId} || ':' || COALESCE((SELECT "messageId" FROM boundary),'')),
      u.id,'SBC','ALICE_AUDIO_FAILURE','Falhas na transcrição de áudios em SBC',
      'Duas transcrições consecutivas falharam. Verifique o acesso ao serviço de transcrição e os áudios pendentes na caixa de SBC.',
      'warning'
    FROM "User" u WHERE u.id=${ownerId} AND u."isActive"
      AND (u.role='ADMINISTRADOR' OR ((u.unit='SBC' OR u.permissions->>'unitSBC'='true') AND u.permissions->>'crm'='true'))
      AND (SELECT count(*) FROM recent WHERE position <= 2 AND technical)=2
    ON CONFLICT (id) DO NOTHING RETURNING id`);
}

/** A mesma chave interna protege o pós-processamento e o turno autônomo contra dupla cobrança. */
export async function transcribeStoredAliceAudio(audio: AliceAudioMedia, instanceId: string, database = prisma,
  now = new Date(), dependencies = audioDependencies): Promise<"ready" | "prepared" | "pending" | "review" | "ask_text"> {
  const claimed = await database.$queryRaw<{ messageId: string }[]>(Prisma.sql`
    INSERT INTO "AliceAudioTranscript" ("messageId","conversationId","instanceId")
    VALUES (${audio.id},${audio.conversationId},${instanceId}) ON CONFLICT ("messageId") DO NOTHING RETURNING "messageId"`);
  if (!claimed.length) {
    const rows = await database.$queryRaw<{ status: string; durationMs: number | null }[]>(Prisma.sql`
      SELECT status, "durationMs" FROM "AliceAudioTranscript" WHERE "messageId"=${audio.id}
        AND "conversationId"=${audio.conversationId} AND "instanceId"=${instanceId}`);
    if (rows[0]?.status === "ready") return "ready";
    if (rows[0]?.status === "failed" && rows[0].durationMs) return "ask_text";
    if (rows[0]?.status !== "processing") return "review";
    // Uma interrupção após POST é incerta: nunca repetir a inferência paga automaticamente.
    const stale = await database.$queryRaw<{ messageId: string }[]>(Prisma.sql`
      UPDATE "AliceAudioTranscript" SET status='failed',error='audio_processing_interrupted',"completedAt"=${now}
      WHERE "messageId"=${audio.id} AND status='processing' AND "createdAt"<${new Date(now.getTime() - 120_000)}
      RETURNING "messageId"`);
    return stale.length ? "review" : "pending";
  }
  let measuredDuration: number | null = null;
  let providerStarted = false;
  try {
    const bytes = await dependencies.readAudio(audio);
    const { durationMs, file } = await inspectAliceAudio(bytes);
    measuredDuration = durationMs;
    providerStarted = true;
    const result = await dependencies.transcribe(file);
    const text = result.text.trim();
    if (!text || Buffer.byteLength(text) > 16000 || !result.languages.some((item) => item.code === "pt")
      || !/[\p{L}\p{N}]/u.test(text) || /(?:inaud[ií]vel|inintelig[ií]vel|sem (?:fala|[aá]udio)|legendas? (?:pela|por)|amara\.org)/iu.test(text)) throw new Error("audio_unclear");
    await database.$queryRaw(Prisma.sql`UPDATE "AliceAudioTranscript" SET status='ready',text=${text},"durationMs"=${durationMs},
      "costMicroUsd"=${Math.ceil(durationMs * 4500 / 60000)},"completedAt"=${now}
      WHERE "messageId"=${audio.id} AND status='processing' RETURNING "messageId"`);
    return "prepared";
  } catch (error) {
    const code = error instanceof Error && /^audio_[a-z_\d]+$/.test(error.message) ? error.message : "audio_processing_failed";
    const failed = await database.$queryRaw<{ messageId: string }[]>(Prisma.sql`UPDATE "AliceAudioTranscript" SET status='failed',error=${code},"completedAt"=${now},
      "durationMs"=${measuredDuration},"costMicroUsd"=${providerStarted && measuredDuration ? Math.ceil(measuredDuration * 4500 / 60000) : null}
      WHERE "messageId"=${audio.id} AND status='processing' RETURNING "messageId"`);
    if (!failed.length || !measuredDuration) return "review";
    if (code.startsWith("audio_provider_") || code === "audio_processing_failed") {
      await notifySbcAudioFailure(database, instanceId).catch(() => console.warn("alice_audio_alert_failed"));
    }
    return "ask_text";
  }
}
