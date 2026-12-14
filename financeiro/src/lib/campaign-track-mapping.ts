import { lipoLaserCampaignFromAdId, lipoLaserCampaignFromPrefilledMessage, lipoLaserCampaignFromSourceUrl } from "./lipo-laser-campaigns.ts";
import { sbcChristmasOffer, sbcChristmasOfferFromOpening } from "./natal-sbc.ts";
import { pinkFridaySbcOffer, pinkFridaySbcOfferFromPrefilledMessage } from "./pink-friday-sbc.ts";

import { FACIAL_FILLER_CAMPAIGN_NAME, OSASCO_FACIAL_ID, osascoFacialOpening } from "./facial-osasco.ts";
export { FACIAL_FILLER_CAMPAIGN_NAME };
export const ADEUS_ROSTO_CANSADO_CAMPAIGN_NAME = "Adeus Rosto Cansado";
export const ADEUS_ROSTO_CANSADO_PARENT_CAMPAIGN_ID = "120249763378230006";
export const COMBO_HARMONIZACAO_CAMPAIGN_NAME = "Combo Harmonização";
export const COMBO_HARMONIZACAO_PARENT_CAMPAIGN_ID = "120249763486830006";
export const COMBO_HARMONIZACAO_OSASCO_PARENT_CAMPAIGN_ID = "120249763449990006";
export const GLUTEOS_PERFEITOS_120ML_CAMPAIGN_NAME = "Glúteos Perfeitos 120ml";
export const GLUTEOS_PERFEITOS_120ML_PARENT_CAMPAIGN_ID = "120249766005370006";
export const GLUTEOS_PERFEITOS_120ML_SBC_PARENT_CAMPAIGN_ID = "120249766070900006";
export const HARMONIZACAO_DE_MAMAS_CAMPAIGN_NAME = "Harmonização de Mamas";
export const HARMONIZACAO_DE_MAMAS_OSASCO_PARENT_CAMPAIGN_ID = "120249951529480006";
export const COMBO_BARRIGA_CHAPADA_CAMPAIGN_NAME = "Combo Barriga Chapada";
export const BOTOX_DYSPORT_3_REGIOES_CAMPAIGN_NAME = "Botox Dysport 3 Regiões";
export const BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME = "Botox Terço Superior";
export const GLUTEO_ESQUENTA_PINK_FRIDAY_CAMPAIGN_NAME = "GLÚTEO ESQUENTA PINK FRIDAY";

export type PrefilledMetaLeadCampaign = {
  campaignName: string;
  campaignTrackId: string | null;
};

const ACTIVE_CAMPAIGN_UNITS = new Set(["osasco", "sbc"]);

function campaignTrackIdForUnit(
  normalizedUnit: string | undefined,
  idsByUnit: Partial<Record<"osasco" | "sbc", string>>,
) {
  if (!normalizedUnit || !ACTIVE_CAMPAIGN_UNITS.has(normalizedUnit)) return null;
  return idsByUnit[normalizedUnit as "osasco" | "sbc"] || null;
}

