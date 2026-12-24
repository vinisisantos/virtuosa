import { SBC_RECESS, sbcRecessOn } from "#lib/ai-assistant/sbc-attendance-hours";

const weekdays = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const weekdayPattern = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?\b/gu;
/** "24 e 25/12" e "24 a 25/12" citam dois dias com um só mês. */
const datePattern = /\b(?:(\d{1,2}) (?:e|a|ate) )?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/gu;
/** "Voltamos do recesso" anuncia a volta; "recesso", "fechada" e "não atendemos" anunciam o fechamento. */
const cuePattern = /\b(?:((?:retom|volt|retorn|reabr)\w*)|dentro do (?:nosso )?recesso|(?<!\b(?:do|apos o) (?:nosso )?)recesso|fechad[ao]s?|nao (?:abr|atend|funcion)\w*)\b/gu;
const offersAppointment = /\b(?:vagas?|disponi\w*|agend\w*|marc\w*|encaix\w*)\b/u;
const years = [...new Set(SBC_RECESS.flatMap(({ from, reopen }) => [from.slice(0, 4), reopen.slice(0, 4)]))];
/** Mesma distância usada na conferência das ofertas. */
const WEEKDAY_REACH = 24;

type DateGroup = { start: number; end: number; days: { day: string; month: string; year?: string }[] };

function readDateGroups(sentence: string) {
  const groups: DateGroup[] = [];
  for (const date of sentence.matchAll(datePattern)) {
    const [text, firstDay, day, month, year] = date;
    const start = date.index!, end = start + text.length;
    const days = [firstDay, day].filter(Boolean).map(value => ({ day: value, month, year }));
    const previous = groups.at(-1);
    // "de 24/12 a 25/12 (quinta e sexta)": os dias da semana valem para o intervalo inteiro.
    if (previous && /^ (?:e|a|ate) $/u.test(sentence.slice(previous.end, start))) {
      previous.end = end;
      previous.days.push(...days);
    } else groups.push({ start, end, days });
  }
  return groups;
}

/** Dia da semana da data, desde que ela seja mesmo de fechamento (ou de volta, quando a frase anuncia a volta). */
function recessWeekday({ day, month, year }: DateGroup["days"][number], reopens: boolean) {
  const key = years.filter(candidate => !year || candidate === year)
    .map(candidate => `${candidate}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`)
    .find(candidate => reopens ? SBC_RECESS.some(({ reopen }) => reopen === candidate) : sbcRecessOn(candidate));
  return key && weekdays[new Date(`${key}T12:00:00Z`).getUTCDay()];
}

function explainsRecess(sentence: string) {
  const cues = [...sentence.matchAll(cuePattern)];
  if (!cues.length || offersAppointment.test(sentence)) return false;
  const groups = readDateGroups(sentence).map(({ start, end, days }) => {
    const before = cues.filter(({ index }) => index! < start).at(-1);
    // "De 31/12 a 01/01, com retorno no sábado": o intervalo que abre a frase é o período fechado.
    const reopens = Boolean(before ? before[1] : days.length === 1 && cues[0][1]);
    return { start, end, days: days.map(date => recessWeekday(date, reopens)) };
  });
  if (!groups.length || groups.some(({ days }) => days.includes(undefined))) return false;
  return [...sentence.matchAll(weekdayPattern)].every(match => {
    const start = match.index!, end = start + match[0].length;
    const distance = (group: { start: number; end: number }) => end < group.start ? group.start - end : group.end < start ? start - group.end : 0;
    const nearest = groups.reduce((best, group) => distance(group) < distance(best) ? group : best);
    return distance(nearest) > WEEKDAY_REACH || nearest.days.includes(match[1]);
  });
}

/** Tira só as frases que explicam corretamente o recesso; data ou dia da semana errado segue para a conferência. */
export function withoutSbcRecessExplanations(normalizedText: string) {
  return normalizedText.replace(/[^.!?\n]+/gu, sentence => explainsRecess(sentence) ? " " : sentence);
}
