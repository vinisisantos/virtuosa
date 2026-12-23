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
  for (const [resumed, unit] of [[true, 'texto'], [false, 'texto'], [true, 'áudio']]) {
    const f = await fixture([]);
    try {
      f.deps.prepareAudio = async () => 'review';
      f.claim.turn.replyRecoveryAt = resumed ? new Date() : null;
      if (unit === 'áudio') {
        const load = f.deps.loadContext;
        f.deps.loadContext = async (...args) => {
          const context = await load(...args), source = { ...context.source, type: 'audio', body: '' };
          return { ...context, source, messages: [source], handoffReason: 'model_requested' };
        };
      }
      const result = await processAliceAutonomousTurn(f.claim, {}, f.deps);
      assert.equal(result, resumed ? 'sent' : 'needs_human', `${unit} ${(await f.readTurn()).error}`);
      assert.deepEqual(f.calls, []);
      if (resumed) assert.match(f.state.sends[0], /não consegui entender o áudio/i);
      else assert.equal((await f.readTurn()).error, 'audio_requires_review');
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
