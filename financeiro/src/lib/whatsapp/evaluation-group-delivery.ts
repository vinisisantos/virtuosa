import { isEvaluationGroupJid } from "@/lib/whatsapp/evaluation-group-notice-config";

export function prepareGroupDelivery(instanceName: string, groupJid: string, options: {
  deadlineMs?: number;
  fetcher?: typeof fetch;
}) {
  const url = (process.env.EVOLUTION_API_URL || "").replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  const budget = () => Math.min(8_000, (options.deadlineMs ?? Infinity) - Date.now());
  if (!url || !apiKey || !isEvaluationGroupJid(groupJid) || budget() < 1_000) {
    throw new Error("PRE_SEND_UNAVAILABLE");
  }
  return async (text: string) => {
    const timeout = budget();
    if (timeout < 1_000) return { status: "expired" } as const;
    const response = await (options.fetcher ?? fetch)(`${url}/message/sendText/${encodeURIComponent(instanceName)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: apiKey },
      body: JSON.stringify({ number: groupJid, text }),
      signal: AbortSignal.timeout(timeout),
    });
    const payload = await response.json().catch(() => null);
    const id = payload?.key?.id ?? payload?.id;
    if (!response.ok || typeof id !== "string" || !id.trim()) return { status: "uncertain" } as const;
    return { status: "submitted", providerId: id.trim() } as const;
  };
}
