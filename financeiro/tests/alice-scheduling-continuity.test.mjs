import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { runnerFixture } from './fixtures/alice-autonomy-runner.mjs';
import { structuredOutput } from './fixtures/alice-structured-output.mjs';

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
const { claimAliceAutonomousTurn, pauseAliceForHuman } = await import('../src/lib/ai-assistant/autonomy/queue.ts');
const { processAliceAutonomousTurn } = await import('../src/lib/ai-assistant/autonomy/runner.ts');
const { getOrCreateMemory } = await import('../src/lib/alice/memory.ts');
const { sbcSchedulingContinuityReply } = await import('../src/lib/ai-assistant/autonomy/scheduling-continuity.ts');
const { aliceAutonomySchedulingFailure, aliceAutonomySchedulingTextValid } = await import('../src/lib/ai-assistant/autonomy/content-policy.ts');
const { LEADS_OSASCO_INSTANCE_ID: osasco } = await import('../src/lib/ai-assistant/autonomy/unit-window.ts');

test("perguntas administrativas de Osasco independem da campanha e usam somente os fatos da unidade", async () => {
  const f = await osascoFixture("Gostaria de saber o endereço por fv");
  try {
    const load = f.deps.loadContext;
    f.deps.loadContext = async () => {
      const ctx = await load();
      return { ...ctx, handoffReason: "unsupported_procedure", messages: [
        { ...ctx.source, id: "other", body: "Você oferece parcelamento para o procedimento?" }, ctx.source] };
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "sent");
    assert.equal(f.state.generations, 0);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /parcelar.*cartão/i);
    assert.match(f.state.sends[0], /Eloy Cândido Lopes, 61/);
    assert.doesNotMatch(f.state.sends[0], /São Bernardo|R\$|\d+x/);
  } finally { await f.pg.close(); }
});

test("aceite curto após oferta humana e confirmação sem prova gera só uma pergunta de reserva em Osasco", async () => {
  const f = await osascoFixture("Sim pode!!!");
  try {
    const load = f.deps.loadContext;
    f.deps.loadContext = async () => {
      const ctx = await load();
      Object.assign(ctx.messages[0], { respondedBy: "operator", respondedByName: "Equipe",
        body: "Temos uma avaliação na segunda, 14/12, às 11h. Pode ser?" });
      return ctx;
    };
    const generate = f.deps.generate;
    f.deps.generate = async ctx => ({ ...await generate(ctx), needsHuman: true, messages: [], generationFailure: "unproven_booking" });
    f.deps.schedule = async () => assert.fail("não reservar pela fala da equipe");
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "sent");
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /Posso reservar.*14\/12\/2026.*11h\?/);
    assert.doesNotMatch(f.state.sends[0], /confirmad|agendad|reservad/i);
    assert.equal((await f.readChat()).aiMode, "agent");
  } finally { await f.pg.close(); }
});

test("oferta por dia da semana seguida de pagamento só recupera a pergunta com vaga local", async () => {
  const { recoverUnprovenBooking } = await import("../src/lib/ai-assistant/autonomy/scheduling-continuity.ts");
  const f = await osascoFixture("Então vou querer.");
  try {
    const ctx = await f.deps.loadContext();
    const offer = { ...ctx.messages[0], respondedBy:"user", respondedByName:"Equipe",
      body:"Segunda feira temos disponível às 11h00, pode ser ?" };
    ctx.messages = [offer, { ...offer, body:"Parcelamos em 12x sem juros no cartão de crédito" },
      { ...offer, body:"Temos também a opção de parcelar no boleto" },
      { ...ctx.source, body:"Sim pode!!!" }, { ...ctx.source, body:"Ah sim!!!" }, ctx.source];
    assert.match(recoverUnprovenBooking(ctx,f.state.clock), /Posso reservar.*14\/12\/2026 às 11h\?/);
    assert.equal(recoverUnprovenBooking({ ...ctx,prompt:{...ctx.prompt,HORARIOS_OSASCO:[]} },f.state.clock),null);
    ctx.messages[2].body = "Não temos mais esse horário. Você prefere pagar no boleto?";
    assert.equal(recoverUnprovenBooking(ctx,f.state.clock),null);
  } finally { await f.pg.close(); }
});

