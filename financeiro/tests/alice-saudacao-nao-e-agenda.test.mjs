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
const { repliesAboutScheduling } = await import("../src/lib/ai-assistant/autonomy/scheduling-continuity.ts");
const { structuredOutput, providerResponse } = await import("./fixtures/alice-structured-output.mjs");

const AGENDA = /Qual dia e período/u;
const about = (client, team) => repliesAboutScheduling({ messages: [
  ...(team ? [{ fromMe: true, body: team }] : []), ...client.map(body => ({ fromMe: false, body }))] });

test("saudação não é assunto de agenda, mas o pedido que vem com ela continua sendo", () => {
  for (const client of [["Olá bom dia.", "Vocês estão em recesso?"], ["Bom dia o botox tá saindo quanto?"], ["Oie, bom dia! Tudo bem?"],
    ["Boa tarde", "Como funciona o endolaser?"], ["Boa noiteee"], ["bomdia"]]) assert.equal(about(client), false, client.join(" | "));
  assert.equal(about(["Tudo"], "Boa tarde tudo bem?"), false);
  for (const client of [["Bom dia, tem horário?"], ["Boa tarde", "Pode ser de tarde"], ["Boa noite, amanhã de manhã consigo"], ["Bom dia! Qual dia tem?"]]) {
    assert.equal(about(client), true, client.join(" | "));
  }
  assert.equal(about(["Bom dia, pode ser"], "Qual dia e período ficam melhores para você fazer sua avaliação?"), true);
});

async function answer(body, replies) {
  process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`, [body]);
    await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext,
      generate: (context, _, signal) => generateAliceAutonomousReply(context, async () =>
        providerResponse(structuredOutput({ resposta: [replies[Math.min(f.state.generations++, replies.length - 1)]] })), signal) });
    // A apresentação pode sair antes; o restante da resposta aprovada fica salvo no turno.
    const { messagesJson } = (await f.pg.query(`SELECT "messagesJson" FROM "AliceAutonomousTurn" WHERE id='turn-a'`)).rows[0];
    return { reply: f.state.sends.join("\n") + JSON.stringify(messagesJson), generations: f.state.generations };
  } finally { await f.pg.close(); }
}

// Um dia da semana que não bate com a data faz a conferência recusar a primeira redação.
const rejected = "Estamos em recesso nos dias 24 e 25/12 (segunda e terça) e voltamos na quarta, 26/12.";
const corrected = "Estamos em recesso de Natal e retomamos o atendimento logo depois. Posso te ajudar com algo?";

test("pergunta de recesso com bom dia recebe a resposta refeita, não a pergunta de agenda", async () => {
  const { reply, generations } = await answer("Olá bom dia. Vocês estão em recesso?", [rejected, corrected]);
  assert.equal(generations, 2);
  assert.ok(reply.includes(corrected), reply);
  assert.doesNotMatch(reply, AGENDA);
});

test("com pedido de horário junto da saudação, a pergunta de agenda continua valendo", async () => {
  const { reply, generations } = await answer("Bom dia, qual dia vocês têm vaga?", [rejected, corrected]);
  assert.equal(generations, 1);
  assert.match(reply, AGENDA);
});
