import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { database, activateFixture, insertTurn } from "./fixtures/alice-autonomy-database.mjs";
import { ALICE_AUTONOMY_INSTANCE_ID, aliceAutonomyResponseClaimsBooking } from "../src/lib/ai-assistant/autonomy/policy.ts";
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
const { claimAliceAutonomousTurn, enqueueAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { validateAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/guard.ts");
const { activateAliceConversation } = await import("../src/lib/ai-assistant/autonomy/activate.ts");
const { generateAliceAutonomousReply } = await import("../src/lib/ai-assistant/autonomy/generate.ts");
const { getOrCreateMemory, applyMemoryUpdate } = await import("../src/lib/alice/memory.ts");
const { structuredOutput, providerResponse } = await import("./fixtures/alice-structured-output.mjs");
const { placeCrossedReplies } = await import("../src/lib/ai-assistant/autonomy/crossed-replies.ts");
const { asksGeneralAnesthesia, sbcLipoAnesthesiaReply } = await import("../src/lib/ai-assistant/lipo-anesthesia.ts");
const { classifyAliceHandoff } = await import("../src/lib/ai-assistant/safety.ts");
const { guardAliceReply } = await import("../src/lib/alice/guards.ts");
const { selectSbcSchedulingExchange } = await import("../src/lib/ai-assistant/sbc-scheduling-exchange.ts");
const { aliceAutonomySchedulingTextValid } = await import("../src/lib/ai-assistant/autonomy/content-policy.ts");

/** Conversa com apresentação e, no fim, a mensagem pendente `source-a`. */
async function scenario({ campaign = "LIPO LASER", opening = "Olá! Vim pelo LIPO LASER 699,00, quero mais informações!", body, replies, before, health, appointment }) {
  process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED = "true";
  const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
  const scope = { conversationId: "conversation-a", instanceId: f.claim.turn.instanceId, unidade: "SBC" };
  await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"respondedByName") VALUES
    ('ad','conversation-a','ad',FALSE,$2,'received',$1::timestamp - interval '3 hours',NULL),
    ('intro','conversation-a','intro',TRUE,'Olá! Sou a Alice, da Virtuosa. Qual região você quer tratar?','read',$1::timestamp - interval '170 minutes','Alice')`,
  [f.state.clock, opening]);
  await f.pg.query(`UPDATE "WhatsAppMessage" SET body=$1 WHERE id='source-a'`, [body]);
  f.adapter.client.findMany = async () => [{ phone: "5511900001234", campaignName: campaign }];
  if (appointment) f.adapter.agendamento = { ...f.adapter.agendamento, findMany: async () => [appointment], findFirst: async () => appointment };
  if (health) {
    await getOrCreateMemory(scope, {}, f.adapter);
    await applyMemoryUpdate(scope, { saudeObservacoes: health }, f.adapter);
  }
  await before?.(f);
  const requests = [];
  const result = await processAliceAutonomousTurn(f.claim, {}, { ...f.deps, validate: validateAliceAutonomousTurn, loadContext: loadAliceAutonomousContext,
    generate: (context, _, signal) => generateAliceAutonomousReply(context, async (_url, request) => {
      requests.push(request.body);
      return providerResponse(structuredOutput({ resposta: replies[Math.min(requests.length, replies.length) - 1] }));
    }, signal) });
  return { f, result, requests, turn: await f.readTurn(), chat: await f.readChat(),
    close: async () => { delete process.env.ALICE_CONVERSATION_MEMORY_SBC_ENABLED; await f.pg.close(); } };
}

test("apresentação que cruza com a pergunta não conta como resposta e a pergunta é atendida", async () => {
  for (const author of ["Alice", "Atendente"]) {
    const s = await scenario({ body: "Queria saber as formas de pagamento e o valor", replies: [["O valor é R$ 699,00 por sessão e por região."]],
      before: async f => {
        await insertTurn(f.pg, { id: "turn-anterior", sourceMessageId: "ad", instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: "skipped" });
        await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error='conversation_changed',"providerMessageIds"='["cruzada"]' WHERE id='turn-anterior'`);
        await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,status,timestamp,"createdAt","respondedByName","respondedBy")
          SELECT 'cruzada','conversation-a','cruzada',TRUE,'Vou te ajudar por aqui.','sent',timestamp + interval '2 seconds',timestamp + interval '2 seconds',$1::text,$2::text
          FROM "WhatsAppMessage" WHERE id='source-a'`, [author, author === "Alice" ? null : "user-1"]);
      } });
    try {
      if (author === "Alice") {
        assert.equal(s.result, "sent", s.turn.error);
        assert.match(s.f.state.sends.join(" "), /699,00/);
      } else {
        assert.equal(s.f.state.sends.length, 0, "resposta da equipe continua interrompendo a Alice");
      }
    } finally { await s.close(); }
  }
});

test("a saída cruzada volta para junto da mensagem que ela respondeu", () => {
  const at = n => new Date(Date.UTC(2026, 11, 23, 20, 0, n));
  const rows = [{ id: "a", messageId: "a", fromMe: false, timestamp: at(1) }, { id: "b", messageId: "b", fromMe: false, timestamp: at(5) },
    { id: "x", messageId: "x", fromMe: true, timestamp: at(7) }];
  const order = complete => {
    const placed = placeCrossedReplies(rows, [{ messageId: "x", sourceMessageId: "a", complete }]);
    assert.deepEqual([...placed].sort((l, r) => l.timestamp - r.timestamp).map(m => m.id), placed.map(m => m.id));
    return placed.map(m => m.id).join("");
  };
  assert.equal(order(true), "axb");
  assert.equal(order(false), "xab");
  assert.deepEqual(rows[2].timestamp, at(7));
});

test("ativar a Alice reabre a pergunta quando só a saída cruzada veio depois dela", async () => {
  for (const team of [false, true]) {
    const now = new Date("2026-12-23T23:00:00Z");
    const f = await database({ memory: true });
    try {
      await activateFixture(f.pg, ALICE_AUTONOMY_INSTANCE_ID, now);
      await f.pg.query(`UPDATE "WhatsAppMessage" SET body='Quais as formas de pagamento?',"fromMe"=FALSE,type='text',timestamp=$1,"createdAt"=$1 WHERE id='source-a'`, [new Date(+now - 3_600_000)]);
      await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,type,status,timestamp,"createdAt","respondedByName") VALUES
        ('ad','conversation-a','ad',FALSE,'Oi','text','read',$1,$1,NULL),
        ('cruzada','conversation-a','cruzada',TRUE,'Sou a Alice','text','read',$2,$2,$3)`, [new Date(+now - 3_700_000), new Date(+now - 3_598_000), team ? "Equipe" : "Alice"]);
      await insertTurn(f.pg, { id: "turn-anterior", sourceMessageId: "ad", instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: "skipped" });
      await f.pg.query(`UPDATE "AliceAutonomousTurn" SET "providerMessageIds"='["cruzada"]' WHERE id='turn-anterior'`);
      await insertTurn(f.pg, { instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: "skipped" });
      await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error='conversation_changed',attempts=1,"completedAt"=$1 WHERE id='turn-a'`, [new Date(+now - 3_590_000)]);
      await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='agent',"aiModeUpdatedAt"=$1 WHERE id='conversation-a'`, [new Date(+now - 86_400_000)]);
      const wrap = adapter => ({ ...adapter, whatsAppConversation: { ...adapter.whatsAppConversation,
        updateMany: args => adapter.whatsAppConversation.updateMany({ ...args, where: { id: args.where.id, instanceId: args.where.instanceId,
          aiMode: args.where.aiMode, aiModeUpdatedBy: args.where.aiModeUpdatedBy, aiModeUpdatedAt: args.where.aiModeUpdatedAt } }) },
        $transaction: callback => adapter.$transaction(tx => callback(wrap(tx))) });
      const prior = await f.adapter.whatsAppConversation.findFirst({ where: { id: "conversation-a" } });
      const id = await activateAliceConversation("conversation-a", prior, "operator", new Date(+now - 86_400_000), undefined, wrap(f.adapter), now);
      const turn = (await f.pg.query(`SELECT status FROM "AliceAutonomousTurn" WHERE id='turn-a'`)).rows[0];
      assert.equal(turn.status, team ? "skipped" : "queued");
      assert.equal(Boolean(id), !team);
    } finally { await f.pg.close(); }
  }
});