test("recuperação recusa ressalvas, vagas inexistentes, perguntas repetidas e avaliação já salva", async () => {
  const { recoverUnprovenBooking } = await import("../src/lib/ai-assistant/autonomy/scheduling-continuity.ts");
  const f = await osascoFixture("Sim");
  try {
    const ctx = await f.deps.loadContext();
    const offer = ctx.messages[0];
    offer.body = "Posso reservar sua avaliação para 14/12/2026 às 11h?";
    assert.equal(recoverUnprovenBooking(ctx, f.state.clock), null);
    offer.body = "Para a avaliação no dia 14/12, temos 11h e 14h. Qual prefere?";
    assert.equal(recoverUnprovenBooking(ctx, f.state.clock), null);
    offer.body = "Temos uma avaliação na segunda, 14/12, às 11h. Pode ser?";
    assert.equal(recoverUnprovenBooking({ ...ctx, prompt:{ ...ctx.prompt,HORARIOS_OSASCO:[] } }, f.state.clock), null);
    assert.equal(recoverUnprovenBooking({ ...ctx, appointment:{} }, f.state.clock), null);
    assert.equal(recoverUnprovenBooking({ ...ctx, handoffReason:"clinical_safety" }, f.state.clock), null);
    assert.equal(recoverUnprovenBooking(ctx, new Date(+f.state.clock+86400000)), null);
    ctx.source.body = "Sim, mas preciso ver com meu trabalho";
    assert.equal(recoverUnprovenBooking(ctx, f.state.clock), null);
  } finally { await f.pg.close(); }
});

async function osascoFixture(body, secondAnswer) {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  await f.pg.exec(await readFile(new URL('../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql', import.meta.url), 'utf8'));
  f.state.clock = new Date('2026-12-12T17:54:00Z');
  await f.pg.query('INSERT INTO "WhatsAppInstance" (id,unit) VALUES ($1,$2)', [osasco, 'Osasco']);
  await f.pg.query('UPDATE "WhatsAppConversation" SET "instanceId"=$1 WHERE id=$2', [osasco, f.claim.turn.conversationId]);
  await f.pg.query('UPDATE "AliceAutonomousTurn" SET "instanceId"=$1,unit=$2', [osasco, 'Osasco']);
  Object.assign(f.claim.turn, { instanceId: osasco, unit: 'Osasco' });
  // O relógio do banco de teste pode estar fora da janela de fim de semana.
  f.deps.validate = async () => (await f.readChat()).aiMode === 'agent';
  const source = { id: f.claim.turn.sourceMessageId, body, type: 'text', fromMe: false, timestamp: new Date(+f.state.clock - 45000) };
  const question = { id: 'offer', body: 'Você prefere vir segunda (14/12) ou terça (15/12)?', type: 'text',
    fromMe: true, status: 'read', respondedByName: 'Alice', timestamp: new Date(+f.state.clock - 660000) };
  const grid = ['2026-12-14T10:00','2026-12-14T11:00','2026-12-14T14:00','2026-12-15T16:00'];
  f.deps.loadContext = async () => ({ conversation: await f.readChat(), source, messages: [question, source],
    prompt: { UNIDADE: 'Osasco', HORARIOS_OSASCO: grid, MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text: body }] } });
  const generate = f.deps.generate;
  f.deps.generate = async context => {
    const metrics = await generate();
    if (context.schedulingRetry) {
      f.state.retryGrid = context.prompt.HORARIOS_OSASCO;
      if (secondAnswer instanceof Error) throw secondAnswer;
      return { ...metrics, messages: [secondAnswer] };
    }
    return { ...metrics, messages: ['Segunda-feira, 14/12, das 10h às 14h. Opções: 10h ou 11h.'] };
  };
  return { ...f, grid };
}

test('Osasco responde a consulta de segunda sem gerar texto, reservar ou repetir envio', async () => {
  const f = await osascoFixture('Segunda vc tem qual horário');
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
    assert.equal(f.state.generations, 0);
    assert.match(f.state.sends[0], /14\/12\/2026.*10h.*11h.*14h/u);
    assert.doesNotMatch(f.state.sends[0], /15\/12|16h/u);
    assert.equal((await f.readTurn()).appointmentId, null);
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'skipped');
    assert.equal(f.state.sends.length, 1);
  } finally { await f.pg.close(); }
});

test('Osasco valida a segunda resposta com a grade original e preserva a pergunta adicional', async () => {
  const answer = 'A avaliação é gratuita. Na segunda-feira, 14/12/2026, temos 10h ou 14h. Qual prefere?';
  const f = await osascoFixture('E o valor da avaliação? Segunda tem qual horário?', answer);
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
    assert.deepEqual(f.state.retryGrid, f.grid);
    assert.deepEqual(f.state.sends, [answer]);
    assert.equal(f.state.generations, 2);
    assert.equal((await f.readChat()).aiMode, 'agent');
  } finally { await f.pg.close(); }
});

