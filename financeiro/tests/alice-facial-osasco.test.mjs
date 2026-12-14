import test from "node:test";
import { guardAliceTurn, legacyAliceTurnPayload } from "../src/lib/alice/turn-payload.ts";
import { aliceAutonomySchedulingTextValid } from "../src/lib/ai-assistant/autonomy/content-policy.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { campaignFromPrefilledMetaLeadMessage, campaignNameFromExactMetaAdId } from "../src/lib/campaign-track-mapping.ts";
import { OSASCO_FACIAL_ID, OSASCO_FACIAL_OFFER, OSASCO_FACIAL_DOCUMENT, osascoFacialLead, osascoFacialOpening } from "../src/lib/facial-osasco.ts";
import { latestAliceCampaignOpening } from "../src/lib/ai-assistant/promotion-validity.ts";
import { classifyAliceHandoff } from "../src/lib/ai-assistant/safety.ts";
import { selectAliceKnowledgeDocuments } from "../src/lib/ai-assistant/alice-knowledge-selection.ts";
import { FACIAL_GREETING, FACIAL_QUESTION, osascoFacialReply } from "../src/lib/ai-assistant/autonomy/facial-reply.ts";
import { FACIAL_PHOTO_QUESTION, requestedAliceCatalog, readAliceCatalogPhotos, aliceCatalogCaption } from "../src/lib/ai-assistant/autonomy/catalog-photos.ts";
import { administrativeReply } from "../src/lib/ai-assistant/autonomy/administrative-reply.ts";
import { LEADS_OSASCO_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/unit-window.ts";

const opening = "Quero mais informações sobre o PREENCHIMENTO FACIAL.";
const campaignName = OSASCO_FACIAL_OFFER, unit = "Osasco";
function chat(...texts) {
  const messages = texts.map((body, i) => ({ id: String(i), type: "text", status: "delivered",
    fromMe: Array.isArray(body), respondedByName: Array.isArray(body) ? "Alice" : null,
    body: Array.isArray(body) ? body[0] : body, timestamp: new Date(1000 + i) }));
  return { prompt: { UNIDADE: unit, CAMPANHA: campaignName, BASE_ALICE: { documents: [{ source: OSASCO_FACIAL_DOCUMENT }] } },
    messages, source: messages.at(-1), conversation: { instance: { id: LEADS_OSASCO_INSTANCE_ID } } };
}

test("o anúncio de Osasco exige identificação, sem capturar um interesse genérico ou outra unidade", () => {
  assert.equal(campaignNameFromExactMetaAdId("120254346363040494", unit), "Preenchimento Facial");
  assert.equal(campaignFromPrefilledMetaLeadMessage(opening, unit)?.campaignName, "Preenchimento Facial");
  for (const other of ["SBC","SCS",null]) {
    assert.notEqual(campaignNameFromExactMetaAdId(OSASCO_FACIAL_ID, other),"Preenchimento Facial");
    assert.equal(osascoFacialOpening(other, opening),false);
  }
  assert.equal(osascoFacialOpening(unit, "Qual o valor de preenchimento facial?"), false);
  assert.ok(!osascoFacialLead(unit, { campaignName:"Preenchimento Facial" }));
  assert.ok(!osascoFacialLead(unit, { campaignName:"Pink Friday", campaignId:OSASCO_FACIAL_ID }));
  assert.ok(osascoFacialLead(unit, { campaignName:"Preenchimento Facial", tags:"Outro, Preenchimento Facial" }));
  const episode = (...texts) => latestAliceCampaignOpening(chat(...texts).messages,new Date(9999),undefined,unit)?.name;
  assert.equal(episode(opening,"e a avaliação?"), campaignName);
  assert.equal(episode(opening,"Quero mais informações sobre os GLÚTEOS PERFEITOS!"),"Glúteo Perfeito");
});

test("a exceção comercial de Osasco não libera outras campanhas, sintomas ou dúvidas individuais", () => {
  const reason = (...texts) => classifyAliceHandoff({ unit, campaignName, incomingMessages: [opening,...texts] });
  assert.equal(reason(),null);
  assert.equal(reason("Tem anestesia local?"),null);
  assert.equal(reason("Tem anestesia local?", "Tenho alergia"),"clinical_safety");
  for (const symptom of ["Estou grávida", "Senti dor", "Visão turva","Estou com a pele branca"]) {
    assert.equal(reason(symptom),"clinical_safety");
  }
  assert.equal(reason("E a harmonização de mamas?"),"unsupported_procedure");
  assert.equal(classifyAliceHandoff({unit:"SBC",campaignName,incomingMessages:[opening]}),"unsupported_procedure");
  assert.equal(classifyAliceHandoff({unit,campaignName:"Preenchimento Facial",incomingMessages:[opening]}),"unsupported_procedure");
});

test("recepção em duas partes, sem repetir a apresentação ou ocultar perguntas adicionais", () => {
  const greeting = osascoFacialReply(chat(opening));
  assert.deepEqual(greeting,[FACIAL_GREETING,FACIAL_QUESTION]);
  const scope = {unidade:unit,conversationId:"test",instanceId:LEADS_OSASCO_INSTANCE_ID};
  const guard = {scope,presentationAt:null,appointment:null,contactName:null};
  const payload = legacyAliceTurnPayload(greeting);
  assert.equal(guardAliceTurn(payload,{scope,guard},0).status,"ready");
  assert.equal(guardAliceTurn(payload,{scope,guard:{...guard,presentationAt:new Date()}},1).status,"ready");
  assert.equal(aliceAutonomySchedulingTextValid(greeting,new Date(),chat(opening).prompt),true);
  assert.deepEqual(osascoFacialReply(chat([FACIAL_GREETING],opening)),[FACIAL_QUESTION]);
  assert.equal(osascoFacialReply(chat(opening,"Olheiras, quanto custa?")),null);
  assert.equal(osascoFacialReply({...chat(opening),handoffReason:"clinical_safety"}),null);
  const c = chat(opening);
  c.prompt.BASE_ALICE=null;
  assert.equal(osascoFacialReply(c),null);
  assert.equal(administrativeReply(chat("Você oferece parcelamento para o procedimento?")),null);
});

test("fotos autorizadas por região e continuação de pedido ambíguo", () => {
  const photos = (...args) => requestedAliceCatalog(chat(...args));
  assert.deepEqual(osascoFacialReply(chat("Tem fotos?")),[FACIAL_PHOTO_QUESTION]);
  for (const [code,area] of [["01","bigode chinês"],["02","lábios"],["03","olheiras"]]) {
    const request = photos("Tem antes e depois de "+area+"?");
    assert.deepEqual(request,{catalog:"preenchimento-osasco",regions:[code],hasOtherQuestions:false});
    assert.deepEqual(photos("Tem fotos?",[FACIAL_PHOTO_QUESTION],area),request);
    assert.deepEqual(photos(area,["Qual seria o seu objetivo?"],"Pode mandar fotos?"),request);
    assert.ok(aliceCatalogCaption(request.catalog,code+"-arquivo.png").includes(area));
  }
  assert.deepEqual(photos("Tem fotos do bigode e das olheiras? Qual o preço?")?.regions,["01","03"]);
  assert.equal(photos("Tem fotos do labial? Qual o preço?")?.hasOtherQuestions,true);
  assert.deepEqual(photos("Tem fotos das três regiões?")?.regions,["01","02","03"]);
  for(const text of ["Posso mandar uma foto da boca?", "Não quero ver fotos dos lábios", "Quais cuidados antes e depois do labial?", "Mande fotos","Tenho todas as fotos dos lábios"]) {
    assert.equal(photos(text),null);
  }
  const c=chat("Tem fotos das olheiras?");
  c.prompt.UNIDADE="SBC";
  assert.equal(requestedAliceCatalog(c),null);
  assert.equal(readAliceCatalogPhotos({kind:"catalog_photos",version:1,catalog:"preenchimento-osasco",hasOtherQuestions:false,
    photos:[{pathname:"alice/acervo/gluteos/01-1234567890123456.png",sizeBytes:500}]}),null);
});

const dir=process.env.ALICE_TEST_KNOWLEDGE_DIR;
test("a base privada limita o preço, as condições e a ficha à oferta qualificada", {skip:!dir}, () => {
  const read=path=>readFileSync(dir+"/"+path,"utf8");
  const documents=JSON.parse(read("runtime-scope.json")).activeDocuments.map(path=>({path,content:read(path)}));
  const select=(unit,campaignName)=>selectAliceKnowledgeDocuments({unit,campaignName,messageText:opening,documents});
  const docs=select(unit,campaignName);
  const body=docs.map(d=>d.content).join("\n");
  for(const term of ["299,90","149,95","599,80","mínimo de 1 mL","2 vezes sem juros","12 a 14 meses","ácido hialurônico","biomédica habilitada","anestesia local","gratuita e obrigatória"]) assert.ok(body.includes(term),term);
  assert.doesNotMatch(body,/10%|12 vezes|12x|R\$ (?:899|1\.700)/iu);
  for(const [clinic,name] of [["SBC",campaignName],["SBC","Glúteo Perfeito"],[unit,"Preenchimento Facial"],[unit,"Botox"]]){
    assert.doesNotMatch(JSON.stringify(select(clinic,name)),/preenchimento-osasco|Oferta de preenchimento facial de Osasco|Dois mL custam/);
  }
});
