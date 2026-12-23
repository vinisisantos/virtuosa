import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { runnerFixture } from './fixtures/alice-autonomy-runner.mjs';
import { insertTurn } from './fixtures/alice-autonomy-database.mjs';
import { structuredOutput } from './fixtures/alice-structured-output.mjs';
import { claimAliceAutonomousTurn } from '../src/lib/ai-assistant/autonomy/queue.ts';
import { buildSbcEvaluationOptions } from '../src/lib/ai-assistant/sbc-scheduling-policy.ts';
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
const { prepareAliceAudioTurn } = await import('../src/lib/alice/audio/prepare.ts');
const { loadAliceAutonomousContext } = await import('../src/lib/ai-assistant/autonomy/context.ts');
const { processAliceAutonomousTurn } = await import('../src/lib/ai-assistant/autonomy/runner.ts');
const { pauseAliceForHuman } = await import('../src/lib/ai-assistant/autonomy/queue.ts');
const { recoverAliceAutonomousTurns } = await import('../src/lib/ai-assistant/autonomy/queue.ts');
const { selectSbcSchedulingExchange } = await import('../src/lib/ai-assistant/sbc-scheduling-exchange.ts');
const { aliceAudioTranscripts } = await import('../src/lib/alice/audio/history.ts');
const { readAlicePrivateAudio, inspectAliceAudio } = await import('../src/lib/alice/audio/media.ts');
const { transcribeAliceAudio } = await import('../src/lib/alice/audio/provider.ts');

function wav(seconds = 1) {
  const bytes = Buffer.alloc(44 + 8000 * 2 * seconds);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

async function fixture() {
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  await f.pg.exec(readFileSync(new URL('../prisma/migrations/20261109180000_alice_audio_transcription/migration.sql', import.meta.url), 'utf8'));
  await f.pg.query(`UPDATE "AppSetting" SET value=$1 WHERE key='alice_audio_sbc_v1'`, [JSON.stringify({ enabled: true, activatedAt: new Date(f.state.clock.getTime() - 60000).toISOString() })]);
  await f.pg.exec(`UPDATE "WhatsAppMessage" SET type='audio',body='',"mediaMimeType"='audio/wav',"mediaUrl"='https://fixture.private.blob.vercel-storage.com/whatsapp/conversation-a/inbound/source-a' WHERE id='source-a'`);
  const state = { requests: 0 };
  const dependencies = { readAudio: async () => wav(), transcribe: async () => {
    state.requests++; return { text: 'Vim pelo LIPO LASER e quero tratar o abdômen.', languages: [{ code: 'pt' }] };
  } };
  return { ...f, audio: state, dependencies };
}

test('áudio novo de SBC vira contexto privado reutilizável, sem alterar a mensagem original', async () => {
  const f = await fixture(); process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = 'true';
  try {
    assert.equal(await prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies), 'prepared');
    assert.equal(await prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies), 'ready');
    const context = await loadAliceAutonomousContext(f.claim.turn, f.adapter, f.state.clock);
    assert.equal(context.handoffReason, null);
    assert.match(JSON.stringify(context.prompt), /quero tratar o abdômen/);
    assert.equal(context.source.id, 'source-a');
    assert.equal(f.audio.requests, 1);
    const original = await f.adapter.whatsAppMessage.findFirst({ where: { id: 'source-a' } });
    assert.equal(original.type, 'audio'); assert.equal(original.body, '');
    assert.deepEqual(f.state.sends, []);
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
});