test('Osasco passa para a equipe se a segunda resposta também falha, sem enviar oferta indevida', async () => {
  for (const attempt of ['Segunda-feira, 14/12/2026, às 16h?', new Error('timeout')]) {
    const f = await osascoFixture('E o valor da avaliação? Segunda tem qual horário?', attempt);
    try {
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'needs_human');
      assert.equal((await f.readChat()).aiMode, 'manual');
      assert.equal((await f.readTurn()).error, 'osasco_team_review');
      assert.equal(f.state.handoffs.length, 1);
      assert.equal(f.state.handoffs[0].unit, 'Osasco');
      assert.deepEqual(f.state.sends, []);
    } finally { await f.pg.close(); }
  }
});

async function fixture() {
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  const scope = { conversationId: f.claim.turn.conversationId, instanceId: f.claim.turn.instanceId, unidade: 'SBC' };
  await getOrCreateMemory(scope, {}, f.adapter);
  const loadContext = f.deps.loadContext;
  const incoming = [{ id: 'preference', fromMe: false, type: 'text', status: 'delivered', body: 'Durante a semana' },
    { id: 'source-a', fromMe: false, type: 'text', status: 'delivered', body: 'Qual o endereço?' }];
  f.deps.loadContext = async (...args) => ({ ...await loadContext(...args), source: incoming[1],
    messages: [{ id: 'question', fromMe: true, status: 'read', respondedByName: 'Alice',
      body: 'Você prefere vir durante a semana ou no sábado?' }, ...incoming],
    prompt: { UNIDADE: 'SBC', HORARIOS_SBC: [], MENSAGENS_RECENTES_SEM_RESPOSTA: incoming.map(({ body: text }) => ({ text })) },
    memoryRuntime: { scope, guard: { scope, presentationAt: new Date(+f.state.clock - 100_000),
      contactName: 'Cliente de teste', appointment: null } } });
  f.deps.generate = async () => {
    f.state.generations++;
    await f.state.onGenerate?.();
    // Informação factual fora da formulação canônica: o filtro exige data para esses relógios.
    const response = 'Ficamos na Avenida das Nações Unidas, 30, São Bernardo do Campo. Atendemos de segunda a sexta das 10h às 20h. Qual período prefere?';
    return { messages: [response], proposal: structuredOutput({ resposta: [response] }), needsHuman: false,
      model: 'claude-sonnet-4-6', inputTokens: 100, outputTokens: 50, generationMs: 20, costMicroUsd: 1_050,
      cacheReadInputTokens: 0, cacheCreationInputTokens: 0, usageRecorded: true };
  };
  return { ...f, scope };
}

test('pergunta de endereço e preferência de semana não termina em silêncio após rejeição de horários', async () => {
  const f = await fixture();
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /Avenida das Nações Unidas, 30.*Jardim do Mar.*São Bernardo do Campo/su);
    assert.match(f.state.sends[0], /dia da semana.*período/su);
    assert.doesNotMatch(f.state.sends[0], /sou a Alice|agendad|reservad|equipe vai confirmar/iu);
    assert.equal(f.state.generations, 1);
    assert.equal((await f.readTurn()).appointmentId, null);
    assert.equal((await f.readChat()).aiMode, 'agent');
    assert.equal((await getOrCreateMemory(f.scope, {}, f.adapter)).resumo, null);
    const logs = (await f.pg.query(`SELECT details FROM "AuditLog" WHERE action='alice_scheduling_rejected'`)).rows;
    assert.equal(logs.length, 1);
    assert.deepEqual(JSON.parse(logs[0].details), { version: 1, stage: 'initial', reason: 'clock_requires_date', continuation: true });
    assert.doesNotMatch(logs[0].details, /endereco|Nações|Cliente|10h/u);
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'skipped');
    assert.equal(f.state.sends.length, 1);
  } finally { await f.pg.close(); }
});

test('diagnóstico diferencia falta de data, faixa misturada e opção fora da política', () => {
  const now = new Date('2026-11-11T20:27:00Z');
  assert.equal(aliceAutonomySchedulingFailure(['Atendemos das 10h às 20h.'], now), 'clock_requires_date');
  assert.equal(aliceAutonomySchedulingFailure(['14/11 temos das 8h às 13h. Opções: 9h ou 10h.'], now), 'mixed_range_and_options');
  assert.equal(aliceAutonomySchedulingFailure(['14/11 temos às 15h.'], now), 'option_outside_policy');
  assert.equal(aliceAutonomySchedulingTextValid(['Aos sábados, atendemos das 8h às 13h.'], now), true);
});

