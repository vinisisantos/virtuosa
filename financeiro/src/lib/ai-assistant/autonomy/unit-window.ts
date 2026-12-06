import { saoPauloDateKey } from "#lib/date-filter";
import { LEADS_OSASCO_INSTANCE_ID, LEADS_SBC_INSTANCE_ID } from "#lib/whatsapp/evaluation-schedule-confirmation-message";

export { LEADS_OSASCO_INSTANCE_ID };
export const OSASCO_WEEKEND_CONFIG_KEY = "alice_autonomous_osasco_weekend_v1";

export function autonomousUnit(instanceId: string) {
  if (instanceId === LEADS_SBC_INSTANCE_ID) return "SBC";
  if (instanceId === LEADS_OSASCO_INSTANCE_ID) return "Osasco";
  return null;
}

export function weekendStart(now: Date) {
  const midnight = new Date(saoPauloDateKey(now) + "T00:00:00-03:00");
  const weekday = midnight.getUTCDay();
  return weekday === 6 ? midnight : weekday === 0 ? new Date(+midnight - 86400000) : null;
}

export function aliceMayAttend(instanceId: string, now = new Date(), sourceTime = now) {
  if (instanceId === LEADS_SBC_INSTANCE_ID) return true;
  if (instanceId !== LEADS_OSASCO_INSTANCE_ID) return false;
  const start = weekendStart(now);
  return start !== null && +sourceTime >= +start && +sourceTime < +start + 2 * 86400000;
}

// Usado na seleção da fila e no pg_cron. O lock de AppSetting serializa a aquisição, não o atendimento.
export function aliceWorkerCapacitySql(candidate: "q" | "t") {
  const active = `busy.status IN ('processing','sending') AND busy."claimedAt">=now()-interval '2 minutes'`;
  return `NOT EXISTS (SELECT 1 FROM "AliceAutonomousTurn" busy
    WHERE busy."instanceId" IN ('${LEADS_SBC_INSTANCE_ID}','${LEADS_OSASCO_INSTANCE_ID}') AND ${active}
      AND (${candidate}."instanceId"='${LEADS_SBC_INSTANCE_ID}' OR busy."instanceId"='${LEADS_SBC_INSTANCE_ID}'
        OR busy."conversationId"=${candidate}."conversationId"))
    AND (SELECT count(*) FROM "AliceAutonomousTurn" busy WHERE busy."instanceId"='${LEADS_OSASCO_INSTANCE_ID}' AND ${active}) < 5`;
}
