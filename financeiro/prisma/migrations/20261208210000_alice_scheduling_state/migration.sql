-- A negociação de agenda existia só como texto no WhatsApp e era relida a cada
-- turno. Dia e horário vindos em mensagens separadas se perdiam, e a Alice
-- repetia a pergunta que a cliente acabara de responder. Esta tabela guarda a
-- oferta vigente e a escolha parcial, uma linha por conversa.
CREATE TABLE IF NOT EXISTS "AliceSchedulingState" (
  "conversationId" TEXT NOT NULL,
  "instanceId" TEXT NOT NULL,
  "offerMessageId" TEXT,
  "offeredSlots" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "offerExpiresAt" TIMESTAMP(3),
  "dayKey" TEXT,
  "period" TEXT,
  "time" TEXT,
  "filledFromMessageId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AliceSchedulingState_pkey" PRIMARY KEY ("conversationId")
);
CREATE INDEX IF NOT EXISTS "AliceSchedulingState_updatedAt_idx" ON "AliceSchedulingState"("updatedAt");
ALTER TABLE "AliceSchedulingState" ENABLE ROW LEVEL SECURITY;
