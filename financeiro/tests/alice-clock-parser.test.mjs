import assert from "node:assert/strict";
import test from "node:test";
import { parseClockTokens } from "#lib/ai-assistant/clock-parser";
import { aliceAutonomyResponseClaimsBooking } from "../src/lib/ai-assistant/autonomy/policy.ts";

const times = (text) => (parseClockTokens(text) || []).map((clock) => clock.time);

test("lê os formatos de horário que apareceram nas conversas reais", () => {
  // Darcy: "quinta-feira umas 11.30h" não era lido e a escolha ficava sem horário.
  assert.deepEqual(times("quinta-feira umas 11.30h"), ["11:30"]);
  // Edilaine: "As 10:00hs" também não era lido, e a Alice repetia a pergunta do dia.
  assert.deepEqual(times("As 10:00hs"), ["10:00"]);
  assert.deepEqual(times("as 11h"), ["11:00"]);
  assert.deepEqual(times("as 11hs"), ["11:00"]);
  assert.deepEqual(times("as 11h30"), ["11:30"]);
  assert.deepEqual(times("as 11h30min"), ["11:30"]);
  assert.deepEqual(times("as 11:30"), ["11:30"]);
  assert.deepEqual(times("as 11:30h"), ["11:30"]);
  assert.deepEqual(times("as 11 horas"), ["11:00"]);
  assert.deepEqual(times("10h, 14h ou 18h"), ["10:00", "14:00", "18:00"]);
});

test("não confunde data abreviada com horário", () => {
  assert.deepEqual(times("no dia 10.12 podemos conversar"), []);
  assert.deepEqual(times("14/12/2026 (segunda-feira)"), []);
});

test("recusa horário impossível em vez de inventar um", () => {
  assert.equal(parseClockTokens("as 25h90"), null);
  assert.equal(parseClockTokens("as 11h75"), null);
});

test("barra a mensagem que anuncia reserva sem avaliação gravada", () => {
  // Frase exata que saiu para a Darcy às 07h22 sem nenhuma avaliação registrada.
  assert.equal(aliceAutonomyResponseClaimsBooking([
    "Então fica confirmado: quinta-feira, 10/12/2026, às 11h30, na Av. das Nações Unidas, 30.",
  ]), true);
  assert.equal(aliceAutonomyResponseClaimsBooking(["ficou agendado para quinta"]), true);
  assert.equal(aliceAutonomyResponseClaimsBooking(["já marquei seu horário"]), true);
  assert.equal(aliceAutonomyResponseClaimsBooking(["está tudo confirmado"]), true);
  assert.equal(aliceAutonomyResponseClaimsBooking(["confirmado para o dia 10"]), true);
});

test("não barra oferta, pergunta nem endereço", () => {
  assert.equal(aliceAutonomyResponseClaimsBooking([
    "Para a próxima semana, tenho essas opções disponíveis: 14/12/2026 (segunda-feira): 10h, 14h ou 18h",
  ]), false);
  assert.equal(aliceAutonomyResponseClaimsBooking(["Qual horário de manhã funciona para você nesse dia?"]), false);
  assert.equal(aliceAutonomyResponseClaimsBooking(["Ficamos na Av. das Nações Unidas, 30, Jardim do Mar."]), false);
  assert.equal(aliceAutonomyResponseClaimsBooking(["Assim que estiver confirmado eu te aviso"]), false);
  assert.equal(aliceAutonomyResponseClaimsBooking(["Para ficar confirmado, me diga o horário"]), false);
});

