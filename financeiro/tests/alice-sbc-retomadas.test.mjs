import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { queueDatabase } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID as sbc } from "@/lib/ai-assistant/autonomy/policy";
import { LEADS_OSASCO_INSTANCE_ID as osa } from "@/lib/ai-assistant/autonomy/unit-window";
globalThis.fetch = async () => {
  throw Error("Rede desativada no teste");
};
globalThis.prisma = {};
const { sbcLipoTrial, returnTopic, returnMessage } = await import("@/lib/ai-assistant/autonomy/sbc-return-policy");

const opening = "Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?";
function context(id, body = opening) {
  const source = { id: "source", type: "text", body, fromMe: false };
  return {
    conversation: { instanceId: sbc, id },
    prompt: { UNIDADE: "SBC", CAMPANHA: "LIPO LASER" },
    source,
    messages: [source],
  };
}
test("a abertura de R$ 699 em SBC tem divisão estável por conversa e preserva perguntas extras e outras campanhas", () => {
  const eligible = Array.from({ length: 2000 }, (_, i) => sbcLipoTrial(context("new-" + i)));
  assert.deepEqual(
    eligible,
    Array.from({ length: 2000 }, (_, i) => sbcLipoTrial(context("new-" + i))),
  );
  assert.ok(eligible.every((x) => x === "short" || x === "control"));
  assert.ok(Math.abs(eligible.filter((x) => x === "short").length - 1000) < 75);
  const ctx = context("test");
  for (const input of [
    context("test", opening + " Quanto tempo leva?"),
    context("test", "Vim pelas 5 sessões de Lipo Laser"),
    { ...ctx, conversation: { id: "test", instanceId: osa } },
    { ...ctx, prompt: { UNIDADE: "SBC", CAMPANHA: "LIPO LASER 2" } },
    { ...ctx, messages: [{ fromMe: true, body: "Oi" }, ctx.source] },
    { ...ctx, handoffReason: "clinical_safety" },
  ])
    assert.equal(sbcLipoTrial(input), null);
});
test("só retoma perguntas comerciais claras, com uma continuação ligada à etapa e sem repetir horários", () => {
  const inbound = [{ body: "Quero mais informações", fromMe: false, type: "text" }];
  const topic = (body, m = inbound) => returnTopic(body, m);
  assert.equal(topic("Oi, tudo bem?"), null);
  assert.equal(topic("Você pode confirmar a sua presença?"), null);
  assert.equal(
    topic("Qual região gostaria de tratar?", [{ body: "Não me chame mais", fromMe: false, type: "text" }]),
    null,
  );
  assert.equal(
    topic("Qual região gostaria de tratar?", [{ body: "Agora não, obrigada", fromMe: false, type: "text" }]),
    null,
  );
  assert.equal(
    topic("Qual região quer tratar?", [{ body: "Quero falar com uma pessoa", fromMe: false, type: "text" }]),
    null,
  );
  assert.equal(topic("Sua avaliação está agendada. Posso ajudar em algo mais?"), null);
  assert.equal(
    topic("Me conta, o que mais te incomoda hoje? Flacidez, gordura localizada, medidas ou outra situação?"),
    "interest",
  );
  assert.equal(topic("Tenho 9h, 10h ou 11h. Qual prefere?"), "agenda");
  assert.equal(topic("Qual região mais te incomoda?"), "interest");
  assert.equal(topic("Prefere vir na semana ou no sábado?"), "agenda");
  assert.equal(topic("Tenho 11h e 15h. Qual horário funciona melhor?"), "agenda");
  assert.equal(topic("Ficou alguma dúvida sobre o valor?"), "price");
  assert.equal(topic("Para reservar, qual seu nome completo?"), "name");
  assert.doesNotMatch(returnMessage("agenda"), /11h|15h|confirmad/);
  for (const body of [
    "Não, obrigada!",
    "Obrigada",
    "Me chama depois",
    "Vou pensar",
    "Não estou interessada",
    "Dispenso",
  ]) {
    assert.equal(topic("Quer agendar uma avaliação?", [...inbound, { body, type: "text", fromMe: false }]), null, body);
  }
  assert.match(returnMessage("interest"), /\?/);
});

