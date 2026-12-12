import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { addClientTag } from "#lib/client-tags";
import { SBC_CHRISTMAS_OFFERS, SBC_CHRISTMAS_PRICES_HEADING, SBC_CHRISTMAS_VALIDITY_RULE, sbcChristmasLeadOffer, sbcChristmasOffer } from "#lib/natal-sbc";
import { campaignFromPrefilledMetaLeadMessage, campaignNameFromMetaAdAndTrackSignals } from "#lib/campaign-track-mapping";
import { CORE_DOCUMENTS, selectAliceKnowledgeDocuments } from "#lib/ai-assistant/alice-knowledge-selection";
import { applySbcPromotionValidity, latestAliceCampaignOpening, sameDayAdPromotionReply, sbcPromotionValidityInstructions } from "#lib/ai-assistant/promotion-validity";

const [ultraformer, pacotao] = SBC_CHRISTMAS_OFFERS;
const fixtures = [
  ...CORE_DOCUMENTS.map(path => ({ path, content: "Atenda com continuidade." })),
  { path: "knowledge/manual-atendimento-sbc.md", content: "## Voz\nNome uma vez.\n## Informações comerciais fornecidas pela clínica\nR$ 699,00\n## Limites\nUse dados aprovados." },
  { path: "knowledge/clinic.md", content: "Avaliação gratuita." },
  { path: "knowledge/payments.md", content: "## À vista\nNão informe desconto.\n## Limites\nCartão sujeito a análise." },
  { path: "knowledge/pink-friday-sbc.md", content: "Regra Pink Friday." },
  { path: "knowledge/pink-friday-sbc-endolaser.md", content: "Ficha Endolaser." },
  { path: "knowledge/prices.md", content: "Preço comum R$ 699,00.\n## Pink Friday SBC — novembro de 2026\n### ENDOLASER PINK FRIDAY\nR$ 499,00\n"
    + `${SBC_CHRISTMAS_PRICES_HEADING}\n### ${ultraformer.name}\nR$ 1.200,00 e R$ 1.400,00 por sessão e região.\n`
    + `### ${pacotao.name}\nR$ 1.900,00 ou R$ 1.805,00 no Pix.\n` },
  ...SBC_CHRISTMAS_OFFERS.map(offer => ({ path: offer.document, content: offer.opening })),
];

test("recebe os dois anúncios pelos IDs e pelas frases aprovadas somente em SBC", () => {
  for (const { name, adId, opening } of SBC_CHRISTMAS_OFFERS) {
    assert.deepEqual(campaignFromPrefilledMetaLeadMessage(opening, "SBC"), { campaignName: name, campaignTrackId: null });
    assert.equal(campaignNameFromMetaAdAndTrackSignals(adId, null, "https://instagram.com/p/DeVT_gugJTc", "SBC"), name);
    assert.equal(campaignNameFromMetaAdAndTrackSignals(null, adId, null, "SBC"), name);
    assert.equal(campaignFromPrefilledMetaLeadMessage(`Não ${opening}`, "SBC"), null);
    assert.equal(campaignFromPrefilledMetaLeadMessage(`${opening} E Botox?`, "SBC"), null);
    for (const unit of ["Osasco", "SCS", "Todas", undefined]) {
      assert.equal(campaignFromPrefilledMetaLeadMessage(opening, unit), null);
      assert.equal(campaignNameFromMetaAdAndTrackSignals(adId, null, null, unit), null);
    }
  }
  assert.equal(campaignNameFromMetaAdAndTrackSignals(ultraformer.adId, pacotao.adId, null, "SBC"), ultraformer.name);
});

