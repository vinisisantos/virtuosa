import assert from "node:assert/strict";
import test from "node:test";
import { activateFixture, database, insertTurn } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID as instanceId } from "../src/lib/ai-assistant/autonomy/policy.ts";

globalThis.prisma = {};
const { enqueueAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const now = new Date("2026-12-12T13:19:30Z");
const conversationId = "conversation-a";
const startTime = "2026-12-12T14:00:00.000Z";

async function fixture(t) {
  const { pg, adapter } = await database({ memory: true });
  t.after(() => pg.close());
  await activateFixture(pg, instanceId, now);
  await pg.exec(`
    CREATE TABLE "Automation" (id TEXT PRIMARY KEY, unit TEXT, "triggerType" TEXT);
    CREATE TABLE "AutomationLog" (id TEXT PRIMARY KEY, "automationId" TEXT, result TEXT, "triggerData" JSONB, "executedAt" TIMESTAMP);
    CREATE TABLE "PipelineCommercialHold" ("conversationId" TEXT, "dealId" TEXT);
    UPDATE "WhatsAppConversation" SET "aiModeUpdatedBy"='human-takeover', "aiModeUpdatedAt"='2026-12-11 17:20' WHERE id='conversation-a';
    UPDATE "WhatsAppMessage" SET body='Tenho uma avaliação agora às 11 nem perguntei e cobrado' WHERE id='source-a';
    INSERT INTO "Agendamento" VALUES ('appointment', 'SBC', '(11) 90000-1234', 'Avaliação', 'pendente', '2026-12-12 14:00', '2026-12-12 14:30');
  `);
  async function receipt(type, key, timestamp, author = "Automação de agenda") {
    const messageId = "provider-" + type;
    const data = { appointmentId: "appointment", startTime, topic: "AGENDA", unit: "SBC", instanceId, conversationId, [key]: messageId };
    await pg.query('INSERT INTO "Automation" VALUES ($1,\'SBC\',$1)', [type]);
    await pg.query('INSERT INTO "AutomationLog" VALUES ($1,$1,\'success\',$2,$3)', [type, JSON.stringify(data), timestamp]);
    await pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",timestamp,"createdAt",status,"respondedByName")
      VALUES ($1,$2,$3,true,$4,$4,'sent',$5)`, [type, conversationId, messageId, timestamp, author]);
  }
  const enqueue = (origin = "inbound") => enqueueAliceAutonomousTurn({
    conversationId, instanceId, sourceMessageId: "source-a", timestamp: new Date(+now - 10000), origin, trackUnanswered: true,
  }, adapter, now);
  const mode = async () => (await pg.query('SELECT "aiMode" FROM "WhatsAppConversation" WHERE id=$1', [conversationId])).rows[0].aiMode;
  return { pg, receipt, enqueue, mode };
}

test("após a equipe remarcar e o lembrete sair, a dúvida sobre cobrança entra na fila normal uma única vez", async t => {
  const f = await fixture(t);
  await f.receipt("evaluation_rescheduled", "rescheduleMessageId", "2026-12-11 17:31");
  await f.receipt("evaluation_day_reminder", "reminderMessageId", "2026-12-12 12:00");
  assert.equal(await f.mode(), "manual");
  assert.equal((await f.enqueue()).queued, true);
  assert.equal(await f.mode(), "agent");
  await f.enqueue();
  const turns = await f.pg.query('SELECT "sourceMessageId",status,"availableAt" FROM "AliceAutonomousTurn"');
  assert.equal(turns.rows.length, 1);
  assert.equal(turns.rows[0].sourceMessageId, "source-a");
  assert.equal(turns.rows[0].status, "queued");
  assert.ok(+turns.rows[0].availableAt <= +now + 30_000);
});

test("pedido de atendente ainda pendente antes do lembrete impede a retomada", async t => {
  const f = await fixture(t);
  await f.receipt("evaluation_scheduled", "bookingMessageId", "2026-12-11 17:31", "Automação de agendamento");
  await f.pg.exec(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId",timestamp,body)
    VALUES ('human','conversation-a','m','2026-12-12 11:58','Quero falar com uma atendente')`);
  await f.receipt("evaluation_day_reminder", "reminderMessageId", "2026-12-12 12:00");
  assert.equal((await f.enqueue()).queued, false);
  assert.equal(await f.mode(), "manual");
});

