import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { database, activateFixture, insertTurn } from './fixtures/alice-autonomy-database.mjs';
import { LEADS_OSASCO_INSTANCE_ID as osasco, OSASCO_WEEKEND_CONFIG_KEY as configKey } from '../src/lib/ai-assistant/autonomy/unit-window.ts';
import { enqueueAliceAutonomousTurn } from '../src/lib/ai-assistant/autonomy/queue.ts';

globalThis.prisma = {};
globalThis.fetch = async () => { throw new Error('Rede externa proibida'); };
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'server-only') return { url: 'data:text/javascript,export {};', shortCircuit: true };
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const source = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(source)) return next(source.href, context);
  }
  return next(['next/server', 'next/headers'].includes(specifier) ? `${specifier}.js` : specifier, context);
} });
const { activateAliceConversation } = await import('../src/lib/ai-assistant/autonomy/activate.ts');

// Sexta 19h21 em São Paulo; a equipe passou a conversa para a Alice no sábado às 10h31.
const friday = new Date('2026-12-18T22:21:48Z');
const saturday = new Date('2026-12-19T13:31:29Z');
const activatedAt = new Date('2026-12-05T19:11:32Z');

async function fixture({ timestamp = friday, fromMe = false } = {}) {
  const f = await database({ memory: true });
  await f.pg.exec(await readFile(new URL('../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql', import.meta.url), 'utf8'));
  await activateFixture(f.pg, osasco, saturday);
  await f.pg.query('UPDATE "WhatsAppInstance" SET unit=\'Osasco\' WHERE id=$1', [osasco]);
  await f.pg.query('INSERT INTO "AppSetting"(id,key,value) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
    ['osasco-setting', configKey, JSON.stringify({ enabled: true, instanceId: osasco, activatedAt: activatedAt.toISOString() })]);
  await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Sim',"fromMe"=$2,type='text',timestamp=$1,"createdAt"=$1 WHERE id='source-a'`,
    [timestamp, fromMe]);
  await f.pg.exec(`UPDATE "WhatsAppConversation" SET "aiMode"='manual',"aiModeUpdatedBy"=NULL,"aiModeUpdatedAt"=NULL WHERE id='conversation-a'`);
  // O adaptador de fila não implementa filtros de relações; só essa fronteira da ativação é adaptada.
  const wrap = adapter => ({ ...adapter, whatsAppConversation: { ...adapter.whatsAppConversation,
    updateMany: args => adapter.whatsAppConversation.updateMany({ ...args, where: { id: args.where.id, instanceId: args.where.instanceId,
      aiMode: args.where.aiMode, aiModeUpdatedBy: args.where.aiModeUpdatedBy, aiModeUpdatedAt: args.where.aiModeUpdatedAt } }) },
    $transaction: callback => adapter.$transaction(tx => callback(wrap(tx))) });
  f.activate = async (now = saturday) => activateAliceConversation('conversation-a',
    await f.adapter.whatsAppConversation.findFirst({ where: { id: 'conversation-a' } }), 'operadora', activatedAt, undefined, wrap(f.adapter), now);
  f.turns = async () => (await f.pg.query('SELECT status,origin,unit,"sourceMessageId","replyRecoveryAt" IS NOT NULL AS recovery FROM "AliceAutonomousTurn"')).rows;
  f.mode = async () => (await f.pg.query('SELECT "aiMode" FROM "WhatsAppConversation" WHERE id=\'conversation-a\'')).rows[0].aiMode;
  return f;
}
const queued = recovery => [{ status: 'queued', origin: 'inbound', unit: 'Osasco', sourceMessageId: 'source-a', recovery }];

test('passar para a Alice no sábado retoma a mensagem que chegou na sexta', async () => {
  const f = await fixture();
  try {
    await f.activate();
    assert.equal(await f.mode(), 'agent');
    assert.deepEqual(await f.turns(), queued(true));
  } finally { await f.pg.close(); }
});

test('mensagem do próprio sábado continua sendo retomada', async () => {
  const f = await fixture({ timestamp: new Date(+saturday - 60_000) });
  try {
    await f.activate();
    assert.deepEqual(await f.turns(), queued(false));
  } finally { await f.pg.close(); }
});

test('sem mensagem pendente da cliente, a ativação só aguarda a próxima entrada', async () => {
  const f = await fixture({ fromMe: true });
  try {
    await f.activate();
    assert.equal(await f.mode(), 'agent');
    assert.deepEqual(await f.turns(), []);
  } finally { await f.pg.close(); }
});

test('mensagem anterior à implantação não é retomada', async () => {
  const f = await fixture({ timestamp: new Date(+activatedAt - 60_000) });
  try {
    await f.activate();
    assert.deepEqual(await f.turns(), []);
  } finally { await f.pg.close(); }
});

test('a entrada automática e a segunda-feira seguem fora da janela', async () => {
  const f = await fixture();
  try {
    const input = { instanceId: osasco, conversationId: 'conversation-a', sourceMessageId: 'source-a', timestamp: friday, origin: 'inbound' };
    assert.equal((await enqueueAliceAutonomousTurn(input, f.adapter, saturday)).queued, false);
    await assert.rejects(async () => f.activate(new Date('2026-12-21T13:00:00Z')), /fora do escopo/u);
    assert.deepEqual(await f.turns(), []);
    assert.equal(await f.mode(), 'manual');
  } finally { await f.pg.close(); }
});

test('turno de um fim de semana anterior avisa a equipe em vez de ficar ativado sem resposta', async () => {
  const f = await fixture({ timestamp: new Date('2026-12-13T22:00:00Z') });
  try {
    await insertTurn(f.pg, { instanceId: osasco, unit: 'Osasco', status: 'skipped' });
    await f.pg.exec(`UPDATE "AliceAutonomousTurn" SET error='human_takeover',origin='inbound',attempts=0,"createdAt"='2026-12-13 22:00:05'`);
    await assert.rejects(f.activate(), /Confira a mensagem pendente/u);
    assert.equal(await f.mode(), 'manual');
    assert.equal((await f.turns())[0].status, 'skipped');
  } finally { await f.pg.close(); }
});