test('áudio fora de limite ou sem compreensão vai para equipe sem geração nem repetição paga', async () => {
  for (const failure of ['size', 'duration', 'silence', 'timeout']) {
    const f = await fixture();
    try {
      if (failure === 'size') f.dependencies.readAudio = async () => new Uint8Array(8 * 1024 * 1024 + 1);
      if (failure === 'duration') f.dependencies.readAudio = async () => wav(301);
      if (failure === 'silence') f.dependencies.transcribe = async () => { f.audio.requests++; return { text: '', languages: [] }; };
      if (failure === 'timeout') f.dependencies.transcribe = async () => { f.audio.requests++; throw new Error('api timeout with sensitive body'); };
      const deps = { ...f.deps, prepareAudio: (turn, db, now) => prepareAliceAudioTurn(turn, db, now, f.dependencies) };
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'needs_human', failure);
      await prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies);
      assert.equal(f.audio.requests, ['silence', 'timeout'].includes(failure) ? 1 : 0);
      assert.equal(f.state.generations, 0); assert.deepEqual(f.state.sends, []);
    } finally { await f.pg.close(); }
  }
});

test('pausa humana durante transcrição impede qualquer resposta e conserva apenas a transcrição privada', async () => {
  const f = await fixture();
  try {
    f.dependencies.transcribe = async () => {
      await pauseAliceForHuman('conversation-a', f.adapter);
      return { text: 'Quero saber do Lipo Laser.', languages: [{ code: 'pt' }] };
    };
    const deps = { ...f.deps, prepareAudio: (turn, db, now) => prepareAliceAudioTurn(turn, db, now, f.dependencies) };
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, deps), 'skipped');
    assert.deepEqual(f.state.sends, []); assert.equal(f.state.generations, 0);
  } finally { await f.pg.close(); }
});

test('não transcreve mídia antiga nem de outra instância ou após desligar a ativação', async () => {
  for (const scenario of ['old', 'other', 'disabled']) {
    const f = await fixture();
    try {
      if (scenario === 'old') await f.pg.exec(`UPDATE "WhatsAppMessage" SET timestamp=NOW()-interval '2 days',"createdAt"=NOW()-interval '2 days' WHERE id='source-a'`);
      if (scenario === 'disabled') await f.pg.exec(`UPDATE "AppSetting" SET value='{"enabled":false}' WHERE key='alice_audio_sbc_v1'`);
      const turn = scenario === 'other' ? { ...f.claim.turn, instanceId: 'instance-b' } : f.claim.turn;
      assert.equal(await prepareAliceAudioTurn(turn, f.adapter, f.state.clock, f.dependencies), scenario === 'other' ? 'ready' : 'review');
      assert.equal(f.audio.requests, 0);
    } finally { await f.pg.close(); }
  }
});

