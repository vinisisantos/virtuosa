import assert from "node:assert/strict";
import test from "node:test";
import { ALICE_AUTONOMY_INSTANCE_ID as leads } from "../src/lib/ai-assistant/autonomy/policy.ts";
import { aliceMayAttend, aliceOnlyInChosenConversations, autonomousUnit, COMERCIAL_SBC_CONFIG_KEY as configKey,
  COMERCIAL_SBC_INSTANCE_ID as comercial } from "../src/lib/ai-assistant/autonomy/unit-window.ts";
import { loadAliceAutonomyConfig } from "../src/lib/ai-assistant/autonomy/config.ts";
import { aliceAutonomyDispatchCommand } from "../src/lib/ai-assistant/autonomy/scheduler.ts";
import { claimAliceAutonomousTurn, enqueueAliceAutonomousTurn, pauseAliceForHuman } from "../src/lib/ai-assistant/autonomy/queue.ts";
import { validateAliceAutonomousTurn } from "../src/lib/ai-assistant/autonomy/guard.ts";
import { activateAliceConversation } from "../src/lib/ai-assistant/autonomy/activate.ts";
import { administrativeReply } from "../src/lib/ai-assistant/autonomy/administrative-reply.ts";
import { database, activateFixture, insertTurn } from "./fixtures/alice-autonomy-database.mjs";

const input = { instanceId: comercial, conversationId: "conversation-a", sourceMessageId: "source-a", origin: "inbound" };

async function comercialFixture({ sbcEnabled = true } = {}) {
  const { pg, adapter } = await database({ memory: true });
  const now = new Date();
  await activateFixture(pg, comercial, now);
  const activatedAt = new Date(+now - 60_000).toISOString();
  await pg.query('UPDATE "AppSetting" SET value=$1 WHERE key=$2',
    [JSON.stringify({ enabled: sbcEnabled, instanceId: leads, activatedAt }), "alice_autonomous_sbc_v1"]);
  await pg.query('INSERT INTO "AppSetting"(id,key,value) VALUES ($1,$2,$3)',
    ["comercial", configKey, JSON.stringify({ enabled: true, instanceId: comercial, activatedAt })]);
  const mode = (aiMode, by, at = new Date(+now - 30_000)) =>
    pg.query('UPDATE "WhatsAppConversation" SET "aiMode"=$1,"aiModeUpdatedBy"=$2,"aiModeUpdatedAt"=$3 WHERE id=$4', [aiMode, by, at, "conversation-a"]);
  const conversation = async () => (await pg.query('SELECT "aiMode","aiModeUpdatedBy" FROM "WhatsAppConversation" WHERE id=\'conversation-a\'')).rows[0];
  const outgoing = (id, { author = null, at, type = "text", createdAt = at }) => pg.query(`INSERT INTO "WhatsAppMessage"
    (id,"conversationId","messageId","fromMe",timestamp,"createdAt",status,type,"respondedByName")
    VALUES ($1,'conversation-a',$1,TRUE,$2,$3,'sent',$4,$5)`, [id, at, createdAt, type, author]);
  return { pg, adapter, now, mode, conversation, outgoing, enqueue: () => enqueueAliceAutonomousTurn({ ...input, timestamp: new Date(+now - 10_000) }, adapter, now) };
}

test("a Comercial pertence a SBC e só recebe a Alice em conversa escolhida", async () => {
  assert.equal(autonomousUnit(comercial), "SBC");
  assert.equal(aliceMayAttend(comercial), true);
  assert.equal(aliceOnlyInChosenConversations(comercial), true);
  assert.equal(aliceOnlyInChosenConversations(leads), false);
  const { pg, conversation, mode, enqueue } = await comercialFixture();
  try {
    // Conversa nova, assumida pela equipe ou em Manual por escolha: nenhuma entra sozinha.
    for (const [aiMode, by] of [["manual", null], ["manual", "human-takeover"], ["manual", "operadora"], ["suggestions", "operadora"]]) {
      await mode(aiMode, by, by ? undefined : null);
      const result = await enqueue();
      assert.deepEqual([result.queued, result.reason], [false, "not_chosen"], String(by));
      assert.equal((await conversation()).aiMode, aiMode);
    }
    assert.equal((await pg.query('SELECT 1 FROM "AliceAutonomousTurn"')).rows.length, 0);
    await mode("agent", "operadora");
    assert.equal((await enqueue()).queued, true);
  } finally { await pg.close(); }
});

