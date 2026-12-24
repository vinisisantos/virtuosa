import assert from "node:assert/strict";
import test from "node:test";
import { aliceAutonomySchedulingFailure } from "../src/lib/ai-assistant/autonomy/content-policy.ts";
import { buildSbcEvaluationOptions } from "../src/lib/ai-assistant/sbc-scheduling-policy.ts";

const now = new Date("2026-12-24T21:30:00Z");
const HORARIOS_SBC = buildSbcEvaluationOptions(now);
const failure = (text, prompt = { UNIDADE: "SBC", HORARIOS_SBC }) => aliceAutonomySchedulingFailure([text], now, prompt);

test("explicação correta do recesso de SBC é aceita com o dia da semana", () => {
  for (const text of [
    "Estamos em recesso nos dias 24 e 25/12 (quinta e sexta) e voltamos no sábado, 26/12.",
    "Estamos em recesso de 24 a 25/12, com retorno no sábado, 26/12. Depois, de 31/12 a 01/01, com retorno no sábado, 02/01.",
    "Hoje, quinta-feira 24/12, a clínica está fechada. Retomamos no sábado, 26/12.",
    "Não atendemos na sexta, 01/01/2027. Reabrimos no sábado, 02/01/2027 😊",
    "Voltamos no dia 26/12. Você prefere vir na segunda, terça ou no sábado?",
    "Estamos de recesso nos dias 24 e 25/12, retomamos no dia 26.",
    "Ficamos fechados de 24/12 a 25/12 (quinta e sexta).",
    "Voltamos do recesso no sábado, 26/12.",
    "A sexta, 25/12, está dentro do nosso recesso.",
  ]) assert.equal(failure(text), null, text);
});

test("dia da semana ou data errada sobre o recesso continua barrado", () => {
  for (const text of [
    "Estamos em recesso nos dias 24 e 25/12 (segunda e terça) e voltamos na quarta, 26/12.",
    "Estamos em recesso nos dias 24 e 25/12 (sexta e sábado) e voltamos na quinta, 26/12.",
    "Estamos em recesso e voltamos na segunda, 26/12.",
    "A clínica está fechada na quarta, 30/12, e reabre no domingo, 03/01.",
    "Estamos em recesso até sexta, 25/12/2027.",
    "Estamos em recesso e voltamos na sexta, 25/12.",
    "Voltamos do recesso na sexta, 25/12.",
    "Na sexta, 25/12, já voltamos.",
    "Voltamos nos dias 24 e 25/12 (quinta e sexta).",
  ]) assert.equal(failure(text), "inconsistent_weekday", text);
});

test("falar do recesso não libera horário em dia fechado nem afrouxa outras ofertas", () => {
  for (const text of [
    "Voltamos do recesso na sexta, 25/12, às 10h.",
    "Estamos em recesso até sexta, 25/12. Posso agendar para 25/12 às 14h?",
    "Tenho vaga na sexta, 25/12.",
    "Fechamos só no dia 24/12, então temos disponibilidade na sexta, 25/12.",
    "Estamos fechados na quinta, 24/12, mas consigo agendar na sexta, 25/12.",
  ]) assert.notEqual(failure(text), null, text);
  assert.equal(failure("Estamos em recesso na quinta, 24/12.", { UNIDADE: "Osasco", HORARIOS_OSASCO: [] }), "inconsistent_weekday");
});
