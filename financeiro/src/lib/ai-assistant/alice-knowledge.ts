import "server-only";
import { unstable_cache } from "next/cache.js";
import { prisma } from "@/lib/db";
import { osascoCatalogMatches, asksAboutPrice } from "@/lib/ai-assistant/osasco-pricing";
import { ALICE_KNOWLEDGE } from "@/generated/alice-knowledge";
import type { AliceUnit } from "@/lib/ai-assistant/policy";
import { selectAliceKnowledgeDocuments } from "@/lib/ai-assistant/alice-knowledge-selection";
import { aliceCampaignOffer, pinkFridaySbcActive } from "@/lib/pink-friday-sbc";

export function getAliceKnowledgeStatus() {
  const behavior = ALICE_KNOWLEDGE.behavior;
  return {
    available: ALICE_KNOWLEDGE.available,
    repository: ALICE_KNOWLEDGE.repository,
    revision: ALICE_KNOWLEDGE.revision,
    activeUnits: ALICE_KNOWLEDGE.activeUnits,
    activeDocuments: ALICE_KNOWLEDGE.documents.length,
    excludedTopics: ALICE_KNOWLEDGE.excludedTopics,
    humanReviewRequired: behavior.suggestionsRequireHumanReview,
    automaticSending: behavior.sendMessagesAutomatically,
  };
}

export function buildAliceKnowledgeContext(params: {
  unit: AliceUnit;
  campaignName: string;
  messageText: string;
  now?: Date;
  arrivedByAdToday?: boolean;
}) {
  if (!ALICE_KNOWLEDGE.available || !ALICE_KNOWLEDGE.activeUnits.includes(params.unit)) return null;

  const selected = selectAliceKnowledgeDocuments({
    documents: ALICE_KNOWLEDGE.documents,
    unit: params.unit,
    campaignName: params.campaignName,
    messageText: params.messageText,
  });
  if (!selected) return null;
  const promotion = aliceCampaignOffer(params.unit, params.campaignName);

  return {
    revision: ALICE_KNOWLEDGE.revision,
    unit: params.unit,
    excludedTopics: ALICE_KNOWLEDGE.excludedTopics,
    documents: selected,
    ...(promotion ? { ofertaExclusiva: { campanha: promotion.name, prazoOriginal: "29/11/2026", unidade: params.unit,
      vigente: Boolean(params.arrivedByAdToday) || pinkFridaySbcActive(params.now),
      regra: "Use só as condições desta oferta. A chegada confirmada pelo mesmo anúncio no dia mantém a vigência para esse lead, mesmo após o prazo original. Informe o preço apenas quando perguntarem. Se perguntarem até quando e a chegada foi confirmada, explique que depende do marketing e que essas ofertas não costumam durar muito." } } : {}),
  };
}

const loadSbcCatalogPrices = unstable_cache(
  () => prisma.serviceCatalog.findMany({
    where: { unit: "SBC", active: true, price: { gt: 0 }, category: { not: "Produtos" } },
    select: { name: true, price: true },
  }), ["alice-osasco-sbc-service-prices-v1"], { revalidate: 300 },
);

export async function buildAliceConversationKnowledge(params: Parameters<typeof buildAliceKnowledgeContext>[0], recentText: string) {
  const base = buildAliceKnowledgeContext(params);
  if (!base || params.unit !== "Osasco" || !asksAboutPrice(params.messageText)) return base;
  try {
    const catalogoAvulso = osascoCatalogMatches(await loadSbcCatalogPrices(), params.messageText, recentText, params.campaignName);
    return catalogoAvulso.length ? { ...base, catalogoAvulso } : base;
  } catch (error) {
    console.error("[Alice Osasco] Catálogo avulso indisponível", error instanceof Error ? error.name : "erro");
    return base;
  }
}
