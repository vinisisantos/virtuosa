import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectAliceKnowledgeDocuments } from "#lib/ai-assistant/alice-knowledge-selection";
import { classifyAliceHandoff } from "#lib/ai-assistant/safety";

const core = ["AGENTS.md", "IDENTITY.md", "RULES.md", "SAFETY.md", "SALES.md", "MEMORY.md"]
  .map((path) => ({ path, content: "Regra da Alice. ".repeat(200) }));
const documents = [
  ...core,
  { path: "PENDENCIAS-RESPOSTAS-OFICIAIS.md", content: "Barriga trincada. ".repeat(2_000) },
  { path: "knowledge/clinic.md", content: "Endereço e unidades." },
  { path: "knowledge/prices.md", content: "Valores oficiais das campanhas." },
  { path: "knowledge/manual-atendimento-sbc.md", content: "## Voz e acolhimento\nOrientações de atendimento.\n## Avaliação, agenda e retorno\nGrade específica de SBC." },
  { path: "knowledge/payments.md", content: "Condições de pagamento." },
  { path: "knowledge/gluteos-perfeitos.md", content: "Glúteos Perfeitos." },
  { path: "knowledge/gluteos-perfeitos-120ml.md", content: "Glúteos Perfeitos 120 ml." },
  { path: "knowledge/barriga-trincada.md", content: "Barriga Trincada." },
  { path: "knowledge/emagreca-2kg.md", content: "Emagreça até 2 kg." },
  { path: "knowledge/gordura-localizada.md", content: "Gordura Localizada." },
  { path: "knowledge/reticulado-corporal.md", content: "Ácido hialurônico reticulado." },
];

function sources(campaignName, messageText) {
  return selectAliceKnowledgeDocuments({ documents, campaignName, messageText })?.map((document) => document.source);
}

const laserPath = "knowledge/lipo-laser-sbc.md";
const laserQuestion = "Lipo Laser, 3 regiões no mesmo dia, qual o valor? Tem desconto e drenagens? E o short de compressão?";

test("a ficha da tabela de SBC acompanha só o Lipo Laser avulso, inclusive em perguntas de seguimento", () => {
  const content = "Lipo Laser de tabela. Drenagens e short de compressão.";
  const docs = [...documents, { path: laserPath, content },
    { path: "knowledge/payments.md", content: "## À vista\nSem exceção.\n## Limites\nConsulte a equipe." }];
  const select = (unit, campaignName, messageText) =>
    selectAliceKnowledgeDocuments({ unit, campaignName, documents: docs, messageText });
  for (const name of ["LIPO LASER", "Lipolaser", "Endolaser", "Endo Laser"]) {
    const selected = select("SBC", name, "E o que está incluído?");
    assert.equal(selected.find(doc => doc.source === laserPath)?.content, content);
    const payment = selected.find(doc => doc.source === "knowledge/payments.md").content;
    assert.doesNotMatch(payment, /Sem exceção/);
    assert.match(payment, /Consulte a equipe/);
  }
  for (const [unit, name] of [["Osasco", "LIPO LASER"], ["SBC", "LIPO LASER 2"], ["SBC", "Lipo sem corte"],
    ["SBC", "Glúteos Perfeitos"], ["SBC", "Endolaser papada"], ["SBC", ""]]) {
    const selected = select(unit, name, laserQuestion);
    assert.ok(selected);
    assert.ok(!selected.some(doc => doc.source === laserPath));
    assert.match(selected.find(doc => doc.source === "knowledge/payments.md").content, /Sem exceção/);
  }
});

