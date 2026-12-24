import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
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
const { asksForTeamMember, TEAM_TRANSFER_REPLY } = await import("../src/lib/ai-assistant/team-member-request.ts");
const { loadAliceAutonomousContext } = await import("../src/lib/ai-assistant/autonomy/context.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");
const { claimAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { generateAliceAutonomousReply } = await import("../src/lib/ai-assistant/autonomy/generate.ts");
const { structuredOutput, providerResponse } = await import("./fixtures/alice-structured-output.mjs");

const REPLY = "O laser de CO2 custa R$ 799,90 por sessão e por região. Quer que eu te explique como funciona?";

test("reconhece o pedido por alguém da equipe pelo nome", () => {
  const asks = body => asksForTeamMember([{ body }]);
  for (const body of ["Quero falar com a claudenice", "Oiê, tudo bem? Estou falando com a Gabriela?", "Gabiii fala comigo gatinha",
    "Pode passar pra Gabi?", "Cadê a Clau", "quero ser atendida pela Paloma"]) assert.equal(asks(body), true, body);
  for (const body of ["Quero falar com uma atendente", "Vou falar com meu marido", "Meu nome é Gabriela", "Paloma", "Quanto custa o botox?"]) {
    assert.equal(asks(body), false, body);
  }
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

async function attend(lines, { output, closedPackage = false, memory = true }) {
  if (memory) process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  try {
    await writeChat(f.pg, f.state.clock, lines);
    f.adapter.client.findMany = async () => [{ phone: "5511900001234", campaignName: "Botox", campaignAttribution: "automatic_meta", arrivedAt: f.state.clock }];
    if (closedPackage) await f.pg.exec(`INSERT INTO "Agendamento" (id,unit,"clientPhone",procedimento,status,"startTime","endTime")
      VALUES ('compra','SBC','5511900001234','Avaliação','fechou_pacote',NOW()-interval '30 days',NOW()-interval '30 days')`);
    let prompt = null;
    await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, loadContext: loadAliceAutonomousContext,
      generate: (context, _, signal) => {
        prompt = context.prompt;
        return generateAliceAutonomousReply(context, async () => providerResponse(structuredOutput(output)), signal);
      } });
    return { prompt, turn: await f.readTurn(), sends: f.state.sends, handoffs: f.state.handoffs };
  } finally { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); }
}

test("interesse em procedimento continua com a Alice, mesmo citando a Claudenice", async () => {
  for (const memory of [true, false]) {
    const { prompt, turn, sends, handoffs } = await attend(["Quero falar com a Claudenice sobre o CO2, quanto custa?"], { output: { resposta: [REPLY] }, memory });
    assert.match(prompt.PEDIDO_POR_PESSOA, /continue você mesma/);
    assert.match(prompt.PEDIDO_POR_PESSOA, /a equipe também atende por aqui/);
    assert.match(prompt.PEDIDO_POR_PESSOA, /não registra pacote fechado/);
    if (!memory) continue;
    assert.ok((sends.join(" ") + JSON.stringify(turn.messagesJson)).includes(REPLY), JSON.stringify({ sends, turn }));
    assert.notEqual(turn.status, "needs_human");
    assert.equal(handoffs.length, 0);
  }
});

test("quem já comprou e fala do próprio procedimento é avisado da transferência e fica com a equipe", async () => {
  const { prompt, turn, sends, handoffs } = await attend(["Quero falar com a Claudenice sobre as minhas sessões que comprei"],
    { output: { resposta: ["Vou pedir ajuda."], escalarHumano: true, motivoEscalonamento: "Já comprou" }, closedPackage: true });
  assert.match(prompt.PEDIDO_POR_PESSOA, /já fechou um pacote/);
  assert.equal(turn.status, "needs_human");
  assert.equal(turn.error, "customer_requested_human");
  assert.deepEqual(sends, [TEAM_TRANSFER_REPLY]);
  assert.equal(handoffs.length, 1);
});

test("sem citar ninguém, o encaminhamento continua como era e nenhum aviso é enviado", async () => {
  const { prompt, turn, sends } = await attend(["Quero remarcar minhas sessões"],
    { output: { resposta: ["Vou pedir ajuda."], escalarHumano: true, motivoEscalonamento: "Sessões" } });
  assert.equal(prompt.PEDIDO_POR_PESSOA, undefined);
  assert.equal(turn.status, "needs_human");
  assert.deepEqual(sends, []);
});