function normalizePrefilledMetaLeadMessage(value?: string | null) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Algumas mensagens CTWA chegam sem externalAdReply, mas preservam o texto
// pré-preenchido configurado no anúncio. Uma abertura explícita também pode
// representar um novo clique numa conversa existente, nunca uma menção casual.
export function campaignFromPrefilledMetaLeadMessage(
  message?: string | null,
  unit?: string | null,
): PrefilledMetaLeadCampaign | null {
  const normalizedUnit = unit?.trim().toLowerCase();
  const normalizedMessage = normalizePrefilledMetaLeadMessage(message);

  if (!normalizedUnit || !ACTIVE_CAMPAIGN_UNITS.has(normalizedUnit)) return null;
  if (normalizedUnit === "osasco" && osascoFacialOpening("Osasco", message)) {
    return { campaignName: FACIAL_FILLER_CAMPAIGN_NAME, campaignTrackId: null };
  }
  const christmas = sbcChristmasOfferFromOpening(message, unit);
  if (christmas) return { campaignName: christmas.name, campaignTrackId: null };
  const pinkFriday = pinkFridaySbcOfferFromPrefilledMessage(message, unit);
  if (pinkFriday) return { campaignName: pinkFriday.name, campaignTrackId: null };
  const lipoLaserCampaign = lipoLaserCampaignFromPrefilledMessage(message, unit);
  if (lipoLaserCampaign) return { campaignName: lipoLaserCampaign, campaignTrackId: null };
  if (!/^(?:(?:ola|oi) )?(?:eu )?vim pel[oa] /.test(normalizedMessage)) return null;

  if (/\bvim pelo combo harmonizacao\b/.test(normalizedMessage)) {
    return {
      campaignName: COMBO_HARMONIZACAO_CAMPAIGN_NAME,
      campaignTrackId: campaignTrackIdForUnit(normalizedUnit, {
        osasco: COMBO_HARMONIZACAO_OSASCO_PARENT_CAMPAIGN_ID,
        sbc: COMBO_HARMONIZACAO_PARENT_CAMPAIGN_ID,
      }),
    };
  }

  if (/\bvim pelo combo barriga chapada\b/.test(normalizedMessage)) {
    if (!["osasco", "sbc"].includes(normalizedUnit)) return null;
    return {
      campaignName: COMBO_BARRIGA_CHAPADA_CAMPAIGN_NAME,
      campaignTrackId: null,
    };
  }

  // O criativo de SBC usa "Vim pela BARRIGA CHAPADA", sem a palavra "combo".
  if (normalizedUnit === "sbc" && /\bvim pela barriga chapada\b/.test(normalizedMessage)) {
    return {
      campaignName: COMBO_BARRIGA_CHAPADA_CAMPAIGN_NAME,
      campaignTrackId: null,
    };
  }

  if (/\bvim pel[oa] botox terc[o] superior\b/.test(normalizedMessage)) {
    if (normalizedUnit !== "sbc") return null;
    return {
      campaignName: BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME,
      campaignTrackId: null,
    };
  }

  if (/\bvim pel[oa] (?:botox dysport|dysport)(?: 3)? regioes\b/.test(normalizedMessage)) {
    if (!["osasco", "sbc"].includes(normalizedUnit)) return null;
    return {
      campaignName: BOTOX_DYSPORT_3_REGIOES_CAMPAIGN_NAME,
      campaignTrackId: null,
    };
  }

  if (/\bvim pelo adeus rosto cansado\b/.test(normalizedMessage)) {
    return {
      campaignName: ADEUS_ROSTO_CANSADO_CAMPAIGN_NAME,
      campaignTrackId: campaignTrackIdForUnit(normalizedUnit, {
        sbc: ADEUS_ROSTO_CANSADO_PARENT_CAMPAIGN_ID,
      }),
    };
  }

  if (/\bvim pela harmonizacao de mamas\b/.test(normalizedMessage)) {
    return {
      campaignName: HARMONIZACAO_DE_MAMAS_CAMPAIGN_NAME,
      campaignTrackId: campaignTrackIdForUnit(normalizedUnit, {
        osasco: HARMONIZACAO_DE_MAMAS_OSASCO_PARENT_CAMPAIGN_ID,
      }),
    };
  }

  if (/\bvim pelo gluteos? perfeitos? 120 ?ml\b/.test(normalizedMessage)) {
    return {
      campaignName: GLUTEOS_PERFEITOS_120ML_CAMPAIGN_NAME,
      campaignTrackId: campaignTrackIdForUnit(normalizedUnit, {
        osasco: GLUTEOS_PERFEITOS_120ML_PARENT_CAMPAIGN_ID,
        sbc: GLUTEOS_PERFEITOS_120ML_SBC_PARENT_CAMPAIGN_ID,
      }),
    };
  }

  // O texto identifica o procedimento, mas não comprova ID ou conta Meta.
  const explicitCampaigns: Array<[RegExp, string]> = [
    [/\bvim pelo gluteos? perfeitos?(?: 60 ?ml)?(?= (?:gostaria|posso|quero|tenho)|$)/, "Glúteo Perfeito"],
    [/\bvim pela harmonizacao (?:de )?gluteos?\b/, "Harmonização de Glúteos"],
    [/\bvim pel[oa] barriga trincada\b/, "Barriga Trincada"],
    [/\bvim pelo preenchimento facial\b/, FACIAL_FILLER_CAMPAIGN_NAME],
    [/\bvim pelo botox\b/, "Botox"],
    [/\bvim pel[oa] gordura localizada\b/, "Gordura Localizada"],
    [/\bvim pelo hyper ?slim\b/, "HyperSlim"],
    [/\bvim pelo monji ?fast\b/, "MonjiFast"],
    [/\bvim pelo emagrecimento e definicao\b/, "Emagrecimento e Definição"],
  ];
  const matches = explicitCampaigns.filter(([pattern]) => pattern.test(normalizedMessage));
  return matches.length === 1 ? { campaignName: matches[0][1], campaignTrackId: null } : null;
}

