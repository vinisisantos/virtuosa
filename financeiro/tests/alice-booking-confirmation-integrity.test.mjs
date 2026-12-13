import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { activateFixture, database, insertTurn } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/policy.ts";
import { LEADS_OSASCO_INSTANCE_ID, OSASCO_WEEKEND_CONFIG_KEY } from "../src/lib/ai-assistant/autonomy/unit-window.ts";

globalThis.prisma = {};
globalThis.fetch = async () => { throw new Error("Rede externa proibida"); };
const { sendEvaluationScheduleConfirmation } = await import("../src/lib/whatsapp/evaluation-schedule-confirmation.ts");

const now = new Date("2026-12-12T18:00:00Z");
const startTime = new Date("2026-12-14T19:00:00Z");

async function seed(pg, unit) {
  const instanceId = unit === "SBC" ? ALICE_AUTONOMY_INSTANCE_ID : LEADS_OSASCO_INSTANCE_ID;
  if (unit === "Osasco") {
    await pg.exec(await readFile(new URL("../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql", import.meta.url), "utf8"));
    await pg.query('UPDATE "AppSetting" SET value=$1 WHERE key=$2', [
      JSON.stringify({ enabled: true, instanceId, activatedAt: now.toISOString() }), OSASCO_WEEKEND_CONFIG_KEY,
    ]);
  }
  await activateFixture(pg, instanceId, now);
  await pg.query('UPDATE "WhatsAppInstance" SET unit=$1 WHERE id=$2', [unit, instanceId]);
  await insertTurn(pg, { instanceId, unit, status: "processing" });
  await pg.query(`UPDATE "AliceAutonomousTurn" SET "claimToken"='claim', "claimedAt"=$1, "createdAt"=$1`, [now]);
  await pg.exec(`
    ALTER TABLE "WhatsAppConversation" ADD COLUMN "contactId" text;
    UPDATE "WhatsAppConversation" SET "aiMode"='agent',"contactId"='contact-a' WHERE id='conversation-a';
    CREATE TABLE "WhatsAppContact" (id text PRIMARY KEY, phone text);
    INSERT INTO "WhatsAppContact" VALUES ('contact-a','5511900001234');
    ALTER TABLE "Agendamento" ADD COLUMN "clientName" text;
    INSERT INTO "AliceAutoSchedule" (id,"conversationId","replyMessageId","appointmentId",state)
      VALUES ('booking','conversation-a','source-a','evaluation','sending');
  `);
  await pg.query(`INSERT INTO "Agendamento" (id,unit,"clientName","clientPhone",procedimento,status,"startTime","endTime")
    VALUES ('evaluation',$1,'Cliente Teste','(11) 90000-1234','Avaliação','pendente',$2,$3)`,
    [unit, startTime, new Date(+startTime + 3600000)]);
  return {
    request: {}, unit, instanceId, conversationId: "conversation-a", clientName: "Cliente Teste", clientPhone: "5511900001234",
    appointmentId: "evaluation", appointmentStatus: "pendente", startTime, requireProviderMessageId: true,
    autonomyClaim: { turnId: "turn-a", sourceMessageId: "source-a", claimToken: "claim" },
  };
}

