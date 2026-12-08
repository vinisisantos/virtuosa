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
