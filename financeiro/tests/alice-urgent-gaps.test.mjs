import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";
import { LEADS_OSASCO_INSTANCE_ID, LEADS_SBC_INSTANCE_ID } from "../src/lib/whatsapp/evaluation-schedule-confirmation-message.ts";
import { structuredOutput } from "./fixtures/alice-structured-output.mjs";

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
const { aliceCustomerBoundary } = await import("../src/lib/ai-assistant/autonomy/customer-boundary.ts");
const { declaresMinorAge } = await import("../src/lib/ai-assistant/safety.ts");
const { guardAliceReply } = await import("../src/lib/alice/guards.ts");
const { nameGivenForEvaluation, SBC_EVALUATION_NAME_QUESTION } = await import("../src/lib/ai-assistant/evaluation-name-reply.ts");
const { selectSbcSchedulingExchange } = await import("../src/lib/ai-assistant/sbc-scheduling-exchange.ts");
const { rescheduleOptions } = await import("../src/lib/ai-assistant/sbc-attendance-reply.ts");
const { claimAliceAutonomousTurn, pauseAliceForHuman } = await import("../src/lib/ai-assistant/autonomy/queue.ts");
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");

test("pedido de pessoa e recusa valem em formulações comuns, sem confundir controles", () => {
  for (const [reason, texts] of [
    ["customer_requested_human", ["Quero atendimento humano. Quanto custa?", "Quero ser atendida por uma pessoa",
      "Pode me passar para uma atendente?", "Chama um atendente", "Prefiro atendimento com uma pessoa"]],
    ["customer_contact_refused", ["Parem de mandar mensagem", "Pare de me ligar", "Não quero mais receber mensagem",
      "Pode parar com as mensagens", "Não me perturbe", "Não quero q me chame mais"]],
    [null, ["Não quero falar com atendente", "Quanto custa o atendimento?", "Não quero atendimento humano",
      "Vou parar de enviar mensagem agora, estou no trabalho", "Para de mandar foto? Não, pode mandar foto", "Não quero que me mande fotos, só o valor"]],
  ]) for (const body of texts) assert.equal(aliceCustomerBoundary([{ body }, { body: "Qual o endereço?" }]), reason, body);
});

test("idade curta ou por extenso protege a menor sem bloquear tempo de outro assunto", () => {
  for (const text of ["17 anos", "Tenho 17", "Fiz 17 anos", "Tenho dezessete anos"]) assert.equal(declaresMinorAge(text), true, text);
  for (const text of ["Tenho 17 anos de casada", "Tenho 35 anos", "Faz 3 anos", "2 anos", "17", "Fiz 10 anos de academia"]) {
    assert.equal(declaresMinorAge(text), false, text);
  }
});

test("mudança ou desistência em resposta ao pedido de nome nunca vira o nome da avaliação", () => {
  const now = new Date("2026-12-14T15:00:00Z");
  const read = body => nameGivenForEvaluation([
    { body: SBC_EVALUATION_NAME_QUESTION, fromMe: true, status: "sent", timestamp: new Date(+now - 60_000) },
    { body, fromMe: false, status: "received", timestamp: now },
  ], now);
  for (const body of ["Reagendar", "Cancelado", "Cancelada", "Remarcado", "Trocar", "Alterar Horário", "Desistência", "Nenhum"]) assert.equal(read(body), null, body);
  for (const body of ["Ana Silva", "Maria", "Fernando Pessoa"]) assert.equal(read(body), body);
});

