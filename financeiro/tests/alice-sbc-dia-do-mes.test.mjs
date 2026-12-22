import assert from "node:assert/strict";
import test from "node:test";
import { sbcRequestedEvaluationOffer, slotsOnRequestedEvaluationDay } from "../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts";
import { deriveSbcEvaluationChoice } from "../src/lib/ai-assistant/sbc-scheduling-policy.ts";

test("dia do mês respondido sozinho vira oferta com data e mantém o horário já dito", () => {
  const begin = Date.parse("2026-12-16T18:14:41Z");
  const clock = new Date(begin + 7 * 60_000);
  const dialogue = lines => lines.map(([who, body], index) => ({ id: "m" + index, messageId: "m" + index, type: "text", body,
    fromMe: who === "alice", respondedByName: who === "alice" ? "Alice" : null, respondedBy: null, status: "read",
    timestamp: new Date(begin + index * 35_000), createdAt: new Date(begin + index * 35_000) }));
  const history = [["cliente", "Pode ser na quarta feira"], ["alice", "Qual horário à tarde funciona para você nesse dia?"],
    ["cliente", "15 hrs"], ["alice", "Qual dia funciona para você fazer a avaliação à tarde?"]];
  for (const day of ["23", "dia 23", "23/12", "pode ser no 23"]) {
    const offer = sbcRequestedEvaluationOffer(dialogue([...history, ["cliente", day]]), clock);
    assert.equal(offer?.body, "Para quarta-feira, 23/12/2026, posso agendar sua avaliação às 15h. Pode ser?", day);
    const messages = dialogue([...history, ["cliente", day], ["alice", offer.body], ["cliente", "sim"]]);
    assert.equal(deriveSbcEvaluationChoice({ offer: messages.at(-2), reply: messages.at(-1), now: clock,
      requestedDaySlots: slotsOnRequestedEvaluationDay(messages, messages.at(-2), clock) }), "2026-12-23T15:00");
  }
  for (const other of ["45", "não sei", "25"]) assert.equal(sbcRequestedEvaluationOffer(dialogue([...history, ["cliente", other]]), clock), null, other);
  // Fora da pergunta de dia, um número solto continua ambíguo.
  assert.equal(sbcRequestedEvaluationOffer(dialogue([["alice", "Qual horário à tarde funciona para você nesse dia?"], ["cliente", "23"]]), clock), null);
});