test("resposta da equipe pelo celular pausa a conversa até nova ativação", async () => {
  const { pg, adapter, now, mode, conversation, outgoing, enqueue } = await comercialFixture();
  try {
    // Uma resposta anterior à ativação, ou de autoria da Alice, não é tomada de atendimento.
    await mode("agent", "operadora");
    await outgoing("antes", { at: new Date(+now - 300_000) });
    await outgoing("alice", { at: new Date(+now - 20_000), author: "Alice" });
    await outgoing("chave", { at: new Date(+now - 19_000), type: "secretEncryptedMessage", createdAt: new Date(+now - 300_000) });
    assert.equal((await enqueue()).queued, true);
    await outgoing("equipe", { at: new Date(+now - 15_000) });
    // O turno já na fila também não pode sair por cima da equipe.
    await pg.exec(`UPDATE "AliceAutonomousTurn" SET status='processing',"claimToken"='t',"claimedAt"=NOW()`);
    const turn = (await pg.query('SELECT * FROM "AliceAutonomousTurn"')).rows[0];
    await pg.exec(`UPDATE "WhatsAppMessage" SET "createdAt"=NOW()-interval '5 minutes' WHERE id='equipe'`);
    assert.equal(await validateAliceAutonomousTurn(turn, "t", "processing", adapter), false);
    await pg.exec('DELETE FROM "AliceAutonomousTurn"');
    assert.deepEqual(await enqueue(), { queued: false, reason: "human_takeover" });
    assert.deepEqual(await conversation(), { aiMode: "manual", aiModeUpdatedBy: "human-takeover" });
    assert.equal((await enqueue()).reason, "not_chosen");
    await mode("agent", "operadora", new Date(+now - 5_000));
    assert.equal((await enqueue()).queued, true);
  } finally { await pg.close(); }
});

test("ativar uma conversa coloca a pergunta antiga na fila e mantém a próxima resposta com a Alice", async () => {
  const { pg, adapter, now, mode, conversation, outgoing } = await comercialFixture();
  // O banco de testes não traduz os filtros de relação do Prisma.
  const wrap = (db) => ({ ...db, whatsAppConversation: { ...db.whatsAppConversation,
    updateMany: ({ where, data }) => db.whatsAppConversation.updateMany({ data, where: { id: where.id, instanceId: where.instanceId,
      aiMode: where.aiMode, aiModeUpdatedBy: where.aiModeUpdatedBy, aiModeUpdatedAt: where.aiModeUpdatedAt } }) },
    leadMemory: { ...db.leadMemory, updateMany: async () => ({ count: 0 }) },
    $transaction: (operation) => db.$transaction((tx) => operation(wrap(tx))) });
  try {
    const asked = new Date(+now - 9 * 86_400_000);
    await pg.query('UPDATE "WhatsAppMessage" SET timestamp=$1,body=$2 WHERE id=$3', [asked, "Qual o valor do botox?", "source-a"]);
    await outgoing("antiga", { at: new Date(+asked - 60_000) });
    await mode("manual", null, null);
    const prior = await adapter.whatsAppConversation.findFirst({ where: { id: "conversation-a" } });
    const turnId = await activateAliceConversation("conversation-a", prior, "operadora", now, "source-a", wrap(adapter), now);
    const turn = (await pg.query('SELECT id,origin,status,unit FROM "AliceAutonomousTurn"')).rows;
    assert.deepEqual(turn, [{ id: turnId, origin: "backlog", status: "queued", unit: "SBC" }]);
    assert.deepEqual(await conversation(), { aiMode: "agent", aiModeUpdatedBy: "operadora" });
    const reply = new Date(+now + 60_000);
    await pg.query(`UPDATE "AliceAutonomousTurn" SET status='sent'`);
    await pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body)
      VALUES ('nova','conversation-a','nova',$1,$1,'E tem horário?')`, [reply]);
    assert.equal((await enqueueAliceAutonomousTurn({ ...input, sourceMessageId: "nova", timestamp: reply }, adapter, new Date(+reply + 1_000))).queued, true);
  } finally { await pg.close(); }
});

test("o eco de um envio da Alice em curso não é confundido com a equipe", async () => {
  const { pg, now, mode, conversation, outgoing, enqueue } = await comercialFixture();
  try {
    await mode("agent", "operadora");
    await pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp) VALUES ('old','conversation-a','old',$1)`, [new Date(+now - 40_000)]);
    await insertTurn(pg, { instanceId: comercial, sourceMessageId: "old", status: "sending" });
    await outgoing("eco", { at: new Date(+now - 12_000) });
    assert.equal((await enqueue()).queued, true);
    assert.equal((await conversation()).aiMode, "agent");
    await pg.exec(`UPDATE "AliceAutonomousTurn" SET status='sent'; UPDATE "WhatsAppConversation" SET "aiMode"='agent'`);
    assert.equal((await enqueue()).reason, "human_takeover");
  } finally { await pg.close(); }
});

