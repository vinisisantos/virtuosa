import assert from "node:assert/strict";
import test from "node:test";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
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
const { loadAliceAutonomousContext } = await import("../src/lib/ai-assistant/autonomy/context.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");
const { generateAliceAutonomousReply } = await import("../src/lib/ai-assistant/autonomy/generate.ts");
const { getOrCreateMemory } = await import("../src/lib/alice/memory.ts");
const { applyCurrentAliceMemory, rememberHumanPresentation, clearAliceEscalationOnResume } = await import('../src/lib/alice/runtime-memory.ts');
const { claimAliceAutonomousTurn, pauseAliceForHuman } = await import('../src/lib/ai-assistant/autonomy/queue.ts');
const { structuredOutput, providerResponse } = await import('./fixtures/alice-structured-output.mjs');
const enableMemory = () => { process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = 'true'; };
const scopeOf = (f) => ({ conversationId: f.claim.turn.conversationId, instanceId: f.claim.turn.instanceId, unidade: 'SBC' });

test("memória SBC lê a apresentação antiga sem anonimizar e registra pergunta realmente enviada", async () => {
  const previous = process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED;
  process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const old = new Date(f.state.clock.getTime() - 3 * 86_400_000);
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName")
      VALUES ('old-intro','conversation-a','old',TRUE,'Olá, sou a Alice, da Virtuosa. O que mais te incomoda hoje?', 'sent',$1,'Alice')`, [old]);
    await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Vim pelo LIPO LASER 699. Meu nome é Luana e quero tratar o abdômen' WHERE id='source-a'`);
    const context = await loadAliceAutonomousContext(f.claim.turn, f.adapter, f.state.clock);
    assert.equal(context.handoffReason, null);
    assert.equal(context.prompt.CONTROLES_CONTINUIDADE_ALICE.presentationAt, old.toISOString());
    assert.deepEqual(context.prompt.CONTROLES_CONTINUIDADE_ALICE.questionsAsked, ["queixa"]);
    assert.match(JSON.stringify(context.prompt), /sou a Alice/);
    assert.match(JSON.stringify(context.prompt), /Luana/);
    assert.equal(context.memoryRuntime.scope.conversationId, 'conversation-a');
  } finally {
    if (previous === undefined) delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED;
    else process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = previous;
    await f.pg.close();
  }
});

