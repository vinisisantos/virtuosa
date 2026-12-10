BEGIN;

CREATE TEMP TABLE sbc_reconciled_sales ON COMMIT DROP AS
SELECT *
FROM (VALUES
  ('046e81c2-3b53-408a-993b-b59dd5903c6b', '12935', '2026-12-02',  39900, 2),
  ('11ffac68-6a67-4bbf-8430-45b597b8b29b', '12940', '2026-12-02', 160000, 3),
  ('65a2bd51-97c1-4dc2-828c-2a354666103f', '12945', '2026-12-03', 100000, 1),
  ('8c5202f6-1d5e-452b-8221-97fd4d0b7b53', '12946', '2026-12-03',  50000, 2),
  ('b39104c6-c619-4eb0-aa05-f722ae6d36a9', '12947', '2026-12-03',  39900, 2),
  ('640d67b6-ba1d-4151-8dba-5c54162d5f53', '12948', '2026-12-03', 170000, 1),
  ('6a608a1c-af91-4ddf-99b4-996f6fbdd2bb', '12950', '2026-12-03',  39900, 2),
  ('c2f1ea07-a45c-4e27-b7e1-4e810e7b13d0', '12951', '2026-12-03',  39900, 1),
  ('f8a1c8f6-fdce-4171-9434-31f1bc17e242', '12953', '2026-12-04',  39900, 2),
  ('dec8bc56-72a0-4b90-bcf3-d57fcd4e6407', '12962', '2026-12-08', 700000, 2),
  ('99ba7a51-ceb3-4eaf-aed6-f97995167cbd', '12963', '2026-12-08',  40000, 2)
) AS reconciled("dealId", "budget", "soldDate", "totalCents", "itemCount");

-- Serialize with edits from both commercial entry points before reading amounts and items.
SELECT d.id
FROM "SalesPipeline" d JOIN sbc_reconciled_sales r ON r."dealId" = d.id
WHERE d.unit = 'SBC'
ORDER BY d.id
FOR UPDATE OF d;

CREATE TEMP TABLE sbc_verified_sales ON COMMIT DROP AS
SELECT
  d.id AS "pipelineDealId", d."clientId", d."clientName", d.unit,
  (r."soldDate"::date::timestamp + interval '3 hours') AS "soldAt",
  r."totalCents"::bigint AS "totalCents",
  'clinica-agil:sbc:' || r.budget AS "externalReference",
  jsonb_agg(jsonb_build_object(
    'procedureName', i."procedureName",
    'sessions', i.sessions,
    'amountCents', round(i."paidAmount"::numeric * 100)::bigint,
    'discountCents', round(i."discountAmount"::numeric * 100)::bigint,
    'courtesy', (i."itemType" = 'courtesy')
  ) ORDER BY i."procedureName", i.id) AS items
FROM sbc_reconciled_sales r
JOIN "SalesPipeline" d ON d.id = r."dealId"
JOIN "Client" c ON c.id = d."clientId"
JOIN "PipelineSaleItem" i ON i."pipelineDealId" = d.id
WHERE d.unit = 'SBC' AND c.unit = 'SBC' AND c."isActive" AND d.stage = 'fechado'
  AND round(d.value::numeric * 100)::bigint = r."totalCents"
  AND NOT EXISTS (
    SELECT 1 FROM "Package" p WHERE p.unit = 'SBC'
    AND (p."clientId" = d."clientId" OR lower(trim(p."clientName")) = lower(trim(d."clientName")))
    AND round(p."totalValue"::numeric * 100)::bigint = r."totalCents"
  )
GROUP BY d.id, r."soldDate", r.budget, r."totalCents", r."itemCount"
HAVING count(*) = r."itemCount"
   AND sum(round(i."paidAmount"::numeric * 100)::bigint) = r."totalCents";

DO $$
BEGIN
  IF (SELECT count(*) FROM sbc_verified_sales) <> 11 THEN
    RAISE EXCEPTION 'A conciliação de SBC mudou. Confira as 11 vendas antes de aplicar.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "CrmFinancialSale" s JOIN sbc_verified_sales r ON r."pipelineDealId" = s."pipelineDealId"
    WHERE s."externalReference" IS DISTINCT FROM r."externalReference"
  ) THEN
    RAISE EXCEPTION 'Há uma venda vinculada com origem diferente. Revise antes de aplicar.';
  END IF;
END
$$;

WITH imported AS (
  INSERT INTO "CrmFinancialSale" ("pipelineDealId", "clientId", "clientName", unit, "soldAt", "totalCents", "externalReference", items)
  SELECT "pipelineDealId", "clientId", "clientName", unit, "soldAt", "totalCents", "externalReference", items
  FROM sbc_verified_sales
  ON CONFLICT ("pipelineDealId") DO NOTHING
  RETURNING "pipelineDealId", "totalCents", "externalReference"
)
INSERT INTO "AuditLog" (id, "userName", action, entity, "entityId", unit, details)
SELECT gen_random_uuid()::text, 'Conciliação Clínica Ágil', 'create', 'crm_financial_sale', "pipelineDealId", 'SBC',
  jsonb_build_object('event', 'sale_reconciled', 'totalCents', "totalCents", 'externalReference', "externalReference")::text
FROM imported;

COMMIT;
