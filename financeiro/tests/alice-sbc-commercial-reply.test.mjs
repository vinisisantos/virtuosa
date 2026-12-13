import assert from "node:assert/strict";
import test from "node:test";
import { SBC_CHRISTMAS_OFFERS } from "#lib/natal-sbc";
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

test("Alice se apresenta e usa a pergunta certa na primeira mensagem padrão das ofertas de Natal", () => {
  for (const offer of SBC_CHRISTMAS_OFFERS) {
    const prompt = { CAMPANHA: offer.name };
    const welcome = { fromMe: true, respondedByName: "Automação de recepção", body: "Recebemos seu contato." };
    const reply = sbcCommercialReply(context(offer.opening, prompt, [welcome]));
    assert.match(reply, /^Oi! Tudo bem\? Sou a Alice, da Virtuosa de São Bernardo\./u);
    assert.equal(reply.split("\n\n")[1], offer.qualification);

    const previous = { fromMe: true, respondedByName: "Alice", body: reply };
    assert.equal(sbcCommercialReply(context(offer.opening, prompt, [previous])), null);
    assert.equal(sbcCommercialReply(context("Quero tratar o abdômen. Quanto fica?", prompt, [previous])), null);
    assert.equal(sbcCommercialReply(context(offer.opening, prompt, [{ id: "question", fromMe: false, body: "Aceita Pix?" }])), null);
    assert.equal(sbcCommercialReply(context(`${offer.opening} Vocês aceitam Pix?`, prompt)), null);
    assert.equal(sbcCommercialReply(context(offer.opening, { ...prompt, UNIDADE: "Osasco" })), null);
    assert.equal(sbcCommercialReply({ ...context(offer.opening, prompt), handoffReason: "clinical_safety" }), null);
  }
  const [ultraformer, pacotao] = SBC_CHRISTMAS_OFFERS;
  assert.equal(sbcCommercialReply(context(ultraformer.opening, { CAMPANHA: pacotao.name })), null);
});

test("AL-32: só uma pergunta exclusiva de preço da papada usa a resposta de valor fixo", () => {
  for (const text of ["Quanto tempo dura a lipo de papada?", "Quanto tempo de recuperação da lipo de papada?",
    "Qual o valor do Lip Up Papada e onde vocês ficam?", "Quanto custa Lip Up Papada e quantas sessões preciso?",
    "Quanto custa lipo de papada? Posso ir sábado?", "Não quero o valor da lipo de papada"]) {
    assert.equal(sbcCommercialReply(context(text)), null, text);
  }
  for (const text of ["Quanto custa Lip Up Papada?", "Qual o preço da lipo de papada?",
    "Lipo de papada custa quanto?", "Oi! Qual é o valor do Lip Up Papada?", "Quanto fica a lipo na papada?"]) {
    assert.match(sbcCommercialReply(context(text)), /R\$ 799,00/, text);
  }
});
