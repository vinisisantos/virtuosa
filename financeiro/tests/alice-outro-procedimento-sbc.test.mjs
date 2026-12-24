import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { database, activateFixture, insertTurn } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/policy.ts";
globalThis.prisma = {};
process.env.ANTHROPIC_API_KEY = "synthetic-test-only";
globalThis.fetch = async () => { throw new Error("Rede externa proibida"); };
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier === "@/generated/alice-knowledge") return { url: new URL("./fixtures/alice-test-knowledge.mjs", import.meta.url).href, shortCircuit: true };
  if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    const source = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(source)) return next(source.href, context);
  }
  return next(["next/server", "next/headers"].includes(specifier) ? `${specifier}.js` : specifier, context);
} });
const { asksOtherProcedure, otherProcedureRequest } = await import("../src/lib/ai-assistant/sbc-other-procedure.ts");
const { loadAliceAutonomousContext } = await import("../src/lib/ai-assistant/autonomy/context.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");
const { claimAliceAutonomousTurn, enqueueAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { activateAliceConversation } = await import("../src/lib/ai-assistant/autonomy/activate.ts");
const { generateAliceAutonomousReply } = await import("../src/lib/ai-assistant/autonomy/generate.ts");
const { structuredOutput, providerResponse } = await import("./fixtures/alice-structured-output.mjs");

const REPLY = "O Botox full face sai por R$ 999,00. Posso te explicar como funciona?";
const DENISE = ["Boa tarde", "Tudo bem ?", "Gostaria de receber valores de procedimentos", "Botox", "E depilação"];

test("só o pedido de procedimento da base muda o assunto; preenchimento do rosto continua com a equipe", () => {
  for (const body of ["Botox", "E depilação", "Qual o valor do endolaser?", "Preenchimento de glúteo", "Quero harmonização de glúteos", "Fazem drenagem?",
    "Vocês têm CO2?", "Tratamento para estria", "Fazem bioestimulador de colágeno?", "Quanto custa o Velaryan"]) {
    assert.equal(asksOtherProcedure(body), true, body);
  }
  for (const body of ["Boa tarde", "Gostaria de receber tabelas de preços", "Preenchimento labial", "Bigode e olheira", "Botox e preenchimento labial",
    "Não quero botox", "Onde fica?", "Limpeza de pele", "Botox no bigode chinês"]) assert.equal(asksOtherProcedure(body), false, body);
  const chat = (...lines) => otherProcedureRequest(lines.map((line, i) => ({ fromMe: line.startsWith(">"), body: line, timestamp: new Date(i) })))?.body;
  assert.equal(chat(...DENISE), "E depilação");
  assert.equal(chat("Olheiras", "> Qual seu nome?", "Paula", "Pode me passar os preços de botox"), "Pode me passar os preços de botox");
  assert.equal(chat("Quanto é o botox?", "> R$ 499,00", "Parcela?"), "Quanto é o botox?");
  assert.equal(chat("Preenchimento labial", "E botox"), undefined);
  assert.equal(chat("Quanto é o botox?", "> R$ 499,00", "E olheiras?"), undefined);
});

/** Conversa sem resposta, com a última linha na mensagem pendente `source-a`. */
async function writeChat(pg, clock, lines) {
  const at = i => new Date(+clock - (lines.length - i) * 6_000);
  for (const [i, line] of lines.slice(0, -1).entries()) {
    const team = line.startsWith(">");
    await pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,type,status,timestamp,"createdAt","respondedByName")
      VALUES ($1::text,'conversation-a',$1::text,$2,$3,'text','read',$4,$4,$5)`, [`m${i}`, team, line.replace(/^> /u, ""), at(i), team ? "Alice" : null]);
  }
  await pg.query(`UPDATE "WhatsAppMessage" SET body=$1,type='text',"fromMe"=FALSE,timestamp=$2,"createdAt"=$2 WHERE id='source-a'`, [lines.at(-1), at(lines.length - 1)]);
}

async function attend(lines, { campaign = "Preenchimento Facial", memory = true } = {}) {
  if (memory) process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await writeChat(f.pg, f.state.clock, lines);
    f.adapter.client.findMany = async () => [{ phone: "5511900001234", campaignName: campaign, campaignAttribution: "automatic_meta", arrivedAt: f.state.clock }];
    let prompt = null;
    await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext,
      generate: (context, _, signal) => {
        prompt = context.prompt;
        return generateAliceAutonomousReply(context, async () => providerResponse(structuredOutput({ resposta: [REPLY] })), signal);
      } });
    return { prompt, turn: await f.readTurn(), chat: await f.readChat() };
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
}

test("quem veio do Preenchimento Facial e pede botox e depilação é atendido, com e sem memória", async () => {
  for (const memory of [true, false]) {
    const { prompt, turn } = await attend(DENISE, { memory });
    assert.notEqual(turn.error, "unsupported_procedure");
    assert.equal(prompt?.CAMPANHA, "Não identificada");
    // O anúncio antigo não vira oferta do dia para o novo pedido.
    assert.equal(prompt.ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE, false);
  }
  const next = await attend(["Quanto é o botox?", "> O terço superior sai por R$ 499,00.", "E como é feito?"]);
  assert.notEqual(next.turn.error, "unsupported_procedure");
  assert.equal(next.prompt?.CAMPANHA, "Não identificada");
});

test("preenchimento do rosto, pedido sem procedimento e outro anúncio fora da base seguem para a equipe", async () => {
  for (const [lines, options] of [[["Boa tarde", "Gostaria de saber valores"]], [["Botox", "E preenchimento labial"]], [["Bigode e olheira"]],
    [DENISE, { campaign: "Harmonização de Mamas" }]]) {
    const { prompt, turn, chat } = await attend(lines, options);
    assert.equal(prompt, null, lines.join(" | "));
    assert.equal(turn.error, "unsupported_procedure");
    assert.equal(chat.aiModeUpdatedBy, "alice-handoff");
  }
});

test("assunto de saúde continua com a equipe mesmo pedindo outro procedimento", async () => {
  const { prompt, turn } = await attend(["Quanto é o botox?", "Estou grávida, posso fazer?"]);
  assert.equal(prompt, null);
  assert.equal(turn.error, "clinical_safety");
});

async function handedOff(lines, now) {
  const f = await database({ memory: true });
  await activateFixture(f.pg, ALICE_AUTONOMY_INSTANCE_ID, now);
  await insertTurn(f.pg, { instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: "needs_human" });
  await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error='unsupported_procedure',attempts=1,"completedAt"=$1 WHERE id='turn-a'`, [now]);
  await writeChat(f.pg, now, lines);
  await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual',"aiModeUpdatedBy"='alice-handoff',"aiModeUpdatedAt"=$1 WHERE id='conversation-a'`, [now]);
  return f;
}

