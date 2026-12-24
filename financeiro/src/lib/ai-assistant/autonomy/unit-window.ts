import { saoPauloDateKey } from "#lib/date-filter";
import { LEADS_OSASCO_INSTANCE_ID, LEADS_SBC_INSTANCE_ID } from "#lib/whatsapp/evaluation-schedule-confirmation-message";

export { LEADS_OSASCO_INSTANCE_ID };
export const OSASCO_WEEKEND_CONFIG_KEY = "alice_autonomous_osasco_weekend_v1";
export const COMERCIAL_SBC_INSTANCE_ID = "b1977b09-5ce5-445c-8da8-11c805126a0c";
export const COMERCIAL_SBC_CONFIG_KEY = "alice_autonomous_comercial_sbc_v1";
/** Caixas de SBC que dividem a mesma vez na fila. */
export const ALICE_SBC_INSTANCE_IDS: readonly string[] = [LEADS_SBC_INSTANCE_ID, COMERCIAL_SBC_INSTANCE_ID];
export const ALICE_INSTANCE_IDS: readonly string[] = [...ALICE_SBC_INSTANCE_IDS, LEADS_OSASCO_INSTANCE_ID];

/** Caixa de atendimento da equipe: a Alice só entra na conversa que alguém escolheu, nunca por mensagem nova. */
export const aliceOnlyInChosenConversations = (instanceId: string) => instanceId === COMERCIAL_SBC_INSTANCE_ID;

export function autonomousUnit(instanceId: string) {
  if (ALICE_SBC_INSTANCE_IDS.includes(instanceId)) return "SBC";
  if (instanceId === LEADS_OSASCO_INSTANCE_ID) return "Osasco";
  return null;
}

export function weekendStart(now: Date) {
  const midnight = new Date(saoPauloDateKey(now) + "T00:00:00-03:00");
  const weekday = midnight.getUTCDay();
  return weekday === 6 ? midnight : weekday === 0 ? new Date(+midnight - 86400000) : null;
}

export function aliceMayAttend(instanceId: string, now = new Date(), sourceTime = now) {
  if (ALICE_SBC_INSTANCE_IDS.includes(instanceId)) return true;
  if (instanceId !== LEADS_OSASCO_INSTANCE_ID) return false;
  const start = weekendStart(now);
  return start !== null && +sourceTime >= +start && +sourceTime < +start + 2 * 86400000;
}

// Usado na seleção da fila e no pg_cron. O lock de AppSetting serializa a aquisição, não o atendimento.
export function aliceWorkerCapacitySql(candidate: "q" | "t") {
  const active = `busy.status IN ('processing','sending') AND busy."claimedAt">=now()-interval '2 minutes'`;
  const sbc = `(${ALICE_SBC_INSTANCE_IDS.map(id => `'${id}'`).join(",")})`;
  return `NOT EXISTS (SELECT 1 FROM "AliceAutonomousTurn" busy
    WHERE busy."instanceId" IN (${ALICE_INSTANCE_IDS.map(id => `'${id}'`).join(",")}) AND ${active}
      AND (${candidate}."instanceId" IN ${sbc} OR busy."instanceId" IN ${sbc}
        OR busy."conversationId"=${candidate}."conversationId"))
    AND (SELECT count(*) FROM "AliceAutonomousTurn" busy WHERE busy."instanceId"='${LEADS_OSASCO_INSTANCE_ID}' AND ${active}) < 5`;
}