test("apresentação repetida é removida antes do HTTP e a auditoria não registra o texto da cliente", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName")
      VALUES ('intro','conversation-a','intro',TRUE,'Me chamo Claudenice, atendente da Virtuosa.', 'sent',NOW()-interval '2 days','Claudenice')`);
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
      async () => providerResponse(structuredOutput({ resposta: ['Olá! Sou a Alice, da Virtuosa.', 'Vamos continuar de onde paramos.'] })), signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'sent');
    assert.deepEqual(f.state.sends, ['Vamos continuar de onde paramos.']);
    const logs = (await f.pg.query('SELECT details FROM "AuditLog"')).rows;
    assert.match(logs[0].details, /presentation_removed/);
    assert.doesNotMatch(logs[0].details, /Claudenice|Vamos continuar|Cliente de teste/);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("intervenção humana durante geração impede HTTP e mantém custo, sem aplicar rascunho na memória", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
      async () => { await pauseAliceForHuman(f.claim.turn.conversationId, f.adapter); return providerResponse(structuredOutput()); }, signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'skipped');
    assert.deepEqual(f.state.sends, []);
    assert.equal((await getOrCreateMemory(scopeOf(f), {}, f.adapter)).resumo, null);
    assert.equal((await f.readTurn()).inputTokens, 100);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("fonte antiga não sobrescreve memória após nova mensagem e humana pode retomar escalonamento explicitamente", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await loadAliceAutonomousContext(f.claim.turn, f.adapter, f.state.clock);
    assert.equal(await applyCurrentAliceMemory(scopeOf(f), 'source-a', { resumo: 'Fato atual.', escalarHumano: true }, f.adapter), true);
    await clearAliceEscalationOnResume(scopeOf(f), f.adapter);
    assert.equal((await getOrCreateMemory(scopeOf(f), {}, f.adapter)).escalarHumano, false);
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",body,timestamp) VALUES ('new-source','conversation-a','new','Correção posterior',NOW()+interval '2 seconds')`);
    assert.equal(await applyCurrentAliceMemory(scopeOf(f), 'source-a', { resumo: 'Fato ultrapassado.' }, f.adapter), false);
    assert.equal((await getOrCreateMemory(scopeOf(f), {}, f.adapter)).resumo, 'Fato atual.');
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("apresentação humana aceita também alimenta a continuidade sem atribuir a saída à Alice", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,"respondedByName","respondedBy")
      VALUES ('human','conversation-a','human',TRUE,'Me chamo Claudenice, atendente da Virtuosa.','sent','Claudenice','user-fixture')`);
    await rememberHumanPresentation({ ...scopeOf(f), messageRowId: 'human', body: 'Me chamo Claudenice, atendente da Virtuosa.', type: 'text', status: 'sent' }, f.adapter);
    const memory = await getOrCreateMemory(scopeOf(f), {}, f.adapter);
    assert.ok(memory.apresentacaoFeitaEm);
    assert.equal(memory.ultimaMensagemAliceEm, null);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("worker envia as duas partes com 3s, sem gerar de novo, e grava somente perguntas efetivamente aceitas", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const reply = structuredOutput({ resposta: ["Olá! Sou a Alice, assistente virtual da Virtuosa.", "É a primeira vez que você realiza esse procedimento?"],
      memoria: { resumo: "Cliente quer entender o procedimento.", perguntasFeitas: ['queixa'] } });
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context, async () => {
      f.state.generations++; return providerResponse(reply);
    }, signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'queued');
    const first = await getOrCreateMemory(scopeOf(f), {}, f.adapter);
    assert.ok(first.apresentacaoFeitaEm);
    assert.deepEqual(first.perguntasFeitas, []);
    assert.equal(first.resumo, null);
    assert.equal(await claimAliceAutonomousTurn(f.adapter), null);
    f.state.clock = new Date(f.state.clock.getTime() + 3_000);
    await f.pg.query(`UPDATE "AliceAutonomousTurn" SET "availableAt"=clock_timestamp()-interval '1 second' WHERE id=$1`, [f.claim.turn.id]);
    const next = await claimAliceAutonomousTurn(f.adapter);
    assert.equal(await processAliceAutonomousTurn(next, {}, deps), 'sent');
    assert.deepEqual(f.state.sends, reply.resposta);
    assert.equal(f.state.generations, 1);
    const final = await getOrCreateMemory(scopeOf(f), {}, f.adapter);
    assert.deepEqual(final.perguntasFeitas, ['primeira_vez']);
    assert.equal(final.resumo, reply.memoria.resumo);
    assert.equal((await f.readTurn()).inputTokens, 100);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

const fearReply = 'É normal ter esse receio. É importante tirar essa dúvida antes.\n\nPode haver algum desconforto, que varia de pessoa para pessoa. A profissional avalia seu histórico e orienta sobre o procedimento e os cuidados.\n\nA avaliação é gratuita e sem compromisso. Você decide com calma, só se se sentir segura.\n\nSe quiser, prefere durante a semana ou no sábado?';

test("medo geral tem acolhimento, mas pressão, garantia e condição de saúde nunca são enviados", async (t) => {
  for (const [text, reply, expected, calls] of [
    ['Tenho medo de agulha', fearReply, 'sent', 1],
    ['E se der reação?', fearReply, 'sent', 1],
    ['Tenho medo', `${fearReply}\n\nNão tem risco.`, 'needs_human', 1],
    ['Tenho medo', `${fearReply}\n\nVale aproveitar enquanto a condição estiver disponível.`, 'needs_human', 1],
    ['Uso medicação e tenho medo', fearReply, 'needs_human', 0],
    ['Tenho pressão alta e medo de agulha', fearReply, 'needs_human', 0],
    ['Estou grávida e tenho receio', fearReply, 'needs_human', 0],
    ['Já tive uma reação com aplicação anterior, tenho medo', fearReply, 'needs_human', 0],
  ]) await t.test(text + expected, async () => {
    enableMemory();
    const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
    try {
      await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`, [text]);
      const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
        async () => { f.state.generations++; return providerResponse(structuredOutput({ resposta: [reply] })); }, signal) };
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), expected);
      assert.equal(f.state.generations, calls);
      if (expected === 'sent') assert.deepEqual(f.state.sends, [reply]);
      else assert.deepEqual(f.state.sends, []);
      if (calls) assert.equal((await f.readTurn()).inputTokens, 100);
    } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
  });
});

