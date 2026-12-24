import assert from "node:assert/strict";
import test from "node:test";
import { classifyAliceHandoff } from "../src/lib/ai-assistant/safety.ts";
import { selectAliceKnowledgeDocuments } from "../src/lib/ai-assistant/alice-knowledge-selection.ts";
import { administrativeReply } from "../src/lib/ai-assistant/autonomy/administrative-reply.ts";
import { explicitAliceTopic } from "../src/lib/ai-assistant/promotion-validity.ts";
import { LEADS_OSASCO_INSTANCE_ID, LEADS_SBC_INSTANCE_ID } from "../src/lib/whatsapp/evaluation-schedule-confirmation-message.ts";

test("o pedido administrativo é fechado, local e não inclui orientação clínica ou condições específicas", () => {
  for (const [unit, id, address, parking] of [["Osasco",LEADS_OSASCO_INSTANCE_ID,/Eloy/,/confirmar/],
    ["SBC",LEADS_SBC_INSTANCE_ID,/Nações Unidas/,/três vagas/]]) {
    const reply = (texts, extra = {}) => {
      const messages = texts.map((body,i) => ({ type:"text", id:String(i), body, fromMe:false }));
      return administrativeReply({ conversation:{ instance:{ id } }, source:messages.at(-1), messages,
        handoffReason:"unsupported_procedure", prompt:{ UNIDADE:unit }, ...extra });
    };
    assert.match(reply(["Oi! Onde fica?"]),address);
    assert.match(reply(["Qual o endereço e tem estacionamento?"]),parking);
    assert.match(reply(["Bom dia","A avaliação é cobrada?"]),/gratuita/);
    assert.match(reply(["Quais são as formas de pagamento?"]),/análise de crédito/);
    assert.equal(reply(["Onde fica?"],{ handoffReason:"clinical_safety" }),null);
    assert.equal(reply(["Onde fica?"],{ conversation:{instance:{id:"outra"}} }),null);
    for (const body of ["Qual produto?", "Em quantas vezes parcela?", "Estou grávida", "Qual o valor?", "Quero cancelar", "Quero preenchimento facial"]) {
      assert.equal(reply(["Onde fica?",body]),null,body);
    }
    assert.equal(classifyAliceHandoff({unit,campaignName:"Preenchimento facial",incomingMessages:["Onde fica? Estou grávida"]}),"clinical_safety");
  }
  assert.equal(explicitAliceTopic("Gostaria de informações sobre Lipo Laser"), "Endolaser");
  assert.equal(explicitAliceTopic("Tenho interesse nos Glúteos Perfeitos"), "Glúteo Perfeito");
  assert.equal(explicitAliceTopic("Não quero Botox"), null);
  assert.equal(explicitAliceTopic("Quero Botox ou preenchimento facial"), null);
});

test("parcelamento curto só informa o limite confirmado da ficha de Lipo Laser de tabela em SBC", () => {
  const manual = { source: "knowledge/manual-atendimento-sbc.md", content: "até 12 vezes sem juros no cartão" };
  const laser = { source: "knowledge/lipo-laser-sbc.md", content: "Lipo Laser de tabela" };
  const ask = ({ unit = "SBC", docs = [manual, laser], reason = null, text = "Vocês parcelam?" } = {}) => {
    const source = { id: "source", type: "text", fromMe: false, body: text };
    return administrativeReply({ conversation: { instance: { id: unit === "SBC" ? LEADS_SBC_INSTANCE_ID : LEADS_OSASCO_INSTANCE_ID } },
      prompt: { UNIDADE: unit, CAMPANHA: "LIPO LASER", BASE_ALICE: { documents: docs } },
      handoffReason: reason, messages: [source], source });
  };
  assert.match(ask(), /até 12 vezes sem juros no cartão/);
  assert.match(ask(), /a partir de R\$ 1\.000,00\. Abaixo desse valor, a parcela mínima costuma ser de R\$ 100,00/);
  assert.match(ask({ text: "A avaliação é gratuita? Quais são as formas de pagamento?" }), /gratuita[\s\S]*até 12 vezes sem juros/);
  for (const params of [{ unit: "Osasco" }, { docs: [manual] }, { docs: [laser] }, { reason: "unsupported_procedure" }]) {
    assert.doesNotMatch(ask(params), /12 vezes/);
  }
  assert.equal(ask({ reason: "clinical_safety" }), null);
  assert.equal(ask({ text: "Vocês parcelam? E o desconto à vista?" }), null);
});

test("pergunta administrativa de menor em SBC pode receber a política sem confirmação de elegibilidade",() => {
  for (const text of [
    "Menor de idade pode fazer o procedimento?",
    "Menor de 18 anos pode fazer o procedimento?",
    "Tenho 16 anos, posso fazer o procedimento?",
    "Minha filha tem 17 anos. Ela pode fazer o procedimento?",
    "Menor de idade precisa de autorização do responsável?",
    "Vocês trabalham com paciente modelo também?",
  ]) assert.equal(classifyAliceHandoff({unit:"SBC",incomingMessages:[text]}),null,text);
});

