import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server.js";
import { ALICE_AUTONOMY_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/policy.ts";

const state = globalThis.aliceModeTest = {};
const replacements = {
  "next/server": `export {NextRequest,NextResponse} from ${JSON.stringify(import.meta.resolve("next/server.js"))};
    export const after=(task)=>globalThis.aliceModeTest.after.push(task);`,
  "@/lib/db": "export const prisma=globalThis.aliceModeTest.db;",
  "@/lib/auth": "export const getUserFromHeaders=()=>globalThis.aliceModeTest.user;",
  "@/lib/ai-assistant/access": "export function requireAliceAuthorizedUser(){}",
  "@/lib/ai-assistant/context": "export async function loadAccessibleAliceConversation(){return globalThis.aliceModeTest.access;}",
  "@/lib/ai-assistant/generate": "export async function generateConversationSuggestion(){throw new Error('Não pode gerar modelos neste teste');}",
  "@/lib/ai-assistant/runtime": "export function requireAliceLiveRuntime(){}",
  "@/lib/ai-assistant/autonomy/config": "export async function loadAliceAutonomyConfig(){return {enabled:globalThis.aliceModeTest.enabled,activatedAt:new Date().toISOString()};} export const aliceAutonomyRuntimeStatus=()=>({ready:globalThis.aliceModeTest.ready});",
  "@/lib/ai-assistant/autonomy/queue": "const s=globalThis.aliceModeTest; export async function pauseAliceForHuman(){s.events.push('pause');} export async function lockAliceQueue(){} export async function enqueueAliceTurnInTransaction(input){s.events.push(input);return s.enqueueResult;} export const enqueueAliceAutonomousTurn=enqueueAliceTurnInTransaction;",
  "@/lib/ai-assistant/autonomy/worker": "export async function dispatchActivatedAliceTurn(_req,id){globalThis.aliceModeTest.dispatched.push(id);}",
};
registerHooks({ resolve(specifier, context, next) {
  if (replacements[specifier]) return { url: `data:text/javascript,${encodeURIComponent(replacements[specifier])}`, shortCircuit: true };
  return next(specifier, context);
} });
state.db = {
  $transaction: async (callback) => {
    const previous = state.events.length;
    try { return await callback(state.db); } catch (error) { state.events.length = previous; throw error; }
  },
  whatsAppConversation: {
    update: async ({ data }) => { state.events.push(`mode:${data.aiMode}`); return { aiMode: data.aiMode }; },
    updateMany: async ({ data }) => { state.events.push(`mode:${data.aiMode}`); return { count: 1 }; },
  },
  whatsAppMessage: { findFirst: async () => state.latest },
  aliceAutonomousTurn: { findUnique: async () => null, updateMany: async (input) => { state.released.push(input); return { count: 1 }; } },
};
const { PATCH } = await import("../src/app/api/crm/ai-assistant/suggestions/route.ts");
beforeEach(() => {
  state.user = { userId: "operator" }; state.enabled = true; state.ready = true; state.events = [];
  state.access = { unit: "SBC", conversation: { instanceId: ALICE_AUTONOMY_INSTANCE_ID, aiMode: "suggestions" } };
  state.latest = { id: "internal-message", timestamp: new Date(), fromMe: false };
  state.enqueueResult = { queued: true, reason: "queued", turnId: "pending-turn" };
  state.after = []; state.released = []; state.dispatched = [];
});
const mode = (value, pin) => PATCH(new NextRequest("https://example.test/api/crm/ai-assistant/suggestions", {
  method: "PATCH", body: JSON.stringify({ conversationId: "conversation", action: "mode", mode: value, expectedSourceMessageId: pin }),
}));

test("PATCH rejeita unidade divergente, outra caixa ou operação inativa", async () => {
  for (const change of [() => { state.access.unit = "Osasco"; }, () => { state.access.conversation.instanceId = "other-sbc"; }]) {
    change(); assert.equal((await mode("agent")).status, 403); assert.deepEqual(state.events, []);
    state.access = { unit: "SBC", conversation: { instanceId: ALICE_AUTONOMY_INSTANCE_ID, aiMode: "suggestions" } };
  }
  state.enabled = false; assert.equal((await mode("agent")).status, 409); assert.deepEqual(state.events, []);
  state.enabled = true; state.ready = false; assert.equal((await mode("agent")).status, 409); assert.deepEqual(state.events, []);
});

test("PATCH exige usuário e ativação explícita enfileira só a fonte interna da conversa autorizada", async () => {
  state.user = null; assert.equal((await mode("agent")).status, 401); assert.deepEqual(state.events, []);
  state.user = { userId: "operator" };
  assert.equal((await mode("agent")).status, 200);
  assert.equal(state.events[0], "mode:agent");
  assert.equal(state.events[1].sourceMessageId, "internal-message");
  assert.equal(state.events[1].instanceId, ALICE_AUTONOMY_INSTANCE_ID);
});

test("ativação de SBC libera o turno na transação e tenta processá-lo sem aguardar o cron", async () => {
  const clickedAt = new Date();
  assert.equal((await mode("agent", "internal-message")).status, 200);
  assert.equal(state.released.length, 1);
  assert.equal(state.released[0].where.id, "pending-turn");
  assert.equal(state.released[0].where.status, "queued");
  const readyAt = state.released[0].data.availableAt;
  assert.ok(readyAt >= clickedAt && readyAt <= new Date());
  assert.equal(state.after.length, 1);
  assert.deepEqual(state.dispatched, []);
  await state.after[0]();
  assert.deepEqual(state.dispatched, ["pending-turn"]);
});

test("ativação não dispara respostas quando a equipe já respondeu ou o turno já está processando", async () => {
  state.latest.fromMe = true;
  assert.equal((await mode("agent")).status, 200);
  state.latest.fromMe = false;
  state.enqueueResult = { queued: false, reason: "processing", turnId: "pending-turn" };
  assert.equal((await mode("agent")).status, 200);
  assert.deepEqual(state.released, []);
  assert.deepEqual(state.after, []);
});

test("PATCH para assumir atendimento cancela pendências antes de mudar o modo", async () => {
  state.access.conversation.aiMode = "agent";
  assert.equal((await mode("manual")).status, 200);
  assert.deepEqual(state.events, ["pause", "mode:manual"]);
});

test("só retoma revisão de agendamento quando o próprio handoff anterior deixou o chat manual", async () => {
  for (const [previous, by, expected] of [["manual", "alice-handoff", "operator"], ["manual", "another-operator", undefined], ["suggestions", "alice-handoff", undefined]]) {
    Object.assign(state.access.conversation, { aiMode: previous, aiModeUpdatedBy: by });
    state.events = [];
    assert.equal((await mode("agent")).status, 200);
    assert.equal(state.events[1].resumeBookingBy, expected);
  }
});

test("PATCH só publica o modo autônomo se a entrada pendente for assumida sem risco", async () => {
  for (const reason of ["needs_human", "uncertain", "failed", "skipped", "booking_not_excluded", "conversation_paused"]) {
    state.enqueueResult = { queued: false, reason };
    assert.equal((await mode("agent")).status, 409, reason);
    assert.deepEqual(state.events, [], "rollback preserva o modo");
  }
  state.enqueueResult = { queued: false, reason: "processing" };
  assert.equal((await mode("agent")).status, 200, "turno já assumido não precisa de duplicata");
  assert.equal(state.events[1].resumeHistoricalPriceBy, "operator", "somente ação explícita autenticada");
  assert.equal(state.events[1].resumeMediaTextBy, "operator", "retomada de mídia exige a ativação autenticada do chat");
});

test("retomada dirigida não ativa outra fonte nem se sobrepõe à saída posterior", async () => {
  assert.equal((await mode("agent", "previous-message")).status, 409);
  state.latest.fromMe = true;
  assert.equal((await mode("agent", "internal-message")).status, 409);
  assert.deepEqual(state.events, []);
  state.latest.fromMe = false;
  assert.equal((await mode("agent", "internal-message")).status, 200);
});
