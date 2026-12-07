import assert from "node:assert/strict";
import test from "node:test";
import { buildAliceStructuredRequest } from "../src/lib/alice/structured-request.ts";
import { buildAliceContext } from "../src/lib/alice/build-context.ts";
import { contextInput, message, scope } from "./fixtures/alice-memory-context.mjs";

test("SBC mantém as regras e o documento comum no início ao trocar campanha ou conversa", () => {
  const core = { source: "RULES.md", content: "Conhecimento compartilhado para o teste." };
  function request(campaignName, question, offer) {
    const knowledge = { unit: "SBC", documents: [core, { source: "campanha.md", content: offer }] };
    const prompt = buildAliceContext(contextInput({
      knowledge, campaignName, history: [message("cliente", question)],
    }));
    return buildAliceStructuredRequest({ scope, prompt });
  }

  const botox = request("BOTOX PINK FRIDAY", "Qual é a marca?", "Ficha A");
  const regular = request("Não identificada", "Quero saber quais dias têm avaliação.", "Ficha B");
  const sharedEnd = botox.system.indexOf(core.content) + core.content.length;
  assert.ok(botox.system.includes(core.content));
  assert.equal(botox.system.slice(0, sharedEnd), regular.system.slice(0, sharedEnd));
  for (const [payload, question, offer] of [
    [botox, "Qual é a marca?", "Ficha A"],
    [regular, "Quero saber quais dias têm avaliação.", "Ficha B"],
  ]) {
    assert.ok(payload.system.includes(offer));
    assert.ok(!payload.system.includes(question));
    assert.ok(payload.messages[0].content.includes(question));
    assert.equal(payload.model, "claude-sonnet-4-6");
  }
});


test("o cache do Sonnet termina na base comum antes da campanha e dos dados da cliente", async () => {
  const { CORE_DOCUMENTS } = await import("../src/lib/ai-assistant/alice-knowledge-selection.ts");
  const { serializeAutonomousClaudeRequest } = await import("../src/lib/ai-assistant/claude-provider.ts");
  const docs = CORE_DOCUMENTS.map(source => ({ source, content: "Regra fixa de " + source }));
  function fixture(name, campaign) {
    const prompt = buildAliceContext(contextInput({ campaignName: campaign, contactName: name,
      knowledge: { documents: [...docs, { source: "campanha.md", content: campaign }] } }));
    const request = buildAliceStructuredRequest({ scope, prompt });
    const body = JSON.parse(serializeAutonomousClaudeRequest(request, prompt));
    assert.equal(body.system.map(block => block.text).join(""), request.system);
    assert.deepEqual(body.messages, request.messages);
    assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
    assert.equal(body.system[1].cache_control, undefined);
    assert.ok(!body.system[0].text.includes(name) && !body.system[0].text.includes(campaign));
    for (const outOfScope of [{ ...prompt, UNIDADE: "Osasco" }, { ...prompt, ATENDIMENTO_AUTONOMO: false }]) {
      assert.equal(serializeAutonomousClaudeRequest(request, outOfScope), JSON.stringify(request));
    }
    return body.system[0].text;
  }
  assert.equal(fixture("Bia Lima", "Campanha verificada A"), fixture("Ana Luz", "Campanha verificada B"));
});