const migration = new URL("../prisma/migrations/20261214141500_alice_sbc_returns/migration.sql", import.meta.url);
const base = Date.parse("2026-12-15T13:00:00Z");
const at = (h) => new Date(base + h * 3600000);
const source = "Quero mais informações sobre o procedimento";
const question = "Qual região mais te incomoda?";
async function fixture(t) {
  const pg = new PGlite({ parsers: { 1114: (v) => new Date(v + "Z") } });
  t.after(() => pg.close());
  await pg.exec(`
    SET TIME ZONE 'UTC';
    CREATE TABLE "AppSetting"(id text PRIMARY KEY,key text UNIQUE,value text,"createdAt" timestamp DEFAULT now(),"updatedAt" timestamp);
    CREATE TABLE "WhatsAppInstance"(id text PRIMARY KEY, unit text, status text,provider text,name text,"userId" text,"defaultAssigneeId" text);
    CREATE TABLE "WhatsAppInstanceMember"("instanceId" text,"userId" text,"isActive" boolean,role text);
    CREATE TABLE "User"(id text PRIMARY KEY,unit text,role text,"isActive" boolean,permissions jsonb);
    CREATE TABLE "WhatsAppContact"(id text PRIMARY KEY, phone text,unit text DEFAULT 'SBC');
    CREATE TABLE "WhatsAppConversation"(id text PRIMARY KEY,"instanceId" text,"contactId" text,"lastKnownJid" text,
      "aiMode" text,"aiModeUpdatedAt" timestamp,"createdAt" timestamp,status text,"blockedAt" timestamp,"archivedAt" timestamp,
      "commercialPaused" boolean,"callbackQueueStatus" text,"assignedTo" text,"lastOutboundAt" timestamp,"lastInboundAt" timestamp);
    CREATE TABLE "WhatsAppMessage"(id text PRIMARY KEY,"conversationId" text,"messageId" text,"fromMe" boolean,body text,
      type text DEFAULT 'text',status text DEFAULT 'delivered',"respondedByName" text,"respondedBy" text,timestamp timestamp,"createdAt" timestamp);
    CREATE TABLE "WhatsAppConversationFollowUp"("conversationId" text,status text);
    CREATE TABLE "PipelineCommercialHold"("conversationId" text);
    CREATE TABLE "AliceAutonomousTurn" (id text,"conversationId" text,"instanceId" text,"sourceMessageId" text,status text,"appointmentId" text);
    CREATE TABLE "Agendamento"(unit text,"clientPhone" text,"createdAt" timestamp,"endTime" timestamp,status text,procedimento text);
    CREATE TABLE "Client"(id text,phone text,unit text,"manualOnlyPhoneKey" text,"originUnit" text,"manualOnly" boolean DEFAULT false);
    CREATE TABLE "SalesPipeline"("clientId" text,unit text,stage text);
    CREATE TABLE "Package"("clientId" text,unit text,status text);
    CREATE TABLE "Notification"(id text PRIMARY KEY,"userId" text,unit text,type text,title text,message text,icon text,link text,"isRead" boolean DEFAULT false,"createdAt" timestamp DEFAULT NOW());
    INSERT INTO "WhatsAppInstance" VALUES ('${sbc}','SBC','connected','evolution','fake','owner',null);
    INSERT INTO "User" VALUES ('owner','SBC','VENDEDOR',true,'{"crm":true}');
    INSERT INTO "WhatsAppContact" VALUES ('ct','5511999991111');
  `);
  const sql = await readFile(migration, "utf8");
  await pg.exec(sql);
  await pg.query('UPDATE "AppSetting" SET "createdAt"=$1', [at(-1)]);
  await pg.exec(sql);
  await pg.query(
    `INSERT INTO "WhatsAppConversation" VALUES ('chat',$1,'ct','1234@lid','agent',$2,$2,'open',null,null,false,'inactive',null,$3,$2)`,
    [sbc, at(-0.01), at(0)],
  );
  const add = async (id, h, out, body, author = null) =>
    pg.query(
      `INSERT INTO "WhatsAppMessage"(id,"conversationId","messageId","fromMe",body,"respondedByName",timestamp,"createdAt") VALUES ($1,'chat',$1,$2,$3,$4,$5,$5)`,
      [id, out, body, author, at(h)],
    );
  await add("src", -0.01, false, source);
  await add("a", 0, true, question, "Alice");
  const db = queueDatabase(pg);
  const { recordSbcReturn, activeSbcTrial } = await import("@/lib/ai-assistant/autonomy/sbc-return-queue");
  const record = (args = {}) =>
    recordSbcReturn(db, {
      conversationId: "chat",
      instanceId: sbc,
      sourceId: "src",
      outboundId: "a",
      sentAt: at(0),
      topic: "interest",
      trial: null,
      ...args,
    });
  return { pg, db, record, activeSbcTrial, add };
}

