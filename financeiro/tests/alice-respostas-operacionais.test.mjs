import test from "node:test";
import assert from "node:assert/strict";
import { aliceAutonomyResponseClaimsBooking } from "../src/lib/ai-assistant/autonomy/policy.ts";
import { SBC_BOOKING_CHOICE_CLARIFICATION, SBC_BOOKING_DAY_QUESTION, SBC_BOOKING_TIME_QUESTION,
  SBC_PROCEDURE_QUESTION, EVALUATION_PROCEDURE_CLARIFICATION, sbcBookingChoiceQuestion } from "../src/lib/ai-assistant/sbc-scheduling-exchange.ts";
import { SBC_EVALUATION_NAME_QUESTION, SBC_PENDING_NAME_QUESTION } from "../src/lib/ai-assistant/evaluation-name-reply.ts";
import { SBC_PREGNANCY_CONTEXT_QUESTION } from "../src/lib/ai-assistant/safety.ts";
import { resolveSchedulingSlot, schedulingDayKey } from "../src/lib/ai-assistant/scheduling-state.ts";

/**
 * As respostas operacionais são escritas aqui no código, não pelo modelo, e
 * passam pela mesma trava de agendamento não comprovado. Quando uma delas
 * esbarra na trava, a Alice simplesmente para de responder — foi o que
 * aconteceu com "Anotei o horário que você escolheu" em 09/12.
 */
test("nenhuma resposta operacional é lida como anúncio de reserva", () => {
  const respostas = {
    SBC_BOOKING_CHOICE_CLARIFICATION, SBC_BOOKING_DAY_QUESTION, SBC_BOOKING_TIME_QUESTION,
    SBC_PROCEDURE_QUESTION, EVALUATION_PROCEDURE_CLARIFICATION, SBC_EVALUATION_NAME_QUESTION, SBC_PENDING_NAME_QUESTION,
    SBC_PREGNANCY_CONTEXT_QUESTION,
    AGRADECIMENTO: "Por nada! 😊",
    AUDIO: "Pode me contar por escrito o que você disse no áudio? Assim consigo te responder por aqui.",
    IMAGEM: "Qual informação você quer confirmar sobre a imagem que enviou?",
  };
  for (const [nome, texto] of Object.entries(respostas)) {
    assert.equal(aliceAutonomyResponseClaimsBooking([texto]), false, `${nome}: ${texto}`);
  }
});

test("oferta de um único dia dispensa perguntar o dia", () => {
  // Caso da Jaqueline: a oferta foi "no dia 14/12 temos 10h, 14h ou 18h" e ela
  // respondeu "o horário da 18:00". Pedir o dia era repetir o que ela respondeu.
  const umDia = ["2026-12-14T10:00", "2026-12-14T14:00", "2026-12-14T18:00"];
  const state = { offerMessageId: "oferta", offeredSlots: umDia, offerExpiresAt: new Date("2026-12-10T02:01:47Z"),
    dayKey: null, period: null, time: "18:00", filledFromMessageId: "escolha" };
  const agora = new Date("2026-12-09T02:02:40Z");
  assert.equal(schedulingDayKey(state), "2026-12-14");
  assert.equal(resolveSchedulingSlot(state, umDia, agora), "2026-12-14T18:00");

  // Oferta espalhada por dias diferentes continua exigindo o dia.
  const varios = { ...state, offeredSlots: ["2026-12-14T18:00", "2026-12-15T18:00"] };
  assert.equal(schedulingDayKey(varios), null);
  assert.equal(resolveSchedulingSlot(varios, umDia, agora), null);
  assert.equal(sbcBookingChoiceQuestion(varios), SBC_BOOKING_DAY_QUESTION);

  // Sem horário, pergunta só o horário; o dia já está implícito na oferta.
  assert.equal(sbcBookingChoiceQuestion({ ...state, time: null }), SBC_BOOKING_TIME_QUESTION);
});