test("pergunta geral sobre anestesia no Lipo Laser recebe a resposta da equipe, sem promessa sobre dor", async () => {
  const s = await scenario({ body: "Precisa ser feito com anestesia ?", replies: [["não deveria gerar"]] });
  try {
    assert.equal(s.result, "sent", s.turn.error);
    const text = s.f.state.sends.join(" ");
    assert.match(text, /anestesia local/);
    assert.match(text, /varia de pessoa para pessoa/);
    assert.doesNotMatch(text, /sem dor|nada de dor|indolor/iu);
    assert.equal(s.requests.length, 0);
  } finally { await s.close(); }
  for (const text of ["É com anestesia?", "tem anestesia", "é aplicado anestesia no local ?", "Usa anestesia local?"]) assert.ok(asksGeneralAnesthesia(text), text);
});

test("alergia, reação, histórico e outros procedimentos seguem com a equipe", async () => {
  const classify = (text, campaignName = "LIPO LASER", unit = "SBC") => classifyAliceHandoff({ unit, campaignName, incomingMessages: [].concat(text) });
  assert.equal(classify("Precisa ser feito com anestesia?"), null);
  for (const text of ["Tenho alergia a anestesia", "Posso tomar anestesia se tenho pressão alta?", "Dói muito?", "Qual anestesia vocês usam em quem é diabético?"]) {
    assert.equal(asksGeneralAnesthesia(text), false, text);
    assert.equal(classify(text), "clinical_safety", text);
  }
  assert.equal(classify(["É com anestesia?", "Tenho alergia a lidocaína"]), "clinical_safety");
  for (const campaign of ["LIPO LASER 2", "GLÚTEOS PERFEITOS", null]) assert.equal(classify("É com anestesia?", campaign), "clinical_safety", String(campaign));
  assert.equal(classify("É com anestesia?", "LIPO LASER", "Osasco"), "clinical_safety");
  const s = await scenario({ body: "É com anestesia?", replies: [["não deveria gerar"]], health: "Alergia a anestésico" });
  try {
    assert.equal(s.f.state.sends.length, 0);
    assert.equal(s.turn.error, "clinical_safety");
  } finally { await s.close(); }
  const reply = (extra, scheduled = false) => sbcLipoAnesthesiaReply({ unit: "SBC", campaign: "LIPO LASER", scheduled,
    messages: [{ id: "i", body: "Sou a Alice", fromMe: true }, ...extra.map((body, i) => ({ id: `${i}`, body, fromMe: false, type: "text" }))] });
  assert.doesNotMatch(reply(["É com anestesia?"], true), /avaliação/);
  assert.match(reply(["Preciso ver minha disponibilidade", "É com anestesia?"]), /Quando souber sua disponibilidade/);
  assert.equal(reply(["Qual o valor?", "É com anestesia?"]), null);
});

