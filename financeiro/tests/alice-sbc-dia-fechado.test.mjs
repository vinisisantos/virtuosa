import assert from "node:assert/strict";
import test from "node:test";
import { sbcRequestedEvaluationOffer, slotsOnRequestedEvaluationDay } from "../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts";
import { deriveSbcEvaluationChoice } from "../src/lib/ai-assistant/sbc-scheduling-policy.ts";
import { aliceAutonomySchedulingFailure } from "../src/lib/ai-assistant/autonomy/content-policy.ts";

const ask = ["alice", "Qual dia e período ficam melhores para você fazer sua avaliação?"];
const dialogue = (lines, start) => lines.map(([who, body], index) => ({ id: "m" + index, messageId: "m" + index, type: "text", body,
  fromMe: who === "alice", respondedByName: who === "alice" ? "Alice" : null, respondedBy: null, status: "read",
  timestamp: new Date(Date.parse(start) + index * 30_000), createdAt: new Date(Date.parse(start) + index * 30_000) }));
const offer = (lines, start = "2026-12-23T22:20:00Z") => sbcRequestedEvaluationOffer(dialogue(lines, start), new Date(Date.parse(start) + 600_000));
const closed = "Nesse dia estaremos sem atendimento.\n\n";

test("dia fechado é explicado e o próximo dia aberto já vem com horários", () => {
  for (const [said, rest] of [
    ["Amanhã", "Para sábado, 26/12/2026, posso agendar sua avaliação às 08h ou 08h30. Qual horário fica melhor?"],
    ["Dia 27/12", "Para segunda-feira, 28/12/2026, posso agendar sua avaliação às 10h, 14h ou 18h. Qual horário fica melhor?"],
    ["Dia 27/12 as 13hrs", "Para segunda-feira, 28/12/2026, posso agendar sua avaliação às 13h. Pode ser?"],
    ["Domingo à tarde", "Para segunda-feira, 28/12/2026, posso agendar sua avaliação às 14h ou 16h. Qual horário fica melhor?"],
    ["24/12 a noite", "Para segunda-feira, 28/12/2026, posso agendar sua avaliação às 18h ou 19h. Qual horário fica melhor?"],
    ["31/12", "Para segunda-feira, 04/01/2027, posso agendar sua avaliação às 10h, 14h ou 18h. Qual horário fica melhor?"],
  ]) {
    const reply = offer([ask, ["cliente", said]]);
    assert.equal(reply?.body, closed + rest, said);
    assert.equal(aliceAutonomySchedulingFailure([reply.body], new Date("2026-12-23T22:30:00Z"), { UNIDADE: "SBC" }, reply.slots), null, said);
  }
  assert.equal(offer([["alice", "Qual dia da semana funciona para você à tarde?"], ["cliente", "Amanhã"]])?.body,
    closed + "Para sábado, 26/12/2026, posso agendar sua avaliação às 12h ou 12h30. Qual horário fica melhor?");
  const invite = ["alice", "Já agendo sua avaliação, que é gratuita e sem compromisso 😊"];
  assert.ok(offer([invite, ["cliente", "Oi Alice, amanha vocês atendem?"]])?.body.startsWith(closed));
  assert.ok(offer([ask, ["cliente", "Amanhã a tarde seria possivel ?"]])?.body.startsWith(closed));
});

test("o aceite ou o horário escolhido depois disso segue para a reserva", () => {
  for (const [said, pick, slot] of [["Dia 27/12 as 13hrs", "Pode ser", "2026-12-28T13:00"], ["Dia 27/12", "14h", "2026-12-28T14:00"]]) {
    const start = "2026-12-23T22:20:00Z", now = new Date("2026-12-23T22:30:00Z");
    const messages = dialogue([ask, ["cliente", said], ["alice", offer([ask, ["cliente", said]]).body], ["cliente", pick]], start);
    assert.equal(deriveSbcEvaluationChoice({ offer: messages.at(-2), reply: messages.at(-1), now,
      requestedDaySlots: slotsOnRequestedEvaluationDay(messages, messages.at(-2), now) }), slot);
  }
});

test("dia aberto, recusa, preço, duas datas e outros assuntos seguem a conversa normal", () => {
  for (const said of ["28/12", "Dia 26/12 às 9h", "Amanhã não consigo", "Não consigo ir hoje", "Trabalho de domingo a domingo", "Amanhã quanto custa?",
    "24/12 ou 26/12", "Vou viajar dia 27/12, dá certo até lá?", "A partir do dia 02/01", "Terceiro domingo de janeiro", "Sem ser amanhã"]) {
    assert.ok(!offer([ask, ["cliente", said]])?.body.startsWith(closed), said);
  }
  assert.equal(offer([["alice", "O valor é R$ 699,00 por sessão."], ["cliente", "Amanhã"]]), null);
  assert.equal(offer([ask, ["cliente", "Amanhã"]], "2026-12-15T14:00:00Z"), null);
});