test("grava a tag de cada anúncio sem apagar tags do lead e sem duplicar", () => {
  for (const [offer, expected] of [[ultraformer, "Ultraformer MPT"], [pacotao, "Pacotão de Natal"]]) {
    const byId = campaignNameFromMetaAdAndTrackSignals(offer.adId, null, null, "SBC");
    const byMessage = campaignFromPrefilledMetaLeadMessage(offer.opening, "SBC").campaignName;
    for (const campaign of [byId, byMessage]) {
      const tag = sbcChristmasOffer("SBC", campaign)?.tag;
      assert.equal(tag, expected);
      assert.equal(addClientTag(null, tag), expected);
      const previous = "Já fez avaliação";
      const tagged = addClientTag(previous, tag);
      assert.equal(tagged, `${previous},${expected}`);
      assert.equal(addClientTag(tagged, tag), tagged);
      for (const unit of ["Osasco", "SCS"]) assert.equal(sbcChristmasOffer(unit, campaign), null);
    }
  }
  assert.equal(sbcChristmasOffer("SBC", "Ultraformer"), null);
});

test("reentrada com nova etiqueta não reutiliza preço do ID antigo", () => {
  assert.equal(sbcChristmasLeadOffer("SBC", pacotao.name, ultraformer.adId), pacotao);
  assert.equal(sbcChristmasLeadOffer("SBC", "Via link", pacotao.adId), pacotao);
  assert.equal(sbcChristmasLeadOffer("SBC", "Glúteos Perfeitos", pacotao.adId), null);
  assert.equal(sbcChristmasLeadOffer("Osasco", pacotao.name, pacotao.adId), null);
});

test("carrega só a ficha e o preço da campanha, sem propagar Natal aos outros atendimentos", () => {
  for (const [offer, price, other] of [[ultraformer, "1.200,00", "1.805,00"], [pacotao, "1.805,00", "1.200,00"]]) {
    const selected = selectAliceKnowledgeDocuments({ documents: fixtures, unit: "SBC", campaignName: offer.name, messageText: "Qual valor?" });
    assert.ok(selected);
    assert.deepEqual(selected.filter(d => d.source.startsWith("knowledge/natal-")).map(d => d.source), [offer.document]);
    const context = selected.map(d => d.content).join("\n");
    assert.ok(context.includes(price));
    assert.ok(!context.includes(other));
    assert.doesNotMatch(context, /R\$ (?:699|499),00|Não informe desconto/);
  }
  for (const [unit, campaignName] of [["SBC", "Botox"], ["SBC", "ENDOLASER PINK FRIDAY"], ["Osasco", "ENDOLASER PINK FRIDAY"], ["Osasco", "Botox"], ["SCS", pacotao.name], ["Todas", ultraformer.name]]) {
    const selected = selectAliceKnowledgeDocuments({ documents: fixtures, unit, campaignName, messageText: "Qual valor?" });
    assert.ok(selected);
    assert.ok(selected.every(d => !d.source.startsWith("knowledge/natal-") && !/1\.200,00|1\.805,00/u.test(d.content)));
  }
});

test("Osasco reconhece a abertura e usa somente a ficha equivalente sem atribuir o anúncio de SBC", () => {
  const timestamp = new Date("2026-12-12T10:00:00-03:00");
  for (const offer of SBC_CHRISTMAS_OFFERS) {
    const incoming = [{ body: offer.opening, fromMe: false, timestamp }];
    const opening = latestAliceCampaignOpening(incoming, timestamp, timestamp, "Osasco");
    assert.equal(opening?.name, offer.name);
    assert.equal(campaignFromPrefilledMetaLeadMessage(offer.opening, "Osasco"), null);
    assert.equal(latestAliceCampaignOpening(incoming, timestamp, timestamp, "SCS"), null);
    const args = { documents: fixtures, campaignName: offer.name, messageText: "Quanto custa?" };
    const sbc = selectAliceKnowledgeDocuments({ ...args, unit: "SBC" });
    const osasco = selectAliceKnowledgeDocuments({ ...args, unit: "Osasco" });
    assert.deepEqual(osasco.filter(d => d.source.startsWith("knowledge/natal-")).map(d => d.source), [offer.document]);
    assert.deepEqual(osasco.find(d => d.source === "knowledge/prices.md"), sbc.find(d => d.source === "knowledge/prices.md"));
    const prompt = { UNIDADE: "Osasco", CAMPANHA: opening.name, ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE: true,
      ULTIMA_MENSAGEM_CLIENTE: { text: "Ainda está ativa?" } };
    const rule = sbcPromotionValidityInstructions(prompt);
    assert.match(rule, /Osasco/);
    assert.doesNotMatch(rule, /SBC/);
    assert.equal(sameDayAdPromotionReply(prompt), null);
    const generated = { response: "Consultar a equipe local." };
    assert.equal(applySbcPromotionValidity(generated, prompt), generated);
  }
});

