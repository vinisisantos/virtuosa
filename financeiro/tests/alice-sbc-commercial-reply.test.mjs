import assert from "node:assert/strict";
import test from "node:test";
import { sbcCommercialReply } from "../src/lib/ai-assistant/autonomy/sbc-commercial-reply.ts";

function context(body, prompt = {}, prior = []) {
  const source = { id: "customer", body, fromMe: false, type: "text" };
  return { source, messages: [...prior, source], prompt: { UNIDADE: "SBC", ...prompt } };
}

test("acolhe primeiras mensagens comerciais com texto aprovado antes de consultar o modelo", () => {
  const opening = "Olá! Vim pelo BOTOX PINK FRIDAY, posso ter mais informações sobre isso?";
  const welcome = { fromMe: true, respondedByName: "Automação de recepção", body: "Recebemos seu contato." };
  assert.match(sbcCommercialReply(context(opening, {}, [welcome])), /Dysport/);
  assert.match(sbcCommercialReply(context("Olá! Vim pela GORDURA LOCALIZADA, posso ter mais informações sobre isso?")), /Qual região/);
  assert.equal(sbcCommercialReply(context(opening, { UNIDADE: "Osasco" })), null);
  assert.equal(sbcCommercialReply(context(opening + " É seguro para quem está amamentando?")), null);
  assert.equal(sbcCommercialReply({ ...context(opening), handoffReason: "clinical_safety" }), null);
});

test("distingue preço da papada e responde sobre fotos sem atribuir um volume", () => {
  assert.match(sbcCommercialReply(context("Qual valor na papada ?", { CAMPANHA: "ENDOLASER PINK FRIDAY" })), /Endolaser na papada é de R\$ 499,90.*Lip Up Papada.*R\$ 799,00/);
  assert.match(sbcCommercialReply(context("Quanto custa Lip Up Papada?")), /R\$ 799,00/);
  assert.equal(sbcCommercialReply(context("Qual valor na papada ?")), null);
  const reply = sbcCommercialReply(context("Esse de 60ml vc tem foto", {}, [{ fromMe: true, body: "Opções do Glúteos Perfeitos" }]));
  assert.match(reply, /não identificam quantos ml/);
});