test("falha após início de HTTP não prova apresentação nem permite reenvio da resposta", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    f.state.failSend = true;
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
      async () => providerResponse(structuredOutput({ resposta: ['Sou a Alice, assistente virtual da Virtuosa.'] })), signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'uncertain');
    const memory = await getOrCreateMemory(scopeOf(f), {}, f.adapter);
    assert.equal(memory.apresentacaoFeitaEm, null);
    assert.equal(memory.ultimaMensagemAliceEm, null);
    assert.equal(memory.resumo, null);
    assert.equal(await claimAliceAutonomousTurn(f.adapter), null);
    assert.equal(f.state.sends.length, 1);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("retorno por anúncio após avaliação antiga não confirmada responde sobre o preço sem alterar a agenda", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.query(`INSERT INTO "Agendamento" VALUES
      ('antiga','SBC','5511900001234','Avaliação','nao_confirmou',NOW()-interval '17 days',NOW()-interval '17 days'+interval '30 minutes'),
      ('cancelada','SBC','5511900001234','Avaliação','desmarcou',NOW()+interval '1 day',NOW()+interval '2 days'),
      ('outra-unidade','Osasco','5511900001234','Avaliação','confirmado',NOW()+interval '1 day',NOW()+interval '2 days')`);
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName")
      VALUES ('intro','conversation-a','intro',TRUE,'Sou a Alice, atendente da Virtuosa.','sent',NOW()-interval '20 days','Alice')`);
    await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Vim pelo LIPO LASER 699,00. Gostaria de mais informações.' WHERE id='source-a'`);
    const resposta = 'O valor dessa campanha é R$ 699,00 por região.';
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => {
      assert.equal(context.prompt.DADOS_AGENDA_ATUAIS, null);
      return generateAliceAutonomousReply(context, async () => providerResponse(structuredOutput({ resposta: [resposta] })), signal);
    } };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'sent');
    assert.deepEqual(f.state.sends, [resposta]);
    assert.equal((await f.pg.query('SELECT count(*)::int AS n FROM "Agendamento"')).rows[0].n, 3);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("avaliação já iniciada continua protegida até o término", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.query(`INSERT INTO "Agendamento" VALUES
      ('agora','SBC','5511900001234','Avaliação','confirmado',NOW()-interval '10 minutes',NOW()+interval '20 minutes'),
      ('futura','SBC','5511900001234','Avaliação','pendente',NOW()+interval '1 day',NOW()+interval '2 days')`);
    const context = await loadAliceAutonomousContext(f.claim.turn, f.adapter, f.state.clock);
    assert.equal(context.memoryRuntime.guard.appointment.state, 'CONFIRMADO');
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("agendamento atual surgindo durante geração bloqueia preço e falha fechada não apaga seu custo", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
      async () => {
        await f.pg.query(`INSERT INTO "Agendamento" VALUES ('appointment','SBC','5511900001234','Avaliação','confirmado',NOW()+interval '1 day',NOW()+interval '1 day 30 minutes')`);
        return providerResponse(structuredOutput({ resposta: ['O valor é R$ 699,00.'] }));
      }, signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'needs_human');
    assert.deepEqual(f.state.sends, []);
    assert.equal((await f.readTurn()).inputTokens, 100);
    assert.equal((await f.readTurn()).error, 'price_after_booking');
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("complemento que virou apenas reapresentação é descartado sem apagar o primeiro envio concluído", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
      async () => providerResponse(structuredOutput({ resposta: ['Sou a Alice, assistente virtual da Virtuosa.', 'Me chamo Alice, da Clínica Virtuosa.'] })), signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'queued');
    await f.pg.query(`UPDATE "AliceAutonomousTurn" SET "availableAt"=NOW()-interval '1 second' WHERE id=$1`, [f.claim.turn.id]);
    const next = await claimAliceAutonomousTurn(f.adapter);
    assert.equal(await processAliceAutonomousTurn(next, {}, deps), 'sent');
    assert.equal((await f.readTurn()).status, 'sent');
    assert.equal(f.state.sends.length, 1);
    assert.equal((await f.readChat()).unreadCount, 0, "o primeiro balão já aceito concluiu o atendimento");
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("turno preparado antes do deploy conserva o envio protegido sem gerar ou inventar um resumo", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const messages = ['Sou a Alice, assistente virtual da Virtuosa.'];
    await f.pg.query(`UPDATE "AliceAutonomousTurn" SET "messagesJson"=$1::jsonb WHERE id=$2`, [JSON.stringify(messages), f.claim.turn.id]);
    f.claim.turn.messagesJson = messages;
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext }), 'sent');
    assert.equal(f.state.generations, 0);
    const memory = await getOrCreateMemory(scopeOf(f), {}, f.adapter);
    assert.equal(memory.resumo, null);
    assert.ok(memory.apresentacaoFeitaEm);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("Osasco usa memória e agenda local, preserva a origem e não apresenta a Alice novamente", async () => {
  const { readFile } = await import("node:fs/promises");
  const { LEADS_OSASCO_INSTANCE_ID: instanceId } = await import("../src/lib/ai-assistant/autonomy/unit-window.ts");
  const { buildAliceStructuredRequest } = await import("../src/lib/alice/structured-request.ts");
  const { sbcConversationPresentation } = await import("../src/lib/ai-assistant/conversation-presentation.ts");
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  const scope = { conversationId: f.claim.turn.conversationId, instanceId, unidade: "Osasco" };
  const migration = async name => f.pg.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
  try {
    await migration("20261205020000_alice_osasco_weekends");
    await migration("20261212163000_alice_memory_osasco");
    await migration("20261212163000_alice_memory_osasco");
    await f.pg.query('INSERT INTO "WhatsAppInstance" (id,unit) VALUES ($1,$2)', [instanceId, "Osasco"]);
    await f.pg.query('UPDATE "WhatsAppConversation" SET "instanceId"=$1 WHERE id=$2', [instanceId, scope.conversationId]);
    await f.pg.query('UPDATE "AliceAutonomousTurn" SET "instanceId"=$1,unit=$2', [instanceId, "Osasco"]);
    Object.assign(f.claim.turn, { instanceId, unit: "Osasco" });
    f.state.clock = new Date("2026-12-12T18:00:00Z");
    await f.pg.exec(`
      UPDATE "WhatsAppMessage" SET body='Quero volume',timestamp='2026-12-12 17:59' WHERE id='source-a';
      INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
        ('old','conversation-a','old',false,'preenchimento facial','received','2026-08-01',NULL),
        ('ad','conversation-a','ad',false,'Quero mais informações sobre os GLÚTEOS PERFEITOS!','received','2026-12-12 17:55',NULL),
        ('intro','conversation-a','intro',true,'Olá! Sou a Alice, assistente virtual da Clínica Virtuosa. O que mais te incomoda hoje?', 'sent','2026-12-12 17:56','Alice')`);
    f.adapter.client.findMany = async () => [{ name: "Cliente Teste", campaignName: "Preenchimento facial", phone: "5511900001234" }];
    f.adapter.agendamento = { findMany: async ({ where }) => {
      assert.equal(where.unit, "Osasco");
      return [{ startTime: new Date("2026-12-14T13:00Z"), endTime: new Date("2026-12-14T13:40Z") }];
    } };
    const load = () => loadAliceAutonomousContext(f.claim.turn, f.adapter, f.state.clock);
    delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED;
    const legacy = await load();
    assert.equal(sbcConversationPresentation(legacy.prompt).introduced, true);
    assert.equal(legacy.handoffReason, null);
    await f.pg.query('UPDATE "WhatsAppMessage" SET body=$1 WHERE id=$2', ["Agora quero saber sobre o Botox", "ad"]);
    const spontaneous = await load();
    assert.equal(spontaneous.handoffReason, null);
    assert.equal(spontaneous.prompt.CAMPANHA, "Botox");
    assert.equal(spontaneous.prompt.ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE, false);
    assert.equal(spontaneous.originCampaignName, "Preenchimento facial");
    await f.pg.query('UPDATE "WhatsAppMessage" SET body=$1 WHERE id=$2', ["Quero mais informações sobre os GLÚTEOS PERFEITOS!", "ad"]);
    enableMemory();
    const context = await load();
    assert.equal(context.handoffReason, null);
    assert.deepEqual(context.memoryRuntime.scope, scope);
    assert.equal(context.prompt.CAMPANHA, "Glúteo Perfeito");
    assert.equal(context.prompt.CONTROLES_CONTINUIDADE_ALICE.presentationAt, "2026-12-12T17:56:00.000Z");
    assert.ok(context.prompt.HORARIOS_OSASCO.length);
    assert.ok(!context.prompt.HORARIOS_OSASCO.includes("2026-12-14T10:00"));
    assert.ok(!("HORARIOS_SBC" in context.prompt));
    const request = buildAliceStructuredRequest({ scope, prompt: context.prompt, schedulingRetry: true });
    assert.match(request.system, /CONTINUIDADE_CONVERSACIONAL_ALICE_V1/);
    assert.match(request.system, /Use apenas horários pontuais de HORARIOS_OSASCO/);
    assert.throws(() => buildAliceStructuredRequest({ scope: { ...scope, unidade: "SBC" }, prompt: context.prompt }));
    const deps = { ...f.deps, database: { ...f.deps.database, client: f.adapter.client, agendamento: f.adapter.agendamento },
      validate: async () => true, loadContext: loadAliceAutonomousContext,
      generate: (ctx, _, signal) => generateAliceAutonomousReply(ctx, async () => providerResponse(structuredOutput({
        seApresentouNestaResposta: true, resposta: ["Olá! Sou a Alice, da Virtuosa.", "Você prefere um ganho de volume médio ou grande?"],
        memoria: { resumo: "Quer volume.", queixaPrincipal: "Volume", procedimentoInteresse: "Glúteos Perfeitos" },
      })), signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), "sent");
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /volume médio ou grande/);
    assert.doesNotMatch(f.state.sends[0], /sou a Alice/i);
    const memory = await getOrCreateMemory(scope, {}, f.adapter);
    assert.equal(memory.queixaPrincipal, "Volume");
    assert.equal(memory.campanhaOrigem, "Preenchimento facial");
    assert.equal((await f.pg.query(`SELECT unit FROM "AuditLog" WHERE action='alice_output_guard'`)).rows[0].unit, "Osasco");
    await assert.rejects(getOrCreateMemory({ ...scope, unidade: "SBC" }, {}, f.adapter), { code: "invalid_scope" });
    await assert.rejects(f.pg.exec(`UPDATE "LeadMemory" SET unidade='SCS'`), /LeadMemory_unidade_check/);
  } finally {
    delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED;
    await f.pg.close();
  }
});

