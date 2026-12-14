import { ALICE_AUTONOMY_INSTANCE_ID as SBC } from "@/lib/ai-assistant/autonomy/policy";
import type { sendAutomationText } from "@/lib/whatsapp/automation-sender";
import { returnMessage } from "@/lib/ai-assistant/autonomy/sbc-return-policy";
import { pendingSbcReturns, transitionReturn, type PendingReturn } from "@/lib/ai-assistant/autonomy/sbc-return-queue";

type Dependencies = {
  db: Parameters<typeof pendingSbcReturns>[0];
  enabled: () => Promise<boolean>;
  send: typeof sendAutomationText;
  now: () => Date;
  deadline?: number;
};

const hour = 3600000;
const localHour = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  hour: "2-digit",
  hourCycle: "h23",
});
function open(now: Date) {
  const h = Number(localHour.format(now));
  return h >= 9 && h < 19;
}

function canSend(row: PendingReturn, now: Date) {
  return row.eligible && open(now) && +now >= +row.sentAt + 2 * hour && +now + 15000 < +row.entry + 24 * hour;
}

async function attempt(row: PendingReturn, deps: Dependencies) {
  const { db, now, send, enabled } = deps;
  if (!(await transitionReturn(db, row, now(), "dispatching"))) return false;
  let requested = false;
  try {
    const receipt = await send({
      dbInstance: { id: SBC, unit: "SBC", provider: "evolution", name: row.name },
      contactPhone: row.phone,
      lastKnownJid: row.jid,
      conversationId: row.id,
      message: returnMessage(row.topic),
      aliceAutonomous: true,
      requireProviderMessageId: true,
      providerTimeoutMs: 15000,
      respondedByName: "Alice",
      beforeSend: async () => {
        if (!(await enabled())) throw Error("alice_disabled");
        const [fresh] = await pendingSbcReturns(db, now(), row);
        if (
          !fresh ||
          fresh.phone !== row.phone ||
          fresh.jid !== row.jid ||
          fresh.name !== row.name ||
          !canSend(fresh, now()) ||
          (deps.deadline && Date.now() + 16000 >= deps.deadline)
        )
          throw Error("return_changed");
        requested = true;
      },
    });
    await transitionReturn(db, row, now(), 24, { claimed: true, receipt });
    return true;
  } catch {
    // Um envio pode ter chegado ao WhatsApp mesmo sem recibo. Não repetir.
    await transitionReturn(db, row, now(), requested ? "uncertain" : "stopped", { claimed: true });
    return false;
  }
}

export async function processSbcReturns(deps: Dependencies) {
  const { db, now, enabled } = deps;
  const result = { sent: 0, notices: 0, stopped: 0 };
  if (!open(now())) return result;
  const batch = await pendingSbcReturns(db, now());
  if (!batch.length || !(await enabled())) return result;
  let attempts = 0;
  for (const row of batch) {
    if (!open(now()) || (deps.deadline && Date.now() + 2500 >= deps.deadline)) break;
    if (!row.eligible) {
      if (await transitionReturn(db, row, now(), "stopped")) result.stopped++;
      continue;
    }
    const elapsed = +now() - +row.sentAt;
    if (elapsed < 24 * hour) {
      if (!canSend(row, now())) {
        await transitionReturn(db, row, now(), 24);
      } else if (attempts < 2 && (!deps.deadline || Date.now() + 19000 < deps.deadline)) {
        attempts++;
        if (await attempt(row, deps)) result.sent++;
      }
      continue;
    }
    // Se o agendador atrasar, emita somente o aviso correspondente à etapa atual.
    const step = elapsed >= 72 * hour ? 72 : elapsed >= 48 * hour ? 48 : 24;
    if (!row.recipient || step < row.step) continue;
    if (await transitionReturn(db, row, now(), step === 72 ? "done" : step === 48 ? 72 : 48, { notify: step }))
      result.notices++;
  }
  return result;
}