test("depois de passar para a equipe, a Alice não volta se alguém respondeu pelo celular", async () => {
  const { pg, now, mode, conversation, outgoing, enqueue } = await comercialFixture();
  try {
    await mode("manual", "alice-handoff");
    await outgoing("equipe", { at: new Date(+now - 15_000) });
    assert.equal((await enqueue()).reason, "human_takeover");
    assert.equal((await conversation()).aiModeUpdatedBy, "human-takeover");
  } finally { await pg.close(); }
});

test("a pausa geral de SBC também para a Comercial, sem acionar o servidor", async () => {
  for (const sbcEnabled of [true, false]) {
    const { pg, adapter, mode, enqueue } = await comercialFixture({ sbcEnabled });
    try {
      assert.equal((await loadAliceAutonomyConfig(adapter, comercial)).enabled, sbcEnabled);
      await mode("agent", "operadora");
      assert.equal((await enqueue()).queued, sbcEnabled);
      if (!sbcEnabled) await insertTurn(pg, { instanceId: comercial });
      await pg.exec(`UPDATE "AliceAutonomousTurn" SET "availableAt"=NOW()-interval '1 second'`);
      const predicate = aliceAutonomyDispatchCommand("synthetic").split("  WHERE EXISTS")[1];
      assert.equal((await pg.query("SELECT true WHERE EXISTS" + predicate)).rows.length > 0, sbcEnabled);
    } finally { await pg.close(); }
  }
});

test("Comercial e Leads dividem a mesma vez na fila", async () => {
  const { pg, adapter } = await comercialFixture();
  try {
    await pg.query('INSERT INTO "WhatsAppInstance"(id) VALUES ($1) ON CONFLICT DO NOTHING', [leads]);
    await insertTurn(pg, { id: "comercial", instanceId: comercial });
    const claimed = await claimAliceAutonomousTurn(adapter);
    assert.equal(claimed?.turn.id, "comercial");
    await insertTurn(pg, { id: "leads", instanceId: leads, conversationId: "conversation-b", sourceMessageId: "source-b" });
    assert.equal(await claimAliceAutonomousTurn(adapter), null);
    await pg.exec(`UPDATE "AliceAutonomousTurn" SET status='sent' WHERE id='comercial'`);
    assert.equal((await claimAliceAutonomousTurn(adapter))?.turn.id, "leads");
  } finally { await pg.close(); }
});

test("resposta pelo CRM pausa a conversa e a pergunta de endereço usa a unidade de SBC", async () => {
  const { pg, adapter, mode, conversation } = await comercialFixture();
  try {
    await mode("agent", "operadora");
    assert.equal(await pauseAliceForHuman("conversation-a", adapter, comercial), 1);
    assert.equal((await conversation()).aiMode, "manual");
  } finally { await pg.close(); }
  const source = { id: "1", fromMe: false, type: "text", body: "Qual o endereço da clínica?", status: "read", timestamp: new Date() };
  const context = { source, messages: [source], handoffReason: null, bookingFollowup: false, memoryRuntime: null,
    prompt: { UNIDADE: "SBC" }, conversation: { instance: { id: comercial } } };
  assert.match(String(administrativeReply(context)), /Avenida das Nações Unidas, 30/u);
});