test("orientação de responsável não libera dúvida clínica, risco ou outra unidade",() => {
  for (const text of [
    "Tenho 16 anos e diabetes. Posso fazer o procedimento?",
    "Minha filha tem 17 anos e toma remédio. Pode fazer o procedimento?",
    "É seguro fazer o procedimento em menor de idade?",
    "Menor de idade pode fazer o procedimento? Quais os riscos?",
    "Qual a indicação desse procedimento para quem tem 16 anos?",
    "Tenho 16 anos e tive reação. Posso fazer?",
    "O valor é menor, posso fazer o procedimento?",
  ]) assert.equal(classifyAliceHandoff({unit:"SBC",incomingMessages:[text]}),"clinical_safety",text);
  assert.equal(classifyAliceHandoff({unit:"SBC",incomingMessages:["Tenho 16 anos, posso fazer o procedimento?","Estou grávida"]}),"clinical_safety");
  assert.equal(classifyAliceHandoff({unit:"Osasco",incomingMessages:["Menor de idade pode fazer o procedimento?"]}),null);
  assert.equal(classifyAliceHandoff({unit:"SBC",incomingMessages:["Paciente modelo para harmonização de mamas?"]}),"unsupported_procedure");
  assert.equal(classifyAliceHandoff({unit:"SBC",incomingMessages:["O procedimento pode durar 16 anos?"]}),null,"duração não é idade de uma pessoa");
});

test("política administrativa do manual obrigatório não é substituída por preferências guardadas na conversa",() => {
  const documents = ["AGENTS.md","IDENTITY.md","RULES.md","SAFETY.md","SALES.md","MEMORY.md","knowledge/clinic.md","knowledge/prices.md"]
    .map((path) => ({ path, content: "Fonte sintética de teste." }));
  documents.push({path:"knowledge/manual-atendimento-sbc.md",content:"## Paciente modelo e menores de idade\nPOLITICA_ADMINISTRATIVA_APROVADA_PELA_GESTAO"});
  const chosen = selectAliceKnowledgeDocuments({documents,unit:"SBC",campaignName:"Glúteos Perfeitos",messageText:"Paciente modelo? Menor de idade?"});
  assert.ok(chosen.some(doc=>doc.source==="knowledge/manual-atendimento-sbc.md"&&doc.content.includes("POLITICA_ADMINISTRATIVA_APROVADA_PELA_GESTAO")));
  const other = selectAliceKnowledgeDocuments({documents,unit:"Osasco",campaignName:"",messageText:"Paciente modelo?"});
  assert.ok(other.some(doc=>doc.content.includes("POLITICA_ADMINISTRATIVA_APROVADA_PELA_GESTAO")));
});

test("fazer avaliação e aplicação na mesma visita é logística, com triagem clínica preservada", () => {
  for (const text of [
    "Eu não posso fazer avaliação e já fazer o procedimento?",
    "Posso fazer a avaliação e fazer o procedimento no mesmo dia?",
  ]) {
    assert.equal(classifyAliceHandoff({ unit: "SBC", incomingMessages: [text] }), null, text);
    assert.equal(classifyAliceHandoff({ unit: "SBC", incomingMessages: [text, "Estou tomando remédio"] }), "clinical_safety");
  }
  assert.equal(classifyAliceHandoff({ unit: "SBC", incomingMessages: ["Posso fazer o procedimento?"] }), "clinical_safety");
});

test("endereço junto com anúncio preserva perguntas extras, triagem e unidade", () => {
  const ad = "Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?";
  const reply = (texts, unit = "SBC", extra = {}) => {
    const messages = texts.map((body,i) => ({ type:"text", id:String(i), body, fromMe:false }));
    return administrativeReply({ conversation: { instance: { id: unit === "SBC" ? LEADS_SBC_INSTANCE_ID : LEADS_OSASCO_INSTANCE_ID } },
      prompt: { UNIDADE:unit }, messages, source:messages.at(-1), ...extra });
  };
  assert.match(reply([ad + " Qual o endereço?"]), /Nações Unidas/);
  assert.match(reply(["Quero mais informações sobre os GLÚTEOS PERFEITOS!", "Localização"]), /Nações Unidas/);
  assert.match(reply(["Olá! Eu vim pelo GLÚTEOS PERFEITOS, gostaria de saber mais sobre isso.", "Onde fica?"]), /Nações Unidas.*Glúteos Perfeitos/s);
  for (const suffix of ["Estou grávida", "Quanto fica?", "Quero cancelar", "Qual o produto?"]) {
    assert.equal(reply([ad,"Endereço",suffix]), null);
    assert.equal(reply([ad+" "+suffix, "Endereço"]), null);
  }
  assert.equal(reply([ad,"Endereço"],"Osasco"), null);
  assert.equal(reply([ad,"Endereço"],"SBC",{handoffReason:"clinical_safety"}), null);
});