test("texto gerado não anuncia reserva, troca ou cancelamento sem registro", () => {
  for (const unidade of ["SBC", "Osasco"]) {
    const scope = { conversationId: "conversation-a", instanceId: unidade === "SBC" ? LEADS_SBC_INSTANCE_ID : LEADS_OSASCO_INSTANCE_ID, unidade };
    const context = { scope, presentationAt: new Date("2026-12-01T12:00:00Z"), appointment: null, contactName: null };
    const reply = (text, appointment = null) => guardAliceReply(structuredOutput({ resposta: [text] }), { ...context, appointment });
    for (const text of ["Confirmado! Te esperamos na segunda-feira, 14/12, às 10h.", "Já coloquei seu nome na agenda para 14/12 às 10h.",
      "Sua avaliação foi cancelada.", "Sua avaliação de segunda foi cancelada.", "Já alterei seu horário para 14/12 às 10h.", "Prontinho, está na agenda!"]) {
      const result = reply(text);
      assert.equal(result.status, "handoff", text);
      assert.equal(result.reason, "unproven_booking", text);
    }
    for (const text of ["Quer que eu altere seu horário?", "Você prefere cancelar ou remarcar?", "Sua avaliação não foi cancelada.",
      "Se sua avaliação foi cancelada, posso ver outro dia.", "Tenho segunda-feira, 14/12/2026, às 10h. Pode ser?"]) {
      assert.equal(reply(text).status, "ready", text);
    }
    // Com a avaliação registrada, lembrar o dia é uma informação comprovada. Cancelar continua exigindo registro.
    const appointment = { conversationId: scope.conversationId, unidade, state: "AGENDADO", date: new Date("2026-12-14T13:00:00Z") };
    assert.equal(reply("Te esperamos na segunda-feira, 14/12, às 10h.", appointment).status, "ready");
    assert.equal(reply("Sua avaliação foi cancelada.", appointment).reason, "unproven_booking");
  }
});

test("amanhã conta a partir da mensagem mesmo quando a fila passa da meia-noite", () => {
  const written = new Date("2026-12-15T02:59:58Z"); // 14/12, 23h59min58s em São Paulo
  for (const processed of [new Date("2026-12-15T02:59:59Z"), new Date("2026-12-15T03:00:03Z")]) {
    const exchange = selectSbcSchedulingExchange([{ id: "source", body: "Quero agendar amanhã às 14h", fromMe: false,
      type: "text", status: "received", timestamp: written }], processed, { allowDirectRequest: true });
    assert.equal(exchange?.slot, "2026-12-15T14:00");
    for (const grid of [undefined, ["2026-12-15T14:00", "2026-12-16T14:00"]]) {
      const options = rescheduleOptions("Pode remarcar para amanhã às 14h", [], processed, grid, undefined, written);
      assert.deepEqual([options.chosen, options.slots], [true, ["2026-12-15T14:00"]]);
    }
  }
});

for (const confirmation of ["uncertain", "submitted"]) {
  test(`equipe assume depois da gravação, confirmação ${confirmation}: vínculo e pendência ficam rastreáveis`, async () => {
    const f = await runnerFixture(claimAliceAutonomousTurn);
    try {
      const load = f.deps.loadContext;
      f.deps.loadContext = async (...args) => ({ ...await load(...args), messages: [
        { id: "offer", fromMe: true, status: "delivered", respondedByName: "Alice", body: "Opções: 10/11 às 14h ou 11/11 às 14h. Qual fica melhor?" },
        { id: "source-a", fromMe: false, status: "received", body: "quarta às 14h" },
      ] });
      let bookings = 0;
      f.deps.schedule = async ({ turn }) => {
        bookings++;
        await f.pg.query(`INSERT INTO "AliceAutoSchedule"(id,"conversationId","replyMessageId","appointmentId",state)
          VALUES('ledger','conversation-a','source-a','appointment',$1)`, [confirmation]);
        await pauseAliceForHuman(turn.conversationId, f.adapter, turn.instanceId);
        return { status: "booked", confirmation, startTime: "2026-11-11T17:00:00Z", pendingQuestions: [],
          ...(confirmation === "submitted" ? { confirmationMessage: { messageId: "provider-confirmation", messageRowId: "row", sentAt: new Date(f.state.clock) } } : {}) };
      };
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "skipped");
      const turn = await f.readTurn();
      assert.equal(bookings, 1);
      assert.equal(turn.status, "skipped");
      assert.equal(turn.error, "human_takeover");
      assert.equal(turn.appointmentId, "appointment");
      assert.deepEqual(turn.providerMessageIds, confirmation === "submitted" ? ["provider-confirmation"] : []);
      assert.equal(f.state.handoffs.length, confirmation === "submitted" ? 0 : 1);
      assert.deepEqual(f.state.sends, []);
      assert.equal((await f.readChat()).aiMode, "manual");
    } finally { await f.pg.close(); }
  });
}
