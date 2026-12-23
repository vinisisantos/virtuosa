import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { structuredOutput } from './fixtures/alice-structured-output.mjs';
import { runnerFixture } from './fixtures/alice-autonomy-runner.mjs';

globalThis.prisma = {};
globalThis.fetch = async () => { throw new Error('Rede externa proibida'); };
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'server-only') return { url: 'data:text/javascript,export {};', shortCircuit: true };
  if (specifier === '@/generated/alice-knowledge') return { url: new URL('./fixtures/alice-test-knowledge.mjs', import.meta.url).href, shortCircuit: true };
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const source = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(source)) return next(source.href, context);
  }
  return next(['next/server', 'next/headers'].includes(specifier) ? `${specifier}.js` : specifier, context);
} });
const { claimAliceAutonomousTurn } = await import('../src/lib/ai-assistant/autonomy/queue.ts');
const { ALICE_AUTONOMY_INSTANCE_ID } = await import('../src/lib/ai-assistant/autonomy/policy.ts');
const { loadAliceAutonomousContext } = await import('../src/lib/ai-assistant/autonomy/context.ts');
const { processAliceAutonomousTurn } = await import('../src/lib/ai-assistant/autonomy/runner.ts');
const { buildAliceStructuredRequest } = await import('../src/lib/alice/structured-request.ts');

const claimed = ['Seu botox está agendado para hoje. Te esperamos!'];
const answer = ['Desculpe a demora. Estamos na Avenida Nações Unidas, 30. Por aqui não consigo ver esse horário. Você conseguiu comparecer?'];
/** Pessoa com horário combinado direto com a equipe, sem registro na agenda, que pede o endereço. */
async function fixture(replies, options) {
  const f = await runnerFixture(claimAliceAutonomousTurn, options);
  const load = f.deps.loadContext, generate = f.deps.generate;
  f.deps.loadContext = async (...args) => {
    const context = await load(...args);
    const source = { ...context.source, type: 'text', fromMe: false, body: 'Bom dia, tenho um botox agendado aí hoje às 19 horas, ok? Podem me mandar a localização?' };
    return { ...context, source, messages: [source], prompt: { UNIDADE: 'SBC', HORARIOS_SBC: [] } };
  };
  f.calls = [];
  f.deps.generate = async (context, ...rest) => {
    f.calls.push(context.bookingClaimRetry === true);
    const result = await generate(context, ...rest);
    const reply = replies[f.calls.length - 1];
    return { ...result, messages: reply || [], needsHuman: !reply, generationFailure: reply ? undefined : 'unproven_booking' };
  };
  f.deps.schedule = async () => assert.fail('relato de horário não autoriza reserva');
  return f;
}

for (const [name, first] of [['descartada pelo gerador', null], ['barrada pela última conferência', claimed]]) {
  test(`resposta ${name} por afirmar agenda ganha uma segunda redação`, async () => {
    const f = await fixture([first, answer]);
    try {
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent', (await f.readTurn()).error);
      assert.deepEqual(f.calls, [false, true]);
      assert.deepEqual(f.state.sends, answer);
      assert.equal((await f.readChat()).aiMode, 'agent');
      assert.equal(f.state.handoffs.length, 0);
    } finally { await f.pg.close(); }
  });
}

test('se a segunda redação também afirmar agenda, nada é enviado e a equipe é avisada', async () => {
  for (const second of [null, claimed]) {
    const f = await fixture([null, second]);
    try {
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'needs_human');
      assert.deepEqual(f.calls, [false, true]);
      assert.deepEqual(f.state.sends, []);
      assert.equal((await f.readChat()).aiMode, 'manual');
      assert.equal(f.state.handoffs.length, 1);
    } finally { await f.pg.close(); }
  }
});

