-- A conversa continua única. A aplicação também confere a instância da unidade em cada operação.
DO $migration$
BEGIN
  SET LOCAL lock_timeout = '2s';
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"LeadMemory"'::regclass AND conname = 'LeadMemory_unidade_check'
      AND pg_get_constraintdef(oid) LIKE '%''Osasco''%'
  ) THEN
    ALTER TABLE "LeadMemory" DROP CONSTRAINT IF EXISTS "LeadMemory_unidade_check";
    ALTER TABLE "LeadMemory" ADD CONSTRAINT "LeadMemory_unidade_check"
      CHECK ("unidade" IN ('SBC', 'Osasco'));
  END IF;
END
$migration$;
