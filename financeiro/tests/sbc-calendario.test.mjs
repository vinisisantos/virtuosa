import test from "node:test";
import assert from "node:assert/strict";
import { buildSbcEvaluationOptions, sbcEvaluationOptionsOn } from "../src/lib/ai-assistant/sbc-scheduling-policy.ts";
import { SBC_SCHEDULING_HORIZON_DAYS, sbcAttendanceHoursOn, sbcRecessInstruction,
  sbcRecessOn } from "../src/lib/ai-assistant/sbc-attendance-hours.ts";
import { rescheduleOptions } from "../src/lib/ai-assistant/sbc-attendance-reply.ts";

const now = new Date("2026-12-08T17:00:00-03:00");

test("o recesso de fim de ano fecha a grade", () => {
  // Último atendimento 23/12, reabertura 04/01. Sem calendário a grade semanal
  // ofertava 21 horários no Natal e 21 no Ano Novo.
  assert.ok(sbcEvaluationOptionsOn("2026-12-23", now).length > 0);
  for (const key of ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01", "2027-01-02"]) {
    assert.deepEqual(sbcEvaluationOptionsOn(key, now), [], key);
    assert.ok(sbcRecessOn(key), key);
  }
  assert.ok(sbcEvaluationOptionsOn("2027-01-04", now).length > 0);
  assert.equal(sbcRecessOn("2027-01-04"), null);

  // A oferta de sete dias feita em 22/12 só alcança 22 e 23.
  const slots = buildSbcEvaluationOptions(new Date("2026-12-22T09:00:00-03:00"));
  assert.deepEqual([...new Set(slots.map(slot => slot.slice(0, 10)))], ["2026-12-22", "2026-12-23"]);
});

test("data além do horizonte não vira agenda", () => {
  // A cliente pedia 01/06/2027 e a grade devolvia um dia inteiro de horários.
  assert.deepEqual(sbcEvaluationOptionsOn("2027-06-01", now), []);
  const limite = new Date(+now + SBC_SCHEDULING_HORIZON_DAYS * 86_400_000);
  const dentro = limite.toISOString().slice(0, 10);
  assert.ok(sbcEvaluationOptionsOn(dentro, now).length > 0 || sbcRecessOn(dentro));
  const fora = new Date(+limite + 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(sbcEvaluationOptionsOn(fora, now), []);
});

test("expediente reduzido encurta o dia sem fechá-lo", () => {
  // 05/12 atendeu até 12h30; a regra saiu do código para o calendário.
  assert.deepEqual(sbcAttendanceHoursOn("2026-12-05", 6), { firstMinute: 8 * 60, lastMinute: 12 * 60 + 30 });
  assert.deepEqual(sbcAttendanceHoursOn("2026-12-12", 6), { firstMinute: 8 * 60, lastMinute: 13 * 60 });
  assert.equal(sbcAttendanceHoursOn("2026-12-25", 5), null);
  assert.equal(sbcAttendanceHoursOn("2026-12-13", 0), null);
});

test("a remarcação não aceita dia de recesso nem data remota", () => {
  for (const texto of ["Pode remarcar para 25/12 as 10h", "pode ser 28/12 as 15h", "quero 01/06/2027 as 11h"]) {
    const escolha = rescheduleOptions(texto, [], now);
    assert.equal(escolha.chosen, false, texto);
    assert.deepEqual(escolha.slots, [], texto);
  }
  // Um dia aberto antes do recesso continua fechando a escolha.
  assert.equal(rescheduleOptions("Pode remarcar para 23/12 as 10h", [], now).chosen, true);
});

test("o recesso entra no prompt e sai sozinho depois dele", () => {
  const [aviso] = sbcRecessInstruction(now);
  assert.match(aviso, /De 24\/12 a 03\/01/);
  assert.match(aviso, /retomamos em 04\/01/);
  assert.deepEqual(sbcRecessInstruction(new Date("2027-01-04T09:00:00-03:00")), []);
});
