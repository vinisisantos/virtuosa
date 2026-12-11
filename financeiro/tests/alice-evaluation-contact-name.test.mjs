import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Prisma } from "@prisma/client";
import { ALICE_AUTONOMY_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/policy.ts";

globalThis.prisma = {};
const { captureSbcEvaluationContactName } = await import("../src/lib/whatsapp/evaluation-contact-name.ts");

const now = new Date("2026-12-07T17:41:00Z");
const earlier = { id: "question", messageId: "wa-question", fromMe: true, status: "delivered", type: "text",
  timestamp: new Date("2026-12-01T19:58:00Z"), body: "Qual seria o seu nome para que eu possa finalizar o seu agendamento?" };
const reentry = { id: "ad", fromMe: false, status: "read", type: "text",
  timestamp: new Date("2026-12-07T17:40:00Z"), body: "Olá! Vim pelo BOTOX PINK FRIDAY, posso ter mais informações sobre isso?" };
const reply = { id: "name", fromMe: false, status: "read", type: "text",
  timestamp: new Date("2026-12-07T17:40:01Z"), body: "Daniel Almeida Rocha" };
const input = { conversationId: "chat", instanceId: ALICE_AUTONOMY_INSTANCE_ID, sourceMessageId: reply.id,
  contact: { id: "contact", phone: "5511900000000", name: "5511900000000" }, text: reply.body };

function fixture(messages = [reply, reentry, earlier], count = 1) {
  const reads = [];
  const writes = [];
  const database = {
    $queryRaw: async (strings, ...values) => {
      reads.push(values);
      assert.match(strings.join("?"), /"conversationId"=\?/u);
      assert.match(strings.join("?"), /LIMIT 4/u);
      return [...messages];
    },
    $executeRaw: async (strings, ...values) => { writes.push({ sql: strings.join("?"), values }); return count; },
  };
  return { database, reads, writes };
}

test("grava o nome do primeiro retorno mesmo dias depois e após reentrada pelo anúncio", async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE TABLE "WhatsAppContact" (id text PRIMARY KEY, phone text, name text, "updatedAt" timestamp);
      CREATE TABLE "WhatsAppConversation" (id text PRIMARY KEY, "contactId" text, "instanceId" text, "updatedAt" timestamp);
      CREATE TABLE "WhatsAppMessage" (id text PRIMARY KEY, "conversationId" text, "messageId" text, "quotedMessageId" text,
        "fromMe" boolean, body text, type text, status text, timestamp timestamptz, "createdAt" timestamptz);
      INSERT INTO "WhatsAppContact" VALUES ('contact','5511900000000','5511900000000','2026-12-01');
      INSERT INTO "WhatsAppConversation" VALUES ('chat','contact','${ALICE_AUTONOMY_INSTANCE_ID}','2026-12-01');
    `);
    for (const entry of [earlier, reentry, reply, { ...reply, id: "later", body: "Obrigada", timestamp: now }]) {
      await pg.query(`INSERT INTO "WhatsAppMessage" VALUES ($1,'chat',$1,NULL,$2,$3,'text',$4,$5,$5)`,
        [entry.id, entry.fromMe, entry.body, entry.status, entry.timestamp.toISOString()]);
    }
    const query = (strings, ...values) => {
      const sql = Prisma.sql(strings, ...values);
      return pg.query(sql.text, sql.values);
    };
    const db = {
      $queryRaw: async (...args) => (await query(...args)).rows,
      $executeRaw: async (...args) => (await query(...args)).affectedRows,
    };
    const save = () => captureSbcEvaluationContactName(input, db, now);
    assert.equal(await save(), true);
    assert.equal(await save(), false, "repetir o evento não sobrescreve o nome");
    const { rows: [row] } = await pg.query(`SELECT p.name, c."updatedAt">'2026-12-01'::timestamp AS refreshed
      FROM "WhatsAppContact" p JOIN "WhatsAppConversation" c ON c."contactId"=p.id`);
    assert.deepEqual(row, { name: "Daniel Almeida Rocha", refreshed: true });
  } finally {
    await pg.close();
  }
});

test("preserva o nome já salvo, outras caixas e entradas sem uma resposta de nome válida", async () => {
  for (const source of [
    { ...input, contact: { ...input.contact, name: "Daniel" } },
    { ...input, instanceId: "other" },
    { ...input, text: "Quero reagendar" },
  ]) {
    const f = fixture();
    assert.equal(await captureSbcEvaluationContactName(source, f.database, now), false);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.writes, []);
  }
  for (const messages of [
    [reply, reentry],
    [reply, { ...earlier, body: "Que horário fica melhor para você?" }],
    [{ ...reply, id: "another-message" }, earlier],
    [{ ...reply, quotedMessageId: "other-question" }, earlier],
  ]) {
    const f = fixture(messages);
    assert.equal(await captureSbcEvaluationContactName(input, f.database, now), false);
    assert.deepEqual(f.writes, []);
  }
});

test("uma alteração concorrente do nome encerra a atualização sem sobrescrever o cadastro", async () => {
  const f = fixture(undefined, 0);
  assert.equal(await captureSbcEvaluationContactName(input, f.database, now), false);
  assert.equal(f.writes.length, 1);
});

test("atualiza o apelido numérico somente após uma resposta válida ao pedido de nome", async () => {
  const question = { ...earlier, timestamp: new Date("2026-12-07T17:39:00Z"), body: "A avaliação ainda não foi agendada. Para registrar sua avaliação no seu nome, como você se chama?" };
  const address = { ...reentry, body: "Me passa o endereço e um ponto de referência" };
  const candidate = { ...input, contact: { ...input.contact, name: "Apelido1234" } };
  const f = fixture([reply, address, question]);
  assert.equal(await captureSbcEvaluationContactName(candidate, f.database, now), true);
  assert.ok(f.writes[0].values.includes("Apelido1234"), "compara com o cadastro antes de atualizar");
  const differentContext = fixture([reply, { ...address, body: "Prefiro reagendar" }, question]);
  assert.equal(await captureSbcEvaluationContactName(candidate, differentContext.database, now), false);
  assert.equal(differentContext.writes.length, 0);
});
