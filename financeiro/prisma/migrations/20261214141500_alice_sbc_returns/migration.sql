BEGIN;
SET LOCAL lock_timeout = '4s';

-- A data de ativação é imutável entre publicações. Não importar conversas anteriores.
CREATE TABLE IF NOT EXISTS "AliceSbcReturn" (
  "conversationId" TEXT PRIMARY KEY REFERENCES "WhatsAppConversation"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "sourceId" TEXT NOT NULL,
  "outboundId" TEXT NOT NULL,
  "sentAt" TIMESTAMP(3) NOT NULL,
  topic TEXT,
  variant TEXT CHECK (variant IN ('short','control')),
  "exposedAt" TIMESTAMP(3),
  state TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 2,
  "dueAt" TIMESTAMP(3),
  "attemptedAt" TIMESTAMP(3),
  "nudgeId" TEXT,
  "nudgedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "AliceSbcReturn_state_dueAt_idx" ON "AliceSbcReturn"(state,"dueAt");
ALTER TABLE "AliceSbcReturn" ENABLE ROW LEVEL SECURITY;

INSERT INTO "AppSetting" (id,key,value,"createdAt","updatedAt")
VALUES ('sbc_alice_returns_v1','sbc_alice_returns_v1','enabled',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
ON CONFLICT (key) DO NOTHING;

COMMIT;
