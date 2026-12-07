import { after, NextRequest, NextResponse } from "next/server";
import { validAliceAutonomyCronAuthorization } from "@/lib/ai-assistant/autonomy/scheduler";
import { dispatchScheduledAliceTurn } from "@/lib/ai-assistant/autonomy/worker";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req: NextRequest) {
  if (!validAliceAutonomyCronAuthorization(req.headers.get("authorization"))) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  // O pg_net recebe ACK sem esperar modelo ou WhatsApp; after mantém o trabalho no orçamento desta função.
  after(() => dispatchScheduledAliceTurn(req));
  return NextResponse.json({ accepted: true }, { status: 202, headers: { "Cache-Control": "no-store" } });
}
