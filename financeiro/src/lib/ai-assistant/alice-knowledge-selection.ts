import { isOsascoFacialOffer, OSASCO_FACIAL_DOCUMENT, OSASCO_FACIAL_OFFER, OSASCO_FACIAL_PRICES } from "../facial-osasco.ts";
import { isAliceUnit } from "#lib/ai-assistant/scope";
import type { AliceUnit } from "@/lib/ai-assistant/policy";
import { aliceCampaignOffer, PINK_FRIDAY_SBC_RULES, PINK_FRIDAY_SBC_PRICES_HEADING } from "../pink-friday-sbc.ts";

import { SBC_CHRISTMAS_DOCUMENT_PREFIX, SBC_CHRISTMAS_PRICES_HEADING, aliceChristmasKnowledge } from "../natal-sbc.ts";

type AliceDocument = { path: string; content: string };
export const CORE_DOCUMENTS = ["AGENTS.md", "IDENTITY.md", "RULES.md", "SAFETY.md", "SALES.md", "MEMORY.md"];
const SBC_MANUAL = "knowledge/manual-atendimento-sbc.md";
const SBC_LIPO_LASER = "knowledge/lipo-laser-sbc.md";
const GENERAL_DOCUMENTS = [
  "knowledge/clinic.md",
  "knowledge/prices.md",
  "knowledge/payments.md",
  "workflows/new-lead.md",
  "workflows/roteiro-procedimentos.md",
];
const MAX_DOCUMENTS = 14;
// O conjunto essencial de SBC (núcleo + manual + documento do procedimento +
// preços + clínica) já ocupava 35,8 mil caracteres: uma linha de preço a mais
// estourava o teto e a seleção devolvia nulo, o que deixa a Alice muda na
// conversa inteira. O teto existe para limitar o prompt, não para calar o
// atendimento quando a base cresce.
const MAX_CHARS = 40_600;
const PROCEDURE_DOCUMENTS = new Set([
  SBC_LIPO_LASER,
  "knowledge/gluteos-perfeitos.md",
  "knowledge/gluteos-perfeitos-120ml.md",
  "knowledge/barriga-trincada.md",
  "knowledge/gordura-localizada.md",
  "knowledge/emagreca-2kg.md",
  "knowledge/reticulado-corporal.md",
]);

function withoutChristmasPrices(content: string) {
  return content.split(SBC_CHRISTMAS_PRICES_HEADING)[0];
}

function regularPrices(content: string) {
  return withoutChristmasPrices(content).split(PINK_FRIDAY_SBC_PRICES_HEADING)[0].trim();
}

