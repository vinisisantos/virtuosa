/** O padrão do Prisma espera 2 s pela conexão; numa rajada, com uma conexão por processo, isso descartava mensagens. */
export const INBOUND_TRANSACTION_OPTIONS = { maxWait: 8_000, timeout: 10_000 } as const;
/** Novas tentativas só começam dentro deste prazo, para responder antes de o provedor desistir da chamada. */
export const INBOUND_RETRY_BUDGET_MS = 12_000;
const RETRY_DELAYS_MS = [250, 1_000] as const;

// Conexão indisponível, fila esgotada, transação não iniciada ou expirada: nada foi gravado em definitivo.
const TRANSIENT_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"]);

export function isTransientDatabaseError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const { code, errorCode } = error as { code?: unknown; errorCode?: unknown };
  return [code, errorCode].some(value => typeof value === "string" && TRANSIENT_CODES.has(value));
}

/** A gravação precisa ser idempotente: uma falha após o commit também leva a nova tentativa. */
export async function persistWithRetry<T>(persist: () => Promise<T>, receivedAt: Date,
  wait: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await persist();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientDatabaseError(error)
        || Date.now() + delay - receivedAt.getTime() > INBOUND_RETRY_BUDGET_MS) throw error;
      await wait(delay);
    }
  }
}
