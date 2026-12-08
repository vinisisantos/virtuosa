import { saoPauloDateKey } from "#lib/date-filter";
import { sbcEvaluationOptionsOn } from "#lib/ai-assistant/sbc-scheduling-policy";
import { parseClockTokens } from "#lib/ai-assistant/clock-parser";

const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
const weekdays = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const dayMs = 86_400_000;
const reschedule = /\b(?:remarc\w*|reagend\w*|(?:trocar|mudar|alterar) (?:a |o |de )?(?:dia|data|horario|avaliacao))\b/u;
const cancel = /\b(?:cancel\w*|desmarc\w*)\b/u;
const confirm = /^(?:(?:sim[,!. ]+)?(?:confirmo(?: sim)?(?: (?:minha |a )?(?:presenca|avaliacao|consulta))?|(?:eu )?(?:vou (?:sim|comparecer|estar ai)|estarei (?:ai|presente))|pode confirmar(?: (?:a |minha )?presenca)?(?: sim)?|confirmad[oa]|presenca confirmada)|sim(?:[, ]+(?:com certeza|(?:eu )?vou(?: sim)?|estarei (?:ai|presente)))?|pode ser|combinado|ok)(?:[,! .]*(?:obrigad[oa]|ate (?:la|amanha)))?[.! ]*$/u;
const cannotAttend = /\b(?:nao (?:vou (?:poder|conseguir)|posso|consigo|poderei|irei|vou)|imprevisto)\b/u;
const conditional = /\b(?:se (?:eu|for|precisar|conseguir)|talvez|nao sei|ainda nao sei|nao (?:quero|precisa|e para) (?:cancelar|desmarcar|remarcar|reagendar)|como (?:faco|funciona)|qual (?:e )?a (?:taxa|multa|politica))\b/u;
export type AttendanceIntent = "confirm" | "cancel" | "reschedule" | "clarify" | "question";

