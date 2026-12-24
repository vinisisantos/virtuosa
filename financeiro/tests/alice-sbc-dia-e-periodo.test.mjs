import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { sbcRequestedEvaluationOffer, slotsOnRequestedEvaluationDay } from "../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts";
import { deriveSbcEvaluationChoice, sbcEvaluationOptionsOn } from "../src/lib/ai-assistant/sbc-scheduling-policy.ts";
import { aliceAutonomySchedulingFailure } from "../src/lib/ai-assistant/autonomy/content-policy.ts";

globalThis.prisma = {};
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
const { claimAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");

const begin = Date.parse("2026-12-24T14:30:33Z");
const clock = new Date(begin + 10 * 60_000);
const dialogue = lines => lines.map(([who, body], index) => ({ id: "m" + index, messageId: "m" + index, type: "text", body,
  fromMe: who === "alice", respondedByName: who === "alice" ? "Alice" : null, respondedBy: null, status: "read",
  timestamp: new Date(begin + index * 30_000), createdAt: new Date(begin + index * 30_000) }));
const january = ["alice", "Perfeito! Em janeiro atendemos de segunda a sexta, das 10h às 20h.\n\nQual dia e horário ficam melhores para você?"];
const askDay = ["alice", "Qual dia e período ficam melhores para você fazer sua avaliação?"];
const afternoon = "Para terça-feira, 12/01/2027, posso agendar sua avaliação às 14h ou 16h. Qual horário fica melhor?";
const offer = (...lines) => sbcRequestedEvaluationOffer(dialogue(lines), clock);

test("dia e período ditos de formas comuns viram oferta com a data completa", () => {
  for (const reply of ["12/01 período da tarde", "12 tarde", "dia 12 no período da tarde", "Dia 12/01, na parte da tarde.",
    "Pode ser dia 12 de janeiro no período da tarde", "terça dia 12 período da tarde", "quero agendar para o dia 12/01 tarde"]) {
    assert.equal(offer(askDay, ["cliente", reply])?.body, afternoon, reply);
  }
  assert.equal(offer(askDay, ["cliente", "dia 12"], ["cliente", "Período da tarde"])?.body, afternoon);
  assert.equal(offer(askDay, ["cliente", "Período da tarde"]), null);
});

test("a dúvida sobre a unidade é respondida junto e o dia não é perguntado de novo", () => {
  const reply = offer(january, ["cliente", "Podemos agendar para o dia 12"], ["cliente", "Seria em sbc?"]);
  assert.equal(reply?.body, "Sim, a avaliação é em São Bernardo do Campo.\n\nPara terça-feira, 12/01/2027, posso agendar sua avaliação às 10h, 14h ou 18h. Qual horário fica melhor?");
  assert.equal(aliceAutonomySchedulingFailure([reply.body], clock, { UNIDADE: "SBC" }, reply.slots), null);
});

test("a escolha do horário depois da oferta segue para a reserva", () => {
  for (const [start, pick, slot] of [[[askDay, ["cliente", "12 tarde"]], "14h", "2027-01-12T14:00"],
    [[january, ["cliente", "Podemos agendar para o dia 12"], ["cliente", "Seria em sbc?"]], "18h", "2027-01-12T18:00"]]) {
    const sent = offer(...start).body;
    const messages = dialogue([...start, ["alice", sent], ["cliente", pick]]);
    assert.equal(deriveSbcEvaluationChoice({ offer: messages.at(-2), reply: messages.at(-1), now: clock,
      requestedDaySlots: slotsOnRequestedEvaluationDay(messages, messages.at(-2), clock) }), slot);
  }
});

test("hora, ressalva, outro assunto, dia fechado e semana corrente não viram essa oferta", () => {
  for (const reply of ["12", "10 de manhã", "10 da manhã", "dia 12 não consigo", "12/01 à tarde, quanto custa?", "dia 12 ou 13 à tarde",
    "segunda dia 12 à tarde", "28/12 período da tarde", "45 tarde"]) {
    assert.equal(offer(askDay, ["cliente", reply]), null, reply);
  }
  assert.equal(offer(["alice", "Qual horário fica melhor para você?"], ["cliente", "10 manhã"]), null);
  assert.equal(offer(january, ["cliente", "12 tarde"]), null);
  assert.equal(offer(askDay, ["cliente", "Podemos agendar para o dia 12"], ["cliente", "Dia 13 à tarde"]), null);
});

for (const closed of [false, true]) test(`no atendimento completo, a oferta ${closed ? "no lugar de um dia fechado " : ""}sai sem gerar outra resposta e sem repetir a pergunta`, async () => {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  try {
    const now = +f.state.clock;
    const day = Array.from({ length: 12 }, (_, i) => new Date(now + (i + 10) * 86_400_000).toISOString().slice(0, 10))
      .find(key => sbcEvaluationOptionsOn(key, new Date(now)).some(slot => slot.endsWith("T16:00")));
    const sunday = Array.from({ length: 7 }, (_, i) => new Date(now + (i + 1) * 86_400_000)).find(date => date.getUTCDay() === 0).toISOString().slice(0, 10);
    const said = closed ? `Dia ${sunday.slice(8)}/${sunday.slice(5, 7)} as 13hrs` : `${day.slice(8)}/${day.slice(5, 7)} período da tarde`;
    const load = f.deps.loadContext;
    f.deps.loadContext = async (...args) => {
      const context = await load(...args);
      const source = { ...context.source, messageId: "resposta", type: "text", fromMe: false, status: "read", body: said, timestamp: new Date(now - 5_000) };
      const question = { id: "pergunta", messageId: "pergunta", type: "text", fromMe: true, status: "read", respondedBy: null,
        respondedByName: "Alice", body: askDay[1], timestamp: new Date(now - 60_000) };
      return { ...context, source, messages: [question, source], prompt: { UNIDADE: "SBC" } };
    };
    // O período já salvo sozinho fazia a Alice perguntar o dia outra vez.
    f.state.schedulingRows.set("conversation-a", { conversationId: "conversation-a", instanceId: f.claim.turn.instanceId, offerMessageId: "pergunta",
      offeredSlots: ["2026-12-28T14:00"], offerExpiresAt: new Date(now + 3_600_000), dayKey: null, period: "afternoon", time: null, filledFromMessageId: "source-a" });
    f.deps.schedule = async () => assert.fail("dia e período não autorizam reserva");
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "sent", (await f.readTurn()).error);
    assert.equal(f.state.generations, 0);
    assert.equal(f.state.sends.length, 1);
    if (closed) {
      assert.match(f.state.sends[0], /^Nesse dia estaremos sem atendimento\.\n\nPara [^,]+, \d{2}\/\d{2}\/\d{4}, posso agendar sua avaliação às 13h\. Pode ser\?$/u);
      assert.match(f.state.schedulingRows.get("conversation-a").offeredSlots.join(), /^\d{4}-\d{2}-\d{2}T13:00$/u);
      return;
    }
    assert.match(f.state.sends[0], new RegExp(`^Para [^,]+, ${day.split("-").reverse().join("/")}, posso agendar sua avaliação às 14h ou 16h`, "u"));
    assert.deepEqual(f.state.schedulingRows.get("conversation-a").offeredSlots, [`${day}T14:00`, `${day}T16:00`]);
  } finally { await f.pg.close(); }
});
