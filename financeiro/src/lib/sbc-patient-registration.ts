import type { PrismaClient } from '@prisma/client';
import type { NextRequest } from 'next/server';
import { getAuthFromRequest, hasPermission } from '@/lib/auth';

type PatientDatabase = Pick<PrismaClient, '$queryRaw'>;

export async function canAccessSbcPatients(req: NextRequest, unit: string | undefined) {
  if (unit !== 'SBC') return false;
  const user = await getAuthFromRequest(req);
  return !!user && (hasPermission(user, 'dashboardVendas') || hasPermission(user, 'admin'));
}

export interface SbcOperationalPatient {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  cpf: string | null;
  gender: string | null;
  birthdate: string | null;
  stage: string;
  quoteValue: number | null;
  createdAt: Date;
  unit: string;
  isActive: boolean;
}

export async function listSbcOperationalPatients(db: PatientDatabase) {
  // Vínculos por ID preservam homônimos e a desativação de fichas antigas.
  return db.$queryRaw<SbcOperationalPatient[]>`
    WITH eligible AS (
      SELECT "clientId" FROM "SbcPatientRegistration"
      UNION
      SELECT "clientId" FROM "SbcPatientIcmsProfile"
      UNION
      SELECT "clientId" FROM "CrmFinancialSale"
        WHERE unit = 'SBC' AND "voidedAt" IS NULL
      UNION
      SELECT "clientId" FROM "Package"
        WHERE unit = 'SBC' AND status IN ('ativo', 'concluido') AND "clientId" IS NOT NULL
      UNION
      SELECT p."clientId" FROM "SalesPipeline" p
        WHERE p.unit = 'SBC' AND p.stage = 'fechado' AND p.value > 0 AND p."closedAt" IS NOT NULL
          AND EXISTS (SELECT 1 FROM "PipelineSaleItem" i WHERE i."pipelineDealId" = p.id)
          AND NOT EXISTS (SELECT 1 FROM "CrmFinancialSale" s WHERE s."pipelineDealId" = p.id AND s."voidedAt" IS NOT NULL)
    )
    SELECT c.id, c.name, c.phone, c.email, c.cpf, c.gender, c.birthdate, c.stage, c."quoteValue", c."createdAt", c.unit, c."isActive"
    FROM eligible e JOIN "Client" c ON c.id = e."clientId"
    WHERE c.unit = 'SBC' AND c."isActive"
    ORDER BY c.name, c.id
  `;
}

export async function registerExistingSbcPatient(db: PatientDatabase, clientId: string) {
  // Bloqueia a ficha durante a verificação para respeitar transferências e inativações simultâneas.
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH eligible AS (
      SELECT id FROM "Client" WHERE id = ${clientId} AND unit = 'SBC' AND "isActive" FOR UPDATE
    ), registered AS (
      INSERT INTO "SbcPatientRegistration" ("clientId")
      SELECT id FROM eligible ON CONFLICT ("clientId") DO NOTHING
    )
    SELECT id FROM eligible
  `;
  return rows.length === 1;
}
