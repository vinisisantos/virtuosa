import test from "node:test";
import assert from "node:assert/strict";
import { buildSbcEvaluationOptions, sbcEvaluationOptionsOn } from "../src/lib/ai-assistant/sbc-scheduling-policy.ts";
import { SBC_SCHEDULING_HORIZON_DAYS, sbcAttendanceHoursOn, sbcRecessInstruction,
  sbcRecessOn } from "../src/lib/ai-assistant/sbc-attendance-hours.ts";
import { rescheduleOptions } from "../src/lib/ai-assistant/sbc-attendance-reply.ts";
import { sbcRequestedEvaluationOffer } from "../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts";
import { selectSbcSchedulingExchange } from "../src/lib/ai-assistant/sbc-scheduling-exchange.ts";
import { aliceAutonomySchedulingFailure } from "../src/lib/ai-assistant/autonomy/content-policy.ts";

const now = new Date("2026-12-08T17:00:00-03:00");

const today = new Date("2026-12-15T15:00:00-03:00");
const message = (id, body, fromMe = false) => ({ id, body, fromMe, type: "text", status: fromMe ? "delivered" : "read",
  respondedByName: fromMe ? "Alice" : null, timestamp: new Date(+today - (6 - id) * 10000) });
const lead = [message(1, "A avaliação precisa ser presencial. Tem algum dia em janeiro que fica mais tranquilo para você!", true),
  message(2, "Tá ótimo"), message(3, "Na segunda semana de janeiro pois vou viajar")];

test("SBC já agenda janeiro inteiro e continua a oferecer avaliações durante o recesso", () => {
  assert.ok(sbcEvaluationOptionsOn("2027-01-30", today).includes("2027-01-30T09:00"));
  assert.deepEqual(sbcEvaluationOptionsOn("2027-01-31", today), []);
  assert.deepEqual(sbcEvaluationOptionsOn("2027-02-01", today), []);
  assert.deepEqual(sbcEvaluationOptionsOn("2027-04-05", today), []);
  for (const when of ["2026-12-23T20:01", "2026-12-24T12:00", "2026-12-31T23:51","2027-01-03T09:00"]) {
    const clock = new Date(when + ":00-03:00");
    const grid = buildSbcEvaluationOptions(clock);
    assert.equal(grid[0], "2027-01-04T10:00");
    assert.ok(grid.every(slot => slot >= "2027-01-04" && slot < "2027-01-11"));
    assert.match(sbcRecessInstruction(clock).join(" "), /agendar.*janeiro/i);
  }
  assert.equal(rescheduleOptions("Quero remarcar para 29/01 às 14h", [], today).chosen, true);
  assert.equal(selectSbcSchedulingExchange([lead[0],message(2,"Pode agendar dia 29 de janeiro às 14h")],today,{allowDirectRequest:true})?.slot,"2027-01-29T14:00");
});

test("segunda semana de janeiro é uma preferência, sem agendar uma segunda de dezembro", () => {
  const options = sbcRequestedEvaluationOffer(lead, today);
  assert.ok(options && options.slots.length >= 2);
  assert.ok(options.slots.every(s => s >= "2027-01-11" && s < "2027-01-17"));
  assert.equal(aliceAutonomySchedulingFailure([options.body], today, { UNIDADE: "SBC", HORARIOS_SBC: buildSbcEvaluationOptions(today) }, options.slots), null);
  const proposal = message(4,options.body,true);
  const choose = body => selectSbcSchedulingExchange([...lead,proposal,message(5,body)],today,{allowDirectRequest:true})?.slot;
  assert.equal(choose("a primeira opção"),options.slots[0]);
  assert.ok(!choose("Tá ótimo"));
  assert.equal(sbcRequestedEvaluationOffer(lead,today,[]),null);
  for (const body of ["Não posso na segunda semana de janeiro", "segunda semana de janeiro de 2028", "na segunda semana de janeiro quanto custa?", "vou viajar na segunda semana de janeiro"]) {
    assert.equal(sbcRequestedEvaluationOffer([lead[0],message(2,body)],today),null,body);
  }
  const reschedule = rescheduleOptions("Reagendar na segunda semana de janeiro",[],today);
  assert.equal(reschedule.chosen,false);
  assert.deepEqual(reschedule.slots,options.slots);
});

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