test("depois da passagem, só o pedido de outro procedimento traz a Alice de volta", async () => {
  for (const [body, queued] of [["Botox", true], ["E depilação", true], ["Olheiras", false], ["Oi?", false], ["Botox, mas estou grávida", false]]) {
    const now = new Date();
    const f = await handedOff(["Boa tarde"], new Date(+now - 60_000));
    try {
      await f.pg.query(`UPDATE "AliceAutonomyConfig" SET "activatedAt"=$1`, [new Date(+now - 3_600_000)]).catch(() => {});
      await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,type,status,timestamp,"createdAt")
        VALUES ('nova','conversation-a','nova',FALSE,$1,'text','received',$2,$2)`, [body, now]);
      const result = await enqueueAliceAutonomousTurn({ conversationId: "conversation-a", instanceId: ALICE_AUTONOMY_INSTANCE_ID,
        sourceMessageId: "nova", timestamp: now, origin: "inbound" }, f.adapter, now);
      assert.equal(result.queued, queued, `${body}: ${result.reason}`);
    } finally { await f.pg.close(); }
  }
});

test("o clique da equipe reabre o pedido de outro procedimento e mantém a recusa para preenchimento", async () => {
  const now = new Date("2026-12-24T22:30:00Z");
  for (const [lines, reopens] of [[DENISE, true], [["Botox", "E preenchimento labial"], false], [["Gostaria de saber valores"], false]]) {
    const f = await handedOff(lines, now);
    const wrap = adapter => ({ ...adapter, whatsAppConversation: { ...adapter.whatsAppConversation,
      updateMany: args => adapter.whatsAppConversation.updateMany({ ...args, where: { id: args.where.id, instanceId: args.where.instanceId,
        aiMode: args.where.aiMode, aiModeUpdatedBy: args.where.aiModeUpdatedBy, aiModeUpdatedAt: args.where.aiModeUpdatedAt } }) },
      $transaction: callback => adapter.$transaction(tx => callback(wrap(tx))) });
    try {
      const prior = await f.adapter.whatsAppConversation.findFirst({ where: { id: "conversation-a" } });
      const click = () => activateAliceConversation("conversation-a", prior, "operator", new Date(+now - 3_600_000), undefined, wrap(f.adapter), now);
      if (reopens) await click(); else await assert.rejects(click, /não está na base/);
      const { rows: [turn] } = await f.pg.query(`SELECT status FROM "AliceAutonomousTurn" WHERE id='turn-a'`);
      assert.equal(turn.status, reopens ? "queued" : "needs_human", lines.join(" | "));
    } finally { await f.pg.close(); }
  }
});
