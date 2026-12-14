export const FACIAL_FILLER_CAMPAIGN_NAME = "Preenchimento Facial";
export const OSASCO_FACIAL_ID = "120254346363040494";
// O nome de exibição do CRM também identifica anúncios antigos. Só o contexto qualificado libera a oferta.
export const OSASCO_FACIAL_OFFER = "Preenchimento Facial de Osasco";
export const OSASCO_FACIAL_DOCUMENT = "knowledge/preenchimento-osasco.md";
export const OSASCO_FACIAL_PRICES = "## Oferta de preenchimento facial de Osasco";

export function isOsascoFacialOffer(unit: unknown, campaign: unknown) {
  return unit === "Osasco" && campaign === OSASCO_FACIAL_OFFER;
}

export function osascoFacialOpening(unit: unknown, body?: string | null) {
  return unit === "Osasco" && /^(?:(?:oi|olá|ola)[!,.\s]+)?quero mais informa(?:ções|coes) sobre o preenchimento facial[.?!\s]*$/iu
    .test(body?.trim().replace(/\s+/gu, " ") || "");
}

export function osascoFacialLead(unit: string, lead?: {
  campaignName?: string | null; campaignId?: string | null; tags?: string | null;
}) {
  return unit === "Osasco" && lead?.campaignName === FACIAL_FILLER_CAMPAIGN_NAME
    && (lead.campaignId === OSASCO_FACIAL_ID || lead.tags?.split(",").some(tag => tag.trim() === FACIAL_FILLER_CAMPAIGN_NAME));
}
