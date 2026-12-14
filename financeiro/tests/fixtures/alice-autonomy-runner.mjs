import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { activateFixture, database, insertTurn } from "./alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID } from "../../src/lib/ai-assistant/autonomy/policy.ts";

export async function runnerFixture(claimTurn, options) {
  const { pg, adapter } = await database(options);
  await pg.exec('ALTER TABLE "WhatsAppConversation" ADD COLUMN "createdAt" timestamp DEFAULT now()');
  await pg.exec(await readFile(new URL("../../prisma/migrations/20261214141500_alice_sbc_returns/migration.sql", import.meta.url), "utf8"));
  const state = { clock: new Date(), generations: 0, sends: [], handoffs: [], transactionOpen: false };
  await activateFixture(pg, ALICE_AUTONOMY_INSTANCE_ID, state.clock);
  await pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='agent', "unreadCount"=1,
    "lastInboundAt"=(SELECT timestamp FROM "WhatsAppMessage" WHERE id='source-a') WHERE id='conversation-a'`);
  await insertTurn(pg, { instanceId: ALICE_AUTONOMY_INSTANCE_ID });
  await options?.beforeClaim?.(pg);
  const claim = await claimTurn(adapter);
  const schedulingRows = new Map();
  const aliceSchedulingState = {
    findUnique: async ({ where }) => schedulingRows.get(where.conversationId) || null,
    upsert: async ({ where, create, update }) => {
      const row = { ...(schedulingRows.get(where.conversationId) || create), ...update };
      schedulingRows.set(where.conversationId, row);
      return row;
    },
    update: async ({ where, data }) => {
      const row = { ...schedulingRows.get(where.conversationId), ...data };
      schedulingRows.set(where.conversationId, row);
      return row;
    },
    deleteMany: async ({ where }) => ({ count: Number(schedulingRows.delete(where.conversationId)) }),
  };
  state.schedulingRows = schedulingRows;
  const databaseProxy = { ...adapter, aliceSchedulingState, $transaction: async (operation) => adapter.$transaction(async (tx) => {
    state.transactionOpen = true;
    try { return await operation(tx); } finally { state.transactionOpen = false; }
  }) };
  const deps = {
    database: databaseProxy,
    now: () => new Date(state.clock),
    runtimeStatus: () => ({ ready: true, blockers: [] }),
    loadConfig: async () => ({ enabled: true }),
    loadContext: async (turn) => ({
      conversation: await adapter.whatsAppConversation.findFirst({ where: { id: turn.conversationId } }),
      messages: [{ fromMe: false, body: "Quero saber mais", id: "source-a" }],
      source: { id: turn.sourceMessageId, body: "Quero saber mais" },
      contactName: "Cliente de teste", handoffReason: state.handoffReason || null, prompt: {},
    }),
    generate: async () => {
      assert.equal(state.transactionOpen, false);
      state.generations++;
      await state.onGenerate?.();
      return { messages: ["Olá, sou a Alice, assistente virtual da Virtuosa.", "Você já realizou esse procedimento antes?"],
        needsHuman: false, model: "claude-sonnet-4-6", inputTokens: 1_000, outputTokens: 100,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costMicroUsd: 4_500, generationMs: 50, usageRecorded: true };
    },
    send: async (params) => {
      assert.equal(state.transactionOpen, false);
      await state.onBeforeSend?.();
      await params.beforeSend();
      state.sends.push(params.message);
      if (state.failSend) throw new Error("simulated network timeout after request began");
      const messageId = `provider-fixture-${state.sends.length}`;
      const sentAt = new Date(state.clock);
      await pg.query('INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",timestamp,"createdAt","respondedByName",body,status) VALUES ($1,$2,$1,TRUE,$3,$3,$4,$5,\'sent\')',
        [messageId, params.conversationId, sentAt, params.respondedByName, params.message]);
      return { messageId, messageRowId: messageId, sentAt };
    },
    handoff: async (params) => { state.handoffs.push(params); },
  };
  const readTurn = async () => (await pg.query('SELECT * FROM "AliceAutonomousTurn" WHERE id=$1', [claim.turn.id])).rows[0];
  const readChat = (id = claim.turn.conversationId) => adapter.whatsAppConversation.findFirst({ where: { id } });
  return { pg, adapter, claim, deps, state, readTurn, readChat };
}
