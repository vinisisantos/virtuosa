import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { claimAliceAutonomousTurn } from "@/lib/ai-assistant/autonomy/queue";
import { processAliceAutonomousTurn, runAliceAutonomousBatch } from "@/lib/ai-assistant/autonomy/runner";
import { scheduleAliceAutonomyAppointment } from "@/lib/ai-assistant/autonomy/schedule";
import { ALICE_AUTONOMY_WORKER_STATE_KEY } from "@/lib/ai-assistant/autonomy/scheduler";

const dependencies = { schedule: scheduleAliceAutonomyAppointment };

async function cooldown() {
  const key = ALICE_AUTONOMY_WORKER_STATE_KEY;
  const value = JSON.stringify({ blockedUntil: new Date(Date.now() + 5 * 60_000).toISOString() });
  await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

async function processClaim(req: NextRequest, id: string, from: "activation" | "continuation") {
  const claim = await claimAliceAutonomousTurn(prisma, { id, from });
  if (!claim) return;
  const outcome = await processAliceAutonomousTurn(claim, req, dependencies);
  if (outcome === "failed" || outcome === "uncertain") await cooldown();
}

async function preserveWorkerCooldown(task: () => Promise<void>) {
  try {
    await task();
  } catch {
    console.error("[AliceAutonomy] worker interrupted; no automatic replay");
    await cooldown().catch(() => {});
  }
}

export function dispatchActivatedAliceTurn(req: NextRequest, id: string) {
  return preserveWorkerCooldown(() => processClaim(req, id, "activation"));
}

export function dispatchScheduledAliceTurn(req: NextRequest) {
  return preserveWorkerCooldown(async () => {
    const result = await runAliceAutonomousBatch(req, dependencies);
    if (("blockers" in result && result.blockers?.length) || result.outcomes.some(status => status === "failed" || status === "uncertain")) await cooldown();
    const next = "continuation" in result ? result.continuation : null;
    if (!next) return;
    const delay = next.availableAt.getTime() - Date.now();
    if (delay > 3_000) return;
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    await processClaim(req, next.id, "continuation");
  });
}
