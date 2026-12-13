import assert from "node:assert/strict";
import test from "node:test";
import { osascoEvaluationSlots } from "#lib/ai-assistant/autonomy/osasco-agenda";
import { aliceAutonomyOfferedSlots, aliceAutonomySchedulingFailure } from "#lib/ai-assistant/autonomy/content-policy";
import { schedulingDateConflictReply } from "#lib/ai-assistant/evaluation-choice-parser";
import { buildSbcEvaluationOptions } from "#lib/ai-assistant/sbc-scheduling-policy";
import { selectSbcSchedulingExchange, sbcSchedulingChoiceReply } from "#lib/ai-assistant/sbc-scheduling-exchange";

globalThis.prisma = {};
const { recordAliceSchedulingChoice } = await import("#lib/ai-assistant/scheduling-state-repository");
const now = new Date("2026-12-12T18:00:00Z");
const offer = "Para sua avaliação na segunda-feira, 14/12/2026, tenho às 10h ou 14h. Qual horário fica melhor?";
const prompt = "Qual dia da semana e período ficam melhores para você fazer sua avaliação?";
const monday = "2026-12-14T10:00";
const twoSlots = [monday, "2026-12-14T14:00"];
const message = (id, body, fromMe = false) => ({ id, body, fromMe, type: "text", status: fromMe ? "sent" : "received",
  timestamp: new Date(+now - (fromMe ? 60_000 : 1_000)), respondedByName: fromMe ? "Alice" : null });

