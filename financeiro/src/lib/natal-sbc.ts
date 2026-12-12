import { isGenericCampaignName, normalizeCampaignText } from "./campaign-labels.ts";

export const SBC_CHRISTMAS_PRICES_HEADING = "## Natal SBC — dezembro de 2026";
export const SBC_CHRISTMAS_DOCUMENT_PREFIX = "knowledge/natal-sbc-";

export const SBC_CHRISTMAS_OFFERS = [
  {
    name: "ULTRAFORMER DE NATAL",
    adId: "120251538065080006",
    tag: "Ultraformer MPT",
    opening: "Quero mais informações sobre o ULTRAFORMER MPT.",
    qualification: "Me conta: qual região você mais gostaria de tratar hoje com o Ultraformer e o que mais te incomoda nela? Flacidez no rosto, papada, abdômen, braços, interno de coxa, glúteos ou outra área?",
    document: "knowledge/natal-sbc-ultraformer.md",
  },
  {
    name: "PACOTÃO DE NATAL",
    adId: "120251538151500006",
    tag: "Pacotão de Natal",
    opening: "Quero garantir meu PACOTÃO DE NATAL!",
    qualification: "Me conta: qual região do corpo você mais quer transformar com esse pacote e o que mais te incomoda hoje? Gordura localizada no abdômen, flancos, culote, celulite, inchaço ou flacidez?",
    document: "knowledge/natal-sbc-pacotao.md",
  },
] as const;

export type SbcChristmasOffer = typeof SBC_CHRISTMAS_OFFERS[number];

const isSbc = (unit?: string | null) => unit?.trim().toLowerCase() === "sbc";

export function sbcChristmasOffer(unit?: string | null, name?: string | null, adId?: string | null) {
  if (!isSbc(unit)) return null;
  const nameKey = normalizeCampaignText(name);
  return SBC_CHRISTMAS_OFFERS.find(offer => offer.adId === adId?.trim())
    ?? SBC_CHRISTMAS_OFFERS.find(offer => normalizeCampaignText(offer.name) === nameKey)
    ?? null;
}

export function sbcChristmasLeadOffer(unit: string, name?: string | null, adId?: string | null) {
  // Uma nova abertura sem metadados atualiza a etiqueta, mas pode deixar o ID anterior no cadastro.
  return sbcChristmasOffer(unit, name)
    || (isGenericCampaignName(name) ? sbcChristmasOffer(unit, null, adId) : null);
}

export function sbcChristmasOfferFromOpening(message?: string | null, unit?: string | null) {
  if (!isSbc(unit)) return null;
  const text = normalizeCampaignText(message);
  return SBC_CHRISTMAS_OFFERS.find(offer => normalizeCampaignText(offer.opening) === text) ?? null;
}

// Compartilhar o atendimento não atribui o ID, a origem ou as etiquetas da Meta à outra unidade.
export function aliceChristmasKnowledge(unit?: string | null, name?: string | null) {
  const offer = sbcChristmasOffer(unit === "Osasco" ? "SBC" : unit, name);
  if (!offer) return null;
  return { ...offer, validityRule: unit === "Osasco" ? christmasValidity("Osasco") : SBC_CHRISTMAS_VALIDITY_RULE };
}

export function aliceChristmasOpening(message: string, unit: string) {
  return sbcChristmasOfferFromOpening(message, unit === "Osasco" ? "SBC" : unit);
}

export function aliceChristmasPromptOffer(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const prompt = input as Record<string, unknown>;
  if (typeof prompt.UNIDADE !== "string" || typeof prompt.CAMPANHA !== "string") return null;
  return aliceChristmasKnowledge(prompt.UNIDADE, prompt.CAMPANHA);
}

function christmasValidity(unit: "SBC" | "Osasco") {
  return `As condições desta campanha de ${unit} valem enquanto o anúncio estiver ativo. A chegada pelo anúncio ou pela sua frase de abertura não confirma veiculação atual. Ao responder sobre valores, identifique-os como a condição do anúncio e não prometa preço futuro. Se perguntarem se ainda está ativo e não houver confirmação, indique que a equipe de ${unit} pode conferir. Não dê data de término. Diferencie o prazo da oferta do prazo de uso do pacote.`;
}

export const SBC_CHRISTMAS_VALIDITY_RULE = christmasValidity("SBC");
