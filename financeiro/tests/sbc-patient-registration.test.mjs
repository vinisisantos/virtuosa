import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && context.parentURL && existsSync(new URL(`${specifier}.ts`, context.parentURL))) {
    return nextResolve(`${specifier}.ts`, context);
  }
  return nextResolve(specifier === 'next/server' ? 'next/server.js' : specifier, context);
} });

process.env.JWT_SECRET = 'synthetic-sbc-registration-test';
const creations = [];
let currentDatabase;
globalThis.prisma = {
  $queryRaw: (...args) => currentDatabase.$queryRaw(...args),
  client: { create: async ({ data }) => {
    creations.push(data);
    return { id: 'test-id', ...data };
  } },
};
const { NextRequest } = await import('next/server.js');
const { signToken } = await import('#lib/auth');
const { GET, POST } = await import('../src/app/api/pacientes/sbc/route.ts');
const { POST: createClient } = await import('../src/app/api/clients/route.ts');
const migration = readFileSync(new URL('../prisma/migrations/20261211032000_sbc_patient_registration/migration.sql', import.meta.url), 'utf8');

async function request(method, { body, path = '/api/pacientes/sbc', unit = 'SBC', permissions = { dashboardVendas: true }, signed = true } = {}) {
  const token = signed ? await signToken({
    userId: 'test', name: 'Teste', email: 'test@example.invalid', unit, role: 'VENDEDOR', permissions,
  }) : '';
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-user-id': 'test', 'x-user-unit': unit, 'x-user-role': 'VENDEDOR', 'x-user-permissions': JSON.stringify(permissions),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

test('lista somente pacientes ativos de SBC com cadastro ou venda comprovada', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "Client" (
        id text PRIMARY KEY, unit text NOT NULL DEFAULT 'SBC', "isActive" boolean DEFAULT true,
        name text DEFAULT 'Mesmo nome', phone text, email text, cpf text, gender text,
        birthdate text, stage text DEFAULT 'entrada', "quoteValue" float, "createdAt" timestamp DEFAULT now()
      );
      CREATE TABLE "SbcPatientIcmsProfile" ("clientId" text PRIMARY KEY REFERENCES "Client" (id));
      CREATE TABLE "CrmFinancialSale" ("pipelineDealId" text PRIMARY KEY, "clientId" text, unit text, "voidedAt" timestamp);
      CREATE TABLE "Package" (id text PRIMARY KEY, "clientId" text, unit text, status text);
      CREATE TABLE "SalesPipeline" (id text PRIMARY KEY, "clientId" text, unit text, stage text, value float, "closedAt" timestamp);
      CREATE TABLE "PipelineSaleItem" ("pipelineDealId" text);
      INSERT INTO "Client" (id) VALUES
        ('lead'), ('manual'), ('fiscal'), ('financial'), ('legacy'), ('package'), ('voided'),
        ('empty-deal'), ('zero-value-legacy'), ('wrong-unit-package'), ('unlinked'), ('canceled');
      INSERT INTO "Client" (id, unit, "isActive") VALUES ('other-unit', 'Osasco', true), ('inactive', 'SBC', false);
      INSERT INTO "SbcPatientIcmsProfile" VALUES ('fiscal'), ('financial');
      INSERT INTO "CrmFinancialSale" VALUES ('d1', 'financial', 'SBC', NULL), ('d2', 'voided', 'SBC', NOW()), ('d3', 'other-unit', 'SBC', NULL);
      INSERT INTO "SalesPipeline" VALUES
        ('d2', 'voided', 'SBC', 'fechado', 10, NOW()), ('d4', 'legacy', 'SBC', 'fechado', 1, NOW()),
        ('d5', 'empty-deal', 'SBC', 'fechado', 10, NOW()), ('d6', 'lead', 'SBC', 'agendado', 10, NULL),
        ('d7', 'zero-value-legacy', 'SBC', 'fechado', 0, NOW());
      INSERT INTO "PipelineSaleItem" VALUES ('d2'), ('d4'), ('d7');
      INSERT INTO "Package" VALUES
        ('p1', 'package', 'SBC', 'concluido'), ('p2', 'inactive', 'SBC', 'ativo'),
        ('p3', 'wrong-unit-package', 'Osasco', 'ativo'), ('p4', NULL, 'SBC', 'ativo'),
        ('p5', 'canceled', 'SBC', 'cancelado');
    `);
    await db.exec(migration);
    await db.exec(migration);
    const clientSnapshot = (await db.query('SELECT * FROM "Client" ORDER BY id')).rows;
    let readsAndWrites = 0;
    currentDatabase = {
      $queryRaw: async (parts, ...params) => {
        readsAndWrites++;
        const sql = parts.reduce((text, part, idx) => text + (idx ? `$${idx}` : '') + part, '');
        return (await db.query(sql, params)).rows;
      },
    };

    for (const opts of [{ unit: 'Osasco' }, { permissions: {} }, { signed: false }]) {
      assert.equal((await GET(await request('GET', opts))).status, 403);
      assert.equal((await POST(await request('POST', { ...opts, body: { clientId: 'lead' } }))).status, 403);
    }
    assert.equal(readsAndWrites, 0);
    assert.equal((await POST(await request('POST', { body: { clientId: 123 } }))).status, 400);
    const visible = async () => (await (await GET(await request('GET'))).json()).clients.map(c => c.id).sort();
    assert.deepEqual(await visible(), ['financial', 'fiscal', 'legacy', 'package']);
    for (const clientId of ['other-unit', 'inactive', 'unknown']) {
      assert.equal((await POST(await request('POST', { body: { clientId } }))).status, 404);
    }
    for (let i = 0; i < 2; i++) {
      assert.equal((await POST(await request('POST', { body: { clientId: 'manual' } }))).status, 200);
    }
    assert.deepEqual(await visible(), ['financial', 'fiscal', 'legacy', 'manual', 'package']);
    assert.deepEqual((await db.query('SELECT "clientId" FROM "SbcPatientRegistration"')).rows, [{ clientId: 'manual' }]);
    assert.deepEqual((await db.query('SELECT * FROM "Client" ORDER BY id')).rows, clientSnapshot);
  } finally {
    await db.close();
  }
});

test('cadastro novo exige marca explícita e acesso à unidade e a Vendas', async () => {
  const body = { name: 'Paciente de teste', unit: 'SBC', force: true };
  const send = ({ options = {}, fields = {} } = {}) => request('POST', { path: '/api/clients', ...options, body: { ...body, ...fields } }).then(createClient);
  assert.equal((await send()).status, 200);
  assert.equal(creations[0].sbcPatientRegistration, undefined);
  for (const options of [{ unit: 'Osasco' }, { permissions: {} }, { signed: false }]) {
    assert.equal((await send({ options, fields: { registerSbcPatient: true } })).status, 403);
  }
  assert.equal(creations.length, 1);
  assert.equal((await send({ fields: { registerSbcPatient: true } })).status, 200);
  assert.deepEqual(creations[1].sbcPatientRegistration, { create: {} });
  assert.equal(creations[1].unit, 'SBC');
});
