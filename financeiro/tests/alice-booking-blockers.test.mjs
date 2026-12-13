import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { LEADS_OSASCO_INSTANCE_ID, LEADS_SBC_INSTANCE_ID } from "../src/lib/whatsapp/evaluation-schedule-confirmation-message.ts";

registerHooks({ resolve(specifier, context, next) {
  if (specifier === "@/generated/alice-knowledge") return { url: new URL("./fixtures/alice-test-knowledge.mjs", import.meta.url).href, shortCircuit: true };
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    const path = new URL(specifier + ".ts", context.parentURL);
    if (existsSync(path)) return next(path.href, context);
  }
  return next(["next/server", "next/headers"].includes(specifier) ? specifier + ".js" : specifier, context);
} });
globalThis.prisma = {};
globalThis.fetch = async () => { throw new Error("Rede externa proibida"); };
const { claimAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");
const { localEvaluationSlots } = await import("../src/lib/ai-assistant/autonomy/schedule.ts");
const { buildSbcEvaluationOptions } = await import("../src/lib/ai-assistant/sbc-scheduling-policy.ts");
const { selectSbcSchedulingExchange } = await import("../src/lib/ai-assistant/sbc-scheduling-exchange.ts");

const clock = new Date("2026-12-12T17:54:00Z"); // sábado, 14h54 em São Paulo
const osascoGrid = ["2026-12-14T10:00", "2026-12-14T14:00", "2026-12-14T16:00", "2026-12-18T10:00", "2026-12-18T14:00", "2026-12-18T16:00"];
const opening = "Qual dia da semana e período ficam melhores para você fazer sua avaliação?";

/** Conversa real pelo runner: cada resposta enviada volta ao histórico antes da próxima fala da cliente. */
async function dialogue(unit, replies, { first = opening, offered, edit } = {}) {
  const instanceId = unit === "Osasco" ? LEADS_OSASCO_INSTANCE_ID : LEADS_SBC_INSTANCE_ID;
  const prompt = { UNIDADE: unit, ...(unit === "Osasco" && { HORARIOS_OSASCO: osascoGrid }) };
  const grid = unit === "Osasco" ? osascoGrid : buildSbcEvaluationOptions(clock, 8);
  const at = minutes => new Date(+clock + minutes * 60_000);
  const messages = [{ id: "ask", messageId: "wa-ask", fromMe: true, type: "text", status: "read", respondedByName: "Alice", body: first, timestamp: at(-5) }];
  let row = { conversationId: "conversation-a", instanceId, offerMessageId: "ask", offeredSlots: offered || grid,
    offerExpiresAt: at(60), dayKey: null, period: null, time: null, filledFromMessageId: null };
  const turns = [];
  for (const [index, reply] of replies.entries()) {
    const f = await runnerFixture(claimAliceAutonomousTurn);
    try {
      f.state.clock = at(index);
      if (unit === "Osasco") {
        await f.pg.exec(await readFile(new URL("../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql", import.meta.url), "utf8"));
        await f.pg.query('INSERT INTO "WhatsAppInstance" (id,unit) VALUES ($1,$2)', [instanceId, unit]);
        await f.pg.query('UPDATE "WhatsAppConversation" SET "instanceId"=$1 WHERE id=$2', [instanceId, f.claim.turn.conversationId]);
        await f.pg.query('UPDATE "AliceAutonomousTurn" SET "instanceId"=$1,unit=$2', [instanceId, unit]);
        Object.assign(f.claim.turn, { instanceId, unit });
        f.deps.validate = async () => (await f.readChat()).aiMode === "agent";
      }
      const bodies = [reply].flat();
      for (const [part, body] of bodies.entries()) messages.push({ type: "text", fromMe: false, status: "received",
        timestamp: new Date(+at(index) - 20_000 + part * 1000), ...(typeof body === "string" ? { body } : body),
        id: part === bodies.length - 1 ? `source-${index}` : `part-${index}-${part}` });
      const source = { ...messages.at(-1), id: "source-a" };
      messages.splice(-1, 1, source);
      f.state.schedulingRows.set("conversation-a", row);
      edit?.(index, { messages, row });
      f.deps.loadContext = async () => ({ conversation: await f.readChat(), source, messages: [...messages], prompt });
      f.deps.schedule = async ({ schedulingState }) => {
        const exchange = selectSbcSchedulingExchange(messages, f.state.clock, { allowDirectRequest: true, allowNameReply: true,
          availableSlots: localEvaluationSlots(unit, prompt), state: schedulingState });
        f.state.slot = exchange?.slot;
        f.state.questions = exchange?.pendingQuestions;
        return { status: "review", reason: "captura do teste" };
      };
      await processAliceAutonomousTurn(f.claim, {}, f.deps);
      turns.push({ sent: f.state.sends, generations: f.state.generations, slot: f.state.slot, questions: f.state.questions });
      row = f.state.schedulingRows.get("conversation-a");
      messages.splice(-1, 1, { ...source, id: `source-${index}` });
      if (row.filledFromMessageId === "source-a") row = { ...row, filledFromMessageId: `source-${index}` };
      for (const body of f.state.sends) messages.push({ id: `alice-${index}`, messageId: `wa-${index}`, fromMe: true, type: "text",
        status: "sent", respondedByName: "Alice", body, timestamp: at(index) });
    } finally { await f.pg.close(); }
  }
  return { turns, row, messages };
}

for (const unit of ["SBC", "Osasco"]) {
  for (const [name, replies, slot] of [
    ["dia, depois hora", ["segunda", "14h"], "2026-12-14T14:00"],
    ["hora, depois dia", ["14h", "segunda"], "2026-12-14T14:00"],
    ["dia, período e hora", ["Sexta", "à tarde", "16 horas"], "2026-12-18T16:00"],
    ["período, dia e hora", ["à tarde", "sexta", "16h"], "2026-12-18T16:00"],
    ["partes na mesma rajada", [["sexta", "à tarde"], "16h"], "2026-12-18T16:00"],
    ["citando a própria pergunta", ["segunda", { body: "14h", quotedMessageId: "wa-0" }], "2026-12-14T14:00"],
  ]) test(`${unit}: completa a escolha em respostas separadas — ${name}`, async () => {
    const { turns } = await dialogue(unit, replies);
    assert.equal(turns.at(-1).slot, slot);
    assert.deepEqual(turns.map(turn => turn.generations), turns.map(() => 0), "nenhuma geração para uma escolha clara");
    const questions = turns.flatMap(turn => turn.sent);
    assert.equal(new Set(questions).size, questions.length, "não repete a mesma pergunta: " + questions.join(" | "));
  });

  test(`${unit}: o esclarecimento não renova a validade nem apaga o dia da oferta`, async () => {
    const expiry = new Date(+clock + 60 * 60_000);
    const { row } = await dialogue(unit, ["segunda"]);
    assert.equal(row.dayKey, "2026-12-14");
    assert.equal(+row.offerExpiresAt, +expiry);
    const expired = await dialogue(unit, ["segunda", "14h"], { edit: (index, { row }) => {
      if (index === 1) row.offerExpiresAt = new Date(+clock - 1);
    } });
    assert.equal(expired.turns[1].slot, undefined);
  });

  test(`${unit}: ressalva, pergunta ou citação de outro assunto não completa a escolha`, async () => {
    for (const reply of ["14h não posso", ["14h", "mas não sei se consigo"], { body: "14h", quotedMessageId: "wa-other" }]) {
      const { turns } = await dialogue(unit, ["segunda", reply], { edit: (index, { messages }) => {
        if (index === 1) messages.splice(1, 0, { id: "other", messageId: "wa-other", fromMe: true, type: "text", status: "read",
          respondedByName: "Alice", body: "A clínica fica na avenida.", timestamp: new Date(+clock - 240_000) });
      } });
      assert.equal(turns[1].slot, undefined, JSON.stringify(reply));
    }
  });

  test(`${unit}: preço junto da escolha reserva o horário e preserva a dúvida`, async () => {
    for (const body of ["Quero agendar segunda às 10h e qual o valor?", "Quero agendar segunda às 10h. Qual o valor?",
      "Quero agendar segunda às 10h e quanto custa o procedimento?", "segunda às 10h qual o valor"]) {
      const { turns: [turn] } = await dialogue(unit, [body]);
      assert.equal(turn.slot, "2026-12-14T10:00", body);
      assert.equal(turn.questions.length, 1, body);
      assert.match(turn.questions[0], /valor|quanto custa/iu);
    }
    for (const body of ["Segunda às 10h, só se for gratuito", "Segunda às 10h desde que seja gratuito", "Quero segunda às 10h e qual horário fecha?"]) {
      const { turns: [turn] } = await dialogue(unit, [body]);
      assert.ok(!turn.slot, body);
    }
  });
}