test('escolha por voz conserva a fonte interna e permite agendar somente com transcrição verificada', async () => {
  const f = await fixture();
  try {
    const candidates = buildSbcEvaluationOptions(f.state.clock);
    const date = candidates.find(slot => candidates.filter(other => other.slice(0, 10) === slot.slice(0, 10)).length >= 3).slice(0, 10);
    const choices = candidates.filter(slot => slot.startsWith(date)).slice(0, 3);
    const [year, month, day] = date.split('-');
    const clock = slot => slot.slice(11).replace(':00', 'h').replace(':', 'h');
    const source = await f.adapter.whatsAppMessage.findFirst({ where: { id: 'source-a' } });
    const offerTime = new Date(source.timestamp.getTime() - 40000);
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe","respondedByName",body,status,timestamp)
      VALUES ('offer','conversation-a','offer',TRUE,'Alice',$1,'sent',$2)`,
    [`Em ${day}/${month}/${year} tenho ${choices.map(clock).join(' ou ')}. Qual prefere?`, offerTime]);
    f.dependencies.transcribe = async () => ({ text: `Às ${clock(choices[1])}`, languages: [{ code: 'pt' }] });
    assert.equal(await prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies), 'prepared');
    const context = await loadAliceAutonomousContext(f.claim.turn, f.adapter, f.state.clock);
    const choice = selectSbcSchedulingExchange(context.messages, f.state.clock);
    assert.equal(choice.reply.id, 'source-a'); assert.equal(choice.slot, choices[1]);
    assert.equal(selectSbcSchedulingExchange(context.messages.map((m) => ({ ...m, audioTranscribed: false })), f.state.clock).slot, null);
  } finally { await f.pg.close(); }
});

test('repetição simultânea não transcreve duas vezes e leitura de outra conversa/caixa não revela conteúdo', async () => {
  const f = await fixture();
  try {
    const results = await Promise.all([prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies),
      prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies)]);
    assert.equal(results.filter(result => result === 'prepared').length, 1);
    assert.equal(f.audio.requests, 1);
    assert.equal((await aliceAudioTranscripts('conversation-b', f.claim.turn.instanceId, ['source-a'], f.adapter)).size, 0);
    assert.equal((await aliceAudioTranscripts('conversation-a', 'instance-b', ['source-a'], f.adapter)).size, 0);
    await f.pg.exec(`UPDATE "WhatsAppMessage" SET status='deleted' WHERE id='source-a'`);
    assert.equal((await aliceAudioTranscripts('conversation-a', f.claim.turn.instanceId, ['source-a'], f.adapter)).size, 0);
  } finally { await f.pg.close(); }
});

test('mídia privada correta e duração real Ogg/Opus são exigidas antes de chamar o fornecedor', async () => {
  for (const mediaUrl of ['http://127.0.0.1/private', 'https://example.com/audio.ogg',
    'https://fixture.private.blob.vercel-storage.com/whatsapp/other/inbound/source-a']) {
    await assert.rejects(readAlicePrivateAudio({ id: 'source-a', conversationId: 'conversation-a', mediaUrl, mediaSizeBytes: null }), /audio_private_media_unavailable/);
  }
  const bytes = readFileSync(new URL('./fixtures/alice-audio-synthetic.ogg', import.meta.url));
  const media = await inspectAliceAudio(bytes);
  assert.ok(media.durationMs > 3000 && media.durationMs < 15000);
  assert.equal(media.file.name, 'audio.ogg');
});

test('OpenAI recebe somente áudio e idiomas, com segredo server-side e sem repetição em erro HTTP', async () => {
  const previousKey = process.env.OPENAI_API_KEY, previousFetch = globalThis.fetch;
  process.env.OPENAI_API_KEY = 'synthetic-key-not-a-secret';
  let count = 0;
  globalThis.fetch = async (url, options) => {
    count++;
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-key-not-a-secret');
    assert.equal(options.body.get('model'), 'gpt-transcribe');
    assert.equal(options.body.get('languages[]'), 'pt');
    assert.equal(options.body.has('language'), false);
    return new Response('{}', { status: 429 });
  };
  try {
    await assert.rejects(transcribeAliceAudio(new File([wav()], 'audio.wav')), /audio_provider_http_429/);
    assert.equal(count, 1);
  } finally { globalThis.fetch = previousFetch; if (previousKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousKey; }
});

test('worker interrompido encerra o indicador de transcrição e exige equipe, sem reexecutar inferência', async () => {
  const f = await fixture();
  try {
    await f.pg.query(`INSERT INTO "AliceAudioTranscript" ("messageId","conversationId","instanceId","createdAt")
      VALUES ('source-a','conversation-a',$1,NOW()-interval '3 minutes')`, [f.claim.turn.instanceId]);
    await f.pg.exec(`UPDATE "AliceAutonomousTurn" SET "claimedAt"=NOW()-interval '3 minutes' WHERE id='turn-a'`);
    await recoverAliceAutonomousTurns(f.adapter, f.state.clock);
    const transcripts = await aliceAudioTranscripts('conversation-a', f.claim.turn.instanceId, ['source-a'], f.adapter);
    assert.equal(transcripts.get('source-a').status, 'failed');
    await prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies);
    assert.equal(f.audio.requests, 0);
  } finally { await f.pg.close(); }
});

test("falha do provedor em SBC pede texto uma única vez e preserva a Alice para a resposta", async () => {
  for (const preprocessed of [true,false]) {
    const f = await fixture();
    process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = 'true';
    try {
      f.dependencies.transcribe = async () => { f.audio.requests++; throw new Error('audio_provider_http_401'); };
      const deps = { ...f.deps, loadContext:loadAliceAutonomousContext,
        prepareAudio:(turn,db,now) => prepareAliceAudioTurn(turn,db,now,f.dependencies) };
      if (preprocessed) {
        await deps.prepareAudio(f.claim.turn,f.adapter,f.state.clock);
        const { transcribeStoredAliceAudio } = await import('../src/lib/alice/audio/transcribe.ts');
        assert.equal(await transcribeStoredAliceAudio({ id:"source-a",conversationId:"conversation-a" },
          f.claim.turn.instanceId,f.adapter,f.state.clock,f.dependencies), "ask_text");
      }
      const result = await processAliceAutonomousTurn(f.claim,{},deps);
      assert.equal(result,'sent',(await f.readTurn()).error);
      assert.equal((await f.readChat()).aiMode, 'agent');
      assert.equal(f.state.sends.length,1);
      assert.match(f.state.sends[0],/áudio.*por escrito/iu);
      assert.equal(f.state.generations,0);
      assert.equal(f.audio.requests,1);
      assert.equal(await deps.prepareAudio(f.claim.turn,f.adapter,f.state.clock),'ready');
      await processAliceAutonomousTurn(f.claim,{},deps);
      assert.equal(f.state.sends.length,1);
      assert.equal(f.audio.requests,1);
      if (preprocessed) {
        f.state.clock = new Date(+f.state.clock + 30000);
        await f.pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",type,status,body,timestamp,"createdAt")
          VALUES ('written','conversation-a','written',false,'text','received',$1,$2,$2)`,
          ['Nunca fiz Glúteos Perfeitos. Como funciona a aplicação, qual o produto e quanto tempo dura?', f.state.clock]);
        await f.pg.query(`UPDATE "WhatsAppConversation" SET "lastInboundAt"=$1 WHERE id='conversation-a'`,[f.state.clock]);
        await insertTurn(f.pg,{ id:"written-turn",sourceMessageId:"written",instanceId:f.claim.turn.instanceId });
        const next = await claimAliceAutonomousTurn(f.adapter);
        const answer = "A aplicação do Pump Glúteo é injetável. Em SBC, a estimativa é de 12 a 14 meses e varia de pessoa para pessoa.";
        deps.generate = async ctx => ({ ...await f.deps.generate(ctx), messages:[answer], proposal:structuredOutput({ resposta:[answer] }) });
        const resumed = await processAliceAutonomousTurn(next,{},deps);
        assert.equal(resumed,'sent',(await f.pg.query(`SELECT error FROM "AliceAutonomousTurn" WHERE id='written-turn'`)).rows[0].error);
        assert.equal(f.state.sends[1],answer);
        assert.equal(f.audio.requests,1);
      }
    } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
  }
});