test("piloto de abertura curta no anúncio de R$ 699 de SBC registra a exposição e aguarda o lead", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.exec(`UPDATE "AppSetting" SET "createdAt"=now()-interval '1 day' WHERE key='sbc_alice_returns_v1'`);
    await f.pg.exec(`UPDATE "WhatsAppMessage" SET body='Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?' WHERE id='source-a'`);
    f.deps.loadContext = loadAliceAutonomousContext;
    const context = await f.deps.loadContext(f.claim.turn, f.adapter, f.state.clock);
    const { sbcLipoTrial } = await import("@/lib/ai-assistant/autonomy/sbc-return-policy");
    assert.equal(sbcLipoTrial(context), "short", context.prompt.CAMPANHA);
    f.deps.schedule = async () => assert.fail("Abertura não pede reserva");
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "sent", (await f.readTurn()).error);
    assert.equal(f.state.generations,0);
    assert.equal(f.state.sends.length,1);
    assert.match(f.state.sends[0],/Alice.*699,00 por sessão e por região.*Qual região/u);
    assert.deepEqual((await f.pg.query('SELECT state,variant,topic FROM "AliceSbcReturn"')).rows,
      [{state:"pending",variant:"short",topic:"interest"}]);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("controle de Lipo Laser mantém a geração em duas partes e conta o prazo após a pergunta", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, {
    memory: true,
    beforeClaim: pg => pg.exec(`
      INSERT INTO "WhatsAppConversation" (id,"instanceId","aiMode","lastInboundAt")
        SELECT 'trial-1',"instanceId","aiMode","lastInboundAt" FROM "WhatsAppConversation" WHERE id='conversation-a';
      UPDATE "WhatsAppMessage" SET "conversationId"='trial-1', body='Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?' WHERE id='source-a';
      UPDATE "AliceAutonomousTurn" SET "conversationId"='trial-1' WHERE id='turn-a';
      UPDATE "AppSetting" SET "createdAt"=now()-interval '1 day' WHERE key='sbc_alice_returns_v1';
    `),
  });
  try {
    const reply = structuredOutput({ resposta: ["Olá! Sou a Alice, da Virtuosa.", "Qual região mais te incomoda hoje?"] });
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext,
      generate: (context, _, signal) => generateAliceAutonomousReply(context, async () => providerResponse(reply), signal) };
    const result = async () => (await f.pg.query('SELECT variant, state, "outboundId", "exposedAt", "dueAt" FROM "AliceSbcReturn"')).rows[0];
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), "queued", (await f.readTurn()).error);
    const exposure = await result();
    assert.equal(exposure.variant, "control");
    assert.equal(exposure.state, "observed");
    assert.equal(exposure.dueAt, null);
    f.state.clock = new Date(+f.state.clock + 3000);
    await f.pg.query(`UPDATE "AliceAutonomousTurn" SET "availableAt"=clock_timestamp()-interval '1 second'`);
    const next = await claimAliceAutonomousTurn(f.adapter);
    assert.equal(await processAliceAutonomousTurn(next, {}, deps), "sent");
    assert.deepEqual(f.state.sends, reply.resposta);
    const row = await result();
    assert.equal(row.variant, "control");
    assert.equal(row.state, "pending");
    assert.equal(row.outboundId, "provider-fixture-2");
    assert.deepEqual(row.exposedAt, exposure.exposedAt);
    assert.equal(+row.dueAt - +row.exposedAt, 7203000);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("abertura do anúncio seguida de Endereço em SBC usa a localização oficial e continua sem agendar", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.exec(`UPDATE "WhatsAppMessage" SET body='Endereço' WHERE id='source-a';
      INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,type,timestamp,"createdAt",status)
      SELECT 'ad', "conversationId",'ad', false, 'Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?', 'text',
      timestamp-interval '22 seconds',"createdAt"-interval '22 seconds','delivered' FROM "WhatsAppMessage" WHERE id='source-a'`);
    f.deps.loadContext = loadAliceAutonomousContext;
    f.deps.schedule = async () => assert.fail("Um endereço não autoriza reserva");
    const result = await processAliceAutonomousTurn(f.claim, {}, f.deps);
    assert.equal(result, "sent", (await f.readTurn()).error);
    assert.equal(f.state.generations, 0);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /Alice[\s\S]+Nações Unidas, 30[\s\S]+https:\/\/[\s\S]+Lipo Laser[\s\S]+região/i);
    assert.doesNotMatch(f.state.sends[0], /reservad|agendad|confirmad|Osasco/i);
    assert.equal((await f.readChat()).aiMode, "agent");
    assert.equal((await f.pg.query('SELECT * FROM "AliceSbcReturn" WHERE variant IS NOT NULL')).rows.length, 0);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("se a geração afirmar reserva sem prova, SBC descarta o texto e pergunta a preferência somente no pedido simples", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.exec(`UPDATE "WhatsAppMessage" SET body='Quero agendar uma avaliação' WHERE id='source-a'`);
    f.deps.loadContext = loadAliceAutonomousContext;
    const generate = f.deps.generate;
    f.deps.generate = async ctx => ({ ...await generate(ctx), needsHuman:true, messages:[], generationFailure:"unproven_booking" });
    f.deps.schedule = async () => assert.fail("Sem escolha de horário");
    const result = await processAliceAutonomousTurn(f.claim, {}, f.deps);
    assert.equal(result, "sent", (await f.readTurn()).error);
    assert.equal(f.state.generations, 1);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /dia.*período/i);
    assert.doesNotMatch(f.state.sends[0], /reservad|agendad|confirmad|\d{1,2}h/i);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("SBC oferece janeiro após duas mensagens sem antecipar a reserva", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    f.state.clock = new Date("2026-12-15T18:10:00Z");
    f.deps.loadContext = loadAliceAutonomousContext;
    f.deps.schedule = async () => assert.fail("A cliente só escolheu a semana");
    f.deps.generate = async () => assert.fail("A grade fornece as opções");
    f.claim.turn.attempts = 2;
    f.claim.turn.generationStartedAt = new Date("2026-12-15T17:58:40Z");
    f.claim.turn.usageRecorded = true;
    await f.pg.exec(`UPDATE "AliceAutonomousTurn" SET attempts=2,"generationStartedAt"='2026-12-15 17:58:40',"usageRecorded"=true WHERE id='turn-a';
      UPDATE "WhatsAppMessage" SET body='Na segunda semana de janeiro pois vou viajar',
        timestamp='2026-12-15 17:58:32', "createdAt"='2026-12-15 17:58:32' WHERE id='source-a';
      UPDATE "WhatsAppConversation" SET "lastInboundAt"=(SELECT timestamp FROM "WhatsAppMessage" WHERE id='source-a');
      INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
      ('prompt','conversation-a','prompt',TRUE,'A avaliação precisa ser presencial. Se quiser, já adianta se tem algum dia em janeiro que fica mais tranquilo para você!', 'read','2026-12-15 17:57:00','Alice'),
      ('ok','conversation-a','ok',FALSE,'Tá ótimo','read','2026-12-15 17:58:20',NULL);`);
    const result = await processAliceAutonomousTurn(f.claim, {}, f.deps);
    assert.equal(result, "sent", (await f.readTurn()).error);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /11\/01\/2027.*12\/01\/2027/s);
    assert.doesNotMatch(f.state.sends[0], /reservad|agendad|confirmad|\/12\/2026/i);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

