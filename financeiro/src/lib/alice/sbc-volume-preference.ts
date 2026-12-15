// Respostas afirmativas de intensidade, sem inferir dose ou transformar uma dúvida em escolha.
const subtleVolume = /^(?:(?:eu )?(?:quero|queria|prefiro|busco|gostaria de) )?(?:(?:mas|mais) )?(?:(?:pra|para) (?:dar? |ganhar |ter )?)?(?:(?:so|apenas) )?um (?:pouco|pouquinho) (?:mais )?de volume(?: e (?:de )?contorno)?(?: sem exageros?)?$/u;
const withoutExcess = /^(?:nao (?:quero (?:nada |algo |um resultado )?)?(?:muito |tao )?exagerad[oa]|nada (?:muito )?exagerad[oa]|sem exageros?)(?: |$)/u;

export function isSbcSubtleVolume(text: string, unit: unknown, campaign: unknown) {
  if (unit !== "SBC" || typeof campaign !== "string" || !/\bgl[uú]teos?\b/iu.test(campaign) || text.includes("?")) return false;
  const normalized = text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
    .replace(/[.,!\s]+/gu, " ").trim();
  const rest = normalized.replace(withoutExcess, "");
  return normalized !== "" && (!rest || subtleVolume.test(rest));
}
