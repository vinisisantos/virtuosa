import type { PrismaClient } from '@prisma/client';
import type { SbcPatientIcmsStatus } from './sbc-patient-icms-status.ts';

type ProfileWriter = Pick<PrismaClient, '$queryRaw'>;

export async function saveSbcPatientIcmsStatus(
  db: ProfileWriter,
  clientId: string,
  status: SbcPatientIcmsStatus | null,
): Promise<boolean> {
  // A unidade é verificada sob bloqueio da ficha para respeitar transferências simultâneas.
  if (status === null) {
    const eligible = await db.$queryRaw<{ id: string }[]>`
      WITH eligible AS (
        SELECT id FROM "Client" WHERE id = ${clientId} AND unit = 'SBC' FOR UPDATE
      ),
      removed AS (
        DELETE FROM "SbcPatientIcmsProfile" AS profile USING eligible
        WHERE profile."clientId" = eligible.id
      )
      SELECT id FROM eligible
    `;
    return eligible.length === 1;
  }

  const saved = await db.$queryRaw<{ clientId: string }[]>`
    INSERT INTO "SbcPatientIcmsProfile" ("clientId", "taxpayerStatus")
    SELECT id, ${status} FROM "Client" WHERE id = ${clientId} AND unit = 'SBC' FOR UPDATE
    ON CONFLICT ("clientId") DO UPDATE SET "taxpayerStatus" = EXCLUDED."taxpayerStatus"
    RETURNING "clientId"
  `;
  return saved.length === 1;
}
