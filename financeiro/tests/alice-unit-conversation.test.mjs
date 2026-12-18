import assert from "node:assert/strict";
import test from "node:test";
import { buildAliceAssistantRequest, normalizeAiAssistantMessageLayout } from "#lib/ai-assistant/provider";
import { CORE_DOCUMENTS, selectAliceKnowledgeDocuments } from "#lib/ai-assistant/alice-knowledge-selection";
import { personalizeAiAssistantResponse } from "#lib/ai-assistant/privacy";
import { EVALUATION_SCHEDULE_UNIT_CONFIGS } from "#lib/whatsapp/evaluation-schedule-confirmation-message";

const clinic = [
  "# Clínica Virtuosa — unidades atendidas",
  "## Descobrir a unidade antes de dar endereço",
  "Você prefere a unidade de São Bernardo do Campo ou a de Osasco?",
  "## São Bernardo do Campo", "Avenida das Nações Unidas, 30. Contato Gabriela.",
  "## Osasco", "Rua Eloy Candido Lopes, 61.",
  "## Iguais nas duas unidades", "Horário normal.",
  "## Avaliação",
  "Gratuita e sem compromisso; em SBC, dura cerca de 20 a 30 minutos e, em Osasco, de 30 a 40 minutos. Pode levar acompanhante.",
].join("\n");
const documents = [...CORE_DOCUMENTS, "knowledge/manual-atendimento-sbc.md", "knowledge/prices.md", "knowledge/clinic.md"]
  .map(path => ({ path, content: path === "knowledge/clinic.md" ? clinic : "## Apoio\nOrientação vigente." }));
const layout = (unit, text, messages, options = {}) => normalizeAiAssistantMessageLayout({
  response: messages[0], messages, needsHuman: false, confidence: "high", usedKnowledge: ["SBC"],
  ...options,
}, true, { UNIDADE: unit, APRESENTACAO_ALICE_ENVIADA: true, MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text }] });

for (const [unit, local, other, own, wrong, foreign] of [
  ["SBC", "São Bernardo do Campo", "Osasco", /Nações Unidas/, /Osasco|Eloy|30 a 40/, ["OSASCO", "Rua Eloi Cândido Lopes, 61", "https://share.google/uwnrFMCt4re3TqvXI"]],
  ["Osasco", "Osasco", "São Bernardo", /Eloy/, /São Bernardo|SBC|Nações Unidas|Gabriela|20 a 30/, ["São Bernardo do Campo", "SAO BERNARDO", "S.B.C.", "SBC", "Av. das Nações Unidas, 30"]],
]) {
  test(unit + " recebe a ficha local com orientações comuns e sem escolha de unidade", () => {
    const selected = selectAliceKnowledgeDocuments({ unit, documents, campaignName: "", messageText: "Onde fica?" });
    const body = selected.find(doc => doc.source === "knowledge/clinic.md").content;
    assert.match(body, own);
    assert.match(body, unit === "SBC" ? /20 a 30/ : /30 a 40/);
    assert.match(body, /Horário normal/);
    assert.match(body, /Pode levar acompanhante/);
    assert.doesNotMatch(body, wrong);
    assert.doesNotMatch(body, /prefere a unidade|duas unidades/);
    assert.ok(buildAliceAssistantRequest({ UNIDADE: unit }).instructions.includes("Este canal atende apenas a unidade de " + local));
  });
  test(unit + " mantém o atendimento local mesmo em pergunta explícita ou complemento indevido", () => {
    for (const text of ["Tem unidade em " + other + "?", "E em " + other + "?", "Qual o endereço da outra unidade?", "Vocês têm mais de uma unidade?"]) {
      const result = layout(unit, text, ["Sim, pode vir!"]);
      assert.ok(result.response.includes("Este canal atende apenas a unidade de " + local));
      assert.match(result.response, /ajudar por aqui/);
      assert.doesNotMatch(result.messages.join(" "), wrong);
    }
    const remote = EVALUATION_SCHEDULE_UNIT_CONFIGS.find(item => item.unit !== unit);
    for (const reference of [...foreign, remote.locationUrl, remote.address, "Qual das unidades você prefere?", "Temos outra unidade"]) {
      const result = layout(unit, "Qual o endereço?", ["Ficamos aqui.", reference], { needsHuman: true });
      assert.equal(result.needsHuman, true);
      assert.deepEqual(result.messages, [result.response]);
      assert.ok(result.response.includes(local), reference);
      assert.doesNotMatch(result.response, wrong);
    }
  });
  test(unit + " preserva a resposta local quando a pessoa apenas informa onde mora", () => {
    const { address, locationUrl } = EVALUATION_SCHEDULE_UNIT_CONFIGS.find(item => item.unit === unit);
    const localReply = layout(unit, "Onde fica?", [address, locationUrl]);
    assert.match(localReply.messages[0], own);
    assert.equal(localReply.messages[1], locationUrl);
    const reply = "A avaliação em " + local + " é gratuita.";
    for (const text of ["Moro em " + other + ", qual o endereço de vocês?", "Sou de " + other + ". Qual o valor?", "Quantas unidades de Botox?"]) {
      assert.deepEqual(layout(unit, text, [reply]).messages, [reply]);
    }
  });
}

test("rótulos de unidade não entram como primeiro nome depois da revisão da mensagem", () => {
  for (const label of ["Osasco Cliente", "S.B.C.", "SBC"]) {
    assert.equal(personalizeAiAssistantResponse("Olá, [pessoa]!", label), "Olá!");
  }
});