for (const unit of ["SBC", "Osasco"]) {
  const availableSlots = unit === "SBC" ? undefined
    : await osascoEvaluationSlots({ agendamento: { findMany: async () => [] } }, now);
  const grid = availableSlots ?? buildSbcEvaluationOptions(now, 8);
  const select = (messages, state) => selectSbcSchedulingExchange(messages, now,
    { allowDirectRequest: true, availableSlots, state })?.slot ?? null;

  async function negotiate(opening, parts) {
    const replies = parts.map((body, i) => message("reply-" + i, body));
    const messages = [...(opening ? [message("offer", opening, true)] : []), ...replies];
    const initial = { instanceId: "instance", offerMessageId: "offer", offeredSlots: opening === offer ? twoSlots : grid,
      offerExpiresAt: new Date(+now + 60_000), dayKey: null, period: null, time: null, filledFromMessageId: null };
    const state = opening && await recordAliceSchedulingChoice({
      conversationId: "chat", instanceId: "instance", grid, replies,
    }, { aliceSchedulingState: { findUnique: async () => initial, update: async () => {} } });
    return { state, messages, selected: select(messages, state) };
  }

  test(unit + " · compromisso e consulta de funcionamento não autorizam agendamento", async () => {
    for (const opening of [null, prompt, offer]) {
      for (const body of ["Tenho uma reunião segunda às 10h", "Vocês abrem segunda às 10h?",
        "A clínica funciona segunda às 10h?", "Funciona segunda às 10h?",
        "Meu ônibus sai segunda às 10h", "Tenho exame segunda às 10h"]) {
        const { messages, state, selected } = await negotiate(opening, [body]);
        assert.equal(selected, null, body);
        assert.equal(state?.filledFromMessageId ?? null, null, body);
        assert.equal(selectSbcSchedulingExchange(messages, now, { allowDirectRequest: true, availableSlots, state }), null, body);
      }
    }
  });

  test(unit + " · esclarecer a divergência e manter a hora apenas se estiver livre nas duas datas", async () => {
    const conflict = "Segunda 15/12 às 10h";
    const question = schedulingDateConflictReply(conflict, grid);
    const ctx = { UNIDADE: unit, HORARIOS_OSASCO: availableSlots, HORARIOS_SBC: grid };
    assert.match(question, /segunda-feira, 14\/12\/2026, às 10h ou terça-feira, 15\/12\/2026, às 10h\?/u);
    assert.equal(aliceAutonomySchedulingFailure([question], now, ctx), null);
    assert.deepEqual(aliceAutonomyOfferedSlots([question], now, ctx), [monday, "2026-12-15T10:00"]);
    assert.equal((await negotiate(question, ["terça"])).selected, "2026-12-15T10:00");
    assert.equal((await negotiate(question, ["segunda"])).selected, monday);
    assert.equal((await negotiate(question, ["sim"])).selected, null);
    const oneBusy = schedulingDateConflictReply(conflict, grid.filter(slot => slot !== monday));
    assert.match(oneBusy, /14\/12\/2026.*15\/12\/2026/u);
    assert.doesNotMatch(oneBusy, /10h/u);
    for (const text of ["terça 15/12 às 10h", "Não posso segunda 15/12 às 10h", "Tenho reunião segunda 15/12 às 10h"]) {
      assert.equal(schedulingDateConflictReply(text, grid), null, text);
    }
  });

  test(unit + " · não completar a data recusada, impossível ou contraditória com o dia da oferta", async () => {
    for (const body of ["25/12 às 10h", "amanhã às 10h", "domingo às 10h", "Segunda 15/12 às 10h",
      "31/02 às 10h", "dia 25 às 10h", "segunda ou terça às 10h", "segunda às 10h ou 21h"]) {
      for (const opening of [offer, prompt]) {
        const { state, messages, selected } = await negotiate(opening, [body]);
        assert.equal(selected, null, body);
        assert.equal(state.filledFromMessageId, null, body);
        // Um registro anterior à correção não pode autorizar o que o texto acabou de contrariar.
        const oldState = { ...state, filledFromMessageId: "reply-0", dayKey: monday.slice(0, 10), time: "10:00" };
        assert.equal(select(messages, oldState), null, body);
      }
    }
  });

  test(unit + " · ressalvas não alimentam a escolha nem viram um horário exato", async () => {
    for (const body of ["só depois das 10h", "antes das 10h", "qualquer horário menos 10h",
      "qualquer menos 10h", "trabalho às 10h", "14h, mas vou verificar", "exceto às 10h",
      "Não posso segunda", "Boa tarde", "Acho que 10h", "Às 10h não dá"]) {
      const { state, selected } = await negotiate(offer, [body]);
      assert.equal(selected, null, body);
      assert.equal(state.filledFromMessageId, null, body);
      assert.equal(sbcSchedulingChoiceReply(state, "reply-0", now), null, body);
    }
    for (const parts of [["25/12", "10h"], ["domingo", "10h"], ["segunda", "menos 10h"],
      ["segunda", "15/12 às 10h"], ["segunda às 10h", "vou verificar"]]) {
      const { state, selected } = await negotiate(offer, parts);
      assert.equal(selected, null, parts.join(" / "));
      assert.equal(state.filledFromMessageId, null, parts.join(" / "));
    }
  });

  test(unit + " · pedido claro, pergunta legítima e resposta curta ainda escolhem exatamente uma vaga", async () => {
    for (const [opening, parts] of [[null, ["Quero agendar para segunda às 10h"]], [null, ["Posso agendar segunda às 10h?"]],
      [prompt, ["Segunda às 10h"]], [prompt, ["segunda 14/12 às 10h"]], [prompt, ["segunda", "às 10h"]],
      [offer, ["10h"]], [offer, ["Pode ser às 10h?"]], [offer, ["Bom dia", "10h"]],
      [offer, ["O horário das 10h"]], [offer, ["Bom dia, pode ser às 10h?"]]]) {
      const { selected } = await negotiate(opening, parts);
      assert.equal(selected, monday, parts.join(" / "));
    }
    assert.equal((await negotiate(offer, ["Sim"])).selected, null);
    assert.equal((await negotiate(offer, ["Terça, 15/12 às 10h"])).selected, "2026-12-15T10:00");
  });
}
