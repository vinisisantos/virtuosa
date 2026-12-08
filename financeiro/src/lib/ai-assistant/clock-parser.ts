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
 * `10:00hs` e `11 horas`. O ponto (`11.30h`) só vale como separador quando vem
 * seguido de marcador de hora, para não confundir com data abreviada (`10.12`).
 */
export const clockPattern = new RegExp(
  String.raw`\b(?<hour>\d{1,2})(?:`
  + String.raw`h(?<minuteH>\d{2})?(?:min)?s?`
  + String.raw`|:(?<minuteColon>\d{2})\s*(?:h(?:s|rs)?|horas?)?`
  + String.raw`|\.(?<minuteDot>\d{2})\s*(?:h(?:s|rs)?|horas?)`
  + String.raw`|[ \t]+horas?`
  + String.raw`)(?![\p{L}\p{N}])`,
  "giu",
);

/** Devolve os horários do texto, ou `null` quando algum deles é inválido. */
export function parseClockTokens(text: string): ClockToken[] | null {
  const tokens: ClockToken[] = [];
  for (const match of text.matchAll(clockPattern)) {
    const groups = match.groups!;
    const hour = Number(groups.hour);
    const minute = Number(groups.minuteH || groups.minuteColon || groups.minuteDot || 0);
    if (hour > 23 || minute > 59) return null;
    tokens.push({ index: match.index, length: match[0].length, minute: hour * 60 + minute,
      time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` });
  }
  return tokens;
}
