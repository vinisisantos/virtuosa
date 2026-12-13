import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";

const state = globalThis.inboundState = { after: [], broadcasts: [] };
globalThis.inboundNextResponse = (await import("next/server.js")).NextResponse;
registerHooks({ resolve(specifier, context, next) {
  const stubs = {
    "next/server": "export const NextResponse = globalThis.inboundNextResponse; export const after = task => globalThis.inboundState.after.push(task);",
    "@/lib/whatsapp-call-block-sync": "export async function ensureCallRejectApplied() {}",
    "@/lib/whatsapp/inbox-realtime": "export async function broadcastInboxRealtimeChange(change) { globalThis.inboundState.broadcasts.push(change); return true; }",
    "@/lib/whatsapp/automation-sender": "export async function sendAutomationText() { throw new Error('Envio proibido no teste'); }",
    "@/lib/whatsapp/campaign-welcome": "export async function enqueueWelcome() { throw new Error('proibido'); } export async function findWelcomeReception() { throw new Error('proibido'); }",
  };
  if (stubs[specifier]) return { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  if (specifier.startsWith(".") && context.parentURL && existsSync(new URL(`${specifier}.ts`, context.parentURL))) {
    return next(new URL(`${specifier}.ts`, context.parentURL).href, context);
  }
  return next(specifier, context);
} });

const { INBOUND_RETRY_BUDGET_MS, isTransientDatabaseError, persistWithRetry } = await import("../src/lib/whatsapp/inbound-persistence.ts");
const busy = () => Object.assign(new Error("Transaction API error: Unable to start a transaction in the given time."), { code: "P2028" });
const phone = "5511999990000";
const epoch = date => Math.floor(+date / 1000);
let contact, conversation, messages, jobs, logs, failures, options, instanceError;

const tx = {
  whatsAppMessage: {
    createMany: async ({ data: [row] }) => {
      if (messages.some(m => m.messageId === row.messageId)) return { count: 0 };
      messages.push({ id: `row-${messages.length}`, ...row });
      return { count: 1 };
    },
    findUnique: async ({ where }) => messages.find(m => m.messageId === where.conversationId_messageId.messageId) || null,
    findFirst: async () => null,
  },
  whatsAppConversation: {
    findUnique: async () => ({ callbackQueueStatus: null, commercialPaused: false, callbackAttempts: [] }),
    update: async ({ data }) => {
      const { unreadCount, ...rest } = data;
      Object.assign(conversation, rest);
      if (unreadCount?.increment) conversation.unreadCount += unreadCount.increment;
      return { ...conversation };
    },
    updateMany: async () => ({ count: 0 }),
  },
  whatsAppInboundPostProcessJob: { upsert: async ({ create }) => { jobs.push(create); return create; }, create: async ({ data }) => { jobs.push(data); return data; },
    createMany: async ({ data }) => { jobs.push(...[data].flat()); return { count: 1 }; } },
  $queryRaw: async () => [{ inFlight: false }],
};
globalThis.prisma = {
  ...tx,
  $transaction: async (work, opts) => {
    options.push(opts);
    const error = failures.shift();
    if (error) throw error;
    return work(tx);
  },
  whatsAppInstance: { findFirst: async ({ where }) => {
    if (instanceError) throw instanceError;
    return { id: "instance-a", name: where.name, unit: "SBC", provider: "evolution", capturesLeads: true };
  } },
  whatsAppContact: { findUnique: async () => contact, findFirst: async () => null, update: async () => contact,
    create: async ({ data }) => (contact = { id: "contact", ...data }) },
  whatsAppConversation: { ...tx.whatsAppConversation,
    findUnique: async () => conversation && { ...conversation },
    create: async ({ data }) => (conversation = { id: "chat", unreadCount: 0, archivedAt: null, ...data }) && { ...conversation } },
  webhookLog: { create: async ({ data }) => { logs.push(data); return data; } },
};
const { POST } = await import("../src/app/api/whatsapp/webhook/route.ts");
const item = (id, text, at, fromMe = false) => ({ key: { id, remoteJid: `${phone}@s.whatsapp.net`, fromMe }, pushName: "Cliente Teste",
  message: { conversation: text }, messageType: "conversation", messageTimestamp: epoch(at), status: "DELIVERY_ACK" });
const send = (data, event = "messages.upsert") => POST(new Request("http://localhost/api/whatsapp/webhook", { method: "POST",
  headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event, instance: "caixa", data }) }));