type CampaignTrackRule = {
  campaignName: string;
  trackId: string;
  sourceMarkers: string[];
  units?: string[];
};

type CampaignAdIdRule = {
  adId: string;
  campaignName: string;
  unit: string;
};

type CampaignSourceUrlRule = {
  campaignName: string;
  sourceMarkers: string[];
  units?: string[];
};

// A Meta pode reutilizar o mesmo sourceId em criativos diferentes. Quando o
// post/reel foi confirmado, o link do criativo é o sinal mais específico.
const CAMPAIGN_SOURCE_URL_RULES: CampaignSourceUrlRule[] = [
  {
    campaignName: BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME,
    sourceMarkers: [
      "DeVT_gugJTc",
      "DeVT_vrgbQL",
      "59AcTCtOv",
      "26MrPzJbyj",
      "1148639904178648",
      "1148639884178650",
    ],
    units: ["SBC"],
  },
  {
    campaignName: COMBO_BARRIGA_CHAPADA_CAMPAIGN_NAME,
    sourceMarkers: [
      "DeVTrB0AqTM",
      "DeVTq__Ah9m",
      "8zIE36xaY",
      "8b8ZEURJV",
      "bgoLKov7O",
      "1148637547512217",
      "1148637537512218",
    ],
    units: ["SBC"],
  },
  {
    campaignName: HARMONIZACAO_DE_MAMAS_CAMPAIGN_NAME,
    sourceMarkers: ["Dc2YOMms4wI"],
    units: ["Osasco", "SBC"],
  },
  {
    campaignName: GLUTEOS_PERFEITOS_120ML_CAMPAIGN_NAME,
    sourceMarkers: [
      "8SMTimx6y",
      "1105442545165051",
      "DcT5vGtAFVs",
      "DcT5t79AF2R",
      "6hDnjnq1V",
      "blVsIofjH",
      "1309185502272233",
      "4U5nMuofc",
      "1310594035464713",
      "DcWK6VOgoyy",
      "8VzZCxv3G",
      "DcWMl3Dg9pw",
      "kVkNpjbAP",
      "9r9vCbTmy",
    ],
  },
  {
    campaignName: FACIAL_FILLER_CAMPAIGN_NAME,
    sourceMarkers: ["DcL-MELAE2a"],
    units: ["SBC"],
  },
  {
    campaignName: COMBO_HARMONIZACAO_CAMPAIGN_NAME,
    sourceMarkers: ["DcWM0DjgNHg", "DcWLOEFggbI", "DcWL3aTAEzs"],
  },
  {
    campaignName: ADEUS_ROSTO_CANSADO_CAMPAIGN_NAME,
    sourceMarkers: ["DcWNr8zgApx"],
  },
  {
    campaignName: "Barriga Trincada",
    sourceMarkers: ["Db313GhAjB3", "DcT5vIkgtgJ"],
    units: ["Osasco"],
  },
];