test("a base real inclui os benefícios e preserva a triagem e as campanhas especiais",
  { skip: !process.env.ALICE_TEST_KNOWLEDGE_DIR }, () => {
    const read = path => readFileSync(join(process.env.ALICE_TEST_KNOWLEDGE_DIR, path), "utf8");
    const docs = JSON.parse(read("runtime-scope.json")).activeDocuments.map(path => ({ path, content: read(path) }));
    const question = "Nunca fiz. Como funciona a aplicação, qual o produto e quanto tempo dura?";
    for (const unit of ["SBC", "Osasco"]) {
      for (const campaignName of ["Glúteos Perfeitos", "Glúteos Perfeitos 120 ml"]) {
        const selected = selectAliceKnowledgeDocuments({ documents: docs, unit, campaignName, messageText: question });
        assert.ok(selected && selected.reduce((sum, doc) => sum + doc.content.length, 0) <= 43_500);
        const pump = selected.find(doc => doc.source === "knowledge/gluteos-perfeitos.md");
        assert.equal(pump.content.includes("12 a 14 meses"), unit === "SBC");
        assert.equal(classifyAliceHandoff({ unit, campaignName, incomingMessages: [question] }), null);
      }
    }
    for (const [unit, campaignName] of [["SBC", "LIPO LASER"], ["SBC", "LIPO LASER 2"], ["Osasco", "LIPO LASER"],
      ["SBC", "ENDOLASER PINK FRIDAY"], ["SBC", "PACOTÃO DE NATAL"]]) {
      const selected = selectAliceKnowledgeDocuments({ documents: docs, unit, campaignName, messageText: laserQuestion });
      assert.ok(selected && selected.reduce((sum, doc) => sum + doc.content.length, 0) <= 43_500);
      const text = selected.map(doc => doc.content).join("\n");
      if (unit !== "SBC" || campaignName !== "LIPO LASER") {
        assert.doesNotMatch(text, /10 sessões de drenagem por região|tape ou short/i);
        continue;
      }
      assert.equal(selected.find(doc => doc.source === laserPath).content, read(laserPath));
      for (const expected of ["699,00", "12 vezes sem juros", "10 sessões de drenagem por região", "30 drenagens",
        "tape ou short de compressão", "CRBM", "Não fixe prazos", "sem cobrança adicional",
        "condições especiais diariamente", "três regiões no mesmo dia", "não tenho acesso", "por escrito"]) {
        assert.ok(text.includes(expected), expected);
      }
      assert.doesNotMatch(text, /699,90|garantimos a recuperação|vou confirmar se há cobrança/i);
      assert.equal(classifyAliceHandoff({ unit, campaignName, incomingMessages: [laserQuestion] }), null);
      assert.equal(classifyAliceHandoff({ unit, campaignName, incomingMessages: [laserQuestion, "Inclui anestesia e medicação?"] }), "clinical_safety");
    }
  });

test("a base real informa Botox full face e depilação de corpo inteiro nas duas unidades",
  { skip: !process.env.ALICE_TEST_KNOWLEDGE_DIR }, () => {
    const read = path => readFileSync(join(process.env.ALICE_TEST_KNOWLEDGE_DIR, path), "utf8");
    const docs = JSON.parse(read("runtime-scope.json")).activeDocuments.map(path => ({ path, content: read(path) }));
    for (const unit of ["SBC", "Osasco"]) {
      for (const campaignName of ["Não identificada", "Botox Terço Superior", "Glúteo Perfeito", "LIPO LASER"]) {
        const selected = selectAliceKnowledgeDocuments({ documents: docs, unit, campaignName,
          messageText: "Gostaria de receber valores de procedimentos Botox E depilação" });
        const prices = selected.find(doc => doc.source === "knowledge/prices.md").content;
        assert.match(prices, /Botox do terço superior: valor fechado \*\*R\$ 499,90\*\*/);
        assert.match(prices, /Botox full face \(rosto todo\): \*\*R\$ 999,00\*\*/);
        assert.match(prices, /Depilação a laser, corpo inteiro: \*\*R\$ 999,00 o pacote completo com 10 sessões\*\*/);
        assert.match(prices, /não informe desconto à vista/);
      }
    }
  });

test("seleção mantém ficha da campanha, preços e regras centrais antes de pendências genéricas", () => {
  for (const [campaign, path] of [
    ["Barriga Trincada", "knowledge/barriga-trincada.md"],
    ["Emagreça até 2 kg", "knowledge/emagreca-2kg.md"],
    ["Gordura Localizada", "knowledge/gordura-localizada.md"],
    ["Glúteos Perfeitos 120ml", "knowledge/gluteos-perfeitos-120ml.md"],
  ]) {
    const selected = sources(campaign, "Como funciona e qual o preço?");
    assert.ok(selected?.includes(path), campaign);
    assert.ok(selected?.includes("knowledge/prices.md"), campaign);
    assert.ok(selected?.indexOf(path) < selected?.indexOf("PENDENCIAS-RESPOSTAS-OFICIAIS.md"), campaign);
    if (campaign === "Barriga Trincada") assert.ok(!selected?.includes("knowledge/gluteos-perfeitos.md"));
    for (const required of core) assert.ok(selected?.includes(required.path));
  }
});