const flush = async () => { while (state.after.length) await state.after.shift()(); };

beforeEach(() => {
  contact = null; conversation = null; messages = []; jobs = []; logs = []; failures = []; options = []; instanceError = null;
  state.after = []; state.broadcasts = [];
  for (const level of ["info", "warn", "error"]) mock.method(console, level, () => {});
});
afterEach(() => mock.restoreAll());

test("conexão ocupada por um instante não perde a mensagem nem exige reenvio", async () => {
  failures = [busy()];
  assert.equal((await send(item("a", "Oi", new Date()))).status, 200);
  assert.deepEqual(messages.map(m => m.messageId), ["a"]);
  assert.equal(options.length, 2);
  assert.ok(options.every(o => o.maxWait > 2_000));
  assert.equal(conversation.unreadCount, 1);
  assert.equal(logs.length, 0);
});

test("falha persistente pede reenvio, registra o erro e o reenvio grava uma única vez", async () => {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000), message = item("a", "Quero agendar", at);
  failures = [busy(), busy(), busy()];
  const failed = await send(message);
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).success, false);
  assert.equal(messages.length, 0);
  await flush();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].eventType, "message_error");

  assert.equal((await send(message)).status, 200);
  assert.equal((await send(message)).status, 200);
  assert.equal(messages.length, 1);
  assert.equal(jobs.length, 1);
  assert.equal(conversation.unreadCount, 1);
  assert.equal(state.broadcasts.length, 1);
  // O lead continua sendo tratado como novo, mesmo com a conversa criada na tentativa que falhou.
  assert.match(JSON.stringify(jobs[0].payload), /"conversationWasCreated":true/);
});

test("em lote, o que já foi gravado não se repete no reenvio", async () => {
  const at = new Date(), batch = [item("a", "Oi", at), item("b", "Quanto custa?", at)];
  const run = globalThis.prisma.$transaction;
  let calls = 0;
  globalThis.prisma.$transaction = async (work, opts) => { if (++calls > 1 && calls < 5) throw busy(); return run(work, opts); };
  try {
    assert.equal((await send(batch)).status, 503);
    assert.deepEqual(messages.map(m => m.messageId), ["a"]);
    assert.equal((await send(batch)).status, 200);
  } finally { globalThis.prisma.$transaction = run; }
  assert.deepEqual(messages.map(m => m.messageId), ["a", "b"]);
  assert.equal(conversation.unreadCount, 2);
});

test("mensagem reenviada com atraso entra no histórico sem trocar a prévia mais nova", async () => {
  const now = Date.now();
  await send(item("nova", "Mensagem nova", new Date(now)));
  await send(item("antiga", "Mensagem antiga", new Date(now - 60_000)));
  assert.equal(messages.length, 2);
  assert.equal(conversation.lastMessage, "Mensagem nova");
  assert.equal(epoch(conversation.lastMessageAt), epoch(now));
  assert.equal(conversation.unreadCount, 2);
  assert.match(JSON.stringify(jobs[1].payload), /"conversationWasCreated":false/);
});

test("erro permanente não provoca reenvio em laço", async () => {
  failures = [Object.assign(new Error("dado inválido"), { code: "P2000" })];
  assert.equal((await send(item("a", "Oi", new Date()))).status, 200);
  assert.equal(options.length, 1);
  assert.equal(logs.length, 1);
});

test("falha ao localizar a caixa também pede reenvio só para mensagens", async () => {
  instanceError = Object.assign(new Error("pool"), { code: "P2024" });
  assert.equal((await send(item("a", "Oi", new Date()))).status, 503);
  assert.equal((await send({ state: "open" }, "connection.update")).status, 200);
});

test("novas tentativas respeitam o prazo de resposta", async () => {
  let calls = 0;
  const fail = async () => { calls += 1; throw busy(); };
  await assert.rejects(persistWithRetry(fail, new Date(Date.now() - INBOUND_RETRY_BUDGET_MS), async () => {}));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(persistWithRetry(fail, new Date(), async () => {}));
  assert.equal(calls, 3);
  assert.equal(isTransientDatabaseError({ errorCode: "P1001" }), true);
  for (const other of [null, "P2028", new Error("x"), { code: "P2002" }]) assert.equal(isTransientDatabaseError(other), false);
});