test('uma oferta de horário rejeitada não substitui a pergunta de preço e parcelas', async () => {
  const f = await fixture();
  try {
    const load = f.deps.loadContext;
    f.deps.loadContext = async (...args) => {
      const context = await load(...args);
      const source = { ...context.source, body: 'Quero mais informações sobre o COMBO PINK FRIDAY! Qual valor? Qtas vezes no cartão?' };
      return { ...context, source, messages: [source], prompt: { ...context.prompt,
        CAMPANHA: 'COMBO PINK FRIDAY', MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text: source.body }] } };
    };
    const generate = f.deps.generate;
    f.deps.generate = async (context, ...args) => {
      const result = await generate(context, ...args);
      if (!context.schedulingRetry) return result;
      const response = 'O Combo Pink Friday de 50 sessões custa R$ 999,90 e pode ser parcelado no cartão. A equipe confirma em quantas vezes.';
      return { ...result, messages: [response], proposal: structuredOutput({ resposta: [response] }) };
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
    assert.equal(f.state.generations, 2);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /R\$ 999,90.*parcelado no cartão/u);
  } finally { await f.pg.close(); }
});

test('lead de anúncio no mesmo dia recebe confirmação direta da oferta ou esclarecimento sobre imagem', async () => {
  for (const image of [false, true]) {
    const f = await fixture();
    try {
      const load = f.deps.loadContext;
      f.deps.loadContext = async (...args) => {
        const context = await load(...args);
        const source = { ...context.source, type: image ? 'image' : 'text', body: image ? '' : 'Essa promoção está válida?' };
        return { ...context, source, messages: [source], handoffReason: image ? 'model_requested' : null,
          prompt: { ...context.prompt, CAMPANHA: 'Glúteo Perfeito', ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE: true,
            MENSAGENS_RECENTES_SEM_RESPOSTA: image ? [] : [{ text: source.body }] } };
      };
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
      assert.equal(f.state.generations, 0);
      assert.equal(f.state.sends.length, 1);
      assert.match(f.state.sends[0], image ? /confirmar sobre a imagem/u : /vigente hoje/u);
      assert.equal((await f.readChat()).aiMode, 'agent');
    } finally { await f.pg.close(); }
  }
});

test('continuidade não substitui segurança clínica, agenda existente, unidade ou mídia', async () => {
  const f = await fixture();
  try {
    const context = await f.deps.loadContext(f.claim.turn);
    assert.ok(sbcSchedulingContinuityReply(context));
    const morning = { ...context.source, body: "De manhã" };
    const onlyPeriod = { ...context, source: morning, messages: [morning], prompt: {
      ...context.prompt, MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text: morning.body }] } };
    assert.equal(sbcSchedulingContinuityReply(onlyPeriod, f.state.clock), "Qual dia funciona para você fazer a avaliação de manhã?");
    for (const changed of [
      { handoffReason: 'clinical_safety' }, { bookingFollowup: true },
      { prompt: { UNIDADE: 'Osasco' } },
      { prompt: { ...context.prompt, DADOS_AGENDA_ATUAIS: { id: 'appointment' } } },
      { memoryRuntime: { ...context.memoryRuntime, guard: { ...context.memoryRuntime.guard, fear: { kind: 'needles' } } } },
      { memoryRuntime: { ...context.memoryRuntime, guard: { ...context.memoryRuntime.guard, appointment: { id: 'appointment' } } } },
      { messages: [...context.messages.slice(0, -1), { ...context.source, type: 'image' }] },
      { conversation: { ...context.conversation, instance: { ...context.conversation.instance, id: 'another-instance' } } },
    ]) assert.equal(sbcSchedulingContinuityReply({ ...context, ...changed }), null);
    f.state.handoffReason = 'clinical_safety';
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'needs_human');
    assert.equal(f.state.generations, 0);
    assert.deepEqual(f.state.sends, []);
  } finally { await f.pg.close(); }
});

