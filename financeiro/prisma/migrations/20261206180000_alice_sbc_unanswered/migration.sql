ALTER TABLE "AliceAutonomousTurn"
  ADD COLUMN IF NOT EXISTS "replyDueAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "replyRecoveryAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "replyRecoveryInfo" TEXT;

CREATE INDEX IF NOT EXISTS "AliceAutonomousTurn_sbc_reply_due"
  ON "AliceAutonomousTurn" ("replyDueAt")
  WHERE "replyDueAt" IS NOT NULL AND status IN ('skipped','needs_human','failed');
