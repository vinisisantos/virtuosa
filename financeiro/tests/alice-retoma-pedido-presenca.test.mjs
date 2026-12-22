import assert from "node:assert/strict";
import test from "node:test";
import { activateFixture, database, insertTurn } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID as instanceId } from "../src/lib/ai-assistant/autonomy/policy.ts";

globalThis.prisma = {};
const { enqueueAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const now = new Date("2026-12-22T17:02:10Z");
const conversationId = "conversation-a";
const at = seconds => new Date(+now - seconds * 1000).toISOString();

/** A Alice repassou dias antes, a equipe agendou e o CRM pediu a presença hoje às 14h. */
async function fixture(t, bodies, error = "unproven_booking") {
  const { pg, adapter } = await database({ memory: true });
  t.after(() => pg.close());
  await activateFixture(pg, instanceId, now);
  await pg.exec(`
    CREATE TABLE "Automation" (id TEXT PRIMARY KEY, unit TEXT, "triggerType" TEXT);
    CREATE TABLE "AutomationLog" (id TEXT PRIMARY KEY, "automationId" TEXT, result TEXT, "triggerData" JSONB, "executedAt" TIMESTAMP);
    INSERT INTO "Automation" VALUES ('request','SBC','evaluation_confirmation_request');
    INSERT INTO "AutomationLog" VALUES ('request','request','success',
      '{"confirmationMessageId":"provider-request","conversationId":"conversation-a","instanceId":"${instanceId}"}','${at(120)}');
    INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",timestamp,"createdAt",status,"respondedByName")
      VALUES ('request','conversation-a','provider-request',true,'${at(120)}','${at(120)}','sent','Automação de agenda');
    INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body)
      VALUES ('old','conversation-a','old','2026-12-16 18:21:00','2026-12-16 18:21:00','23');
    UPDATE "WhatsAppConversation" SET "aiMode"='manual', "aiModeUpdatedBy"='alice-handoff', "aiModeUpdatedAt"='2026-12-16 18:21:24' WHERE id='conversation-a';
  `);
  await insertTurn(pg, { instanceId, id: "handoff", sourceMessageId: "old", status: "needs_human" });
  await pg.query(`UPDATE "AliceAutonomousTurn" SET error=$1, "createdAt"='2026-12-16 18:21:00'`, [error]);
  const last = bodies.at(-1);
  await pg.query(`UPDATE "WhatsAppMessage" SET body=$1, timestamp=$2, "createdAt"=$2 WHERE id='source-a'`, [last, at(5)]);
  for (const [index, body] of bodies.slice(0, -1).entries()) await pg.query(
    `INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body) VALUES ($1,'conversation-a',$1,$2,$2,$3)`,
    ["burst-" + index, at(60 - index), body]);
  const enqueue = () => enqueueAliceAutonomousTurn({ conversationId, instanceId, sourceMessageId: "source-a",
    timestamp: new Date(+now - 5000), origin: "inbound", trackUnanswered: true }, adapter, now);
  const mode = async () => (await pg.query('SELECT "aiMode" FROM "WhatsAppConversation" WHERE id=$1', [conversationId])).rows[0].aiMode;
  return { pg, enqueue, mode };
}

test("depois de um repasse da Alice, quem confirma, não vem ou quer outra data volta para ela", async t => {
  for (const bodies of [
    ["Boa tarde", "Não vou conseguir ir", "Pode deixar para o próximo ano", "Obrigada"],
    ["Só consigo em janeiro"],
    ["Não vou conseguir chegar às 10h, pode ser às 11:30?"],
    ["Quero remarcar"],
    ["Preciso cancelar"],
    ["Qual é o endereço?"],
    ["Sim, confirmo"], ["Boa tarde", "Confirmado"], ["Pode"], ["Oie, boa tarde", "Pode confirmar 😊"],
  ]) await t.test(bodies.join(" / "), async t => {
    const f = await fixture(t, bodies);
    assert.equal((await f.enqueue()).queued, true);
    assert.equal(await f.mode(), "agent");
  });
});

test("cumprimento ou agradecimento sozinho continua com a equipe na conversa repassada", async t => {
  for (const bodies of [["Boa tarde"], ["Obrigada"], ["Oi, bom dia!", "Muito obrigada"], ["👍"]]) await t.test(bodies.join(" / "), async t => {
    const f = await fixture(t, bodies);
    assert.equal((await f.enqueue()).queued, false);
    assert.equal(await f.mode(), "manual");
  });
});

test("a equipe continua responsável quando a conversa exige uma pessoa", async t => {
  const absence = ["Não vou conseguir ir, pode deixar para o próximo ano"];
  const cases = [
    ["Manual escolhido por alguém", absence, `UPDATE "WhatsAppConversation" SET "aiModeUpdatedBy"='operator'`],
    ["equipe respondeu depois do pedido", absence, `INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",timestamp,"createdAt",status,"respondedBy")
      VALUES ('team','conversation-a','team',true,'${at(30)}','${at(30)}','sent','operator')`],
    ["pedido de presença não enviado", absence, `UPDATE "AutomationLog" SET result='failed'`],
    ["registro de outra conversa", absence, `UPDATE "AutomationLog" SET "triggerData"="triggerData" || '{"conversationId":"conversation-b"}'`],
    ["repasse posterior ao pedido", absence, `UPDATE "WhatsAppConversation" SET "aiModeUpdatedAt"='${at(90)}'`],
    ["escalonamento registrado", absence, `INSERT INTO "LeadMemory" (id,"conversationId",unidade,"escalarHumano","updatedAt") VALUES ('m','conversation-a','SBC',true,NOW())`],
    ["confirmação em Manual escolhido por alguém", ["Sim, confirmo"], `UPDATE "WhatsAppConversation" SET "aiModeUpdatedBy"='operator'`],
    ["quer falar com uma pessoa", ["Não vou conseguir ir", "Quero falar com uma atendente"], "SELECT 1"],
    ["áudio na sequência", absence, `UPDATE "WhatsAppMessage" SET type='audio' WHERE id='source-a'`],
  ];
  for (const [name, bodies, change] of cases) await t.test(name, async t => {
    const f = await fixture(t, bodies);
    await f.pg.exec(change);
    assert.equal((await f.enqueue()).queued, false);
    assert.equal(await f.mode(), "manual");
  });
  for (const error of ["clinical_safety", "customer_requested_human", "customer_contact_refused"]) await t.test(error, async t => {
    for (const bodies of [absence, ["Sim, confirmo"]]) {
      const f = await fixture(t, bodies, error);
      assert.equal((await f.enqueue()).queued, false);
    }
  });
});