test('continuidade preserva a sexta já escolhida quando a cliente responde somente o período', async () => {
  const f = await fixture();
  try {
    const { SBC_BOOKING_TIME_QUESTION } = await import('../src/lib/ai-assistant/sbc-scheduling-exchange.ts');
    const { ALICE_AUTONOMY_INSTANCE_ID } = await import('../src/lib/ai-assistant/autonomy/policy.ts');
    const now = new Date('2026-12-11T23:35:00Z');
    const friday = { id: 'friday', fromMe: false, type: 'text', status: 'delivered', body: 'Sexta' };
    const afternoon = { id: 'afternoon', fromMe: false, type: 'text', status: 'delivered', body: 'A tarde' };
    const context = {
      conversation: { instance: { id: ALICE_AUTONOMY_INSTANCE_ID } },
      source: afternoon,
      messages: [
        { id: 'weekday-prompt', fromMe: true, status: 'read', respondedByName: 'Alice',
          body: 'Qual dia da semana e período ficam melhores para sua avaliação?' },
        friday,
        { id: 'period-prompt', fromMe: true, status: 'read', respondedByName: 'Alice',
          body: 'Qual período fica melhor nesse dia?' },
        afternoon,
      ],
      prompt: { UNIDADE: 'SBC', MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text: 'A tarde' }] },
    };
    const state = { dayKey: '2026-12-18', period: 'afternoon', time: null,
      offerMessageId: 'period-prompt', offeredSlots: ['2026-12-18T16:00'],
      offerExpiresAt: new Date(now.getTime() + 24 * 60 * 60_000), filledFromMessageId: afternoon.id };
    assert.equal(sbcSchedulingContinuityReply(context, now, state), SBC_BOOKING_TIME_QUESTION);
  } finally { await f.pg.close(); }
});

test('runner pergunta só o horário depois de sexta e tarde, sem chamar o modelo de novo', async () => {
  const f = await fixture();
  try {
    const { ALICE_AUTONOMY_INSTANCE_ID } = await import('../src/lib/ai-assistant/autonomy/policy.ts');
    const now = new Date('2026-12-11T23:35:00Z');
    f.state.clock = now;
    const source = { id: 'source-a', fromMe: false, type: 'text', status: 'delivered', body: 'A tarde' };
    const loadContext = f.deps.loadContext;
    f.deps.loadContext = async (...args) => ({ ...await loadContext(...args), source,
      messages: [
        { id: 'weekday-prompt', fromMe: true, status: 'read', respondedByName: 'Alice',
          body: 'Qual dia da semana e período ficam melhores para sua avaliação?' },
        { id: 'friday', fromMe: false, type: 'text', status: 'delivered', body: 'Sexta' },
        { id: 'period-prompt', fromMe: true, status: 'read', respondedByName: 'Alice',
          body: 'Qual período fica melhor nesse dia?' },
        source,
      ],
      prompt: { UNIDADE: 'SBC', MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text: 'A tarde' }] },
      memoryRuntime: { scope: f.scope, guard: { scope: f.scope, presentationAt: new Date(+now - 100_000),
        contactName: 'Cliente de teste', appointment: null } },
    });
    f.state.schedulingRows.set('conversation-a', { conversationId: 'conversation-a',
      instanceId: ALICE_AUTONOMY_INSTANCE_ID, offerMessageId: 'period-prompt',
      offeredSlots: ['2026-12-18T16:00'], offerExpiresAt: new Date(+now + 60_000),
      dayKey: '2026-12-18', period: null, time: null, filledFromMessageId: 'friday' });

    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
    assert.equal(f.state.generations, 0);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /hor[aá]rio/u);
    assert.doesNotMatch(f.state.sends[0], /qual dia|sexta-feira/iu);
    const saved = f.state.schedulingRows.get('conversation-a');
    assert.equal(saved.dayKey, '2026-12-18');
    assert.equal(saved.period, 'afternoon');
    assert.equal(saved.time, null);
  } finally { await f.pg.close(); }
});

test('retomada indisponível mantém a falha precisa no histórico, sem incluir o texto rejeitado', async () => {
  const f = await fixture();
  try {
    const load = f.deps.loadContext;
    f.deps.loadContext = async (...args) => {
      const context = await load(...args);
      return { ...context, messages: [...context.messages.slice(0, -1), { ...context.source, type: 'image' }] };
    };
    const generate = f.deps.generate;
    f.deps.generate = async (...args) => {
      if (f.state.generations) throw new Error('Erro de provedor com dados que não podem entrar na auditoria');
      return generate(...args);
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'failed');
    const logs = (await f.pg.query(`SELECT details FROM "AuditLog" WHERE action='alice_scheduling_rejected'`)).rows.map(({ details }) => JSON.parse(details));
    assert.equal(logs[0].reason, 'clock_requires_date');
    assert.ok(logs.some(log => log.stage === 'retry_error'));
    assert.doesNotMatch(JSON.stringify(logs), /Erro de provedor|Nações|endereco/u);
    assert.deepEqual(f.state.sends, []);
  } finally { await f.pg.close(); }
});

test('continuidade após rejeição continua sujeita à tomada humana antes do envio', async () => {
  const f = await fixture();
  try {
    f.state.onBeforeSend = () => pauseAliceForHuman(f.claim.turn.conversationId, f.adapter);
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'skipped');
    assert.deepEqual(f.state.sends, []);
  } finally { await f.pg.close(); }
});