test("confirmação do Pipeline e aviso de remarcação habilitam a nova pergunta sem esperar o lembrete", async t => {
  for (const [kind, key, author] of [
    ["evaluation_scheduled", "bookingMessageId", "Automação de agendamento"],
    ["evaluation_rescheduled", "rescheduleMessageId", "Automação de agenda"],
    ["evaluation_confirmation_request", "confirmationMessageId", "Automação de agenda"],
  ]) await t.test(kind, async t => {
    const f = await fixture(t);
    await f.receipt(kind, key, "2026-12-11 17:31", author);
    assert.equal((await f.enqueue()).queued, true);
    assert.equal(await f.mode(), "agent");
  });
});

test("um lembrete sem a respectiva reserva após a intervenção não entrega o atendimento à Alice", async t => {
  const f = await fixture(t);
  await f.receipt("evaluation_day_reminder", "reminderMessageId", "2026-12-12 12:00");
  assert.equal((await f.enqueue()).queued, false);
  assert.equal(await f.mode(), "manual");
});

test("reprocessar uma entrada já tratada pela fila não muda o responsável", async t => {
  const f = await fixture(t);
  await f.receipt("evaluation_scheduled", "bookingMessageId", "2026-12-11 17:31", "Automação de agendamento");
  await insertTurn(f.pg, { instanceId, status: "skipped" });
  assert.equal((await f.enqueue()).queued, false);
  assert.equal(await f.mode(), "manual");
});

test("só retoma a avaliação vigente e a conversa sem pendência humana", async t => {
  const cases = [
    ["operador escolheu manual", `UPDATE "WhatsAppConversation" SET "aiModeUpdatedBy"='operator'`],
    ["equipe reassumiu antes do lembrete", `UPDATE "WhatsAppConversation" SET "aiModeUpdatedAt"='2026-12-12 11:59'`],
    ["equipe reassumiu depois do lembrete", `UPDATE "WhatsAppConversation" SET "aiModeUpdatedAt"='2026-12-12 12:01'`],
    ["resposta da equipe entre a marcação e o lembrete", `INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId",timestamp,"fromMe","respondedBy")
      VALUES ('human','conversation-a','human','2026-12-12 11:30',true,'operador')`],
    ["envio da própria Alice durante uma intervenção", `UPDATE "WhatsAppMessage" SET "respondedByName"='Alice' WHERE id='evaluation_scheduled'`],
    ["atendimento escalado", `INSERT INTO "LeadMemory" (id,"conversationId",unidade,"escalarHumano","updatedAt") VALUES ('memory','conversation-a','SBC',true,NOW())`],
    ["pausa comercial", `INSERT INTO "PipelineCommercialHold" VALUES ('conversation-a','deal')`],
    ["contato bloqueado", `UPDATE "WhatsAppConversation" SET "blockedAt"=NOW()`],
    ["pedido para parar", `UPDATE "WhatsAppMessage" SET body='Não quero mais mensagens' WHERE id='source-a'`],
    ["somente agradecimento", `UPDATE "WhatsAppMessage" SET body='Obrigado ❤️' WHERE id='source-a'`],
    ["outro telefone", `UPDATE "Agendamento" SET "clientPhone"='11900000000'`],
    ["outra unidade", `UPDATE "Agendamento" SET unit='Osasco'`],
    ["desmarcada", `UPDATE "Agendamento" SET status='desmarcou'`],
    ["já terminou", `UPDATE "Agendamento" SET "endTime"='2026-12-12 13:00'`],
    ["mudou o horário", `UPDATE "Agendamento" SET "startTime"='2026-12-12 14:15'`],
    ["log de outra conversa", `UPDATE "AutomationLog" SET "triggerData"="triggerData" || '{"conversationId":"conversation-b"}'`],
    ["log de outra caixa", `UPDATE "AutomationLog" SET "triggerData"="triggerData" || '{"instanceId":"other"}'`],
    ["aviso não enviado", `UPDATE "AutomationLog" SET result='failed' WHERE id='evaluation_scheduled'`],
    ["lembrete antigo sem comprovante", `UPDATE "AutomationLog" SET "triggerData"="triggerData"-'reminderMessageId'`],
    ["histórico", "SELECT 1", "backlog"],
  ];
  for (const [name, change, origin] of cases) await t.test(name, async t => {
    const f = await fixture(t);
    await f.receipt("evaluation_scheduled", "bookingMessageId", "2026-12-11 17:31", "Automação de agendamento");
    await f.receipt("evaluation_day_reminder", "reminderMessageId", "2026-12-12 12:00");
    await f.pg.exec(change);
    assert.equal((await f.enqueue(origin)).queued, false);
    assert.equal(await f.mode(), "manual");
  });
});
