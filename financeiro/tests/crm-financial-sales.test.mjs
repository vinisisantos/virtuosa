import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { crmFinancialSalesEnabled, financialSaleSnapshot, saveCrmFinancialSale } from "#lib/crm-financial-sale";

const readSql = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("espelha fechamentos de R$ 1, R$ 2 mil e R$ 10 mil em centavos", () => {
  for (const value of [1, 2000, 10000]) {
    const sale = financialSaleSnapshot(value, [], ["Procedimento"]);
    assert.equal(sale.totalCents, value * 100);
    assert.equal(sale.items[0].amountCents, value * 100);
  }
});

test("mantém valores por procedimento, descontos e cortesias e rejeita divergências", () => {
  const items = [
    { procedureName: "Aplicação", sessions: 2, paidAmount: 1399.99, discountAmount: 10.01, itemType: "paid" },
    { procedureName: "Retorno", sessions: 1, paidAmount: 0, discountAmount: 0, itemType: "courtesy" },
  ];
  const { totalCents, items: snapshot } = financialSaleSnapshot(1399.99, items, []);
  assert.equal(totalCents, 139999);
  assert.equal(snapshot[0].discountCents, 1001);
  assert.equal(snapshot[1].courtesy, true);
  assert.equal(snapshot[1].amountCents, 0);
  assert.throws(() => financialSaleSnapshot(1400, items, []), /soma dos itens/);
  assert.throws(() => financialSaleSnapshot(0, [], ["Aplicação"]), /maior que zero/);
});

test("limita o espelho a SBC e mantém fechamentos antigos fora da importação automática", async () => {
  const oldFlag = process.env.CRM_FINANCIAL_SALES_SBC_ENABLED;
  try {
    delete process.env.CRM_FINANCIAL_SALES_SBC_ENABLED;
    assert.equal(crmFinancialSalesEnabled("SBC"), false);
    process.env.CRM_FINANCIAL_SALES_SBC_ENABLED = "true";
    assert.equal(crmFinancialSalesEnabled("SBC"), true);
    const deal = { id: "d1", clientId: "c1", clientName: "Cliente de teste", value: 1 };
    for (const unit of ["Osasco", "SCS", "Todas"]) {
      await saveCrmFinancialSale({}, { ...deal, unit }, { procedures: [], actor: "Teste" });
    }
    const db = { crmFinancialSale: { findUnique: async () => null } };
    await saveCrmFinancialSale(db, { ...deal, unit: "SBC" }, { procedures: [], actor: "Teste", alreadyClosed: true });
  } finally {
    if (oldFlag === undefined) delete process.env.CRM_FINANCIAL_SALES_SBC_ENABLED;
    else process.env.CRM_FINANCIAL_SALES_SBC_ENABLED = oldFlag;
  }
});

test("migração e conciliação histórica podem ser repetidas sem duplicar vendas", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "Client" (id text PRIMARY KEY, unit text, "isActive" boolean);
      CREATE TABLE "SalesPipeline" (id text PRIMARY KEY, "clientId" text, "clientName" text, unit text, stage text, value numeric);
      CREATE TABLE "PipelineSaleItem" (id text PRIMARY KEY, "pipelineDealId" text, "procedureName" text, sessions int,
        "paidAmount" decimal, "discountAmount" decimal, "itemType" text);
      CREATE TABLE "Package" (unit text, "clientId" text, "clientName" text, "totalValue" decimal);
      CREATE TABLE "AuditLog" (id text PRIMARY KEY, "userName" text, action text, entity text, "entityId" text, unit text, details text);
    `);
    const migration = readSql("../prisma/migrations/20261210153000_sbc_crm_financial_sales/migration.sql");
    const backfill = readSql("../scripts/reconcile-sbc-crm-financial-sales-20261210.sql");
    await db.exec(migration);
    await db.exec(migration);

    const records = [...backfill.matchAll(/\('([^']+)', '(\d+)', '(2026-12-\d+)',\s*(\d+), (\d+)\)/g)];
    for (const [, id, budget, , cents, itemCount] of records) {
      assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      await db.query('INSERT INTO "Client" VALUES ($1, \'SBC\', true)', [budget]);
      await db.query('INSERT INTO "SalesPipeline" VALUES ($1, $2, \'Cliente de teste\', \'SBC\', \'fechado\', $3)', [id, budget, Number(cents) / 100]);
      for (let n = 1; n <= Number(itemCount); n++) {
        await db.query('INSERT INTO "PipelineSaleItem" VALUES ($1, $2, $3, 1, $4, 0, $5)', [
          `${id}-${n}`, id, `Procedimento ${n}`, n === 1 ? Number(cents) / 100 : 0, n === 1 ? "paid" : "courtesy",
        ]);
      }
    }

    const [first] = records;
    await db.query('UPDATE "SalesPipeline" SET unit = \'Osasco\' WHERE id = $1', [first[1]]);
    await assert.rejects(db.exec(backfill), /conciliação de SBC mudou/);
    await db.exec("ROLLBACK");
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "CrmFinancialSale"')).rows[0].count, 0);
    await db.query('UPDATE "SalesPipeline" SET unit = \'SBC\' WHERE id = $1', [first[1]]);

    await db.exec(backfill);
    await db.exec(backfill);
    const { rows: [totals] } = await db.query(`
      SELECT count(*)::int AS sales, sum("totalCents")::int AS cents, sum(jsonb_array_length(items))::int AS items,
        (SELECT count(*)::int FROM "AuditLog") AS audits
      FROM "CrmFinancialSale"
    `);
    assert.deepEqual(totals, { sales: 11, cents: 1419500, items: 20, audits: 11 });
    await assert.rejects(db.query('UPDATE "CrmFinancialSale" SET unit = \'Osasco\''), /check constraint/);
    await assert.rejects(db.query('DELETE FROM "SalesPipeline" WHERE id = $1', [first[1]]), /foreign key constraint/);
  } finally {
    await db.close();
  }
});
