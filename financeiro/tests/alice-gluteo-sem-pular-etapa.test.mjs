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
const { claimAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { generateAliceAutonomousReply } = await import("../src/lib/ai-assistant/autonomy/generate.ts");
const { aliceAutonomySchedulingFailure } = await import("../src/lib/ai-assistant/autonomy/content-policy.ts");
const { repliesAboutScheduling } = await import("../src/lib/ai-assistant/autonomy/scheduling-continuity.ts");
const { sbcGluteoConversationFlow, sbcGluteoFlowInstructions } = await import("../src/lib/ai-assistant/gluteo-conversation-flow.ts");
const { parseClockTokens } = await import("../src/lib/ai-assistant/clock-parser.ts");
const { structuredOutput, providerResponse } = await import("./fixtures/alice-structured-output.mjs");

const VOLUME = "Me conta, você busca um ganho de volume médio ou grande, mais marcante?";
const AGENDA = "Qual dia e período ficam melhores para você fazer sua avaliação?";
const prompt = (answer, unit = "SBC") => ({ UNIDADE: unit, CAMPANHA: "Glúteo Perfeito", CONVERSA: [
  { role: "atendente", text: "Olá! Sou a Alice, da Clínica Virtuosa." }, { role: "cliente", text: "Meu e volume" },
  { role: "atendente", text: VOLUME }, { role: "cliente", text: answer }] });

test("respostas com dois níveis de volume são entendidas", () => {
  for (const answer of ["Grande mais marcante", "Grande e marcante", "De médio a grande", "Marcado médio", "Marcante é grande", "Médio marcante kk",
    "Médio para grande\nQue fique proporcional", "Mais marcante mais pro médio", "Grande", "Sim.....marcante"]) {
    for (const unit of ["SBC", "Osasco"]) assert.equal(sbcGluteoConversationFlow(prompt(answer, unit)).volumeKnown, true, answer);
  }
});

test("a pergunta de volume nunca é refeita, mesmo quando a resposta não é reconhecida", () => {
  for (const answer of ["Marvante", "Médio marcante talvez", "Proporcional ao meu corpo", "Eu não tenho nadinha. Busco parecer que tenho algo 😅", "Não quero volume grande", "Médio ou grande"]) {
    const flow = sbcGluteoConversationFlow(prompt(answer));
    assert.equal(flow.needsVolumeDiscovery, false, answer);
    if (!flow.volumeKnown) assert.match(sbcGluteoFlowInstructions(prompt(answer)), /Não repita a pergunta/);
  }
  const first = { ...prompt("x"), CONVERSA: prompt("x").CONVERSA.slice(0, 2) };
  assert.equal(sbcGluteoConversationFlow(first).needsVolumeDiscovery, true);
});

test("leitura da resposta não trava com texto longo repetido", () => {
  const start = Date.now();
  sbcGluteoConversationFlow(prompt("grande " + "ao".repeat(400) + "x " + "de a o ".repeat(200) + "xyz"));
  assert.ok(Date.now() - start < 500);
});

test("duração e funcionamento reais não são oferta; horário solto continua barrado", () => {
  const now = new Date("2026-12-20T01:46:40Z"), check = text => aliceAutonomySchedulingFailure([text], now, { UNIDADE: "SBC" });
  for (const text of ["A aplicação leva em torno de 1 hora e é feita sem cirurgia.", "O procedimento dura de 1 a 2 horas.", "A sessão demora em média 1h.",
    "Atendemos de segunda a sexta das 10h às 20h.", "Atendemos de segunda a sexta das 10h às 20h e aos sábados das 8h às 13h."]) assert.equal(check(text), null, text);
  for (const text of ["Atendemos das 10h às 20h.", "Tenho às 15h, pode ser?", "Atendemos de segunda a sexta das 9h às 20h.", "Aos sábados das 8h às 18h.",
    "De segunda a sexta das 10h às 20h. Posso reservar às 14h?"]) assert.equal(check(text), "clock_requires_date", text);
  assert.ok(aliceAutonomySchedulingFailure(["Atendemos de segunda a sexta das 10h às 20h."], now, { UNIDADE: "Osasco" }));
  assert.equal(parseClockTokens("pode ser por volta de 14 horas").length, 1);
  assert.equal(parseClockTokens("levo meu filho e chego às 15h").length, 1);
});

test("a pergunta de agenda só vale quando a cliente está tratando da agenda", () => {
  const about = (team, client) => repliesAboutScheduling({ messages: [{ fromMe: true, body: team }, { fromMe: false, body: client }] });
  for (const [team, client] of [[VOLUME, "Grande"], ["A avaliação é gratuita.\n\nQual região você pensa em tratar?", "Abdômen"], [AGENDA, "E como é feito?"],
    ["Você prefere vir durante a semana ou no sábado? 😊", "Onde vc ficam"], ["Posso explicar como funciona a avaliação gratuita. Quer que eu te conte?", "Sim"]]) assert.equal(about(team, client), false, client);
  for (const [team, client] of [[AGENDA, "19"], ["Certo! Para concluir sua avaliação, me confirme um único horário nesse dia 😊", "14"], [AGENDA, "Tanto faz!"], [VOLUME, "Só consigo de terça"], ["Oi", "Qual data tem disponível"], ["Quer que eu confira os horários disponíveis para sua avaliação gratuita? 😊", "Simmm"]])
    assert.equal(about(team, client), true, client);
});

async function answerVolume(body, replies) {
  process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
    ('ad','conversation-a','ad',FALSE,'Olá! Eu vim pelo GLÚTEOS PERFEITOS, gostaria de saber mais sobre isso.','received',$1::timestamp - interval '9 minutes',NULL),
    ('intro','conversation-a','intro',TRUE,'Olá! Sou a Alice, da Clínica Virtuosa 😊','read',$1::timestamp - interval '8 minutes','Alice'),
    ('goal','conversation-a','goal',FALSE,'Meu e volume','received',$1::timestamp - interval '7 minutes',NULL),
    ('volume','conversation-a','volume',TRUE,$2,'read',$1::timestamp - interval '6 minutes','Alice')`, [f.state.clock, VOLUME]);
  await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`, [body]);
  f.adapter.client.findMany = async () => [{ phone: "5511900001234", campaignName: "Glúteo Perfeito" }];
  const result = await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext,
    generate: (context, _, signal) => generateAliceAutonomousReply(context, async () => {
      const text = replies[Math.min(f.state.generations++, replies.length - 1)];
      if (!text) throw new Error("provedor indisponível");
      return providerResponse(structuredOutput({ resposta: [text] }));
    }, signal) });
  const close = async () => { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); };
  return { f, result, close };
}
const explanation = "Entendi, você busca um volume grande e marcante. O Glúteos Perfeitos dá mais projeção e contorno, sem cirurgia. Quer conhecer na avaliação gratuita?";

test("Grande mais marcante recebe a explicação, não a mesma pergunta", async () => {
  const { f, result, close } = await answerVolume("Grande mais marcante", [explanation]);
  try {
    assert.equal(result, "sent", (await f.readTurn()).error);
    assert.deepEqual(f.state.sends, [explanation]);
  } finally { await close(); }
});

test("explicação com horário solto é refeita sem pular para a agenda", async () => {
  const { f, result, close } = await answerVolume("Grande", [explanation + " Tenho às 15h.", explanation]);
  try {
    assert.equal(result, "sent", (await f.readTurn()).error);
    assert.deepEqual(f.state.sends, [explanation]);
    assert.equal(f.state.generations, 2);
  } finally { await close(); }
});

test("se a segunda tentativa também falhar, a cliente não fica sem resposta", async () => {
  for (const second of [explanation + " Tenho às 15h.", null]) {
    const { f, result, close } = await answerVolume("Grande", [explanation + " Tenho às 15h.", second]);
    try {
      assert.equal(result, "sent", (await f.readTurn()).error);
      assert.deepEqual(f.state.sends, [AGENDA]);
      assert.equal((await f.readChat()).aiMode, "agent");
    } finally { await close(); }
  }
});