test("a segmentação da resposta usa o mesmo leitor de hora", async () => {
  const { evaluationTemporalReference, splitDirectEvaluationReplies } =
    await import("#lib/ai-assistant/evaluation-reply-segments");

  // Grafias reais que um leitor próprio aqui não reconhecia.
  for (const texto of ["as 10:00hs", "11.30h", "11h30min", "10h", "as 10 horas", "dia 10/12", "terca-feira"]) {
    assert.equal(evaluationTemporalReference.test(texto), true, texto);
  }
  // Número que não é hora continua fora.
  for (const texto of ["10.12", "mede 1.80", "sao 30 reais", "nada aqui"]) {
    assert.equal(evaluationTemporalReference.test(texto), false, texto);
  }

  // Escolha legítima deixava de ser escolha e bloqueava a reserva.
  const escolha = splitDirectEvaluationReplies(["As 10:00hs"]);
  assert.equal(escolha.blocked, false);
  assert.deepEqual(escolha.selections, ["As 10:00hs"]);
});

test("duração é descartada antes de julgar se a hora é possível", async () => {
  const { aliceAutonomySchedulingFailure } = await import("#lib/ai-assistant/autonomy/content-policy");
  const time = (text) => parseClockTokens(text)?.map((clock) => clock.time) ?? null;

  // Resposta mista: o horário válido sobrevive e o prazo é ignorado.
  assert.deepEqual(time("Tenho às 19h. O efeito aparece em 48 horas."), ["19:00"]);
  assert.deepEqual(time("Fica às 19h, e o resultado leva 72 horas para aparecer."), ["19:00"]);

  // Prazo e duração não são horário.
  for (const texto of ["em 48 horas", "nas 72 horas anteriores", "dura cerca de 2 horas",
    "a sessao leva 2h de duracao", "em 24horas", "faltam 48horas"]) {
    assert.deepEqual(time(texto), [], texto);
  }

  // Horário escrito errado continua derrubando a leitura.
  for (const texto of ["25h90", "25h", "11h75", "as 24h"]) assert.equal(time(texto), null, texto);

  // As grafias dos casos reais de remarcação.
  for (const [texto, esperado] of [["19horas", "19:00"], ["19hora", "19:00"], ["11hs", "11:00"],
    ["11.30h", "11:30"], ["10:00hs", "10:00"]]) {
    assert.deepEqual(time(texto), [esperado], texto);
  }

  // A trava de conteúdo deixa de acusar hora inválida por causa de um prazo.
  const now = new Date("2026-12-08T17:00:00-03:00");
  const sbc = { UNIDADE: "SBC" };
  assert.equal(aliceAutonomySchedulingFailure(["O efeito aparece em 48 horas."], now, sbc), null);
  assert.equal(aliceAutonomySchedulingFailure(["Tenho quinta 10/12 às 25h90."], now, sbc), "invalid_clock");
});

test("barra a mensagem que anuncia remarcação sem avaliação regravada", () => {
  // Saiu para uma cliente real em 06/12: a Alice disse que estava remarcada
  // para as 19h e nenhuma remarcação foi registrada na agenda.
  for (const texto of ["Perfeito! Sua avaliação está remarcada para quinta-feira, 10/12/2026, às 19h 😊",
    "Sua avaliação foi remarcada para quinta-feira, 10/12, 19:00",
    "Remarquei sua avaliação para quinta-feira",
    "Está reagendada para quinta-feira às 19h",
    "Vou remarcar sua avaliação para quinta",
    "Já reagendei seu horário",
    "Fica remarcada para quinta às 19h"]) {
    assert.equal(aliceAutonomyResponseClaimsBooking([texto]), true, texto);
  }

  // Negociar a remarcação continua liberado; só o anúncio é barrado.
  for (const texto of ["Você prefere desmarcar a avaliação ou escolher um novo horário?",
    "Vamos remarcar sua avaliação?",
    "Qual outro dia e horário funciona para você remarcar sua avaliação?",
    "Para remarcar sua avaliação, tenho quinta-feira, 10/12, 19:00. Qual horário você prefere?",
    "Posso remarcar para outro dia, se preferir?",
    "Assim que estiver remarcada eu te aviso"]) {
    assert.equal(aliceAutonomyResponseClaimsBooking([texto]), false, texto);
  }
});
