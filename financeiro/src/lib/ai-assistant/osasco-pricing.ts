type CatalogPrice = { name: string; price: number };

function words(text: string) {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ").trim();
}

export function asksAboutPrice(text: string) {
  return /\b(?:precos?|valores?|valor|quanto|custa\w*|parcel\w*|avuls\w*|orcamento|investimento|fica por)\b/u.test(words(text));
}

export function osascoCatalogMatches(catalog: CatalogPrice[], ...contexts: string[]) {
  for (const context of contexts) {
    const text = ` ${words(context)} `;
    const matches = new Map<string, CatalogPrice | null>();
    for (const item of catalog) {
      const name = words(item.name);
      if (name.length < 4 || !text.includes(` ${name} `)) continue;
      const prior = matches.get(name);
      matches.set(name, prior === undefined || prior?.price === item.price ? item : null);
    }
    if (matches.size) {
      const names = [...matches.keys()];
      return names.filter(name => !names.some(other => other !== name && ` ${other} `.includes(` ${name} `)))
        .flatMap(name => matches.get(name) || []).slice(0, 8);
    }
  }
  return [];
}
