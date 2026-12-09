import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { database, activateFixture, insertTurn } from './fixtures/alice-autonomy-database.mjs';
import { ALICE_AUTONOMY_INSTANCE_ID } from '../src/lib/ai-assistant/autonomy/policy.ts';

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
const now = new Date('2026-12-09T01:10:00Z');

/**
 * Conversa da Maiara: a Alice pausou por conta própria ("alice-handoff"), a
 * equipe respondeu à mão e a cliente escreveu "Precisamos reagendar". Essa
 * entrada vira uma linha `skipped` com erro `human_takeover` — o mesmo rótulo
 * do rastreio de mensagem sem resposta — e o clique da equipe não a retomava.
 */
async function fixture(pausedBy = 'alice-handoff') {
  const f = await database({ memory: true });
  await activateFixture(f.pg, ALICE_AUTONOMY_INSTANCE_ID, now);
  await insertTurn(f.pg, { instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: 'skipped' });
  await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error='human_takeover',origin='inbound',attempts=0,
    "completedAt"=$1,"replyDueAt"=$2 WHERE id='turn-a'`, [new Date(+now - 60_000), new Date(+now + 3 * 3_600_000)]);
  await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Precisamos reagendar',"fromMe"=FALSE,type='text',
    timestamp=$1,"createdAt"=$1 WHERE id='source-a'`, [new Date(+now - 60_000)]);
  await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual',"aiModeUpdatedBy"=$1,
    "aiModeUpdatedAt"=$2 WHERE id='conversation-a'`, [pausedBy, new Date(+now - 86_400_000)]);
  const wrap = adapter => ({ ...adapter, whatsAppConversation: { ...adapter.whatsAppConversation,
    updateMany: args => adapter.whatsAppConversation.updateMany({ ...args, where: { id: args.where.id, instanceId: args.where.instanceId,
      aiMode: args.where.aiMode, aiModeUpdatedBy: args.where.aiModeUpdatedBy, aiModeUpdatedAt: args.where.aiModeUpdatedAt } }) },
    $transaction: callback => adapter.$transaction(tx => callback(wrap(tx))) });
  f.db = wrap(f.adapter);
  f.activate = async () => {
    const prior = await f.adapter.whatsAppConversation.findFirst({ where: { id: 'conversation-a' } });
    return activateAliceConversation('conversation-a', prior, 'operator', new Date(+now - 300_000), undefined, f.db, now);
  };
  f.turn = async () => (await f.pg.query(`SELECT * FROM "AliceAutonomousTurn" WHERE id='turn-a'`)).rows[0];
  return f;
}

test('a equipe retoma a mensagem pendente depois de a própria Alice ter pausado', async () => {
  const f = await fixture();
  try {
    await f.activate();
    const turn = await f.turn();
    assert.equal(turn.status, 'queued');
    assert.equal(turn.error, null);
    assert.equal(turn.completedAt, null);
    // O prazo de mensagem sem resposta sai junto: a Alice assumiu a conversa.
    assert.equal(turn.replyDueAt, null);
    assert.ok(turn.availableAt <= now);
  } finally { await f.pg.close(); }
});

test('a retomada vale para as outras pausas manuais e segue barrando caso clínico', async () => {
  for (const pausedBy of ['human-takeover', 'alice-global-pause', 'alice-handoff']) {
    const f = await fixture(pausedBy);
    try {
      await f.activate();
      assert.equal((await f.turn()).status, 'queued', pausedBy);
    } finally { await f.pg.close(); }
  }
  const f = await fixture();
  try {
    await f.pg.query(`INSERT INTO "LeadMemory" (id,"conversationId",unidade,"escalarHumano","updatedAt")
      VALUES ('memory','conversation-a','SBC',TRUE,NOW())`);
    await assert.rejects(() => f.activate(), /não retomou a mensagem pendente/);
    assert.equal((await f.turn()).status, 'skipped');
  } finally { await f.pg.close(); }
});

/**
 * Caso da Jaqueline: a resposta operacional esbarrou na trava de agendamento
 * não comprovado e o turno foi rejeitado antes de qualquer geração. A retomada
 * exigia geração iniciada, então o clique da equipe não reabria nada.
 */
test('a equipe retoma um turno rejeitado antes de gerar resposta', async () => {
  const f = await database({ memory: true });
  try {
    await activateFixture(f.pg, ALICE_AUTONOMY_INSTANCE_ID, now);
    await insertTurn(f.pg, { instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: 'needs_human' });
    await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error='unproven_booking',origin='inbound',attempts=1,
      "completedAt"=$1,"messagesJson"='["Anotei o horário que você escolheu."]' WHERE id='turn-a'`, [new Date(+now - 60_000)]);
    await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Qual endereço ?',"fromMe"=FALSE,type='text',
      timestamp=$1,"createdAt"=$1 WHERE id='source-a'`, [new Date(+now - 60_000)]);
    await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual',"aiModeUpdatedBy"='alice-handoff',
      "aiModeUpdatedAt"=$1 WHERE id='conversation-a'`, [new Date(+now - 120_000)]);
    const wrap = adapter => ({ ...adapter, whatsAppConversation: { ...adapter.whatsAppConversation,
      updateMany: args => adapter.whatsAppConversation.updateMany({ ...args, where: { id: args.where.id, instanceId: args.where.instanceId,
        aiMode: args.where.aiMode, aiModeUpdatedBy: args.where.aiModeUpdatedBy, aiModeUpdatedAt: args.where.aiModeUpdatedAt } }) },
      $transaction: callback => adapter.$transaction(tx => callback(wrap(tx))) });
    const prior = await f.adapter.whatsAppConversation.findFirst({ where: { id: 'conversation-a' } });
    await activateAliceConversation('conversation-a', prior, 'operator', new Date(+now - 300_000), undefined, wrap(f.adapter), now);
    const turn = (await f.pg.query(`SELECT * FROM "AliceAutonomousTurn" WHERE id='turn-a'`)).rows[0];
    assert.equal(turn.status, 'queued');
    assert.equal(turn.error, null);
    // A resposta barrada não é reaproveitada: o turno recomeça do zero.
    assert.equal(turn.messagesJson, null);
  } finally { await f.pg.close(); }
});