test("somente conversa nova da caixa SBC entra na cadência e a migração preserva a data de ativação", async (t) => {
  const { pg, db, record, activeSbcTrial, add } = await fixture(t);
  await pg.query("DELETE FROM \"WhatsAppMessage\" WHERE id='a'");
  assert.equal(await activeSbcTrial(db, "chat", "src"), true);
  await add("a", 0, true, question, "Alice");
  await record({ instanceId: osa });
  assert.equal((await pg.query('SELECT * FROM "AliceSbcReturn"')).rows.length, 0);
  await pg.query('UPDATE "WhatsAppConversation" SET "createdAt"=$1', [at(-5)]);
  assert.equal(await activeSbcTrial(db, "chat", "src"), false);
  await record();
  assert.equal((await pg.query('SELECT * FROM "AliceSbcReturn"')).rows.length, 0);
  await pg.query('UPDATE "WhatsAppConversation" SET "createdAt"=$1', [at(-0.05)]);
  await record({ trial: "short" });
  await record();
  const result = await pg.query('SELECT "dueAt",variant FROM "AliceSbcReturn"');
  assert.deepEqual(result.rows, [{ dueAt: at(2), variant: "short" }]);
});

async function simulation(t) {
  const f = await fixture(t);
  const { processSbcReturns } = await import("@/lib/ai-assistant/autonomy/sbc-return-worker");
  await f.record();
  const calls = [];
  const env = {
    now: () => at(env.h),
    h: 2,
    db: f.db,
    enabled: async () => true,
    send: async (params) => {
      await env.during?.();
      await params.beforeSend();
      calls.push(params);
      if (env.error) throw Error("timeout");
      await f.add("nudge", env.h, true, params.message, "Alice");
      return { messageId: "nudge", messageRowId: "nudge", sentAt: at(env.h) };
    },
  };
  return {
    ...f,
    env,
    calls,
    async run(h) {
      env.h = h;
      return processSbcReturns(env);
    },
    async notices() {
      return (await f.pg.query('SELECT * FROM "Notification"')).rows;
    },
  };
}
test("duas execuções só retomam uma vez após 2h, com JID e uma notificação interna atualizada a cada etapa", async (t) => {
  const f = await simulation(t);
  await f.run(1.99);
  assert.equal(f.calls.length, 0);
  await Promise.all([f.run(2), f.run(2)]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].lastKnownJid, "1234@lid");
  assert.equal(f.calls[0].aliceAutonomous, true);
  assert.equal(f.calls[0].requireProviderMessageId, true);
  assert.equal(f.calls[0].message, returnMessage("interest"));
  await f.run(23.99);
  assert.deepEqual(await f.notices(), []);
  for (const h of [24, 48, 72]) {
    await f.run(h);
    await f.run(h);
    const alerts = await f.notices();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].userId, "owner");
    assert.match(alerts[0].title, new RegExp(h + "h"));
    assert.match(alerts[0].link, /conversationId=chat/);
    assert.equal(alerts[0].isRead, false);
    await f.pg.query('UPDATE "Notification" SET "isRead"=true');
  }
  await f.run(96);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.notices())[0].isRead, true);
});

test("uma resposta, inclusive áudio, entre a seleção e o envio encerra a tentativa", async (t) => {
  const f = await simulation(t);
  f.env.during = async () => {
    await f.add("entrada", 2, false, "");
    await f.pg.query("UPDATE \"WhatsAppMessage\" SET type='audio' WHERE id='entrada'");
  };
  await f.run(2);
  await f.run(24);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.notices(), []);
});

