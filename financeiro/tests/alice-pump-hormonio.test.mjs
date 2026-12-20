import assert from "node:assert/strict";
import test from "node:test";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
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
const { loadAliceAutonomousContext } = await import("../src/lib/ai-assistant/autonomy/context.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");
const { getOrCreateMemory, applyMemoryUpdate } = await import("../src/lib/alice/memory.ts");
const { claimAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { generateAliceAutonomousReply } = await import("../src/lib/ai-assistant/autonomy/generate.ts");
const { structuredOutput, providerResponse } = await import("./fixtures/alice-structured-output.mjs");
const { pumpHormoneRestrictionReply } = await import("../src/lib/ai-assistant/pump-hormone.ts");

const topics = ["GLÚTEOS PERFEITOS"];
const reply = (text, unit = "SBC", recent = topics) => pumpHormoneRestrictionReply(unit, [].concat(text), recent);

test("restrição a hormônio recebe a composição, a avaliação da especialista e nenhum aval", () => {
  for (const text of ["Eu tive trombose, não posso receber nenhum tipo de hormônio", "Eu não posso receber hormônio, tem algum no produto?",
    "Estou amamentando, tem hormônio?", "Faço tratamento e não posso usar hormonios"]) {
    const answer = reply(text);
    assert.match(answer || "", /não contém hormônios/, text);
    assert.match(answer, /avaliar seu histórico de saúde antes de indicar/);
    assert.match(answer, /durante a semana ou no sábado\?$/);
    assert.doesNotMatch(answer, /100%|sem risco|risco nenhum|tranquila|pode fazer|anvisa/iu);
  }
});

test("sintoma, alergia, dúvida simples, pós-procedimento, outro assunto e outra unidade não usam o texto aprovado", () => {
  for (const text of ["Não posso hormônio e estou com falta de ar", "Tenho alergia a hormônio", "Já fiz a aplicação e não posso hormônio, está doendo",
    "Tive trombose", "Esse tratamento tem hormônio?", "Tenho uma dúvida, tem hormônio?", "Não posso hormônio, qual o valor?", "Tenho 16 anos e não posso hormônio"]) assert.equal(reply(text), null, text);
  assert.equal(reply("Não posso receber hormônio", "Osasco"), null);
  assert.equal(reply("Não posso receber hormônio", "SBC", ["Botox", "Glúteos Perfeitos"]), null);
  assert.equal(reply("Não posso receber hormônio", "SBC", []), null);
  assert.equal(reply("Não posso receber hormônio", "SBC", ["Quero saber do glúteo", "GLÚTEOS PERFEITOS PINK FRIDAY"]), null);
});

test("a orientação sobre hormônio só entra na base quando o assunto aparece", async () => {
  const { ALICE_KNOWLEDGE } = await import("./fixtures/alice-test-knowledge.mjs");
  const { selectAliceKnowledgeDocuments } = await import("../src/lib/ai-assistant/alice-knowledge-selection.ts");
  const documents = ALICE_KNOWLEDGE.documents.map(doc => doc.path !== "knowledge/gluteos-perfeitos.md" ? doc
    : { ...doc, content: "# Pump\n\n## Pergunta sobre hormônio (aprovado)\nNão contém hormônios.\n\n## Limites\nSem promessa." });
  const sheet = (messageText, unit) => selectAliceKnowledgeDocuments({ documents, campaignName: "Glúteo Perfeito", messageText, unit })
    .find(doc => doc.source === "knowledge/gluteos-perfeitos.md").content;
  for (const unit of ["SBC", "Osasco"]) {
    assert.match(sheet("Esse produto tem hormônio?", unit), /Não contém hormônios/);
    assert.doesNotMatch(sheet("Quanto custa?", unit), /hormônio/);
    assert.match(sheet("Quanto custa?", unit), /## Limites/);
  }
});

async function scenario(body, { before, escalated } = {}) {
  process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  const scope = { conversationId: "conversation-a", instanceId: f.claim.turn.instanceId, unidade: "SBC" };
  await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
    ('intro','conversation-a','intro',TRUE,'Olá! Sou a Alice, da Virtuosa. Vou te ajudar por aqui.','read',$1::timestamp - interval '170 minutes','Alice'),
    ('ad','conversation-a','ad',FALSE,'Olá! Eu vim pelo GLÚTEOS PERFEITOS, gostaria de saber mais sobre isso.','received',$1::timestamp - interval '3 hours',NULL),
    ('health','conversation-a','health',FALSE,$2,'received',$1::timestamp - interval '2 hours',NULL),
    ('answer','conversation-a','answer',TRUE,$3,'read',$1::timestamp - interval '1 hour','Alice')`,
    [f.state.clock, before?.health || "Oi", before?.answer || "O que mais te incomoda no glúteo?"]);
  await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`, [body]);
  f.adapter.client.findMany = async () => [{ phone: "5511900001234", campaignName: "Glúteo Perfeito" }];
  if (escalated) {
    await getOrCreateMemory(scope, {}, f.adapter);
    await applyMemoryUpdate(scope, { escalarHumano: true, motivoEscalonamento: "clinical_safety" }, f.adapter);
  }
  const result = await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext,
    generate: (context, _, signal) => generateAliceAutonomousReply(context, async () => {
      f.state.generations++;
      return providerResponse(structuredOutput({ resposta: ["Combinado, no sábado. Prefere de manhã ou à tarde?"] }));
    }, signal),
    schedule: async () => ({ status: "choice_required", choiceQuestion: "Qual horário fica melhor no sábado?" }) });
  return { f, result, memory: await getOrCreateMemory(scope, {}, f.adapter), chat: await f.readChat(), turn: await f.readTurn(),
    close: async () => { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); } };
}

