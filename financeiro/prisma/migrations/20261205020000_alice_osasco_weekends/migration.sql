DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = '"AliceAutonomousTurn"'::regclass
                 AND conname = 'AliceAutonomousTurn_allowed_unit_check') THEN
    ALTER TABLE "AliceAutonomousTurn" ADD CONSTRAINT "AliceAutonomousTurn_allowed_unit_check"
      CHECK (unit = 'SBC' OR (unit = 'Osasco' AND "instanceId" = 'd1385a2c-e4e9-4822-8125-c693edf9ef3d' AND origin = 'inbound')) NOT VALID;
    ALTER TABLE "AliceAutonomousTurn" VALIDATE CONSTRAINT "AliceAutonomousTurn_allowed_unit_check";
    ALTER TABLE "AliceAutonomousTurn" DROP CONSTRAINT IF EXISTS "AliceAutonomousTurn_unit_check";
  END IF;
END $$;

INSERT INTO "AppSetting" (id, key, value, "createdAt", "updatedAt")
VALUES ('alice-autonomous-osasco-weekends', 'alice_autonomous_osasco_weekend_v1',
        json_build_object('enabled', true, 'instanceId', 'd1385a2c-e4e9-4822-8125-c693edf9ef3d',
                          'activatedAt', now())::text, now(), now())
ON CONFLICT (key) DO NOTHING;
