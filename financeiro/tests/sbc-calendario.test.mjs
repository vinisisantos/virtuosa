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
  for (const when of ["2026-12-23T20:01", "2026-12-24T12:00", "2026-12-25T23:59"]) {
    const grid = buildSbcEvaluationOptions(new Date(when + ":00-03:00"));
    assert.equal(grid[0], "2026-12-26T08:00");
    assert.equal(grid.at(-1), "2026-12-30T20:00");
  }
  for (const when of ["2026-12-30T20:01", "2026-12-31T23:51", "2027-01-01T09:00"]) {
    const clock = new Date(when + ":00-03:00");
    const grid = buildSbcEvaluationOptions(clock);
    assert.equal(grid[0], "2027-01-02T08:00");
    assert.ok(grid.every(slot => slot >= "2027-01-02" && slot < "2027-01-09" && !slot.startsWith("2027-01-03")));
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

test("SBC atende entre Natal e Ano Novo na grade normal de cada dia", () => {
  const times = key => sbcEvaluationOptionsOn(key, today).map(slot => slot.slice(11));
  assert.deepEqual(times("2026-12-26"), times("2026-12-19"));
  assert.equal(times("2026-12-26").length, 11);
  for (const key of ["2026-12-28", "2026-12-29", "2026-12-30"]) {
    assert.deepEqual(times(key), times("2026-12-23"), key);
    assert.equal(times(key).length, 21);
  }
  assert.deepEqual(times("2026-12-27"), []); // Domingo
  assert.equal(sbcRecessOn("2026-12-27"), null);
  for (const key of ["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"]) {
    assert.deepEqual(sbcEvaluationOptionsOn(key, now), [], key);
    assert.ok(sbcRecessOn(key), key);
  }
  // Sábado 02/01 abre na grade de sábado; 03/01 é domingo comum.
  assert.deepEqual(times("2027-01-02"), times("2026-12-19"));
  assert.deepEqual(times("2027-01-03"), []);
  for (const key of ["2027-01-02", "2027-01-03", "2027-01-04"]) assert.equal(sbcRecessOn(key), null, key);
  assert.ok(sbcEvaluationOptionsOn("2027-01-04", now).length > 0);

  const slots = buildSbcEvaluationOptions(new Date("2026-12-22T09:00:00-03:00"));
  assert.deepEqual([...new Set(slots.map(slot => slot.slice(0, 10)))],
    ["2026-12-22", "2026-12-23", "2026-12-26", "2026-12-28"]);

  // Pedido fora dos sete dias da oferta padrão, seguido da escolha da cliente.
  const question = message(1, "Qual dia e período ficam melhores para você fazer sua avaliação?", true);
  for (const day of [26, 28, 29, 30]) {
    const request = [question, message(2, day + "/12")];
    const offer = sbcRequestedEvaluationOffer(request, today);
    const first = day === 26 ? "08:00" : "10:00";
    assert.equal(offer?.slots[0], "2026-12-" + day + "T" + first);
    assert.equal(aliceAutonomySchedulingFailure([offer.body], today,
      { UNIDADE: "SBC", HORARIOS_SBC: buildSbcEvaluationOptions(today) }, offer.slots), null);
    const choice = selectSbcSchedulingExchange([...request, message(3, offer.body, true), message(4, first)],
      today, { allowDirectRequest: true });
    assert.equal(choice?.slot, offer.slots[0]);
  }
  for (const day of [24, 25, 27, 31]) {
    const alternative = sbcRequestedEvaluationOffer([question, message(2, day + "/12")], today);
    assert.match(alternative.body, /^Nesse dia estaremos sem atendimento\./u);
    assert.ok(alternative.slots.every(slot => !sbcRecessOn(slot.slice(0, 10)) && slot > "2026-12-" + day + "T24"), String(day));
    assert.ok(!selectSbcSchedulingExchange([question, message(2, "Pode agendar dia " + day + "/12 às 11h")],
      today, { allowDirectRequest: true })?.slot);
  }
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
  for (const texto of ["Pode remarcar para 24/12 as 10h", "Pode remarcar para 25/12 as 10h",
    "pode ser 31/12 as 15h", "quero 01/06/2027 as 11h"]) {
    const escolha = rescheduleOptions(texto, [], now);
    assert.equal(escolha.chosen, false, texto);
    assert.deepEqual(escolha.slots, [], texto);
  }
  // Um dia aberto antes do recesso continua fechando a escolha.
  assert.equal(rescheduleOptions("Pode remarcar para 23/12 as 10h", [], now).chosen, true);
  assert.equal(rescheduleOptions("pode ser 28/12 as 15h", [], now).chosen, true);
});

test("o recesso entra no prompt e sai sozinho depois dele", () => {
  const [aviso] = sbcRecessInstruction(now);
  assert.match(aviso, /de 24\/12 a 25\/12/i);
  assert.match(aviso, /retomamos em 26\/12/);
  assert.match(aviso, /de 31\/12 a 01\/01/i);
  assert.match(aviso, /retomamos em 02\/01/);
  const [aposNatal] = sbcRecessInstruction(new Date("2026-12-26T00:00:00-03:00"));
  assert.doesNotMatch(aposNatal, /24\/12/);
  assert.match(aposNatal, /de 31\/12 a 01\/01/i);
  assert.deepEqual(sbcRecessInstruction(new Date("2027-01-02T09:00:00-03:00")), []);
});