test("agendamento criado enquanto a Alice prepara a mensagem impede o envio e os avisos", async (t) => {
  const f = await simulation(t);
  f.env.during = async () =>
    f.pg.query(`INSERT INTO "Agendamento" VALUES ('SBC','(11) 99999-1111',$1,$2,'pendente','Avaliação')`, [
      at(2),
      at(78),
    ]);
  await f.run(2);
  await f.run(24);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.notices(), []);
});

test("timeout depois da chamada não permite segunda tentativa nem aviso de que o lead ignorou uma mensagem", async (t) => {
  const f = await simulation(t);
  f.env.error = true;
  await f.run(2);
  await f.run(3);
  await f.run(24);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.notices(), []);
});

test("o aviso pendente perde a validade se o lead respondeu e o atendente assumiu", async (t) => {
  const f = await simulation(t);
  await f.run(2);
  await f.run(24);
  await f.add("lead", 25, false, "Quero");
  await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual'`);
  await f.run(25.25);
  assert.equal((await f.notices()).filter((x) => !x.isRead).length, 0);
  await f.run(72);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.notices()).filter((x) => !x.isRead).length, 0);
});
test("não empilha horários vencidos, não envia fora da janela e deixa um único aviso se o cron atrasou", async (t) => {
  const f = await simulation(t);
  await f.run(9);
  await f.run(22);
  assert.equal(f.calls.length, 0);
  await f.run(48);
  await f.run(48.5);
  assert.equal(f.calls.length, 0);
  const itens = await f.notices();
  assert.equal(itens.length, 1);
  assert.match(itens[0].title, /48h/);
});
test("um novo bloco antes de 2h reinicia o prazo, depois da retomada não cria outra", async (t) => {
  const f = await simulation(t);
  await f.add("b", 1, false, "Quanto fica?");
  await f.add("c", 1.2, true, "Quer saber o valor?", "Alice");
  await f.record({ outboundId: "c", sourceId: "b", sentAt: at(1.2), topic: "price" });
  await f.run(2);
  assert.equal(f.calls.length, 0);
  await f.run(3.25);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].message, returnMessage("price"));
  await f.add("d", 4, false, "Sim");
  await f.add("e", 4.25, true, "Qual região?", "Alice");
  await f.record({ outboundId: "e", sourceId: "d", sentAt: at(4.25) });
  await f.run(6.25);
  await f.run(26);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.notices(), []);
});
test("pausas, recusa, retorno manual, pacote, transferência ou intervenção humana impedem a retomada", async (t) => {
  const f = await simulation(t);
  const cases = [
    `UPDATE "WhatsAppConversation" SET "aiMode"='manual'`,
    `UPDATE "WhatsAppConversation" SET "blockedAt"=now()`,
    `UPDATE "WhatsAppConversation" SET "archivedAt"=now()`,
    `UPDATE "WhatsAppConversation" SET "commercialPaused"=TRUE`,
    `UPDATE "WhatsAppConversation" SET "callbackQueueStatus"='suppressed_closed_package'`,
    `UPDATE "WhatsAppConversation" SET "aiModeUpdatedAt"='2026-12-15 14:00'`,
    `UPDATE "User" SET "isActive"=false`,
    `UPDATE "WhatsAppContact" SET unit='Osasco'`,
    `INSERT INTO "Client" VALUES('cl','11999991111','Osasco',null,'SBC')`,
    `INSERT INTO "Client" VALUES('cl','11999991111','SBC',null,'SBC',true)`,
    `UPDATE "WhatsAppInstance" SET unit='Osasco'`,
    `INSERT INTO "WhatsAppConversationFollowUp" VALUES ('chat','scheduled')`,
    `INSERT INTO "PipelineCommercialHold" VALUES ('chat')`,
    `INSERT INTO "Client" VALUES('cl','11999991111','SBC','11999991111')`,
    `INSERT INTO "Client" VALUES('cl','11999991111','SBC',null); INSERT INTO "Package" VALUES('cl','SBC','ativo')`,
    `INSERT INTO "Client" VALUES('cl','11999991111','SBC',null); INSERT INTO "SalesPipeline" VALUES('cl','SBC','fechado')`,
    `UPDATE "WhatsAppMessage" SET status='deleted' WHERE id='a'`,
    `INSERT INTO "WhatsAppMessage"(id,"conversationId","fromMe",timestamp) VALUES ('humano','chat',true,'2026-12-15 14:00')`,
    `UPDATE "AppSetting" SET value='paused'`,
  ];
  for (const sql of cases) {
    await f.pg.exec("BEGIN;" + sql);
    try {
      await f.run(2);
      await f.run(24);
      assert.equal(f.calls.length, 0, sql);
      assert.deepEqual(await f.notices(), [], sql);
    } finally {
      await f.pg.exec("ROLLBACK");
    }
  }
});

