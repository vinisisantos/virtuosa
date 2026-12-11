BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "SbcPatientIcmsProfile" (
  "clientId" TEXT PRIMARY KEY REFERENCES "Client" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "taxpayerStatus" TEXT NOT NULL CHECK ("taxpayerStatus" IN ('contribuinte', 'isento', 'nao_contribuinte'))
);

ALTER TABLE "SbcPatientIcmsProfile" ENABLE ROW LEVEL SECURITY;

COMMIT;
