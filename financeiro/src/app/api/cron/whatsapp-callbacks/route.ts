import { prisma } from "@/lib/db";
import { sendAutomationText } from "@/lib/whatsapp/automation-sender";
import { processSbcReturns } from "@/lib/ai-assistant/autonomy/sbc-return-worker";
import { loadAliceAutonomyConfig, aliceAutonomyRuntimeStatus } from "@/lib/ai-assistant/autonomy/config";
import { sendSbcEveRequests } from "@/lib/whatsapp/sbc-evaluation-eve-dispatch";
import { NextResponse } from "next/server";

import { processExpiredWhatsAppCallbacks } from "@/lib/whatsapp/callbacks";
import { processEvaluationDayReminders } from "@/lib/whatsapp/evaluation-day-reminder";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  return Boolean(secret && req.headers.get("authorization") === `Bearer ${secret}`);
}

export async function POST(req: Request) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  }

  const deadline = Date.now() + 55_000;
  try {
    const eveDispatch = sendSbcEveRequests().catch(error => {
      console.error("[SBC] Confirmações da véspera", error);
      return { error: "Falha no lote de confirmações da véspera" };
    });
    let evaluationDayReminders: Awaited<ReturnType<typeof processEvaluationDayReminders>> | { error: string };
    try {
      evaluationDayReminders = await processEvaluationDayReminders();
    } catch (reminderError) {
      console.error("[Evaluation day reminders cron]", reminderError);
      evaluationDayReminders = { error: "Erro ao processar lembretes de avaliação" };
    }
    const [callbackResult, eveRequests] = await Promise.all([processExpiredWhatsAppCallbacks(), eveDispatch]);
    const sbcReturns = Date.now() < deadline - 5000 ? await processSbcReturns({
      db: prisma, send: sendAutomationText, now: () => new Date(), deadline,
      enabled: async () => aliceAutonomyRuntimeStatus().ready && (await loadAliceAutonomyConfig()).enabled,
    }).catch(() => {
      console.error("[SBC] Falha ao processar as retomadas da Alice");
      return { error: "Falha nas retomadas" };
    }) : { skipped: "deadline" };
    return NextResponse.json({
      success: true,
      sbcReturns,
      ...callbackResult,
      evaluationDayReminders,
      eveRequests,
      processedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[WhatsApp callbacks cron]", error);
    return NextResponse.json({ error: "Erro ao processar rechamadas" }, { status: 500 });
  }
}