test("Alice responde quem teve trombose, guarda o relato e segue no atendimento", async () => {
  const body = "Eu tive trombose, não posso receber nenhum tipo de hormônio";
  const s = await scenario(body);
  try {
    assert.equal(s.result, "sent", s.turn.error);
    assert.deepEqual(s.f.state.sends, [reply(body)]);
    assert.equal(s.f.state.generations, 0);
    assert.equal(s.chat.aiMode, "agent");
    assert.equal(s.memory.escalarHumano, false);
    assert.match(s.memory.saudeObservacoes, /trombose/);
    assert.equal(s.f.state.handoffs.length, 0);
  } finally { await s.close(); }
});

test("depois da resposta aprovada, a escolha do sábado não volta para a trava do histórico", async () => {
  const health = "Eu tive trombose, não posso receber nenhum tipo de hormônio";
  const s = await scenario("Prefiro sábado", { before: { health, answer: reply(health) } });
  try {
    assert.equal(s.result, "sent", s.turn.error);
    assert.equal(s.chat.aiMode, "agent");
    assert.match(s.f.state.sends[0], /sábado/u);
    assert.equal(s.f.state.handoffs.length, 0);
  } finally { await s.close(); }
});

test("nova queixa clínica e escalonamento da equipe continuam fora da Alice", async () => {
  const health = "Eu tive trombose, não posso receber nenhum tipo de hormônio";
  for (const [body, options] of [["Estou com falta de ar e dor na perna", { before: { health, answer: reply(health) } }], [health, { escalated: true }]]) {
    const s = await scenario(body, options);
    try {
      assert.equal(s.result, "needs_human");
      assert.deepEqual(s.f.state.sends.filter(text => /Pump/.test(text)), []);
      assert.equal(s.chat.aiMode, "manual");
    } finally { await s.close(); }
  }
});

test("continuação pedida pela equipe sai depois da frase genérica e mantém a Alice no atendimento", async () => {
  const s = await scenario("Eu tive trombose, não posso receber nenhum tipo de hormônio");
  try {
    const { f } = s;
    const [first] = (await f.pg.query(`SELECT "messageId", body FROM "WhatsAppMessage" WHERE "messageId" LIKE 'provider-fixture-%'`)).rows;
    const next = "O Pump Glúteo não contém hormônios. A especialista avalia seu histórico antes de indicar qualquer aplicação. Prefere vir durante a semana ou no sábado?";
    await f.pg.query(`UPDATE "AliceAutonomousTurn" SET status='queued',"completedAt"=NULL,"claimedAt"=NULL,"availableAt"=$1,"messagesJson"=$2::jsonb`,
      [f.state.clock, JSON.stringify([first.body, next])]);
    const claim = await claimAliceAutonomousTurn(f.adapter);
    const result = await processAliceAutonomousTurn(claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext });
    assert.equal(result, "sent", (await f.readTurn()).error);
    assert.equal(f.state.sends.at(-1), next);
    assert.equal(f.state.sends.length, 2);
    assert.equal((await f.readChat()).aiMode, "agent");
  } finally { await s.close(); }
});