test('mensagem nova durante a primeira redação cancela a segunda', async () => {
  const f = await fixture([null, answer]);
  try {
    f.state.onGenerate = () => f.pg.exec(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",body,timestamp)
      VALUES ('nova','conversation-a','nova','Esquece, já achei',NOW()+interval '1 second') ON CONFLICT DO NOTHING`);
    await processAliceAutonomousTurn(f.claim, {}, f.deps);
    assert.deepEqual(f.calls, [false]);
    assert.deepEqual(f.state.sends, []);
  } finally { await f.pg.close(); }
});

test('áudio que não pôde ser lido vira pedido por escrito somente na retomada', async () => {
  for (const [resumed, unit] of [[true, 'áudio'], [false, 'áudio'], [true, 'áudio e texto'], [true, 'só texto']]) {
    const f = await fixture([]);
    try {
      f.deps.prepareAudio = async () => 'review';
      f.claim.turn.replyRecoveryAt = resumed ? new Date() : null;
      const asks = resumed && unit !== 'só texto';
      const load = f.deps.loadContext;
      if (unit !== 'só texto') f.deps.loadContext = async (...args) => {
        const context = await load(...args), audio = { ...context.source, type: 'audio', body: '' };
        if (unit === 'áudio') return { ...context, source: audio, messages: [audio], handoffReason: 'model_requested' };
        const before = { ...audio, id: 'audio-antes', timestamp: new Date(+context.source.timestamp - 60_000) };
        return { ...context, messages: [before, context.source] };
      };
      const result = await processAliceAutonomousTurn(f.claim, {}, f.deps);
      assert.equal(result, asks ? 'sent' : 'needs_human', `${unit} ${(await f.readTurn()).error}`);
      assert.deepEqual(f.calls, []);
      if (asks) assert.match(f.state.sends[0], /não consegui entender o áudio/i);
      else { assert.equal((await f.readTurn()).error, 'audio_requires_review'); assert.deepEqual(f.state.sends, []); }
    } finally { await f.pg.close(); }
  }
});

test('com a memória ativa, a segunda redação passa pela mesma conferência final', async () => {
  process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = 'true';
  const f = await fixture([], { memory: true });
  try {
    await f.pg.exec(`UPDATE "WhatsAppMessage" SET type='text',body='Bom dia, tenho um botox agendado aí hoje às 19 horas, ok? Podem me mandar a localização?' WHERE id='source-a'`);
    f.deps.loadContext = loadAliceAutonomousContext;
    const seen = [];
    f.deps.generate = async context => {
      seen.push(context.bookingClaimRetry === true);
      const { system } = buildAliceStructuredRequest({ scope: context.memoryRuntime.scope, prompt: context.prompt, bookingClaimRetry: context.bookingClaimRetry });
      assert.equal(system.includes('CORRECAO_DE_AGENDA'), seen.length === 2, 'a correção só acompanha a segunda redação');
      const messages = seen.length === 1 ? claimed : answer;
      return { messages, proposal: structuredOutput({ resposta: messages }), needsHuman: false, model: 'claude-sonnet-4-6', inputTokens: 1, outputTokens: 1,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costMicroUsd: 1, generationMs: 1, usageRecorded: true };
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent', (await f.readTurn()).error);
    assert.deepEqual(seen, [false, true]);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /Nações Unidas, 30/);
    assert.doesNotMatch(f.state.sends[0], /agendado|esperamos/);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

/** Mensagem de outro dia retomada pela equipe: a data já passou e a Alice relê a conversa. */
async function resumedFixture(replies, { body, daysAgo = 1 } = {}) {
  const f = await fixture(replies);
  f.claim.turn.replyRecoveryAt = new Date();
  const load = f.deps.loadContext, generate = f.deps.generate;
  f.deps.loadContext = async (...args) => {
    const context = await load(...args);
    const source = { ...context.source, ...(body ? { body } : {}), timestamp: new Date(Date.now() - daysAgo * 86_400_000) };
    return { ...context, source, messages: [source], conversation: { ...context.conversation, instance: { ...context.conversation.instance, id: ALICE_AUTONOMY_INSTANCE_ID } } };
  };
  f.resumeFlags = [];
  f.deps.generate = async (context, ...rest) => {
    f.resumeFlags.push(context.resumeRetry === true);
    const result = await generate(context, ...rest);
    return result.needsHuman ? { ...result, generationFailure: 'human_review_requested' } : result;
  };
  return f;
}

test('na retomada, pedido de revisão do modelo ganha uma segunda redação', async () => {
  const f = await resumedFixture([null, answer]);
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent', (await f.readTurn()).error);
    assert.deepEqual(f.resumeFlags, [false, true]);
    assert.deepEqual(f.state.sends, answer);
  } finally { await f.pg.close(); }
});

test('fora da retomada, o pedido de revisão continua com a equipe na primeira vez', async () => {
  const f = await resumedFixture([null, answer]);
  try {
    f.claim.turn.replyRecoveryAt = null;
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'needs_human');
    assert.deepEqual(f.resumeFlags, [false]);
  } finally { await f.pg.close(); }
});

test('sem redação aceita, quem pediu a localização recebe o endereço e a Alice segue ativa', async () => {
  for (const replies of [[null, null], [null, claimed], [['Seu horário é às 19h.'], null]]) {
    const f = await resumedFixture(replies);
    try {
      const result = await processAliceAutonomousTurn(f.claim, {}, f.deps);
      assert.equal(result, 'sent', (await f.readTurn()).error);
      assert.equal(f.state.sends.length, 1);
      assert.match(f.state.sends[0], /Desculpe a demora[\s\S]+Nações Unidas, 30[\s\S]+https:\/\/[\s\S]+Você conseguiu comparecer\?/);
      assert.doesNotMatch(f.state.sends[0], /agendad|confirmad|Osasco/i);
      assert.equal((await f.readChat()).aiMode, 'agent');
    } finally { await f.pg.close(); }
  }
});

test('o endereço de reserva não substitui a equipe em compromisso do dia nem em outro assunto', async () => {
  for (const options of [{ daysAgo: 0 }, { body: 'Tenho um botox agendado hoje, está certo?' }]) {
    const f = await resumedFixture([null, null], options);
    try {
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'needs_human');
      assert.deepEqual(f.state.sends, []);
    } finally { await f.pg.close(); }
  }
});

/** Resposta que chegou a ser enviada: a pergunta era de ontem e o texto dizia "vindo hoje" e "te esperamos". */
const lateWelcome = ['Olá! Fico feliz que esteja vindo hoje 😊\n\nO endereço é Avenida das Nações Unidas, 30.\n\nTe esperamos!'];
test('mensagem de outro dia nunca é respondida como se a visita fosse hoje', async () => {
  for (const replies of [[lateWelcome, lateWelcome], [claimed, lateWelcome], [['Seu horário das 19h é na Avenida das Nações Unidas, 30.'], lateWelcome]]) {
    const f = await resumedFixture(replies);
    try {
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent', (await f.readTurn()).error);
      assert.equal(f.state.sends.length, 1);
      assert.match(f.state.sends[0], /Desculpe a demora[\s\S]+Você conseguiu comparecer\?/);
      assert.doesNotMatch(f.state.sends[0], /hoje|esperamos/i);
    } finally { await f.pg.close(); }
  }
  const f = await resumedFixture([lateWelcome, lateWelcome], { body: 'Tenho um botox agendado hoje, está certo?' });
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'needs_human');
    assert.deepEqual(f.state.sends, []);
  } finally { await f.pg.close(); }
});

test('a redação refeita sem horários mantém a correção de agenda', async () => {
  const f = await resumedFixture([['Seu horário das 19h é na Avenida das Nações Unidas, 30.'], answer]);
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent', (await f.readTurn()).error);
    assert.deepEqual(f.calls, [false, true]);
    assert.deepEqual(f.state.sends, answer);
  } finally { await f.pg.close(); }
});

test('a conferência de data não confunde perguntas nem condições do dia', async () => {
  const { aliceTreatsPastVisitAsToday: wrong } = await import('../src/lib/ai-assistant/autonomy/policy.ts');
  for (const text of ['Te esperamos!', 'Que bom que você vem hoje.', 'Hoje vamos receber você às portas abertas.', 'Até logo!']) assert.equal(wrong([text]), true, text);
  for (const text of ['Você conseguiu comparecer?', 'Hoje a clínica já está fechada.', 'O valor continua válido hoje.', 'Quer vir hoje?', ...answer]) assert.equal(wrong([text]), false, text);
});