test("pedido explícito sobre reticulado leva a ficha correspondente", () => {
  assert.ok(sources("Glúteos Perfeitos 120ml", "Vocês usam ácido hialurônico reticulado?")
    ?.includes("knowledge/reticulado-corporal.md"));
});

test("variante 120 ml mencionada após campanha genérica inclui sua ficha", () => {
  assert.ok(sources("Glúteos Perfeitos", "Quero saber sobre 120ml")
    ?.includes("knowledge/gluteos-perfeitos-120ml.md"));
});

test("base incompleta falha fechada", () => {
  assert.equal(selectAliceKnowledgeDocuments({ documents: documents.slice(1), campaignName: "", messageText: "Olá" }), null);
  assert.equal(selectAliceKnowledgeDocuments({ documents: documents.filter((document) => document.path !== "MEMORY.md"), campaignName: "", messageText: "Olá" }), null);
  const oversizedCore = documents.map((document) => document.path === "AGENTS.md"
    ? { ...document, content: "A".repeat(36_001) }
    : document);
  assert.equal(selectAliceKnowledgeDocuments({ documents: oversizedCore, campaignName: "", messageText: "Olá" }), null);
});

test("SBC e Osasco consultam o mesmo manual de atendimento", () => {
  const args = { documents, campaignName: "Glúteos Perfeitos", messageText: "Qual o valor?" };
  const sbc = selectAliceKnowledgeDocuments({ ...args, unit: "SBC" });
  assert.ok(sbc?.some((document) => document.source === "knowledge/manual-atendimento-sbc.md"));
  assert.ok(sbc?.some((document) => document.source === "knowledge/clinic.md"));
  const osasco = selectAliceKnowledgeDocuments({ ...args, unit: "Osasco", messageText: "SBC orientações específicas" });
  assert.ok(osasco);
  assert.equal(osasco.some((document) => document.source === "knowledge/manual-atendimento-sbc.md"), true);
  assert.equal(selectAliceKnowledgeDocuments({ ...args, unit: "SBC", documents: documents.filter((document) => document.path !== "knowledge/manual-atendimento-sbc.md") }), null);
  assert.equal(selectAliceKnowledgeDocuments({ ...args, unit: "SBC", documents: documents.filter((document) => document.path !== "knowledge/clinic.md") }), null);
  const oversizedManual = documents.map((document) => document.path === "knowledge/manual-atendimento-sbc.md" ? { ...document, content: "A".repeat(36_001) } : document);
  assert.equal(selectAliceKnowledgeDocuments({ ...args, unit: "SBC", documents: oversizedManual }), null);
});

test("seleção falha fechada quando os valores oficiais não estão disponíveis", () => {
  const withoutPrices = documents.filter((document) => document.path !== "knowledge/prices.md");
  assert.equal(selectAliceKnowledgeDocuments({ documents: withoutPrices, unit: "SBC", campaignName: "", messageText: "Olá" }), null);
});

test("preços e manual de SBC têm prioridade quando há muitas fichas e pouco espaço", () => {
  const largeContext = documents.map((document) => document.path === "knowledge/reticulado-corporal.md"
    ? { ...document, content: "conteúdo ".repeat(3_000) }
    : document);
  const selected = selectAliceKnowledgeDocuments({ documents: largeContext, unit: "SBC", campaignName: "Glúteos Perfeitos", messageText: "Ácido reticulado e avaliação" });
  assert.ok(selected?.some((document) => document.source === "knowledge/prices.md"));
  assert.ok(selected?.some((document) => document.source === "knowledge/manual-atendimento-sbc.md"));
});

/**
 * Tamanhos reais da base privada em 09/12/2026. Uma linha de preço a mais
 * estourou o teto de 36 mil caracteres e a seleção passou a devolver nulo nas
 * campanhas de glúteos, o que deixa a Alice muda na conversa inteira — foi o
 * que aconteceu com a Roberta. O teto precisa caber o conjunto essencial com
 * folga; se encostar de novo, este teste quebra antes de ir para produção.
 */