test("um segundo áudio sem transcrição após o pedido de texto vai para revisão, sem insistência", async () => {
  const f = await fixture();
  try {
    f.dependencies.transcribe = async () => { throw new Error('audio_provider_http_401'); };
    await f.pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",type,status,body,"respondedByName",timestamp,"createdAt")
      SELECT 'prior',"conversationId",'prior',true,'text','sent',$1,'Alice',timestamp-interval '1 minute',timestamp-interval '1 minute'
      FROM "WhatsAppMessage" WHERE id='source-a'`, ['Não consegui entender o áudio. Pode me contar por escrito o que você gostaria de saber?']);
    const deps = { ...f.deps, loadContext:loadAliceAutonomousContext,
      prepareAudio:(turn,db,now) => prepareAliceAudioTurn(turn,db,now,f.dependencies) };
    assert.equal(await processAliceAutonomousTurn(f.claim,{},deps),'needs_human');
    assert.equal(f.state.sends.length,0);
    assert.equal(f.state.generations,0);
  } finally { await f.pg.close(); }
});

test("duas falhas técnicas consecutivas avisam o responsável de SBC uma vez até a recuperação", async () => {
  const f = await fixture();
  const owner = process.env.ALICE_OWNER_USER_ID;
  process.env.ALICE_OWNER_USER_ID = "owner";
  try {
    const { transcribeStoredAliceAudio } = await import('../src/lib/alice/audio/transcribe.ts');
    await f.pg.exec(`CREATE TABLE "User"(id text primary key, "isActive" boolean, role text, unit text, permissions jsonb);
      INSERT INTO "User" VALUES ('owner',true,'ADMINISTRADOR',null,null),('agent',true,'VENDEDOR','SBC','{"crm":true}');
      CREATE TABLE "Notification"(id text primary key, "userId" text, unit text, type text, title text, message text,
        icon text, link text, "isRead" boolean default false, "createdAt" timestamp default now())`);
    let i = 0;
    const send = async (code) => {
      const id = 'audio-'+(++i);
      await f.pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",type,status,body,timestamp,"createdAt")
        SELECT $1,"conversationId",$1,false,'audio','received','',timestamp,"createdAt" FROM "WhatsAppMessage" WHERE id='source-a'`,[id]);
      const deps = code ? { ...f.dependencies, transcribe: async () => { throw new Error(code); } } : f.dependencies;
      await transcribeStoredAliceAudio({ id,conversationId:"conversation-a" },f.claim.turn.instanceId,
        f.adapter,new Date(f.state.clock.getTime()+1000*i),deps);
      return (await f.pg.query('SELECT "userId",unit FROM "Notification"')).rows;
    };
    const fail = "audio_provider_http_401";
    const alert = { userId:"owner",unit:"SBC" };
    assert.deepEqual(await send(fail),[]);
    assert.deepEqual(await send("audio_unclear"),[]);
    assert.deepEqual(await send(fail),[]);
    assert.deepEqual(await send("audio_processing_failed"),[alert]);
    assert.deepEqual(await send(fail),[alert]);
    await send();
    assert.deepEqual(await send(fail),[alert]);
    assert.deepEqual(await send(fail),[alert,alert]);
  } finally {
    if (owner === undefined) delete process.env.ALICE_OWNER_USER_ID;
    else process.env.ALICE_OWNER_USER_ID = owner;
    await f.pg.close();
  }
});

