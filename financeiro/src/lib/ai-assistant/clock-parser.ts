/**
 * Leitura canônica de horário em português.
 *
 * Existia uma cópia do mesmo regex em `evaluation-choice-parser`,
 * `autonomy/content-policy` e `autonomy/period-negotiation-recovery`, e cada
 * cópia aceitava um conjunto diferente de formatos. Conversas reais quebraram
 * por causa disso: "quinta-feira umas 11.30h" e "As 10:00hs" não eram lidos,
 * a escolha ficava sem horário e a negociação entrava em laço.
 */
export type ClockToken = { index: number; length: number; minute: number; time: string };

/**
 * Formatos aceitos: `11h`, `11hs`, `11h30`, `11h30min`, `11:30`, `11:30h`,
 * `10:00hs`, `11hrs`, `11 horas` e `11horas`. O ponto (`11.30h`) só vale como separador
 * quando vem seguido de marcador de hora, para não confundir com data
 * abreviada (`10.12`). O grupo `word` marca a forma por extenso, a única que
 * também serve para prazo ("em 48 horas") e por isso não denuncia erro.
 */
export const clockPattern = new RegExp(
  String.raw`\b(?<hour>\d{1,2})(?:`
  + String.raw`h(?<minuteH>\d{2})?(?:min)?(?:rs|s)?`
  + String.raw`|:(?<minuteColon>\d{2})\s*(?:h(?:s|rs)?|horas?)?`
  + String.raw`|\.(?<minuteDot>\d{2})\s*(?:h(?:s|rs)?|horas?)`
  + String.raw`|[ \t]*(?<word>horas?)`
  + String.raw`)(?![\p{L}\p{N}])`,
  "giu",
);

const strip = (value: string) => value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

/** Duração não é horário: "dura 2 horas" não é oferta nem escolha. */
function describesDuration(text: string, index: number, length: number) {
  const before = strip(text.slice(Math.max(0, index - 45), index));
  const after = strip(text.slice(index + length, index + length + 25));
  return /(?:duracao (?:de )?|dura |leva |demora |durante |cerca de |aproximadamente )$/u.test(before)
    || /\b(?:duracao|dur(?:a|am|ar)|lev(?:a|am|ar)|demor(?:a|am|ar))(?: (?:em torno de|em media|por volta de|mais ou menos|menos de|pouco mais de|ate|de|entre|uma?|uns|umas|media de))*(?: \d{1,2}\s*(?:h\w*|horas?)?(?:\d{2})? (?:a|e|ou))? $/u.test(before)
    || /^\s+de (?:duracao|sessao)/u.test(after);
}

/**
 * Devolve os horários do texto, ou `null` quando um deles é horário impossível.
 *
 * A duração é descartada antes da validação: um prazo nunca invalida a oferta
 * inteira. "O efeito aparece em 48 horas" não é um horário quebrado, é um
 * prazo; já "25h90" é erro de horário e continua derrubando a leitura.
 */
export function parseClockTokens(text: string): ClockToken[] | null {
  const tokens: ClockToken[] = [];
  for (const match of text.matchAll(clockPattern)) {
    const groups = match.groups!;
    const index = match.index;
    const length = match[0].length;
    if (describesDuration(text, index, length)) continue;
    const hour = Number(groups.hour);
    const minute = Number(groups.minuteH || groups.minuteColon || groups.minuteDot || 0);
    if (hour > 23 || minute > 59) {
      // Por extenso o número grande é prazo ("em 48 horas"); só a forma
      // compacta ("25h90", "25h") denuncia horário escrito errado.
      if (groups.word) continue;
      return null;
    }
    tokens.push({ index, length, minute: hour * 60 + minute,
      time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` });
  }
  return tokens;
}