const registered = new Date("2026-12-28T14:00:00Z");
test("repetir a avaliação gravada é fato; data diferente, mudança ou sessão continuam barradas", () => {
  const claims = text => aliceAutonomyResponseClaimsBooking([text], registered);
  const exact = "Sua avaliação está marcada para segunda-feira, 28/12/2026, às 11h.";
  assert.equal(aliceAutonomyResponseClaimsBooking([exact]), true);
  assert.equal(claims(exact), false);
  assert.equal(claims("Sua avaliação já está agendada para 28/12 às 11h00."), false);
  for (const text of ["Sua avaliação está marcada para 29/12/2026, às 11h.", "Sua avaliação está marcada para 28/12/2026, às 12h.",
    "Sua avaliação está marcada para terça-feira, 28/12/2026, às 11h.", "Sua avaliação está marcada para 28/12/2027, às 11h.",
    "Sua sessão está marcada para 28/12/2026, às 11h.", `${exact} Sua sessão ficou agendada para 29/12.`]) assert.equal(claims(text), true, text);
  const prompt = { DADOS_AGENDA_ATUAIS: { data: registered.toISOString() } };
  const night = new Date("2026-12-24T01:00:00Z");
  assert.equal(aliceAutonomySchedulingTextValid([exact], night, prompt), true);
  assert.equal(aliceAutonomySchedulingTextValid(["Posso te receber em 28/12/2026, às 5h?"], night, prompt), false);
  const guard = text => guardAliceReply(structuredOutput({ resposta: [text] }), { scope: { conversationId: "conversation-a", instanceId: ALICE_AUTONOMY_INSTANCE_ID, unidade: "SBC" },
    presentationAt: null, contactName: "Cliente", priceRequested: true, appointment: { conversationId: "conversation-a", unidade: "SBC", state: "AGENDADO", date: registered } });
  assert.equal(guard(`${exact} A data da sessão é combinada com a especialista na avaliação.`).status, "ready");
  assert.equal(guard("Sua avaliação está marcada para 29/12/2026, às 11h.").reason, "unproven_booking");
});

