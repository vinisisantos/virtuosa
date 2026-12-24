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
const defaultClock = new Date('2026-12-09T01:10:00Z');
const now = defaultClock;

/**
 * Conversa da Maiara: a Alice pausou por conta própria ("alice-handoff"), a
 * equipe respondeu à mão e a cliente escreveu "Precisamos reagendar". Essa
 * entrada vira uma linha `skipped` com erro `human_takeover` — o mesmo rótulo
 * do rastreio de mensagem sem resposta — e o clique da equipe não a retomava.
 */
async function fixture(pausedBy = 'alice-handoff', now = defaultClock) {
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

test('SBC permite o clique para retomar janeiro após pausa durante a geração, sem reaproveitar rascunho', async () => {
  const clock = new Date('2026-12-15T18:20:00Z');
  const f = await fixture('operator', clock);
  try {
    await f.pg.exec(`UPDATE "WhatsAppMessage" SET body='Na segunda semana de janeiro pois vou viajar' WHERE id='source-a';
      INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
      ('alice','conversation-a','alice',TRUE,'Tem algum dia em janeiro para sua avaliação?', 'read','2026-12-15 18:17:00','Alice'),
      ('ok','conversation-a','ok',FALSE,'Tá ótimo','read','2026-12-15 18:18:30',NULL);
      UPDATE "AliceAutonomousTurn" SET attempts=1, "generationStartedAt"='2026-12-15 18:19:02',
        "completedAt"='2026-12-15 18:19:12',"usageRecorded"=true,"messagesJson"='null' WHERE id='turn-a'`);
    for (const guard of ['"firstSentAt"=NOW()', '"providerMessageIds"=\'[1]\'', '"appointmentId"=\'booked\'',
      ]) {
      await f.pg.exec('UPDATE "AliceAutonomousTurn" SET ' + guard + " WHERE id='turn-a'");
      await assert.rejects(f.activate(), error => error.status === 409);
      await f.pg.exec(`UPDATE "AliceAutonomousTurn" SET "firstSentAt"=NULL, "providerMessageIds"='[]',
        "appointmentId"=NULL, "usageRecorded"=true, attempts=1, "messagesJson"='null' WHERE id='turn-a'`);
    }
    await f.pg.exec(`UPDATE "AliceAutonomousTurn" SET "messagesJson"='["rascunho"]' WHERE id='turn-a'`);
    await f.activate();
    const turn = await f.turn();
    assert.equal(turn.status,'queued');
    assert.equal(turn.attempts,1);
    assert.equal(turn.messagesJson,null);
    assert.equal(turn.replyDueAt,null);
  } finally { await f.pg.close(); }
});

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
    await assert.rejects(() => f.activate(), /assunto de saúde/);
    assert.equal((await f.turn()).status, 'skipped');
  } finally { await f.pg.close(); }
});

test('alerta antigo de saúde não impede o clique depois de a equipe responder; assunto de saúde pendente impede', async () => {
  for (const [body, answeredBy, error, reopens] of [
    ['Abdomen , braços', 'user-1', 'human_takeover', true],
    ['Abdomen , braços', 'user-1', 'clinical_safety', true],
    ['Abdomen , braços', null, 'human_takeover', false],
    ['Abdomen, mas estou amamentando', 'user-1', 'human_takeover', false],
    ['Abdomen, tive uma reação alérgica', 'user-1', 'human_takeover', false],
  ]) {
    const f = await fixture('human-takeover');
    try {
      await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,type,status,timestamp,"createdAt","respondedByName","respondedBy") VALUES
        ('saude','conversation-a','saude',FALSE,'Estou amamentando atualmente','text','read',$1,$1,NULL,NULL),
        ('equipe','conversation-a','equipe',TRUE,'Qual região mais te incomoda?','text','read',$2,$2,'Equipe',$3)`,
      [new Date(+now - 25 * 86_400_000), new Date(+now - 180_000), answeredBy]);
      await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`, [body]);
      await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error=$1 WHERE id='turn-a'`, [error]);
      await f.pg.query(`INSERT INTO "LeadMemory" (id,"conversationId",unidade,"escalarHumano","motivoEscalonamento","updatedAt")
        VALUES ('memory','conversation-a','SBC',TRUE,'clinical_safety',NOW())`);
      if (reopens) {
        await f.activate();
        assert.equal((await f.turn()).status, 'queued', body);
      } else await assert.rejects(() => f.activate(), /assunto de saúde/, body);
    } finally { await f.pg.close(); }
  }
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

const stopped = (f, change) => f.pg.exec(`UPDATE "AliceAutonomousTurn" SET status='needs_human',error='unproven_booking',attempts=2,
  "generationStartedAt"=NOW(),"replyRecoveryAt"='2026-12-08 20:00:00',"firstSentAt"=NULL,"providerMessageIds"='[]',"appointmentId"=NULL,
  "messagesJson"='null',"claimToken"=NULL WHERE id='turn-a'; ${change ? `UPDATE "AliceAutonomousTurn" SET ${change} WHERE id='turn-a';` : ''}`);
const mode = async f => (await f.pg.query(`SELECT "aiMode" FROM "WhatsAppConversation" WHERE id='conversation-a'`)).rows[0].aiMode;

/** A resposta foi barrada na hora e de novo na retomada por espera; o botão recusava a ativação inteira. */
test('o clique reabre qualquer parada sem envio, seja qual for o motivo ou o número de tentativas', async () => {
  const f = await fixture();
  try {
    for (const change of ['', 'attempts=5', `error='presentation_not_separable',attempts=3`, `error='sbc_unanswered_requires_team',attempts=3`,
      `error='sbc_unanswered_requires_team',"replyRecoveryAt"=NULL`, `error='repeated_choice_clarification'`, `error='model_requested'`,
      `error='audio_requires_review'`, `error='context_too_large'`, `error='booking_requires_review'`, `error='human_review_requested',attempts=4`,
      `status='failed',error='schedule_option_expired_or_invalid'`, `status='failed',error='worker_interrupted_no_retry'`,
      `status='skipped',error='human_takeover',attempts=1`, `status='skipped',error='conversation_changed'`, `error='codigo_futuro'`]) {
      await stopped(f, change);
      await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual' WHERE id='conversation-a'`);
      assert.equal(await f.activate(), 'turn-a', change);
      const turn = await f.turn();
      assert.deepEqual([turn.status, turn.error, turn.messagesJson, turn.completedAt, turn.replyDueAt], ['queued', null, null, null, null], change);
      assert.equal(await mode(f), 'agent', change);
    }
  } finally { await f.pg.close(); }
});

