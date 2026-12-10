CREATE TABLE IF NOT EXISTS "CrmFinancialSale" (
  "pipelineDealId" TEXT PRIMARY KEY REFERENCES "SalesPipeline"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "clientId" TEXT NOT NULL REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "clientName" TEXT NOT NULL,
  "unit" TEXT NOT NULL CHECK ("unit" = 'SBC'),
  "soldAt" TIMESTAMP(3) NOT NULL,
  "totalCents" BIGINT NOT NULL CHECK ("totalCents" > 0),
  "items" JSONB NOT NULL CHECK (jsonb_typeof("items") = 'array'),
  "operationKey" TEXT UNIQUE,
  "externalReference" TEXT UNIQUE,
  "voidedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "CrmFinancialSale_unit_voidedAt_soldAt_idx"
  ON "CrmFinancialSale"("unit", "voidedAt", "soldAt");
CREATE INDEX IF NOT EXISTS "CrmFinancialSale_clientId_unit_soldAt_idx"
  ON "CrmFinancialSale"("clientId", "unit", "soldAt");

ALTER TABLE "CrmFinancialSale" ENABLE ROW LEVEL SECURITY;