const priorConcern = "Quero tratar o abdômen, devido à gravidez não voltou e também me incomodam os glúteos.";
const evaluationQuestion = "Posso ir sexta pela manhã pra fazer a avaliação gratuita????";
const evaluationClock = new Date("2026-12-14T17:14:30.000Z");
async function clinicalFixture() {
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  enableMemory();
  f.state.clock = new Date(evaluationClock);
  f.deps.loadContext = loadAliceAutonomousContext;
  f.deps.schedule = async () => assert.fail("Não pode reservar nem indicar um tratamento");
  f.deps.generate = async () => assert.fail("Não precisa de inferência para a resposta administrativa");
  await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1,timestamp=$2,"createdAt"=$2 WHERE id='source-a'`,
    [priorConcern,new Date(+evaluationClock-15000)]);
  await f.pg.exec(`UPDATE "WhatsAppConversation" SET "lastInboundAt"=(SELECT timestamp FROM "WhatsAppMessage" WHERE id='source-a');
    INSERT INTO "Agendamento" (unit,"startTime","endTime",status) VALUES ('SBC','2026-12-18 14:00','2026-12-18 15:00','pendente');`);
  return f;
}

async function addEvaluationRequest(f,body) {
  const { enqueueAliceTurnInTransaction } = await import('../src/lib/ai-assistant/autonomy/queue.ts');
  f.state.clock = new Date(+evaluationClock+105000);
  const time = new Date(+f.state.clock-15000);
  await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",type,status,body,timestamp,"createdAt")
    VALUES ('evaluation','conversation-a','inbound-2',false,'text','received',$1,$2,$2)`,[body,time]);
  await f.pg.query('UPDATE "WhatsAppConversation" SET "lastInboundAt"=$1',[time]);
  return enqueueAliceTurnInTransaction({conversationId:"conversation-a",instanceId:f.claim.turn.instanceId,
    sourceMessageId:"evaluation",origin:"inbound",trackUnanswered:true},f.adapter,new Date(+evaluationClock-60000),f.state.clock);
}