const CAMPAIGN_AD_ID_RULES: CampaignAdIdRule[] = [
  { adId: "120253651248050494", campaignName: GLUTEO_ESQUENTA_PINK_FRIDAY_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: "120250430919180006", campaignName: BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME, unit: "SBC" },
  { adId: "120250178920860006", campaignName: GLUTEOS_PERFEITOS_120ML_CAMPAIGN_NAME, unit: "SBC" },
  { adId: "120250180063610006", campaignName: "Glúteo Perfeito", unit: "SBC" },
  { adId: "120250180269700006", campaignName: HARMONIZACAO_DE_MAMAS_CAMPAIGN_NAME, unit: "SBC" },
  { adId: HARMONIZACAO_DE_MAMAS_OSASCO_PARENT_CAMPAIGN_ID, campaignName: HARMONIZACAO_DE_MAMAS_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: OSASCO_FACIAL_ID, campaignName: FACIAL_FILLER_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: "120249502709450006", campaignName: FACIAL_FILLER_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: "120249502628370006", campaignName: "Glúteo Perfeito", unit: "Osasco" },
  { adId: "120249502294110006", campaignName: "Harmonização de Glúteos", unit: "Osasco" },
  { adId: "120249500621590006", campaignName: "Barriga Trincada", unit: "Osasco" },
  { adId: "120251954844540494", campaignName: "Glúteo Perfeito", unit: "Osasco" },
  { adId: "120249321672810006", campaignName: "Glúteo Perfeito", unit: "Osasco" },
  { adId: "120251954010740494", campaignName: "Harmonização de Glúteos", unit: "Osasco" },
  { adId: "120249321848920006", campaignName: "Harmonização de Glúteos", unit: "Osasco" },
  { adId: "120252124600900494", campaignName: "Glúteo Perfeito", unit: "Osasco" },
  { adId: "120247984330170494", campaignName: "Barriga Trincada", unit: "Osasco" },
  { adId: "120253010502850494", campaignName: GLUTEOS_PERFEITOS_120ML_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: "120253025931420494", campaignName: "Emagreça 2 KG", unit: "Osasco" },
  { adId: "120253026004450494", campaignName: "Gordura Localizada", unit: "Osasco" },
  { adId: "120210860819120077", campaignName: COMBO_BARRIGA_CHAPADA_CAMPAIGN_NAME, unit: "SBC" },
  { adId: "120253142216170494", campaignName: COMBO_BARRIGA_CHAPADA_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: "120253141897820494", campaignName: BOTOX_DYSPORT_3_REGIOES_CAMPAIGN_NAME, unit: "Osasco" },
  { adId: "120249304650490006", campaignName: "Glúteo Perfeito", unit: "SBC" },
  { adId: "120247237450560077", campaignName: "Glúteo Perfeito", unit: "SBC" },
  { adId: "120247237187760077", campaignName: "Harmonização de Glúteos", unit: "SBC" },
];

export function campaignNameFromExactMetaAdId(
  adId?: string | null,
  unit?: string | null,
) {
  if (!adId) return null;
  const christmas = sbcChristmasOffer(unit, null, adId);
  if (christmas) return christmas.name;
  const pinkFriday = pinkFridaySbcOffer(unit, null, adId);
  if (pinkFriday) return pinkFriday.name;
  const lipoLaserCampaign = lipoLaserCampaignFromAdId(adId, unit);
  if (lipoLaserCampaign) return lipoLaserCampaign;
  const normalizedUnit = unit?.trim().toLowerCase();
  return CAMPAIGN_AD_ID_RULES.find((candidate) => (
    candidate.adId === adId
    && candidate.unit.toLowerCase() === normalizedUnit
  ))?.campaignName || null;
}

export function campaignNameFromExactMetaSourceUrl(
  sourceUrl?: string | null,
  unit?: string | null,
) {
  if (!sourceUrl) return null;
  const lipoLaserCampaign = lipoLaserCampaignFromSourceUrl(sourceUrl, unit);
  if (lipoLaserCampaign) return lipoLaserCampaign;
  const normalizedUnit = unit?.trim().toLowerCase();
  return CAMPAIGN_SOURCE_URL_RULES.find((candidate) => (
    (!candidate.units || candidate.units.some((allowedUnit) => allowedUnit.toLowerCase() === normalizedUnit))
    && candidate.sourceMarkers.some((marker) => sourceUrl.includes(marker))
  ))?.campaignName || null;
}

