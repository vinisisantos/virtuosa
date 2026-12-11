import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { isSbcPatientIcmsStatus } from '#lib/sbc-patient-icms-status';
import { saveSbcPatientIcmsStatus } from '#lib/sbc-patient-icms-profile';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && context.parentURL && existsSync(new URL(`${specifier}.ts`, context.parentURL))) {
    return nextResolve(`${specifier}.ts`, context);
  }
  return nextResolve(specifier === 'next/server' ? 'next/server.js' : specifier, context);
} });
process.env.JWT_SECRET = 'synthetic-icms-patient-test';
const patient = unit => ({ id: unit, unit, name: 'Paciente de teste', phone: null, manualOnly: false });
const profileWrites = [];
const profileReads = [];
const creations = [];
const genericUpdates = [];
globalThis.prisma = {
  client: {
    findUnique: async ({ where }) => patient(where.id),
    create: async ({ data }) => {
      creations.push(data);
      const { sbcIcmsProfile, ...client } = data;
      return { id: 'new', ...client };
    },
    update: async ({ data }) => { genericUpdates.push(data); return patient('SBC'); },
  },
  sbcPatientIcmsProfile: {
    findFirst: async ({ where }) => { profileReads.push(where); return { taxpayerStatus: 'contribuinte' }; },
  },
  $queryRaw: async (sql, ...parameters) => { profileWrites.push(parameters); return [{ id: 'SBC' }]; },
  $transaction: async callback => callback(globalThis.prisma),
};
const { NextRequest } = await import('next/server.js');
const { signToken } = await import('../src/lib/auth.ts');
const { GET, POST, PUT } = await import('../src/app/api/clients/route.ts');
const migration = readFileSync(new URL('../prisma/migrations/20261211014500_sbc_patient_icms_profile/migration.sql', import.meta.url), 'utf8');