test('mensagem antiga, figurinha e áudio também são retomados e relidos pela data em que chegaram', async () => {
  for (const change of [`timestamp='2026-11-20 12:00:00',"createdAt"='2026-11-20 12:00:00'`, `type='sticker',body=''`, `type='audio',body=''`]) {
    const f = await fixture();
    try {
      await stopped(f);
      await f.pg.exec(`UPDATE "WhatsAppMessage" SET ${change} WHERE id='source-a'`);
      assert.equal(await f.activate(), 'turn-a', change);
      assert.equal(+(await f.turn()).replyRecoveryAt, +now, change);
    } finally { await f.pg.close(); }
  }
});

test('o que precisa da equipe continua em Manual e a mensagem diz o que fazer', async () => {
  const f = await fixture();
  try {
    for (const [change, text] of [[`"firstSentAt"=NOW()`, /pode ter chegado/], [`"providerMessageIds"='["enviada"]'`, /pode ter chegado/],
      [`status='uncertain',error='provider_send_uncertain_no_retry'`, /pode ter chegado/], [`"appointmentId"='reserva'`, /agendamento ligado/],
      [`error='clinical_safety'`, /assunto de saúde/], [`error='minor_requires_review'`, /assunto de saúde/],
      [`error='customer_requested_human'`, /pediu atendimento da equipe/], [`error='customer_contact_refused'`, /não receber mensagens/],
      [`error='unsupported_procedure'`, /não está na base/]]) {
      await stopped(f, change);
      const before = await f.turn();
      await assert.rejects(f.activate(), error => error.status === 409 && text.test(error.message), change);
      assert.equal(await mode(f), 'manual', change);
      assert.deepEqual(await f.turn(), before, change);
    }
    await stopped(f);
    await f.pg.exec(`INSERT INTO "AliceAutoSchedule" (id,"conversationId","replyMessageId",state) VALUES ('ledger','conversation-a','source-a','reserving')`);
    await assert.rejects(f.activate(), /agendamento ligado/);
  } finally { await f.pg.close(); }
});

test('depois da resposta da equipe a Alice é ativada, inclusive após assunto de saúde', async () => {
  const f = await fixture();
  try {
    await stopped(f, `error='clinical_safety'`);
    await f.pg.exec(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedBy") VALUES
      ('equipe','conversation-a','equipe',TRUE,'Conversei com a profissional.','read','2026-12-09 01:09:50','operator')`);
    assert.equal(await f.activate(), null);
    assert.equal(await mode(f), 'agent');
    assert.equal((await f.turn()).error, 'clinical_safety');
  } finally { await f.pg.close(); }
});

test('quem encerrou a conversa não recebe resposta, mas a Alice fica ativa para a próxima mensagem', async () => {
  const f = await fixture();
  try {
    await stopped(f, `status='skipped',error='customer_declined'`);
    assert.equal(await f.activate(), null);
    assert.equal(await mode(f), 'agent');
    assert.equal((await f.turn()).status, 'skipped');
  } finally { await f.pg.close(); }
});