test("o conjunto essencial de SBC cabe no teto com folga", () => {
  const texto = (tamanho) => "a".repeat(tamanho);
  const reais = [
    ["AGENTS.md", 1_758], ["IDENTITY.md", 2_883], ["RULES.md", 9_291], ["SAFETY.md", 2_789],
    ["SALES.md", 1_871], ["MEMORY.md", 1_278], ["knowledge/manual-atendimento-sbc.md", 7_705],
    ["knowledge/gluteos-perfeitos.md", 3_310], ["knowledge/gluteos-perfeitos-120ml.md", 1_046],
    ["knowledge/prices.md", 5_077], ["knowledge/clinic.md", 2_121], ["knowledge/payments.md", 896],
    ["knowledge/faq.md", 5_600], ["knowledge/orientacoes-clinicas.md", 3_700],
  ].map(([path, tamanho]) => ({ path, content: texto(tamanho) }));

  // Glúteos é o procedimento com o documento maior: é a campanha que estoura primeiro.
  for (const campanha of ["Glúteo Perfeito", "Glúteos Perfeitos 120ml", "Harmonização de Glúteos"]) {
    const selecionado = selectAliceKnowledgeDocuments({ unit: "SBC", campaignName: campanha,
      messageText: "qual o valor?", documents: reais });
    assert.ok(selecionado, `${campanha} ficou sem base`);
    assert.ok(selecionado.some((documento) => documento.source === "knowledge/prices.md"),
      `${campanha} ficou sem a tabela de preços`);
  }

  // Folga: a base ainda pode crescer sem calar a Alice.
  const folga = reais.map((documento) => documento.path === "knowledge/prices.md"
    ? { ...documento, content: documento.content + texto(1_500) } : documento);
  assert.ok(selectAliceKnowledgeDocuments({ unit: "SBC", campaignName: "Glúteo Perfeito",
    messageText: "qual o valor?", documents: folga }), "não há folga para a base crescer");
});

test("estimativa do Pump da clínica fica restrita a SBC e fora da ficha do reticulado", () => {
  const scoped = documents.map(d => d.path === "knowledge/gluteos-perfeitos.md"
    ? { ...d, content: d.content + "\n\n## Estimativa do Pump em SBC\nEm torno de 12 a 14 meses, sem garantia individual." } : d);
  const select = (unit, campaignName) => selectAliceKnowledgeDocuments({
    documents: scoped, unit, campaignName, messageText: "Nunca fiz. Qual produto usam e quanto tempo dura?"
  }).map(d => d.content).join("\n");
  for (const name of ["Glúteos Perfeitos", "Glúteos Perfeitos 120 ml"]) {
    assert.match(select("SBC", name), /12 a 14 meses/);
    for (const unit of ["Osasco", undefined]) assert.equal(select(unit, name).includes("12 a 14 meses"), false);
  }
  assert.equal(select("SBC", "Reticulado corporal").includes("12 a 14 meses"), false);
});

test("a base real informa os valores e as regras confirmados em 24/12 nas duas unidades",
  { skip: !process.env.ALICE_TEST_KNOWLEDGE_DIR }, () => {
    const read = path => readFileSync(join(process.env.ALICE_TEST_KNOWLEDGE_DIR, path), "utf8");
    const docs = JSON.parse(read("runtime-scope.json")).activeDocuments.map(path => ({ path, content: read(path) }));
    for (const unit of ["SBC", "Osasco"]) {
      for (const campaignName of ["", "Botox", "Glúteos Perfeitos", "Barriga Trincada", "Gordura Localizada"]) {
        const selected = selectAliceKnowledgeDocuments({ unit, campaignName, messageText: "Qual o valor?", documents: docs });
        const content = source => selected.find(doc => doc.source === source).content;
        const prices = content("knowledge/prices.md");
        for (const value of ["terço superior: valor fechado **R$ 499,90**, em até 5x de R$ 99,98", "CO2: **R$ 799,90 por sessão e por região**",
          "**a partir de R$ 1.800,00 no Pix** ou **R$ 2.100,00 no cartão**", "Valor por frasco", "Drenagem avulsa: **R$ 999,00", "Velaryan para estrias: **R$ 999,00",
          "só é marcada depois da avaliação"]) assert.ok(prices.includes(value), `${unit} ${campaignName}: ${value}`);
        const manual = content("knowledge/manual-atendimento-sbc.md");
        for (const rule of ["Pedido por uma pessoa específica", "Os procedimentos do voucher".toLowerCase(), "**Heccus:**", "não textos prontos", "sem data escrita, não há prazo específico",
          "Atende qualquer região do corpo"]) {
          assert.ok(manual.includes(rule), `${unit} ${campaignName}: ${rule}`);
        }
      }
    }
  });