async function request(method, { body, query = '', unit = 'SBC', role = 'VENDEDOR', permissions = { dashboardVendas: true }, noToken = false } = {}) {
  const token = noToken ? '' : await signToken({ userId: 'test', name: 'Teste', email: 'teste@example.invalid', unit, role, permissions });
  return new NextRequest(`http://localhost/api/clients${query}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-user-id': 'test', 'x-user-unit': unit, 'x-user-role': role, 'x-user-permissions': JSON.stringify(permissions),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

test('aceita somente as três situações fiscais canônicas do cadastro', () => {
  for (const value of ['contribuinte', 'isento', 'nao_contribuinte']) assert.equal(isSbcPatientIcmsStatus(value), true);
  for (const value of [null, '', 'Não contribuinte', ['isento'], true]) assert.equal(isSbcPatientIcmsStatus(value), false);
});

test('consulta preserva resposta existente e lê o ICMS somente na ficha de SBC para Vendas', async () => {
  const explicit = '?id=SBC&includePatientIcms=1';
  for (const opts of [
    { query: '?id=SBC' },
    { query: explicit, permissions: {} },
    { query: explicit, noToken: true },
    { query: '?id=Osasco&includePatientIcms=1', role: 'ADMINISTRADOR' },
  ]) {
    const res = await GET(await request('GET', opts));
    assert.equal(res.status, 200);
    assert.equal('sbcIcmsStatus' in await res.json(), false);
  }
  assert.equal(profileReads.length, 0);
  const res = await GET(await request('GET', { query: explicit }));
  assert.equal((await res.json()).sbcIcmsStatus, 'contribuinte');
  assert.deepEqual(profileReads, [{ clientId: 'SBC', client: { unit: 'SBC' } }]);
});

test('cria a situação na mesma operação do paciente e não exige seu preenchimento', async () => {
  const body = { name: 'Cadastro de teste', unit: 'SBC', force: true };
  assert.equal((await POST(await request('POST', { body }))).status, 200);
  assert.equal(creations[0].sbcIcmsProfile, undefined);
  assert.equal((await POST(await request('POST', { body: { ...body, sbcIcmsStatus: 'isento' } }))).status, 200);
  assert.deepEqual(creations[1].sbcIcmsProfile, { create: { taxpayerStatus: 'isento' } });
  for (const { opts, status } of [
    { opts: { body: { ...body, sbcIcmsStatus: 'desconhecido' } }, status: 400 },
    { opts: { body: { ...body, sbcIcmsStatus: 'isento' }, permissions: {} }, status: 403 },
    { opts: { body: { ...body, unit: 'Osasco', sbcIcmsStatus: 'isento' }, role: 'ADMINISTRADOR' }, status: 403 },
  ]) assert.equal((await POST(await request('POST', opts))).status, status);
  assert.equal(creations.length, 2);
});

test('não modifica data comercial, unidade ou cadastro genérico ao editar ICMS', async () => {
  const body = { id: 'SBC', sbcIcmsStatus: 'nao_contribuinte' };
  assert.equal((await PUT(await request('PUT', { body: { ...body, name: 'Outra pessoa' } }))).status, 400);
  assert.equal((await PUT(await request('PUT', { body, permissions: {} }))).status, 403);
  assert.equal((await PUT(await request('PUT', { body, noToken: true }))).status, 403);
  assert.equal((await PUT(await request('PUT', { body: { ...body, id: 'Osasco' }, role: 'ADMINISTRADOR' }))).status, 403);
  assert.equal(profileWrites.length, 0);
  const res = await PUT(await request('PUT', { body }));
  assert.deepEqual(await res.json(), { success: true, sbcIcmsStatus: 'nao_contribuinte' });
  const cleared = await PUT(await request('PUT', { body: { ...body, sbcIcmsStatus: null } }));
  assert.deepEqual(await cleared.json(), { success: true, sbcIcmsStatus: null });
  assert.deepEqual(profileWrites, [['nao_contribuinte', 'SBC'], ['SBC']]);
  assert.equal(genericUpdates.length, 0);
  await PUT(await request('PUT', { body: { id: 'SBC', notes: 'Nota', sbcIcmsProfile: { create: { taxpayerStatus: 'isento' } } } }));
  assert.deepEqual(genericUpdates, [{ notes: 'Nota' }]);
});

test('migração idempotente, cadastro consistente e rechecagem da unidade ao gravar', async () => {
  const db = new PGlite();
  const writer = {
    $queryRaw: async (parts, ...params) => {
      const sql = parts.reduce((text, part, idx) => text + (idx ? `$${idx}` : '') + part, '');
      return (await db.query(sql, params)).rows;
    },
  };
  const read = async () => (await db.query('SELECT * FROM "SbcPatientIcmsProfile"')).rows;
  try {
    await db.exec(`CREATE TABLE "Client" (id text PRIMARY KEY, unit text);
      INSERT INTO "Client" VALUES ('paciente-1', 'SBC'), ('paciente-2', 'Osasco');`);
    await db.exec(migration);
    await db.exec(migration);
    assert.deepEqual(await read(), []);
    assert.equal(await saveSbcPatientIcmsStatus(writer, 'paciente-2', 'isento'), false);
    assert.equal(await saveSbcPatientIcmsStatus(writer, 'paciente-1', 'isento'), true);
    assert.equal(await saveSbcPatientIcmsStatus(writer, 'paciente-1', 'contribuinte'), true);
    assert.deepEqual(await read(), [{ clientId: 'paciente-1', taxpayerStatus: 'contribuinte' }]);
    await db.exec(`UPDATE "Client" SET unit = 'SCS' WHERE id = 'paciente-1'`);
    assert.equal(await saveSbcPatientIcmsStatus(writer, 'paciente-1', 'isento'), false);
    assert.equal(await saveSbcPatientIcmsStatus(writer, 'paciente-1', null), false);
    await db.exec(`UPDATE "Client" SET unit = 'SBC' WHERE id = 'paciente-1'`);
    assert.equal(await saveSbcPatientIcmsStatus(writer, 'paciente-1', null), true);
    assert.deepEqual(await read(), []);
    await assert.rejects(db.exec(`INSERT INTO "SbcPatientIcmsProfile" VALUES ('paciente-1', 'inválido')`), /check constraint/);
  } finally {
    await db.close();
  }
});