test('relato de reserva sem registro guarda as 14h, pergunta só o dia e não agenda', async () => {
  const f = await fixture();
  try {
    const load = f.deps.loadContext;
    f.deps.loadContext = async (...args) => {
      const context = await load(...args);
      const source = { ...context.source, body: 'Meu horário está marcado pra 14h', timestamp: f.state.clock };
      return { ...context, source, messages: [{ ...source, id: 'hello', body: 'Bom dia' }, source] };
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), 'sent');
    assert.deepEqual(f.state.sends, ['Você mencionou 14h. Para qual dia devo consultar esse horário?']);
    assert.equal(f.state.generations, 0);
    assert.equal((await f.readTurn()).appointmentId, null);
  } finally { await f.pg.close(); }
});

test('consulta a agenda de SBC no dia informado, preserva o horário e calcula o dia da semana', async () => {
  const { sbcReportedTimePreference, sbcReportedTimeReply } = await import('../src/lib/ai-assistant/autonomy/reported-appointment.ts');
  const { ALICE_AUTONOMY_INSTANCE_ID: instanceId } = await import('../src/lib/ai-assistant/autonomy/policy.ts');
  const now = new Date('2026-12-07T18:45:00Z');
  const source = body => ({ id: 'choice', fromMe: false, type: 'text', timestamp: now, body });
  const ctx = (...messages) => ({ conversation: { instance: { id: instanceId } }, prompt: { UNIDADE: 'SBC' },
    source: messages.at(-1), messages });
  const askDay = { fromMe: true, body: 'Você mencionou 14h. Para qual dia devo consultar esse horário?',
    status: 'delivered', respondedByName: 'Alice', timestamp: now };
  for (const context of [ctx(source('Meu horário está marcado para quarta-feira, dia 09/12, às 14h')),
    ctx(askDay, source('Quarta, dia 09/12')), ctx(source('quarta, 09/12'),
      { ...askDay, body: 'Qual horário fica melhor nesse dia?' }, source('Meu horário está marcado pra 14h'))]) {
    const preference = sbcReportedTimePreference(context, now);
    assert.deepEqual(preference, { day: '2026-12-09', time: '14:00' });
    const reply = sbcReportedTimeReply(preference, now);
    assert.match(reply, /quarta-feira, 09\/12\/2026, há vaga para avaliação às 14h/u);
    assert.equal(aliceAutonomySchedulingFailure([reply], now, context.prompt), null);
    assert.match(reply, /Quer que eu agende\?/u);
  }
  const saturday = sbcReportedTimeReply({ day: '2026-12-12', time: '14:00' }, now);
  assert.match(saturday, /alternativa.*sábado, 12\/12\/2026/su);
  assert.doesNotMatch(saturday, /às 14h/u);
  assert.equal(sbcReportedTimePreference(ctx(source('Não tenho horário marcado às 14h')), now), null);
  assert.equal(sbcReportedTimePreference(ctx(source('Meu horário está marcado às 14h. Quanto fica?')), now), null);
  assert.deepEqual(sbcReportedTimePreference(ctx(askDay, source('Terça, dia 09/12')), now), { day: null, time: '14:00' });
  assert.deepEqual(sbcReportedTimePreference(ctx(source('Meu horário está marcado às 14:30')), now), { day: null, time: '14:30' });
  assert.equal(sbcReportedTimePreference(ctx(source('Prefiro terça às 14h')), now), null);
  assert.equal(aliceAutonomySchedulingFailure(['Você mencionou 14h. Para qual dia devo consultar esse horário? Está confirmado!'], now, { UNIDADE:'SBC' }), 'clock_requires_date');
});

