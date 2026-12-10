import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { applyOrderEdit, OrderEditConflict, prepareSbcOrderCostDates } from '../src/lib/sbc-order-costs.ts';

const december = new Date('2026-12-31T23:40:00-03:00');
const january = new Date('2027-01-01T09:00:00-03:00');
const lastDayOfDecember = new Date('2026-12-31');
const order = {
  id: 'order-1', unit: 'SBC', status: 'Aguardando', totalPrice: null,
  purchasedAt: null, costRecognizedAt: null, updatedAt: december,
};

test('a compra em SBC fixa a competência no primeiro status Pedido, mesmo sem preço', () => {
  const dates = prepareSbcOrderCostDates(order, { status: 'Pedido' }, december);
  assert.deepEqual(dates, { purchasedAt: lastDayOfDecember });
  const purchased = { ...order, ...dates, status: 'Pedido' };
  assert.deepEqual(prepareSbcOrderCostDates(purchased, { status: 'Entregue' }, january), {});
  assert.deepEqual(prepareSbcOrderCostDates(purchased, { totalPrice: 500, status: 'Entregue' }, january), {
    costRecognizedAt: lastDayOfDecember,
  });
  assert.deepEqual(prepareSbcOrderCostDates({ ...purchased, totalPrice: 500, costRecognizedAt: dates.purchasedAt }, { totalPrice: 600 }, january), {});
});

test('a compra feita em janeiro entra em janeiro e a regra só automatiza SBC a partir de dezembro', () => {
  const edit = { status: 'Pedido', totalPrice: 1000 };
  assert.deepEqual(prepareSbcOrderCostDates(order, edit, january), {
    purchasedAt: new Date('2027-01-01'), costRecognizedAt: new Date('2027-01-01'),
  });
  assert.deepEqual(prepareSbcOrderCostDates(order, edit, new Date('2026-12-01T02:59:59Z')), {});
  assert.deepEqual(prepareSbcOrderCostDates({ ...order, unit: 'Osasco' }, edit, december), {});
  assert.deepEqual(prepareSbcOrderCostDates(order, { ...edit, unit: 'Osasco' }, december), {});
  assert.deepEqual(prepareSbcOrderCostDates(order, { totalPrice: 1000 }, december), {});
  const manual = new Date('2026-12-02');
  assert.deepEqual(prepareSbcOrderCostDates({ ...order, costRecognizedAt: manual }, edit, december), {
    purchasedAt: lastDayOfDecember,
  });
});

test('uma remoção manual não é desfeita por uma mudança de preço e uma edição concorrente falha', async () => {
  const purchased = { ...order, status: 'Pedido', purchasedAt: lastDayOfDecember };
  let update;
  const tx = {
    orderAuditLog: { findFirst: async () => ({ id: 'manual-removal' }) },
    order: { updateMany: async request => (update = request, { count: 1 }) },
  };
  await applyOrderEdit(tx, purchased, { totalPrice: 500 });
  assert.deepEqual(update.data, { totalPrice: 500 });
  assert.equal(update.where.costRecognizedAt, null);
  assert.equal(update.where.updatedAt, purchased.updatedAt);
  tx.order.updateMany = async () => ({ count: 0 });
  await assert.rejects(applyOrderEdit(tx, purchased, { totalPrice: 500 }), OrderEditConflict);
});

test('o preenchimento de dezembro usa a auditoria primeiro, preserva lançamentos e é idempotente', async () => {
  const db = new PGlite();
  const migration = new URL('../prisma/migrations/20261210170000_sbc_order_purchase_costs/', import.meta.url);
  try {
    await db.exec(`
      CREATE TABLE "Order" (
        id text PRIMARY KEY, unit text, status text, "productName" text, "batchNumber" int,
        "totalPrice" float8, "costRecognizedAt" date, "createdAt" timestamp, "updatedAt" timestamp DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE "OrderAuditLog" (
        id text PRIMARY KEY, "orderId" text, field text, "oldValue" text, "newValue" text, action text,
        reason text, "actorName" text, "productName" text, "batchNumber" int, unit text, "createdAt" timestamp DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO "Order" (id, unit, status, "totalPrice", "createdAt", "costRecognizedAt") VALUES
        ('confirmed', 'SBC', 'Entregue', 1000, '2026-11-29 19:00', null),
        ('fallback', 'SBC', 'Pedido', 500, '2026-12-15 15:00', null),
        ('pending-price', 'SBC', 'Pedido', null, '2026-12-16 15:00', null),
        ('manually-removed', 'SBC', 'Pedido', 700, '2026-12-15 15:00', null),
        ('manual-date', 'SBC', 'Entregue', 300, '2026-12-15 15:00', '2027-01-04'),
        ('older', 'SBC', 'Entregue', 900, '2026-11-05 12:00', null),
        ('waiting', 'SBC', 'Aguardando', 50, '2026-12-05 12:00', null),
        ('cancelled', 'SBC', 'Cancelado', 60, '2026-12-05 12:00', null),
        ('other-unit', 'Osasco', 'Pedido', 999, '2026-12-16 15:00', null);
      INSERT INTO "OrderAuditLog" (id, "orderId", field, "oldValue", "newValue", action, "createdAt") VALUES
        ('a1', 'confirmed', 'status', 'Aguardando', 'Pedido', 'alteracao_aprovada', '2026-12-02 02:30'),
        ('a2', 'confirmed', 'status', 'Pedido', 'Entregue', 'alteracao_direta', '2026-12-04 12:00'),
        ('a3', 'older', 'status', 'Aguardando', 'Pedido', 'alteracao_direta', '2026-12-01 02:55'),
        ('a4', 'older', 'status', 'Pedido', 'Entregue', 'alteracao_direta', '2026-12-04 12:00'),
        ('a5', 'manually-removed', 'costRecognizedAt', '2026-12-16', null, 'reconhecimento_custo_removido', '2026-12-18 12:00');
    `);
    const schema = await readFile(new URL('migration.sql', migration), 'utf8');
    const backfill = await readFile(new URL('backfill.sql', migration), 'utf8');
    await db.exec(schema);
    await db.exec(backfill);
    await db.exec(schema);
    await db.exec(backfill);
    const { rows } = await db.query(`
      SELECT id, "purchasedAt"::text AS purchased, "costRecognizedAt"::text AS recognized FROM "Order" ORDER BY id
    `);
    assert.deepEqual(rows, [
      { id: 'cancelled', purchased: null, recognized: null },
      { id: 'confirmed', purchased: '2026-12-01', recognized: '2026-12-01' },
      { id: 'fallback', purchased: '2026-12-15', recognized: '2026-12-15' },
      { id: 'manual-date', purchased: '2026-12-15', recognized: '2027-01-04' },
      { id: 'manually-removed', purchased: '2026-12-15', recognized: null },
      { id: 'older', purchased: null, recognized: null },
      { id: 'other-unit', purchased: null, recognized: null },
      { id: 'pending-price', purchased: '2026-12-16', recognized: null },
      { id: 'waiting', purchased: null, recognized: null },
    ]);
    const updated = await db.query(`SELECT count(*)::int AS count FROM "OrderAuditLog" WHERE action = 'custo_reconhecido'`);
    assert.equal(updated.rows[0].count, 2);
  } finally {
    await db.close();
  }
});