test("a abertura fica no histórico, mas não confirma vigência nem substitui uma resposta de uso do pacote", () => {
  const timestamp = new Date("2026-12-11T12:00:00-03:00");
  assert.deepEqual(latestAliceCampaignOpening([{ body: pacotao.opening, fromMe: false, timestamp }], timestamp), { name: pacotao.name, offer: null, timestamp });
  for (const offer of SBC_CHRISTMAS_OFFERS) for (const text of ["Ainda está ativa?", "Até quando vale o pacote?", "Quanto tempo posso usar o pacote?"]) {
    const prompt = { UNIDADE: "SBC", CAMPANHA: offer.name, ANUNCIO_DE_ORIGEM_RECEBIDO_HOJE: true,
      ULTIMA_MENSAGEM_CLIENTE: { text } };
    assert.equal(sbcPromotionValidityInstructions(prompt), SBC_CHRISTMAS_VALIDITY_RULE);
    assert.equal(sameDayAdPromotionReply(prompt), null);
    const generated = { response: "Resposta contextual." };
    assert.equal(applySbcPromotionValidity(generated, prompt), generated);
  }
});

test("as duas fichas reais cabem no escopo e preservam as campanhas anteriores", { skip: !process.env.ALICE_TEST_KNOWLEDGE_DIR }, () => {
  const root = process.env.ALICE_TEST_KNOWLEDGE_DIR;
  const manifest = JSON.parse(readFileSync(join(root, "runtime-scope.json"), "utf8"));
  const documents = manifest.activeDocuments.map(path => ({ path, content: readFileSync(join(root, path), "utf8") }));
  assert.ok(documents.reduce((bytes, d) => bytes + Buffer.byteLength(d.content), 0) < 180_000);
  for (const [unit, campaignName] of [["SBC", ultraformer.name], ["SBC", pacotao.name], ["SBC", "Glúteos Perfeitos 120ml"],
    ["SBC", "ENDOLASER PINK FRIDAY"], ["Osasco", "ENDOLASER PINK FRIDAY"], ["Osasco", pacotao.name], ["Osasco", ultraformer.name]]) {
    const selected = selectAliceKnowledgeDocuments({ documents, unit, campaignName, messageText: "Qual é o preço e posso fazer a avaliação?" });
    assert.ok(selected, `${unit} ${campaignName}`);
    const size = selected.reduce((sum, doc) => sum + doc.content.length, 0);
    assert.ok(size <= 40_000, `${campaignName} — ${size}`);
    const christmas = SBC_CHRISTMAS_OFFERS.find(offer => offer.name === campaignName);
    if (christmas) {
      const ficha = selected.find(doc => doc.source === christmas.document);
      assert.ok(ficha?.content.includes(christmas.qualification), unit + " " + campaignName);
      if (unit === "Osasco") assert.doesNotMatch(ficha.content, /São Bernardo|SBC|Origem Meta|120251538/u);
    }
    if (unit === "Osasco") {
      const context = selected.map(doc => doc.content).join("\n");
      assert.match(context, /Eloy C[aâ]ndido Lopes, 61/u);
      assert.doesNotMatch(context, /Nações Unidas|Jardim do Mar|Vila Euclides/u);
    }
  }
  const packageDoc = documents.find(d => d.path === pacotao.document);
  const quantities = Array.from(packageDoc.content.matchAll(/^\| (\d+) \|/gmu), match => Number(match[1]));
  assert.equal(quantities.length, 8);
  assert.equal(quantities.reduce((a, b) => a + b), 100);
});