test("escolha acumulada em Osasco só resolve o horário ainda livre na mesma caixa", async () => {
  const { recordAliceSchedulingPrompt, recordAliceSchedulingChoice } = await import("../src/lib/ai-assistant/scheduling-state-repository.ts");
  const { selectSbcSchedulingExchange } = await import("../src/lib/ai-assistant/sbc-scheduling-exchange.ts");
  const { localEvaluationSlots } = await import("../src/lib/ai-assistant/autonomy/schedule.ts");
  const { LEADS_SBC_INSTANCE_ID } = await import("../src/lib/whatsapp/evaluation-schedule-confirmation-message.ts");
  const f = await osascoFixture("Segunda");
  try {
    const db = f.deps.database;
    const now = f.state.clock;
    const pair = { conversationId: f.claim.turn.conversationId, instanceId: osasco };
    assert.deepEqual(localEvaluationSlots("Osasco", { UNIDADE: "Osasco", HORARIOS_SBC: f.grid }), []);
    const grid = localEvaluationSlots("Osasco", { UNIDADE: "Osasco", HORARIOS_OSASCO: f.grid });
    await recordAliceSchedulingPrompt({ ...pair, messageId: "asked", slots: grid, now }, db);
    const load = f.deps.loadContext;
    f.deps.loadContext = async () => {
      const c = await load();
      c.messages[0].body = "Qual dia fica melhor para sua avaliação?";
      return c;
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "sent");
    assert.equal(f.state.generations, 0);
    assert.match(f.state.sends[0], /horário/);
    assert.equal(f.state.schedulingRows.get(pair.conversationId).dayKey, "2026-12-14");
    const choose = (id, body, instanceId = osasco) => recordAliceSchedulingChoice({
      ...pair, instanceId, grid, replies: [{ id, body }],
    }, db);
    assert.equal((await choose("afternoon", "À tarde")).period, "afternoon");
    assert.equal((await choose("other", "10h", LEADS_SBC_INSTANCE_ID)).dayKey, null);
    const state = await choose("choice", "14 horas");
    const dialogue = [
      { id: "asked-hour", body: "Qual horário à tarde funciona para você nesse dia?", type: "text",
        fromMe: true, respondedByName: "Alice", status: "sent", timestamp: new Date(+now - 60000) },
      { id: "choice", body: "14 horas", type: "text", fromMe: false, timestamp: now },
    ];
    const exchange = availableSlots => selectSbcSchedulingExchange(dialogue, now, { allowDirectRequest: true, availableSlots, state });
    assert.equal(exchange(grid)?.slot, "2026-12-14T14:00");
    assert.ok(!exchange(grid.filter(slot => !slot.endsWith("14:00")))?.slot);
    assert.ok(!exchange([])?.slot);
  } finally { await f.pg.close(); }
});

test("Osasco registra a razão da interrupção sem perder o aviso da equipe nem copiar a mensagem", async () => {
  const f = await osascoFixture("Quero entender o valor");
  try {
    const generate = f.deps.generate;
    f.deps.generate = async (...args) => ({ ...await generate(...args), messages: [], needsHuman: true,
      generationFailure: "human_review_low_confidence" });
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "needs_human");
    assert.equal(f.state.handoffs.length, 1);
    assert.equal(f.state.sends.length, 0);
    const logs = (await f.pg.query(`SELECT details FROM "AuditLog" WHERE action='alice_generation_rejected' AND unit='Osasco'`)).rows;
    assert.deepEqual(JSON.parse(logs[0].details), { version: 1, reason: "human_review_low_confidence" });
  } finally { await f.pg.close(); }
});

test("Osasco oferece apenas a tarde do dia salvo e registra as vagas oferecidas", async () => {
  const { recordAliceSchedulingPrompt, recordAliceSchedulingChoice } = await import("../src/lib/ai-assistant/scheduling-state-repository.ts");
  const f = await osascoFixture("À tarde");
  try {
    const pair = { conversationId: f.claim.turn.conversationId, instanceId: osasco };
    await recordAliceSchedulingPrompt({ ...pair, messageId: "day", slots: f.grid, now: f.state.clock }, f.deps.database);
    await recordAliceSchedulingChoice({ ...pair, grid: f.grid, replies: [{ id: "weekday", body: "Segunda" }] }, f.deps.database);
    const load = f.deps.loadContext;
    f.deps.loadContext = async () => {
      const c = await load();
      c.messages[0].body = "Qual período é melhor para sua avaliação?";
      return c;
    };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "sent");
    assert.equal(f.state.generations, 0);
    assert.match(f.state.sends[0], /14\/12\/2026.*14h.*Osasco/);
    assert.deepEqual(f.state.schedulingRows.get(pair.conversationId).offeredSlots, ["2026-12-14T14:00"]);
  } finally { await f.pg.close(); }
});

