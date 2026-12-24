import { aliceWorkerCapacitySql, COMERCIAL_SBC_CONFIG_KEY, COMERCIAL_SBC_INSTANCE_ID, LEADS_OSASCO_INSTANCE_ID, OSASCO_WEEKEND_CONFIG_KEY } from "@/lib/ai-assistant/autonomy/unit-window";
import { createHash, timingSafeEqual } from "node:crypto";
import { ALICE_AUTONOMY_CONFIG_KEY, ALICE_AUTONOMY_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/policy";

export const ALICE_AUTONOMY_CRON_JOB = "alice-autonomous-sbc-every-10-seconds";
export const ALICE_AUTONOMY_WORKER_STATE_KEY = "alice_autonomous_sbc_worker_state_v1";
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function validAliceAutonomyCronAuthorization(value: string | null, secret = process.env.CRON_SECRET?.trim()) {
  if (!secret || secret.length < 32) return false;
  const digest = (input: string) => createHash("sha256").update(input).digest();
  return timingSafeEqual(digest(value || ""), digest(`Bearer ${secret}`));
}

export function aliceAutonomyDispatchCommand(secret: string) {
  return `SELECT net.http_post(
    url := 'https://clinicasgestao.com.br/api/crm/ai-assistant/autonomy/worker',
    headers := jsonb_build_object('Content-Type','application/json','Authorization',${literal(`Bearer ${secret}`)}),
    body := '{}'::jsonb, timeout_milliseconds := 10000)
  WHERE EXISTS (SELECT 1 FROM public."AppSetting" WHERE key='ai_assistant_alice_v1' AND value::jsonb->>'enabled'='true')
  AND NOT EXISTS (SELECT 1 FROM public."AppSetting" WHERE key=${literal(ALICE_AUTONOMY_WORKER_STATE_KEY)}
    AND NULLIF(value::jsonb->>'blockedUntil','')::timestamptz>now())
  AND EXISTS (WITH settings AS MATERIALIZED (
        SELECT key,value FROM public."AppSetting" WHERE key IN (${literal(ALICE_AUTONOMY_CONFIG_KEY)},${literal(OSASCO_WEEKEND_CONFIG_KEY)},${literal(COMERCIAL_SBC_CONFIG_KEY)})
      )
      SELECT 1 FROM public."AliceAutonomousTurn" t
      JOIN settings cfg ON cfg.key = CASE t."instanceId"
        WHEN ${literal(ALICE_AUTONOMY_INSTANCE_ID)} THEN ${literal(ALICE_AUTONOMY_CONFIG_KEY)} WHEN ${literal(LEADS_OSASCO_INSTANCE_ID)} THEN ${literal(OSASCO_WEEKEND_CONFIG_KEY)}
        WHEN ${literal(COMERCIAL_SBC_INSTANCE_ID)} THEN ${literal(COMERCIAL_SBC_CONFIG_KEY)} END
      WHERE ${aliceWorkerCapacitySql("t")}
        AND cfg.value::jsonb->>'enabled'='true' AND cfg.value::jsonb->>'instanceId'=t."instanceId"
        AND (t."instanceId"=${literal(ALICE_AUTONOMY_INSTANCE_ID)}
          OR (t."instanceId"=${literal(COMERCIAL_SBC_INSTANCE_ID)} AND EXISTS (SELECT 1 FROM settings sbc
            WHERE sbc.key=${literal(ALICE_AUTONOMY_CONFIG_KEY)} AND sbc.value::jsonb->>'enabled'='true'))
          OR (t."instanceId"=${literal(LEADS_OSASCO_INSTANCE_ID)} AND EXTRACT(ISODOW FROM now() AT TIME ZONE 'America/Sao_Paulo') IN (6,7)))
        AND ((t.status='queued' AND t."availableAt"<=now())
          OR (t."instanceId"=${literal(ALICE_AUTONOMY_INSTANCE_ID)} AND t.unit='SBC' AND t."replyDueAt"<=now() AND t.status IN ('skipped','needs_human','failed'))
          OR (t.status IN ('processing','sending') AND t."claimedAt"<now()-interval '2 minutes')));`;
}

// pg_cron segue UTC. O corte de envio também é verificado no próprio worker.
export const OSASCO_WEEKEND_CLOSE_JOB = "alice-osasco-fim-do-atendimento";
export function osascoWeekendCloseCommand() {
  return `WITH closed AS (
    UPDATE public."WhatsAppConversation" SET "aiMode"='manual', "aiModeUpdatedBy"='alice-weekend-ended',
      "aiModeUpdatedAt"=now(), "updatedAt"=now()
    WHERE "instanceId"=${literal(LEADS_OSASCO_INSTANCE_ID)} AND "aiMode"='agent'
      AND EXTRACT(ISODOW FROM now() AT TIME ZONE 'America/Sao_Paulo') BETWEEN 1 AND 5
    RETURNING id
  ) UPDATE public."AliceAutonomousTurn" SET status='skipped',error='weekend_ended',"completedAt"=now(),"updatedAt"=now()
    WHERE "instanceId"=${literal(LEADS_OSASCO_INSTANCE_ID)} AND status='queued'
      AND EXTRACT(ISODOW FROM now() AT TIME ZONE 'America/Sao_Paulo') BETWEEN 1 AND 5;`;
}