test("SBC esclarece devido à gravidez e atende o pedido separado de sexta de manhã sem liberar o procedimento", async () => {
  const f = await clinicalFixture();
  try {
    assert.equal(await processAliceAutonomousTurn(f.claim,{},f.deps),"needs_human");
    assert.match(f.state.sends[0] || "", /gestação anterior/, (await f.readTurn()).error);
    assert.equal((await f.readChat()).aiMode,"manual");
    const queued = await addEvaluationRequest(f,evaluationQuestion);
    assert.equal(queued.queued,true,queued.reason);
    await f.pg.exec(`UPDATE "AliceAutonomousTurn" SET "availableAt"=NOW() WHERE status='queued'`);
    const next = await claimAliceAutonomousTurn(f.adapter);
    assert.equal(await processAliceAutonomousTurn(next,{},f.deps),"needs_human");
    assert.equal(f.state.sends.length,2);
    assert.match(f.state.sends[1],/18\/12.*10h/);
    assert.doesNotMatch(f.state.sends[1],/10h30|11h|confirmad|reservad|liberad|agendad|indicado/i);
    assert.equal((await f.readChat()).aiMode,"manual");
    assert.equal((await f.pg.query('SELECT "escalarHumano" FROM "LeadMemory"')).rows[0].escalarHumano,true);
    assert.equal((await f.pg.query('SELECT * FROM "Agendamento"')).rows.length,1);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("SBC mantém controle humano após intervenção, gravidez atual ou pergunta clínica misturada com horário",async()=>{
  for (const scenario of ['operator','current','mixed','symptom']) {
    const f = await clinicalFixture();
    try {
      if (scenario === 'symptom') await f.pg.exec(`UPDATE "WhatsAppMessage" SET body='Estou com muita dor devido à gravidez' WHERE id='source-a'`);
      if (scenario === 'current') await f.pg.exec(`UPDATE "WhatsAppMessage" SET body='Estou grávida. Posso fazer o procedimento?' WHERE id='source-a'`);
      await processAliceAutonomousTurn(f.claim,{},f.deps);
      if(scenario==='operator') await f.pg.exec(`UPDATE "WhatsAppConversation" SET "aiModeUpdatedBy"='operadora'`);
      const body = evaluationQuestion + (scenario==='mixed' ? " E fazer o procedimento amamentando?" : "");
      assert.equal((await addEvaluationRequest(f,body)).queued,false,scenario);
      assert.equal((await f.readChat()).aiMode,"manual");
    } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
  }
});

test("triagem e pedido juntos em SBC priorizam o dia sem perder a revisão nem prometer vaga ocupada",async()=>{
  for(const full of [false,true]){
    const f = await clinicalFixture();
    try {
      await f.pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",body,status,timestamp,"createdAt",type)
        SELECT 'first',"conversationId",'first',false,$1,'received',timestamp-interval '5 seconds',"createdAt"-interval '5 seconds','text'
        FROM "WhatsAppMessage" WHERE id='source-a'`,[priorConcern.replace("à gravidez","a gravidez")]);
      await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`,[evaluationQuestion]);
      await f.pg.exec(`INSERT INTO "Agendamento"(unit,"startTime","endTime",status) VALUES
        ('Osasco','2026-12-18 13:00','2026-12-18 14:00','confirmado'),
        ('SBC','2026-12-18 13:00','2026-12-18 14:00','cancelado')`);
      if(full) await f.pg.exec(`UPDATE "Agendamento" SET "startTime"='2026-12-18 13:00' WHERE status='pendente'`);
      assert.equal(await processAliceAutonomousTurn(f.claim,{},f.deps),"needs_human");
      assert.equal(f.state.sends.length,1);
      assert.match(f.state.sends[0],full ? /outro dia/ : /18\/12.*10h/);
      assert.equal(f.state.handoffs.length,1);
      assert.equal((await f.readChat()).aiMode,"manual");
    } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
  }
});

test("SBC revalida mensagem e corrige somente formato uma vez antes de enviar", async t => {
  const flattened = fearReply.replaceAll("\n\n", " ");
  for (const [scenario, expected, calls, error] of [
    ["corrigido", "sent", 2, null],
    ["formato repetido", "needs_human", 2, "fear_format"],
    ["garantia na correção", "needs_human", 2, "fear_unsafe_claim"],
    ["pressão inicial", "needs_human", 1, "fear_pressure"],
    ["complemento na primeira geração", "skipped", 1, null],
    ["complemento na correção", "skipped", 2, null],
    ["manual durante a correção", "skipped", 2, "human_takeover"],
    ["erro de estrutura na correção", "needs_human", 2, "invalid_output"],
  ]) await t.test(scenario, async () => {
    enableMemory();
    const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
    try {
      await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Tenho medo de ficar exagerado' WHERE id='source-a'`);
      const generate = (context, _, signal) => generateAliceAutonomousReply(context, async (_url, options) => {
        const attempt = ++f.state.generations;
        if (scenario.startsWith("complemento") && attempt === calls) {
          await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp)
            VALUES ('next','conversation-a','next',FALSE,'Mais pra dar um pouco de volume e contorno','received',$1)`, [f.state.clock]);
        }
        if (attempt > 1) {
          assert.match(options.body, /CORRECAO_DE_FORMATO/);
          if (scenario === "manual durante a correção") await pauseAliceForHuman("conversation-a", f.adapter);
          if (scenario === "erro de estrutura na correção") return providerResponse("invalido");
        }
        const text = scenario === "pressão inicial" ? "Vale aproveitar enquanto a condição estiver disponível."
          : attempt === 1 || scenario === "formato repetido" || scenario === "complemento na correção" ? flattened
          : scenario === "garantia na correção" ? fearReply + " Não tem risco." : fearReply;
        return providerResponse(structuredOutput({ resposta: [text] }));
      }, signal);
      const status = await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext, generate });
      assert.equal(status, expected);
      assert.equal(f.state.generations, calls);
      assert.deepEqual(f.state.sends, expected === "sent" ? [fearReply] : []);
      const saved = await f.readTurn();
      assert.equal(saved.inputTokens, 100 * calls);
      if (error) assert.equal(saved.error, error);
      if (scenario.startsWith("complemento")) {
        assert.equal((await f.readChat()).aiMode, "agent");
        assert.equal(f.state.handoffs.length, 0);
      }
      if (scenario.startsWith("manual")) assert.equal((await f.readChat()).aiMode, "manual");
    } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
  });
});

test("SBC responde ao objetivo discreto em duas mensagens sem repetir a pergunta de volume", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
      ('ad','conversation-a','ad',FALSE,'Olá! Eu vim pelo GLÚTEOS PERFEITOS, gostaria de saber mais sobre isso.','received',$1::timestamp - interval '10 hours',NULL),
      ('intro','conversation-a','intro',TRUE,'Olá! Sou a Alice, da Clínica Virtuosa. O que mais te incomoda?','read',$1::timestamp - interval '9 hours','Alice'),
      ('goal','conversation-a','goal',FALSE,'Afundamento lateral e volume que não tenho','received',$1::timestamp - interval '10 minutes',NULL),
      ('level','conversation-a','level',TRUE,'Você busca um ganho de volume médio ou grande, mais marcante?','read',$1::timestamp - interval '9 minutes','Alice'),
      ('part','conversation-a','part',FALSE,'Não muito exagerado','received',$1::timestamp - interval '45 seconds',NULL)`, [f.state.clock]);
    await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Mais pra dá um pouco de volume e contorno' WHERE id='source-a'`);
    f.adapter.client.findMany = async () => [{ phone: "5511900001234", campaignName: "Glúteo Perfeito" }];
    let promptSent = "";
    const answer = "Entendi, você busca um pouco de volume e contorno, com um efeito discreto. Quer que eu confira os horários para uma avaliação gratuita?";
    const generate = (context, _, signal) => generateAliceAutonomousReply(context, async (_url, options) => {
      f.state.generations++;
      promptSent = options.body;
      return providerResponse(structuredOutput({ resposta: [answer], memoria: { resumo: "Preferência discreta.", nivelResultado: "NATURAL" } }));
    }, signal);
    const result = await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext, generate });
    assert.equal(result, "sent");
    assert.match(promptSent, /já descreveu o volume desejado/);
    assert.doesNotMatch(promptSent, /ACOLHIMENTO_SEM_PRESSAO/);
    assert.deepEqual(f.state.sends, [answer]);
    assert.equal(f.state.generations, 1);
    assert.equal((await f.readChat()).aiMode, "agent");
    assert.equal((await getOrCreateMemory(scopeOf(f), {}, f.adapter)).nivelResultado, "NATURAL");
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test("descarta a proposta que sugere outra unidade sem gravar fatos nem disparar o complemento", async () => {
  enableMemory();
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    const deps = { ...f.deps, loadContext: loadAliceAutonomousContext, generate: (context, _, signal) => generateAliceAutonomousReply(context,
      async () => providerResponse(structuredOutput({
        resposta: ["Posso ajudar com a avaliação.", "Prefere São Bernardo ou Osasco?"],
        memoria: { resumo: "A cliente escolheu Osasco." },
      })), signal) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), "sent", (await f.readTurn()).error);
    assert.equal(f.state.sends.length, 1);
    assert.match(f.state.sends[0], /Este canal atende apenas a unidade de São Bernardo do Campo/);
    assert.doesNotMatch(f.state.sends[0], /Osasco/);
    assert.equal((await getOrCreateMemory(scopeOf(f), {}, f.adapter)).resumo, null);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});