export function attendanceIntent(input: string, direct: boolean, awaitingSlot: boolean): AttendanceIntent {
  const text = normalize(input).replace(/^(?:(?:oi|ola|bom dia|boa tarde|boa noite)[!,.\s]+)+/u, "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D ]+$/gu, "").trim();
  if (!text || conditional.test(text)) return "question";
  if (reschedule.test(text)) {
    if (/\bse\b|\b(?:nao posso|nao consigo) (?:remarcar|reagendar)\b|\bou\b.*(?:cancelar|remarcar|reagendar)|(?:cancelar|remarcar|reagendar).*\bou\b/u.test(text)) return "clarify";
    if (/\b(?:posso|poderia|consigo|teria|tem como)\b/u.test(text) && cancel.test(text)) return "clarify";
    return "reschedule";
  }
  if (cancel.test(text)) {
    const request = text.replace(/^nao (?:vou )?(?:poder|conseguir|consigo|posso)(?: (?:ir|comparecer))?[,!. ]+/u, "");
    if (/^(?:(?:sim[, ]+)?(?:pode|quero|preciso|gostaria de|vou) )?(?:cancelar|desmarcar|cancela|desmarca|cancele|desmarque)(?: (?:a |minha |meu |o )?(?:avaliacao|consulta|agendamento|horario))?(?:[, .]*(?:por favor|obrigad[oa]|sim))?[.! ]*$/u.test(request)) return "cancel";
    return "clarify";
  }
  if (awaitingSlot && !/\b(?:preco|valor|custa|procedimento|endereco|pagar|pagamento)\b/u.test(text) && /\d|\b(?:hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo|primeiro|segundo|terceiro|manha|tarde|noite|pode ser|sim)\b/u.test(text)) return "reschedule";
  if (confirm.test(text) && (direct || /confirmo|confirmar|comparecer/u.test(text))) return "confirm";
  if (direct && (cannotAttend.test(text) || /^nao[.! ]*$/u.test(text))) return "clarify";
  return "question";
}

/** Dia e horário que a cliente já informou antes nesta mesma negociação. */
export type CarriedChoice = { dayKey: string | null; time: string | null };
type Options = { slots: string[]; chosen: boolean; specified: boolean } & CarriedChoice;
const dayOf = (slot?: string) => slot ? slot.slice(0, 10) : null;
const timeOf = (slot?: string) => slot ? slot.slice(11) : null;

/**
 * Lê a escolha da remarcação somando o que a cliente acabou de dizer ao que ela
 * já havia dito. "Pode marcar para quinta 10/12" depois de um 19h acordado
 * perdia o horário e a Alice reofertava a manhã inteira.
 */
export function rescheduleOptions(input: string, previous: readonly string[], now: Date,
  availableSlots?: readonly string[], carried?: CarriedChoice): Options {
  const normalized = normalize(input);
  const text = availableSlots ? normalized : normalized
    .replace(/\b(?:nao|n) (?:vou (?:poder|conseguir)|posso|consigo|poderei|irei|vou) (?:ir|comparecer) (?:hoje|hj)\b/gu, " ")
    .replace(/\bsegdas?\b/gu, "segunda")
    .replace(/\bsegunda(?:[ -]feira)?\s+prox(?:ima)?\b/gu, "segunda semana que vem")
    .replace(/\bprox(?:ima)?\s+segunda\b/gu, "segunda semana que vem")
    .replace(/\b(\d{1,2})\s*hrs?\b/gu, "$1h");
  const slotsOn = (key: string) => availableSlots?.filter(slot => slot.startsWith(key + "T")) ?? sbcEvaluationOptionsOn(key, now);
  const anchor = new Date(saoPauloDateKey(now) + "T12:00:00Z");
  const dateParts = [...text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)];
  const days = [...text.matchAll(/\b(hoje|amanha|domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/gu)].map(match => match[1]);
  // Leitor único de hora: um regex próprio aqui não lia "11hs" nem "19horas",
  // e a Alice reenviava a oferta idêntica em vez de fechar a escolha.
  const clocks = parseClockTokens(text);
  // Horário impossível não vira escolha; a Alice volta a perguntar.
  if (!clocks) return { slots: [], chosen: false, specified: true, dayKey: null, time: null };
  const bare = text.match(/\bas (\d{1,2})\b(?![:h/])/u);
  const textTime = clocks[0]?.time ?? (bare ? bare[1].padStart(2,"0") + ":00" : null);
  const period = /\b(?:de|pela|na parte da) manha\b/u.test(text) ? "manha"
    : /\b(?:de|a|na parte da) tarde\b/u.test(text) ? "tarde"
    : /\b(?:de|a) noite\b/u.test(text) ? "noite" : null;
  const withinPeriod = (value: string) => {
    const hour = Number(value.slice(0, 2));
    return period === "manha" ? hour < 12 : period === "tarde" ? hour >= 12 && hour < 18 : hour >= 18;
  };
  // Pedir outro período descarta o horário combinado antes: quem pede a tarde
  // não quer mais as 19h, e carregá-las deixaria a negociação sem saída.
  const keep = carried?.time && (!period || withinPeriod(carried.time)) ? carried.time : null;
  const time = textTime ?? keep;
  const ordinal = text.match(/^(?:pode ser )?(?:o |a )?(primeir[oa]|segund[oa]|terceir[oa])(?: opcao| horario)?[.! ]*$/u);
  if (ordinal && previous.length && (ordinal[1] !== "segunda" || text.includes("opcao"))) {
    const index = ordinal[1].startsWith("primeir") ? 0 : ordinal[1].startsWith("segund") ? 1 : 2;
    return { slots: previous[index] ? [previous[index]] : [], chosen: Boolean(previous[index]), specified: true,
      dayKey: dayOf(previous[index]), time: timeOf(previous[index]) };
  }
  if (previous.length === 1 && /^(?:sim|pode ser|esse mesmo|pode)[.! ]*$/u.test(text)) {
    return { slots: [...previous], chosen: true, specified: true, dayKey: dayOf(previous[0]), time: timeOf(previous[0]) };
  }
  const keys = new Set<string>();
  for (const [,d,m,y] of dateParts) {
    let year = Number(y || anchor.getUTCFullYear());
    const key = () => [year,m.padStart(2,"0"),d.padStart(2,"0")].join("-");
    if (!y && key() < saoPauloDateKey(now)) year++;
    if (slotsOn(key()).length) keys.add(key());
  }
  if (!dateParts.length) {
    for (const day of days) {
      const dow = weekdays.indexOf(day);
      const offset = day === "hoje" ? 0 : day === "amanha" ? 1 : /semana que vem|proxima semana/u.test(text)
        ? 7 - (anchor.getUTCDay()+6)%7 + (dow+6)%7 : (dow - anchor.getUTCDay()+7)%7;
      keys.add(saoPauloDateKey(new Date(+anchor + offset*dayMs)));
    }
  }
  // O dia dito antes vale enquanto a cliente não indicar outro.
  const carriedDay = !keys.size && carried?.dayKey && slotsOn(carried.dayKey).length ? carried.dayKey : null;
  if (carriedDay) keys.add(carriedDay);
  const hasDay = Boolean(dateParts.length || days.length || carriedDay);
  const bounded = /\b(?:depois|apos|antes|a partir|ate|entre|por volta|umas)\b/u.test(text);
  const exact = !!time && !bounded && clocks.length <= 1;
  const previousDays = new Set(previous.map(slot => slot.slice(0, 10)));
  const uniquePreviousDay = previousDays.size === 1 ? previous[0].slice(0, 10) : null;
  let slots = hasDay ? [...keys].flatMap(slotsOn)
    : !availableSlots && uniquePreviousDay ? slotsOn(uniquePreviousDay) : [...previous];
  if (!slots.length && !hasDay && !previous.length) {
    for (let i=0; i<7; i++) slots.push(...slotsOn(saoPauloDateKey(new Date(+anchor+i*dayMs))));
  }
  const inPeriod = (slot: string) => {
    const hour = Number(slot.slice(11,13));
    if (/\b(?:de|pela|na parte da) manha\b/u.test(text) || !availableSlots && /\b(?:mais )?cedo\b/u.test(text)) return hour < 12;
    if (/\b(?:de|a|na parte da) tarde\b/u.test(text)) return hour >= 12 && hour < 18;
    if (/\b(?:de|a) noite\b/u.test(text)) return hour >= 18;
    return true;
  };
  slots = slots.filter(inPeriod).filter(slot => {
    const t = slot.slice(11);
    if (!time) return true;
    if (/depois|apos/u.test(text)) return t > time;
    if (/a partir/u.test(text)) return t >= time;
    if (/antes/u.test(text)) return t < time;
    if (/\bate\b/u.test(text)) return t <= time;
    return t === time;
  });
  const asks = /\?|\b(?:tem|teria|quais|disponivel|sera que)\b/u.test(text);
  const uncertain = /\b(?:nao|talvez|se|mas|porem|depende|consulta medica|menos|exceto)\b/u.test(text);
  const explicitDay = keys.size === 1 || !keys.size && (availableSlots ? previous.length > 0 : Boolean(uniquePreviousDay));
  const delegated = keys.size === 1 && !!time && clocks.length <= 1 && /\b(?:depois|apos|a partir|antes)\b/u.test(text)
    && /\b(?:pode ser|pode (?:me )?(?:remarcar|reagendar)|qualquer horario)\b/u.test(text);
  const chosen = !asks && !uncertain && explicitDay && !/\bou\b/u.test(text)
    && (delegated || slots.length === 1 && exact);
  const single = keys.size === 1 ? [...keys][0] : null;
  return { slots, chosen, specified: Boolean(dateParts.length || days.length || textTime),
    dayKey: chosen ? dayOf(slots[0]) : single ?? uniquePreviousDay,
    time: chosen ? timeOf(slots[0]) : time };
}