async function fragmentedChoice(parts, { dayKey = '2026-12-16', question, period = null } = {}) {
  const f = await fixture();
  const { SBC_BOOKING_TIME_QUESTION } = await import('#lib/ai-assistant/sbc-scheduling-exchange');
  const { buildSbcEvaluationOptions } = await import('#lib/ai-assistant/sbc-scheduling-policy');
  const now = new Date('2026-12-14T18:02:16Z');
  f.state.clock = now;
  const grid = buildSbcEvaluationOptions(now, 8);
  const { conversationId, instanceId } = f.claim.turn;
  f.state.schedulingRows.set(conversationId, { instanceId, dayKey, period, time: null, offerMessageId: 'ask',
    offeredSlots: grid, offerExpiresAt: new Date(+now + 60_000), filledFromMessageId: dayKey ? 'day' : null });
  const prompt = { id: 'ask', fromMe: true, type: 'text', status: 'read', respondedByName: 'Alice',
    timestamp: new Date(+now - 50_000), body: 'Qual dia e período ficam melhores para você fazer sua avaliação?' };
  const replies = parts.map((body, i) => ({ id: i === parts.length - 1 ? 'source-a' : 'part-' + i, fromMe: false,
    body, type: 'text', status: 'delivered', timestamp: new Date(+now - 13_000 + i * 3000) }));
  const messages = [prompt];
  if (dayKey) messages.push({ ...replies[0], id: 'day', body: 'Quarta feira', timestamp: new Date(+now - 39_000) },
    { ...prompt, id: 'ask-time', timestamp: new Date(+now - 28_000), body: question || SBC_BOOKING_TIME_QUESTION });
  messages.push(...replies);
  const load = f.deps.loadContext;
  f.deps.loadContext = async (...args) => ({ ...await load(...args), messages, source: replies.at(-1),
    prompt: { UNIDADE: 'SBC', HORARIOS_SBC: grid, MENSAGENS_RECENTES_SEM_RESPOSTA: parts.map(text => ({ text })) } });
  const generate = f.deps.generate;
  f.deps.generate = async ctx => ({ ...await generate(ctx), needsHuman: true, messages: [], generationFailure: 'unproven_booking' });
  const scheduled = [];
  f.deps.schedule = async ({ schedulingState }) => {
    scheduled.push([schedulingState?.dayKey, schedulingState?.time]);
    return { status: 'review', missingClientName: true };
  };
  try {
    await processAliceAutonomousTurn(f.claim, {}, f.deps);
    return { scheduled, sends: f.state.sends, generations: f.state.generations, mode: (await f.readChat()).aiMode };
  } finally { await f.pg.close(); }
}

test('SBC encaminha 14 + Horas ao agendamento com a quarta-feira já escolhida', async () => {
  const result = await fragmentedChoice(['14', 'Horas']);
  assert.deepEqual(result.scheduled, [['2026-12-16', '14:00']]);
  assert.equal(result.generations, 0);
  assert.match(result.sends.join(' '), /ainda não foi agendada.*como você se chama/i);
});

test('SBC entende 14 isolado depois de perguntar pelo horário do dia escolhido', async () => {
  const result = await fragmentedChoice(['14']);
  assert.deepEqual(result.scheduled, [['2026-12-16', '14:00']]);
  assert.equal(result.generations, 0);
});

test('SBC lê Quarta + feira e De + manhã e pede somente o que falta', async () => {
  for (const [parts, expected] of [
    [['Quarta', 'feira'], /horário nesse dia/],
    [['De', 'manhã'], /qual dia.*manhã/i],
    [['Quarta', 'feira', 'De', 'manhã'], /horário/i],
  ]) {
    const result = await fragmentedChoice(parts, { dayKey: null });
    assert.deepEqual(result.scheduled, []);
    assert.equal(result.generations, 0, parts.join('/'));
    assert.match(result.sends[0] || '', expected);
  }
});

test('SBC esclarece dúvidas de horário sem criar reserva, confirmar presença ou deixar em manual', async () => {
  for (const [parts, expected] of [
    [['14?'], /Posso reservar.*16\/12\/2026.*14h\?/],
    [['14:30?'], /Posso reservar.*16\/12\/2026.*14h30\?/],
    [['14', 'Horas?'], /Posso reservar.*16\/12\/2026.*14h\?/],
    [['14 ou 15'], /qual.*horário/i],
    [['14', '15'], /qual.*horário/i],
    [['2'], /qual.*horário/i],
    [['23'], /qual.*horário/i],
  ]) {
    const result = await fragmentedChoice(parts);
    assert.deepEqual(result.scheduled, [], parts.join('/'));
    assert.equal(result.generations, 0, parts.join('/'));
    assert.equal(result.mode, 'agent');
    assert.match(result.sends[0] || '', expected);
  }
});

test('SBC mantém o dia ao esclarecer duas horas e aceita a resposta curta à nova pergunta', async () => {
  const doubt = await fragmentedChoice(['14 ou 15']);
  const result = await fragmentedChoice(['14'], { question: doubt.sends[0] });
  assert.deepEqual(result.scheduled, [['2026-12-16', '14:00']]);
});