test("comparação só inclui coortes maduras, separa a resposta após retomada e ignora avaliação de outra unidade", async (t) => {
  const f = await simulation(t);
  const { sbcOpeningResults } = await import("@/lib/ai-assistant/autonomy/sbc-return-results");
  await f.pg.query(`UPDATE "AliceSbcReturn" SET variant='control',"exposedAt"="sentAt"`);
  await f.run(2);
  await f.add("reply", 3, false, "Claro!");
  await f.pg.query(`INSERT INTO "Agendamento" VALUES ('Osasco','11999991111',$1,$2,'pendente','Avaliação')`, [
    at(4),
    at(80),
  ]);
  const [early] = await sbcOpeningResults(f.db, at(6));
  assert.equal(early.mature24, 0);
  assert.equal(early.responded24, 0);
  const [group] = await sbcOpeningResults(f.db, at(25));
  assert.equal(group.variant, "control");
  assert.equal(group.mature24, 1);
  assert.equal(group.responded24, 1);
  assert.equal(group.afterNudge24, 1);
  assert.equal(group.evaluations24, 0);
  await f.pg.query(`INSERT INTO "Agendamento" VALUES ('SBC','+55 (11) 99999-1111',$1,$2,'pendente','Avaliação')`, [
    at(5),
    at(80),
  ]);
  const [final] = await sbcOpeningResults(f.db, at(80));
  assert.equal(final.evaluations24, 1);
  assert.equal(final.evaluations72, 1);
});

test("aviso interno deixa de valer com avaliação externa, perda de acesso ou retorno manual", async (t) => {
  const f = await simulation(t);
  await f.run(2);
  await f.run(24);
  assert.equal((await f.notices())[0].isRead, false);
  for (const sql of [
    `INSERT INTO "Agendamento" VALUES ('SBC','(11) 99999-1111','2026-12-16 13:01','2026-12-21','pendente','Avaliação')`,
    `UPDATE "User" SET "isActive"=false`,
    `INSERT INTO "WhatsAppConversationFollowUp" VALUES ('chat','scheduled')`,
  ]) {
    await f.pg.exec("BEGIN;" + sql);
    try {
      await f.run(25);
      assert.equal((await f.notices())[0].isRead, true, sql);
      await f.run(48);
      assert.equal((await f.notices())[0].isRead, true, sql);
    } finally {
      await f.pg.exec("ROLLBACK");
    }
  }
});

test("respeita horário de São Paulo e a janela da mensagem do lead mesmo quando o cron roda tarde", async (t) => {
  const f = await simulation(t);
  // Partida às 10h. Na manhã seguinte a caixa reabre às 9h.
  await f.run(22.99);
  assert.equal(f.calls.length, 0);
  await f.run(23);
  assert.equal(f.calls.length, 1);
  await f.run(24);
  assert.equal((await f.notices()).length, 1);
});
test("silêncio de 24h desde a entrada impede a mensagem mesmo antes de vencer a etapa interna", async (t) => {
  const f = await simulation(t);
  await f.run(23.999);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.notices(), []);
  await f.run(24);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.notices()).length, 1);
});
test("desativação entre a escolha e a chamada e mudança do JID interrompem o contato", async (t) => {
  const f = await simulation(t);
  await f.pg.exec("BEGIN");
  let enabled = true;
  f.env.enabled = async () => enabled;
  f.env.during = async () => {
    enabled = false;
  };
  await f.run(2);
  assert.equal(f.calls.length, 0);
  await f.pg.exec("ROLLBACK");
  enabled = true;
  f.env.during = async () => f.pg.query(`UPDATE "WhatsAppConversation" SET "lastKnownJid"='outro@lid'`);
  await f.run(2);
  assert.equal(f.calls.length, 0);
});