test('áudio antigo já respondido pela equipe não conta como pendente, mesmo com status importado', async () => {
  for (const [status, expected] of [['SERVER_ACK', 'ready'], ['DELIVERY_ACK', 'ready'], ['READ', 'ready'], ['sent', 'ready'], ['pending', 'review'], ['failed', 'review']]) {
    const f = await fixture();
    try {
      const at = (minutes) => new Date(f.state.clock.getTime() - minutes * 60_000).toISOString();
      await f.pg.exec(`UPDATE "WhatsAppMessage" SET type='text',body='Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?',"mediaUrl"=NULL WHERE id='source-a'`);
      await f.pg.query(`INSERT INTO "WhatsAppMessage" SELECT (jsonb_populate_record(m, jsonb_build_object('id','audio-antigo','messageId','audio-antigo','type','audio','body','','timestamp',$1::text,'createdAt',$1::text))).* FROM "WhatsAppMessage" m WHERE id='source-a'`, [at(9000)]);
      await f.pg.query(`INSERT INTO "WhatsAppMessage" SELECT (jsonb_populate_record(m, jsonb_build_object('id','equipe-antiga','messageId','equipe-antiga','fromMe',true,'status',$2::text,'body','Aguardo seu retorno','timestamp',$1::text,'createdAt',$1::text))).* FROM "WhatsAppMessage" m WHERE id='source-a'`, [at(8000), status]);
      assert.equal(await prepareAliceAudioTurn(f.claim.turn, f.adapter, f.state.clock, f.dependencies), expected, status);
      assert.equal(f.audio.requests, 0);
    } finally { await f.pg.close(); }
  }
});
