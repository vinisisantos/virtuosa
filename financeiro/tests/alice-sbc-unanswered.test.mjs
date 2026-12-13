import assert from "node:assert/strict";
import test from "node:test";
import { activateFixture, database } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID as instanceId } from "../src/lib/ai-assistant/autonomy/policy.ts";
globalThis.prisma = {};
const { pendingCustomerRequest, resumeDueSbcReply, trackUnansweredSource } = await import("../src/lib/ai-assistant/autonomy/unanswered.ts");
const { enqueueAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { aliceAutonomySchedulingFailure } = await import("../src/lib/ai-assistant/autonomy/content-policy.ts");

const start = new Date("2026-12-06T12:00:00Z");
const due = new Date(+start + 3 * 3600_000);
const source = { instanceId, conversationId: "conversation-a", sourceMessageId: "source-a" };

test("retomada distingue reabertura e histórico de uma oferta real de horário", () => {
  const check = text => aliceAutonomySchedulingFailure([text], start, { UNIDADE: "SBC", RETOMADA_POR_ESPERA: true });
  assert.equal(check("A unidade reabre na segunda-feira, 04/01/2027. O valor é R$ 1.799,00."), null);
  assert.equal(check("Você tinha escolhido quinta, 03/12. Esse dia já passou."), null);
  assert.equal(check("O link privado fica disponível por 24 horas. Aqui está a sua foto."), null);
  assert.equal(check("O link fica disponível por 24 horas. Tenho horário às 9h."), "clock_requires_date");
  assert.equal(check("A unidade reabre na terça, 04/01/2027."), "inconsistent_weekday");
  assert.ok(check("A unidade reabre em 04/01/2027. Tenho vaga na segunda, 04/01/2027 às 9h."));
});

test("retoma uma única vez a dúvida em atendimento humano após três horas da primeira mensagem", async () => {
  const { pg, adapter } = await database({ memory: true });
  try {
    await activateFixture(pg, instanceId, start);
    await pg.query(`UPDATE "WhatsAppConversation" SET "aiModeUpdatedBy"='human-takeover',"aiModeUpdatedAt"=$1 WHERE id='conversation-a'`, [start]);
    await pg.query(`UPDATE "WhatsAppMessage" SET timestamp=$1,body='Qual o preço?' WHERE id='source-a'`, [start]);
    const enqueue = (id, t) => enqueueAliceAutonomousTurn({ ...source, sourceMessageId: id, timestamp: t, origin: "inbound", trackUnanswered: true }, adapter, t);
    assert.equal((await enqueue("source-a", start)).queued, false);
    const later = new Date(+start + 3600_000);
    await pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId",timestamp,"createdAt",body) VALUES ('new','conversation-a','new',$1,$1,'Do Botox?')`, [later]);
    await enqueue("new", later);
    assert.equal(await resumeDueSbcReply(adapter, new Date(+due - 1)), false);
    assert.equal(await resumeDueSbcReply(adapter, due), true);
    await enqueue("new", due);
    assert.equal(await resumeDueSbcReply(adapter, due), false);
    const { rows } = await pg.query(`SELECT status,"sourceMessageId" FROM "AliceAutonomousTurn" WHERE status='queued'`);
    assert.deepEqual(rows, [{ status: "queued", sourceMessageId: "new" }]);
  } finally { await pg.close(); }
});

test("descarta pendências respondidas ou com registro de envio e ignora outras unidades", async () => {
  const { pg, adapter } = await database({ memory: true });
  try {
    await activateFixture(pg, instanceId, start);
    await trackUnansweredSource(adapter, { ...source, instanceId: "osasco" }, start);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM "AliceAutonomousTurn"')).rows[0].n, 0);
    await trackUnansweredSource(adapter, source, start);
    await pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",timestamp,body) VALUES ('answer','conversation-a','answer',true,$1,'Já respondi')`, [due]);
    assert.equal(await resumeDueSbcReply(adapter, due), false);
    await pg.query(`DELETE FROM "WhatsAppMessage" WHERE id='answer'`);
    await pg.query(`UPDATE "AliceAutonomousTurn" SET "replyRecoveryAt"=NULL,"replyDueAt"=$1,"firstSentAt"=$1`, [due]);
    assert.equal(await resumeDueSbcReply(adapter, due), false);
  } finally { await pg.close(); }
});

test("lê a sequência pendente, agradecimentos e pedidos expressos de atendimento humano", () => {
  const msg = (body, fromMe = false) => ({ id: body, body, fromMe, type: "text", respondedByName: null });
  assert.equal(pendingCustomerRequest([msg("Obrigada"),msg("O que está incluso?"),msg("Olá!",true)],"Obrigada"), true);
  assert.equal(pendingCustomerRequest([msg("Obrigada"),msg("Segue o endereço",true)],"Obrigada"), false);
  assert.equal(pendingCustomerRequest([msg("Prefiro falar com uma pessoa")],"Prefiro falar com uma pessoa"), false);
});

test("retomada de três horas encerra aceite após resposta da equipe e conserva perguntas reais", async () => {
  const { pg, adapter } = await database({ memory: true });
  try {
    await activateFixture(pg, instanceId, start);
    await pg.query(`UPDATE "WhatsAppMessage" SET timestamp=$1,"createdAt"=$1,body='Tá bom' WHERE id='source-a'`, [start]);
    await pg.query(`INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",timestamp,body,status)
      VALUES ('location','conversation-a','location',true,$1,'Isso mesmo, próximo ao ponto de referência informado.','delivered')`,
      [new Date(+start - 31_000)]);
    await trackUnansweredSource(adapter, source, start);
    assert.equal(await resumeDueSbcReply(adapter, due), false);
    const { rows: [thread] } = await pg.query(`SELECT "aiMode" FROM "WhatsAppConversation" WHERE id='conversation-a'`);
    assert.equal(thread.aiMode, "manual");
    const { rows: [turn] } = await pg.query(`SELECT status,"firstSentAt" FROM "AliceAutonomousTurn" WHERE "sourceMessageId"='source-a'`);
    assert.deepEqual(turn, { status: "skipped", firstSentAt: null });
  } finally { await pg.close(); }
  const msg = (body, fromMe = false) => ({ id: body, body, fromMe, type: "text", respondedByName: null });
  const location = msg("Isso mesmo, fica perto do local que você mencionou 😊", true);
  for (const reply of ["Tá bom", "Tá ótimo, obrigada 😊", "Beleza", "Certo, muito obrigado.", "Combinado."]) {
    assert.equal(pendingCustomerRequest([msg(reply), location], reply), false, reply);
  }
  assert.equal(pendingCustomerRequest([msg("Tá bom, qual é o preço?"), location], "Tá bom, qual é o preço?"), true);
  assert.equal(pendingCustomerRequest([msg("Tá bom"), msg("Pode reservar esse horário?", true)], "Tá bom"), true);
});

test("recusa de contato e pedido humano prevalecem sobre perguntas pendentes", () => {
  const msg = body => ({ id: body, body, type: "text", fromMe: false, respondedByName: null });
  for (const body of ["Favor parar de enviar mensagens", "Não quero receber mais mensagens.", "Me passa para um atendente", "Quero falar com uma pessoa"]) {
    assert.equal(pendingCustomerRequest([msg(body), msg("Quanto custa?")], body), false, body);
  }
  for (const body of ["Não quero volume, quero flacidez", "Não quero cancelar, qual é o endereço?", "Não quero fotos, só o valor", "Agora não, pode ser amanhã?"]) {
    assert.equal(pendingCustomerRequest([msg(body)], body), true, body);
  }
});

for (const mode of ["manual", "suggestions"]) {
  test("recuperação de três horas respeita escolha explícita de " + mode, async () => {
    const { pg, adapter } = await database({ memory: true });
    try {
      await activateFixture(pg, instanceId, start);
      await pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"=$1, "aiModeUpdatedAt"=$2, "aiModeUpdatedBy"='operator' WHERE id='conversation-a'`, [mode, start]);
      await pg.query(`UPDATE "WhatsAppMessage" SET body='Qual o endereço?' WHERE id='source-a'`);
      await trackUnansweredSource(adapter, source, start);
      assert.equal(await resumeDueSbcReply(adapter, due), false);
      const { rows: [chat] } = await pg.query(`SELECT "aiMode","aiModeUpdatedBy" FROM "WhatsAppConversation" WHERE id='conversation-a'`);
      assert.deepEqual(chat, { aiMode: mode, aiModeUpdatedBy: "operator" });
    } finally { await pg.close(); }
  });
}