test("volta por outro anúncio com reapresentação ganha uma segunda redação", async () => {
  const mixed = ["Oi! Aqui é a Alice, da Virtuosa, e o tratamento indicado para gordura localizada depende da região."];
  const s = await scenario({ campaign: "GORDURA LOCALIZADA", body: "Olá! Vim pelo GORDURA LOCALIZADA e quero mais informações", replies: [mixed, ["Oi de novo! Qual região você quer tratar?"]] });
  try {
    assert.equal(s.requests.length, 2);
    assert.match(JSON.stringify(s.requests[1]), /SEM_REAPRESENTACAO/);
    assert.doesNotMatch(JSON.stringify(s.requests[0]), /SEM_REAPRESENTACAO/);
    assert.equal(s.result, "sent", s.turn.error);
    assert.deepEqual(s.f.state.sends, ["Oi de novo! Qual região você quer tratar?"]);
  } finally { await s.close(); }
  const again = await scenario({ campaign: "GORDURA LOCALIZADA", body: "Olá! Vim pelo GORDURA LOCALIZADA e quero mais informações", replies: [mixed] });
  try {
    assert.equal(again.requests.length, 2, "só uma segunda redação");
    assert.equal(again.f.state.sends.length, 0);
  } finally { await again.close(); }
});

test("\"Hj\" vale como hoje na escolha do horário", () => {
  const message = (id, at, fromMe, body) => ({ id, body, fromMe, status: fromMe ? "delivered" : "received", type: "text", messageId: id,
    timestamp: new Date(at), respondedBy: null, respondedByName: fromMe ? "Alice" : null });
  const choose = body => selectSbcSchedulingExchange([
    message("a", "2026-12-07T14:55:33Z", true, "Temos horário hoje, 07/12: 15h, 16h ou 17h. Tem algum que encaixa?"),
    message("b", "2026-12-07T14:57:01Z", false, "Estou livre agora, a tarde não"),
    message("c", "2026-12-07T14:57:40Z", true, "Para concluir sua avaliação, me confirme o dia e um único horário que funcione para você 😊"),
    message("d", "2026-12-07T14:58:16Z", false, body)], new Date("2026-12-07T14:58:40Z"), { allowDirectRequest: true, allowNameReply: true })?.slot;
  assert.equal(choose("Hj , as 12:30hs"), "2026-12-07T12:30");
  assert.equal(choose("hoje as 15h"), "2026-12-07T15:00");
  assert.equal(choose("hj as 9h"), undefined);
});

test("novo anúncio retoma parada antiga sem resposta; saúde, escala e equipe continuam paradas", async () => {
  for (const [error, by, escalated, queued, body] of [
    ["repeated_choice_clarification", "alice-handoff", false, true],
    ["presentation_not_separable", "alice-handoff", false, true],
    ["repeated_choice_clarification", "alice-handoff", false, false, "ok"],
    ["clinical_safety", "alice-handoff", false, false],
    ["repeated_choice_clarification", "alice-handoff", true, false],
    ["repeated_choice_clarification", "human-takeover", false, false],
  ]) {
    const now = new Date("2026-12-23T23:00:00Z");
    const f = await database({ memory: true });
    try {
      await activateFixture(f.pg, ALICE_AUTONOMY_INSTANCE_ID, new Date(+now - 30 * 86_400_000));
      await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId","fromMe",body,type,status,timestamp,"createdAt") VALUES
        ('novo','conversation-a','novo',FALSE,$2,'text','received',$1,$1)`, [new Date(+now - 5_000), body || "Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?"]);
      await f.pg.query(`UPDATE "WhatsAppMessage" SET timestamp=$1,"createdAt"=$1 WHERE id='source-a'`, [new Date(+now - 16 * 86_400_000)]);
      await insertTurn(f.pg, { instanceId: ALICE_AUTONOMY_INSTANCE_ID, status: "needs_human" });
      await f.pg.query(`UPDATE "AliceAutonomousTurn" SET error=$1 WHERE id='turn-a'`, [error]);
      await f.pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual',"aiModeUpdatedBy"=$1,"aiModeUpdatedAt"=$2 WHERE id='conversation-a'`, [by, new Date(+now - 16 * 86_400_000)]);
      if (escalated) await f.pg.query(`INSERT INTO "LeadMemory" (id,"conversationId",unidade,"escalarHumano","updatedAt") VALUES ('m','conversation-a','SBC',TRUE,NOW())`);
      const result = await enqueueAliceAutonomousTurn({ conversationId: "conversation-a", instanceId: ALICE_AUTONOMY_INSTANCE_ID,
        sourceMessageId: "novo", timestamp: new Date(+now - 5_000), origin: "inbound" }, f.adapter, now);
      assert.equal(result.queued, queued, `${error}/${by}/${escalated}/${body}: ${JSON.stringify(result)}`);
    } finally { await f.pg.close(); }
  }
});