for (const unit of ["SBC", "Osasco"]) test(`confirmação inicial da Alice em ${unit} só sai com reserva atual da própria conversa`, async t => {
  const { pg, adapter } = await database({ memory: true });
  t.after(() => pg.close());
  const params = await seed(pg, unit);
  t.mock.timers.enable({ apis: ["Date"], now: +now });
  const errors = [];
  t.mock.method(console, "error", (_message, error) => errors.push(error));
  const attempts = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    attempts.push(JSON.parse(options.body));
    return Response.json({ key: { id: "provider-synthetic" } });
  });

  let change, finalReads;
  Object.assign(globalThis.prisma, adapter, {
    $queryRaw: async sql => { finalReads++; return adapter.$queryRaw(sql); },
    automation: { findFirst: async () => null },
    whatsAppInstance: { findFirst: async () => ({ id: params.instanceId, unit, name: "fixture", status: "connected", provider: "evolution" }) },
    whatsAppConversation: {
      ...adapter.whatsAppConversation,
      // O remetente faz esta consulta após montar o texto, logo antes da autorização final.
      findUnique: async () => {
        if (change) await pg.exec(change);
        return { blockedAt: null };
      },
      update: async () => ({}),
    },
    whatsAppMessage: { ...adapter.whatsAppMessage, create: async () => ({ id: "echo", status: "sent" }) },
  });

  async function attempt(sql, overrides = {}) {
    change = sql;
    finalReads = attempts.length = errors.length = 0;
    await pg.exec("BEGIN");
    try {
      const result = await sendEvaluationScheduleConfirmation({ ...params, ...overrides });
      assert.ok(finalReads <= 1, "no máximo uma leitura adicional na autorização final");
      return result.status;
    } finally { await pg.exec("ROLLBACK"); }
  }

  assert.equal(await attempt(null), "sent");
  assert.equal(finalReads, 1);
  assert.equal(attempts.length, 1);
  assert.match(attempts[0].text, /16:00/);
  for (const method of ["update", "updateMany"]) {
    const chats = globalThis.prisma.whatsAppConversation;
    const original = chats[method];
    try {
      chats[method] = async () => { throw new Error("falha de projeção do Inbox"); };
      assert.equal(await attempt(null), "sent", method);
      assert.equal(attempts.length, 1);
      assert.equal(errors.length, 1);
    } finally {
      chats[method] = original;
    }
  }
  const messages = globalThis.prisma.whatsAppMessage;
  const create = messages.create;
  try {
    messages.create = async () => { throw new Error("mensagem não persistida"); };
    assert.equal(await attempt(null), "failed");
    assert.equal(attempts.length, 1);
  } finally {
    messages.create = create;
  }
  assert.equal(await attempt(`UPDATE "AliceAutonomousTurn" SET "appointmentId"='evaluation'`), "sent");
  if (unit === "SBC") {
    assert.equal(await attempt(`UPDATE "Agendamento" SET status='confirmado'`, { appointmentStatus: "confirmado" }), "sent");
  }

  for (const sql of [
    `UPDATE "Agendamento" SET status='desmarcou'`,
    `UPDATE "Agendamento" SET status='confirmado'`,
    `UPDATE "Agendamento" SET "startTime"="startTime"+interval '1 hour'`,
    `UPDATE "Agendamento" SET "clientName"='Outra Pessoa'`,
    `UPDATE "Agendamento" SET "clientPhone"='5511900001235'`,
    `UPDATE "Agendamento" SET "clientPhone"=NULL`,
    `UPDATE "Agendamento" SET unit='SCS'`,
    `UPDATE "Agendamento" SET procedimento='Sessão'`,
    `DELETE FROM "Agendamento"`,
    `UPDATE "AliceAutoSchedule" SET state='submitted'`,
    `UPDATE "AliceAutoSchedule" SET "conversationId"='conversation-b'`,
    `UPDATE "AliceAutoSchedule" SET "replyMessageId"='other'`,
    `UPDATE "AliceAutoSchedule" SET "appointmentId"='another'`,
    `UPDATE "AliceAutonomousTurn" SET "appointmentId"='another'`,
    `UPDATE "WhatsAppContact" SET phone='5511900001235'`,
    `UPDATE "WhatsAppConversation" SET "lastKnownJid"='12345@lid'`,
    `UPDATE "WhatsAppConversation" SET "aiMode"='manual'`,
  ]) {
    assert.equal(await attempt(sql), "failed", sql);
    assert.equal(attempts.length, 0, sql);
    assert.match(errors[0]?.message, /antes da confirmação/, sql);
  }
  for (const override of [{ appointmentId: undefined }, { appointmentStatus: undefined }, { appointmentId: "other" }]) {
    assert.equal(await attempt(null, override), "failed");
    assert.equal(attempts.length, 0);
  }
  assert.equal(await attempt(`UPDATE "Agendamento" SET "startTime"='2026-12-12 18:00:00'`, { startTime: now }), "failed");
  assert.equal(attempts.length, 0);
  assert.equal(await attempt(`UPDATE "Agendamento" SET status='desmarcou'`, { appointmentStatus: "desmarcou" }), "failed");
  assert.equal(attempts.length, 0);
});