// Em Osasco a mesma oferta tem o preço de SBC mesmo com outro nome de campanha.
function osascoPrices(content: string) {
  const [regular, promotions] = withoutChristmasPrices(content).split(PINK_FRIDAY_SBC_PRICES_HEADING);
  const current = regular.includes("## Exceções oficiais de SBC")
    ? regular.replace(/^\| (?:Glúteos Perfeitos (?:60|120) ml|Reticulado corporal 100 ml \(glúteos\)) \|.*$/gmu, "")
    : regular;
  const offersStart = promotions?.search(/^### /mu) ?? -1;
  return [current.trim(), offersStart >= 0
    ? "## Ofertas equivalentes em Osasco\n\n" + promotions.slice(offersStart).trim() : ""].filter(Boolean).join("\n\n");
}

type OfferDocuments = {
  name: string;
  document: string;
  pricesHeading: string;
  rules?: string;
};

function selectOfferDocuments(byPath: Map<string, AliceDocument>, offer: OfferDocuments) {
  const fullPrices = byPath.get("knowledge/prices.md")?.content || "";
  const content = offer.pricesHeading === PINK_FRIDAY_SBC_PRICES_HEADING ? withoutChristmasPrices(fullPrices) : fullPrices;
  const section = content.split(offer.pricesHeading)[1]?.split(/^## /mu)[0];
  const entry = section?.split(/^### /mu).find((part) => part.startsWith(`${offer.name}\n`));
  const prices = entry ? `# Valores exclusivos de ${offer.name}\n\n${entry.trim()}` : null;
  if (!prices) return null;

  const required = [...CORE_DOCUMENTS, SBC_MANUAL, "knowledge/clinic.md", "knowledge/prices.md",
    "knowledge/payments.md", ...(offer.rules ? [offer.rules] : []), offer.document];
  if (!required.every((path) => byPath.has(path))) return null;

  const selected = [...required, "workflows/scheduling.md"].flatMap((path) => {
    const document = byPath.get(path);
    if (!document) return [];
    let selectedContent = document.content;
    if (path === "knowledge/prices.md") selectedContent = prices;
    if (path === "RULES.md" && offer.pricesHeading === OSASCO_FACIAL_PRICES) {
      selectedContent = selectedContent.replace(/^21\. Quando perguntarem,.*10%.*$/mu,
        "21. Quando perguntarem, responda primeiro com o valor da oferta selecionada de Osasco em knowledge/prices.md. Não negocie nem dê desconto automático.");
    }
    if (path === SBC_MANUAL) {
      selectedContent = selectedContent.replace(/## Informações comerciais fornecidas pela clínica\n[\s\S]*?(?=\n## |$)/u,
        "## Informações comerciais desta conversa\nUse somente a oferta identificada e a seção de preços selecionada. Não importe condições de outras campanhas.\n");
      if (offer.pricesHeading === SBC_CHRISTMAS_PRICES_HEADING) {
        selectedContent = selectedContent.replace(/^Sobre o sinal,.*$/mu,
          "A avaliação é gratuita e obrigatória antes do tratamento nestas duas ofertas. Encaminhe a contratação e o pagamento à equipe.");
      }
    }
    if (path === "knowledge/payments.md" && offer.pricesHeading === OSASCO_FACIAL_PRICES) {
      selectedContent = "Use exclusivamente as condições da oferta de Osasco em prices.md, sem importar formas de pagamento de outras campanhas.";
    }
    if (path === "knowledge/payments.md" && offer.pricesHeading === SBC_CHRISTMAS_PRICES_HEADING) {
      selectedContent = withCashPaymentRule(selectedContent, "Siga a condição da campanha selecionada em prices.md.");
    }
    return [{ source: path, content: selectedContent }];
  });
  if (selected.some((document) => document.source !== "knowledge/prices.md" && /R\s*\$\s*\d/u.test(document.content))
    || selected.length > MAX_DOCUMENTS || selected.reduce((sum, document) => sum + document.content.length, 0) > MAX_CHARS) return null;
  return selected;
}

function normalized(value: string) {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function terms(value: string) {
  return new Set(normalized(value).split(/[^a-z0-9]+/).filter((word) => word.length >= 4));
}

function withCashPaymentRule(content: string, rule: string) {
  return content.replace(/^## À vista[\s\S]*?(?=^## |(?![\s\S]))/mu, `## À vista\n${rule}\n\n`);
}

function isSbcLaserTable(unit: unknown, campaign: unknown) {
  return unit === "SBC" && typeof campaign === "string" && /^(?:lipo|endo)[ -]?laser$/u.test(normalized(campaign).trim());
}

export function sbcLaserInstallmentTerms(prompt: Record<string, unknown>) {
  if (!isSbcLaserTable(prompt.UNIDADE, prompt.CAMPANHA)) return null;
  const base = prompt.BASE_ALICE as { documents?: { source: string; content: string }[] } | null;
  const docs = base?.documents;
  if (!Array.isArray(docs) || !docs.some(doc => doc?.source === SBC_LIPO_LASER)) return null;
  const manual = docs.find(doc => doc?.source === SBC_MANUAL)?.content;
  const terms = "até 12 vezes sem juros no cartão";
  return manual?.includes(terms) ? terms : null;
}

function procedurePaths(value: string) {
  const text = normalized(value);
  const paths: string[] = [];
  if (text.includes("glute")) {
    if (/120\s*ml/.test(text)) paths.push("knowledge/gluteos-perfeitos-120ml.md");
    paths.push("knowledge/gluteos-perfeitos.md");
  }
  if (text.includes("barriga trincada")) paths.push("knowledge/barriga-trincada.md");
  if (text.includes("gordura localizada")) paths.push("knowledge/gordura-localizada.md");
  if (text.includes("emagreca") || /\b2\s*kg\b/.test(text)) paths.push("knowledge/emagreca-2kg.md");
  return paths;
}

// A base é compartilhada. Localizar antes da seleção inclui também as ofertas com retorno antecipado.
function localClinicDocuments(byPath: Map<string, AliceDocument>, unit: AliceUnit) {
  const sbc = unit === "SBC";
  const clinic = byPath.get("knowledge/clinic.md");
  if (clinic) {
    const content = clinic.content.split(/(?=^## )/mu)
      .filter(section => !/^## Descobrir a unidade\b/u.test(section)
        && !(sbc ? /^## Osasco\b/u : /^## São Bernardo\b/u).test(section))
      .join("")
      .replace(/^# Clínica Virtuosa — unidades atendidas[\s\S]*?(?=^## )/mu, "# Clínica Virtuosa\n\n")
      .replace("## Iguais nas duas unidades", "## Atendimento")
      .replace(" e observe as exceções específicas de SBC", sbc ? "$&" : " e siga as condições comerciais vigentes")
      .replace(/em SBC, dura cerca de (\d+ a \d+ minutos) e, em Osasco, de (\d+ a \d+ minutos)/u,
        sbc ? "dura cerca de $1" : "dura cerca de $2")
      .replace(/ Em SBC, se a pessoa não puder vir à avaliação[^.\n]*\./u, sbc ? "$&" : "");
    byPath.set(clinic.path, { ...clinic, content });
  }
  const agent = byPath.get("AGENTS.md");
  if (agent) {
    const content = agent.content.replace(" (SBC e Osasco)", "")
      .replace(/^Alice atende pelo WhatsApp os leads das unidades .*?(?=Objetivo:)/mu,
        "A unidade do chat já está definida. Consulte knowledge/clinic.md para endereço e contato. ")
      .replace(/(Em SBC, leads comerciais .*?)Em Osasco, .*?(?=Dúvidas clínicas)/u,
        sbc ? "$1" : "Encaminhe à equipe da unidade sem inventar destinatário. ");
    byPath.set(agent.path, { ...agent, content });
  }
}

export function selectAliceKnowledgeDocuments(params: {
  documents: readonly AliceDocument[];
  campaignName: string;
  messageText: string;
  unit?: string;
}) {
  const byPath = new Map(params.documents.map((document) => [document.path, document]));
  if (!CORE_DOCUMENTS.every((path) => byPath.has(path))) return null;
  if (isAliceUnit(params.unit)) localClinicDocuments(byPath, params.unit);
  const pump = byPath.get("knowledge/gluteos-perfeitos.md");
  if (pump && params.unit !== "SBC") {
    byPath.set(pump.path, { ...pump, content: pump.content.replace(/\n## Estimativa do Pump em SBC\n[\s\S]*?(?=\n## |$)/u, "") });
  }
  // A orientação sobre hormônio ocupa espaço da base só quando o assunto aparece na conversa.
  const sheet = byPath.get("knowledge/gluteos-perfeitos.md");
  if (sheet && !normalized(params.messageText).includes("hormon")) {
    byPath.set(sheet.path, { ...sheet, content: sheet.content.replace(/\n## Pergunta sobre hormônio[^\n]*\n[\s\S]*?(?=\n## |$)/u, "") });
  }
  if (params.unit === "Osasco") {
    for (const [path, doc] of byPath) {
      let content = doc.content;
      if (path.startsWith(SBC_CHRISTMAS_DOCUMENT_PREFIX)) {
        content = content.replace(/ — São Bernardo do Campo$/mu, " — Osasco")
          .replace(/^Origem Meta:.*\n?/mu, "")
          .replaceAll("equipe de SBC", "equipe de Osasco");
      }
      if (path === SBC_MANUAL) {
        // A duração, o endereço e a equipe vêm da ficha local. As orientações de atendimento vêm do mesmo manual.
        content = content.split(/^## /mu).slice(1).filter(section => !section.startsWith("Avaliação, agenda e retorno"))
          .map(section => "## " + section).join("\n");
      }
      if (path === PINK_FRIDAY_SBC_RULES) content = content.replace(/^Fonte comercial:.*$/mu,
        "As condições valem para o anúncio identificado nesta conversa. Use a ficha correspondente ao procedimento e à modalidade.");
      if (content !== doc.content) byPath.set(path, { ...doc, content });
    }
  }
  if (isOsascoFacialOffer(params.unit, params.campaignName)) {
    return selectOfferDocuments(byPath, { name: OSASCO_FACIAL_OFFER, document: OSASCO_FACIAL_DOCUMENT, pricesHeading: OSASCO_FACIAL_PRICES });
  }
  byPath.delete(OSASCO_FACIAL_DOCUMENT);
  const table = byPath.get("knowledge/prices.md");
  if (table?.content.includes(OSASCO_FACIAL_PRICES)) {
    byPath.set(table.path, { ...table, content: table.content.split(OSASCO_FACIAL_PRICES)[0].trimEnd() + "\n" });
  }
  const christmas = aliceChristmasKnowledge(params.unit, params.campaignName);
  if (christmas) return selectOfferDocuments(byPath, { ...christmas, pricesHeading: SBC_CHRISTMAS_PRICES_HEADING });
  const promotion = aliceCampaignOffer(params.unit, params.campaignName);
  if (promotion) return selectOfferDocuments(byPath, { ...promotion, pricesHeading: PINK_FRIDAY_SBC_PRICES_HEADING, rules: PINK_FRIDAY_SBC_RULES });
  for (const path of byPath.keys()) {
    if (path.startsWith("knowledge/pink-friday-sbc") || path.startsWith(SBC_CHRISTMAS_DOCUMENT_PREFIX)) byPath.delete(path);
  }
  if (params.unit === "Osasco") {
    const prices = byPath.get("knowledge/prices.md");
    if (prices) byPath.set(prices.path, { ...prices, content: osascoPrices(prices.content) });
  }
  const prices = byPath.get("knowledge/prices.md");
  if (prices && params.unit !== "Osasco") byPath.set(prices.path, { ...prices, content: regularPrices(prices.content) });
  const unitDocuments = params.unit === "SBC" || params.unit === "Osasco" ? [SBC_MANUAL] : [];
  if (!unitDocuments.every((path) => byPath.has(path))) return null;

  const campaignPaths = procedurePaths(params.campaignName);
  // Só a campanha de tabela autoriza os benefícios. Palavras na conversa podem citar outra oferta.
  if (isSbcLaserTable(params.unit, params.campaignName) && byPath.has(SBC_LIPO_LASER)) {
    campaignPaths.push(SBC_LIPO_LASER);
    const payments = byPath.get("knowledge/payments.md");
    if (payments) byPath.set(payments.path, { ...payments, content: withCashPaymentRule(payments.content,
      "Para o Lipo Laser de tabela, siga a ficha específica. Só a especialista confirma descontos. Não negocie.") });
  }
  const messagePaths = procedurePaths(`${params.campaignName} ${params.messageText}`);
  const unitContext = params.unit === "SBC" || params.unit === "Osasco" ? ["knowledge/clinic.md"] : [];
  const essentialPaths = new Set([...CORE_DOCUMENTS, ...unitDocuments, ...unitContext, ...campaignPaths, "knowledge/prices.md"]);
  const text = normalized(`${params.campaignName} ${params.messageText}`);
  const contextualPaths = [
    ...campaignPaths,
    ...messagePaths,
    ...(/reticulad|acido hialuronico/.test(text) ? ["knowledge/reticulado-corporal.md"] : []),
    ...(/agend|avaliacao|horario/.test(text) ? ["workflows/scheduling.md"] : []),
  ];
  const contextualSet = new Set(contextualPaths);
  const requestedTerms = terms(`${params.campaignName} ${params.messageText}`);
  const secondary = [...byPath.values()]
    .filter((document) => document.path !== "PENDENCIAS-RESPOSTAS-OFICIAIS.md"
      && (document.path !== SBC_MANUAL || params.unit === "SBC")
      && (!PROCEDURE_DOCUMENTS.has(document.path) || contextualSet.has(document.path)))
    .map((document) => ({
      path: document.path,
      score: [...terms(`${document.path} ${document.content}`)].filter((word) => requestedTerms.has(word)).length,
    }))
    .filter((document) => document.score > 0)
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .map((document) => document.path);

  const orderedPaths = [...new Set([
    ...CORE_DOCUMENTS,
    ...unitDocuments,
    ...campaignPaths,
    "knowledge/prices.md",
    ...unitContext,
    ...contextualPaths,
    ...GENERAL_DOCUMENTS,
    ...secondary,
    "PENDENCIAS-RESPOSTAS-OFICIAIS.md",
  ])];
  const selected: { source: string; content: string }[] = [];
  let remaining = MAX_CHARS;
  for (const path of orderedPaths) {
    if (selected.length >= MAX_DOCUMENTS || remaining <= 0) break;
    const document = byPath.get(path);
    if (!document) continue;
    if (essentialPaths.has(path) && document.content.length > remaining) return null;
    const content = document.content.slice(0, remaining);
    if (!content) continue;
    selected.push({ source: path, content });
    remaining -= content.length;
  }
  if (!CORE_DOCUMENTS.every((path) => selected.some((document) => document.source === path))) return null;
  if (!unitDocuments.every((path) => selected.some((document) => document.source === path))) return null;
  if (!unitContext.every((path) => selected.some((document) => document.source === path))) return null;
  if (!selected.some((document) => document.source === "knowledge/prices.md")) return null;
  if (campaignPaths.some((path) => byPath.has(path) && !selected.some((document) => document.source === path))) return null;
  return selected;
}
