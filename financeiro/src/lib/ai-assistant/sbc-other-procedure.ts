type ChatMessage = { fromMe: boolean; body: string; timestamp: Date };

/** Procedimentos que a base da Alice explica ou precifica em SBC. */
const known = String.raw`(?:botox|dysport|toxina botulinica|depila\w*|(?:endo|lipo)[ -]?laser|glute\w*|bumbum|gordura localizada|barriga trincada|celulites?|ultra ?former|microfocado|drenage(?:m|ns)|enzimas?|co2|heccus|velar[iy]an|bioestimul\w*|estrias?)`;
const otherProcedure = new RegExp(String.raw`\b${known}\b`, "u");
const declinesProcedure = new RegExp(String.raw`\b(?:nao|nem|sem)\b[^.!?\n]{0,30}\b${known}\b`, "u");
/** "Preenchimento de glúteo" é outro protocolo. O preenchimento do rosto também aparece só pela região. */
const glutealFiller = /\b(?:pre?ench\w*|harmoniza\w*) (?:(?:d[eo]s?|n[oa]s?|em) )?(glute\w*|bumbum)\b/gu;
const facialFiller = /\b(?:pre?ench\w*|harmoniza\w*|labi\w*|boca|bigode|olheiras?|sulcos?|malar|marionete|mandibula|queixo|mento|nariz|rino\w*|hialuronico|mamas?|seios?)\b/u;

function plain(text: string) {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(glutealFiller, "$1");
}

export function asksOtherProcedure(body: string) {
  const text = plain(body);
  return otherProcedure.test(text) && !declinesProcedure.test(text) && !facialFiller.test(text);
}

export function fromFacialFillerAd(campaignName: string) {
  return /\bpreenchimento facial\b/u.test(plain(campaignName));
}

/**
 * Último pedido da pessoa por um procedimento da base, ou null se ela falou de preenchimento do rosto
 * no mesmo pedido ou depois dele: esse assunto continua com a equipe em SBC.
 */
export function otherProcedureRequest<T extends ChatMessage>(messages: readonly T[]) {
  const index = messages.findLastIndex(message => !message.fromMe && asksOtherProcedure(message.body));
  if (index < 0) return null;
  const start = messages.slice(0, index).findLastIndex(message => message.fromMe) + 1;
  return messages.slice(start).some(message => !message.fromMe && facialFiller.test(plain(message.body))) ? null : messages[index];
}