const CAMPAIGN_TRACK_RULES: CampaignTrackRule[] = [
  {
    campaignName: FACIAL_FILLER_CAMPAIGN_NAME,
    trackId: "120246990006510077",
    sourceMarkers: ["DbEO4smg8Bp", "DbEOdFqgF2G", "4E0LPE5JJ", "5dCs9f9LA", "68zEwM4kV"],
  },
  {
    campaignName: "HyperSlim",
    trackId: "120242337801140077",
    sourceMarkers: ["120242338227290077", "DXpLxwogA7R", "5OaL7Tv9l", "4GYslkNl6", "98vPIWQMX", "e4bi9HWzB"],
  },
  {
    campaignName: "HyperSlim",
    trackId: "120243607265360109",
    sourceMarkers: ["120243607435250109", "DXpHKGRjI_-", "1X9rQj4VPh"],
  },
  {
    campaignName: FACIAL_FILLER_CAMPAIGN_NAME,
    trackId: "120249256172600006",
    sourceMarkers: [
      "120249256265090006",
      "71pMc2HoZ",
      "Dbe1fsbApkN",
      "Dbe11L0gXRu",
      "4DTajZ1Ll",
      "9qAoC3IQg",
      "78AmoAhaf",
    ],
    units: ["SBC"],
  },
  {
    campaignName: "Harmonização de Glúteos",
    trackId: "120247237187760077",
    sourceMarkers: ["DblYgJIA5ro"],
    units: ["SBC"],
  },
  {
    campaignName: "Glúteo Perfeito",
    trackId: "120249304650490006",
    sourceMarkers: ["Dbl2STtgqVZ"],
  },
  {
    campaignName: "Harmonização de Glúteos",
    trackId: "120249007079190109",
    sourceMarkers: ["DblZtcfM0sc", "9L1k1srhG", "4tjtZakIS"],
  },
  {
    campaignName: "Harmonização de Glúteos",
    trackId: "120251954010740494",
    sourceMarkers: ["DblXI_pAQgT"],
  },
];

export function campaignNameFromMetaSignals(
  trackId?: string | null,
  sourceUrl?: string | null,
  unit?: string | null,
) {
  const exactCampaign = campaignNameFromExactMetaAdId(trackId, unit);
  if (sbcChristmasOffer(unit, exactCampaign) || pinkFridaySbcOffer(unit, exactCampaign)) return exactCampaign;
  if (exactCampaign === GLUTEO_ESQUENTA_PINK_FRIDAY_CAMPAIGN_NAME) return exactCampaign;
  const lipoLaserCampaign = lipoLaserCampaignFromAdId(trackId, unit);
  if (lipoLaserCampaign) return lipoLaserCampaign;
  const exactSourceCampaignName = campaignNameFromExactMetaSourceUrl(sourceUrl, unit);
  if (exactSourceCampaignName) return exactSourceCampaignName;
  if (!trackId) return null;
  const normalizedUnit = unit?.trim().toLowerCase();
  const exactAdCampaignName = campaignNameFromExactMetaAdId(trackId, unit);
  if (exactAdCampaignName) return exactAdCampaignName;
  if (!sourceUrl) return null;
  const rule = CAMPAIGN_TRACK_RULES.find((candidate) => (
    candidate.trackId === trackId
    && (!candidate.units || candidate.units.some((allowedUnit) => allowedUnit.toLowerCase() === normalizedUnit))
  ));
  return rule?.sourceMarkers.some((marker) => sourceUrl.includes(marker))
    ? rule.campaignName
    : null;
}

export function campaignNameFromMetaAdAndTrackSignals(
  adId?: string | null,
  trackId?: string | null,
  sourceUrl?: string | null,
  unit?: string | null,
) {
  const christmas = sbcChristmasOffer(unit, null, adId) || sbcChristmasOffer(unit, null, trackId);
  if (christmas) return christmas.name;
  const pinkFriday = [adId, trackId].map((id) => pinkFridaySbcOffer(unit, null, id)).filter((offer) => offer !== null);
  if (pinkFriday.length) return pinkFriday.every((offer) => offer.key === pinkFriday[0].key) ? pinkFriday[0].name : null;
  const exactCampaign = [adId, trackId]
    .map((id) => campaignNameFromExactMetaAdId(id, unit))
    .find((name) => name === GLUTEO_ESQUENTA_PINK_FRIDAY_CAMPAIGN_NAME);
  if (exactCampaign) return exactCampaign;
  return campaignNameFromMetaSignals(adId, sourceUrl, unit)
    || campaignNameFromMetaSignals(trackId, sourceUrl, unit);
}
