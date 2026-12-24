import { saoPauloDateKey } from "#lib/date-filter";
import { buildSbcEvaluationOptions, sbcEvaluationOptionsOn } from "#lib/ai-assistant/sbc-scheduling-policy";
import { sbcJanuaryOptions } from "#lib/ai-assistant/sbc-evaluation-preferences";
import { clockPattern, parseClockTokens } from "#lib/ai-assistant/clock-parser";
import { isEvaluationSelectionPhrase, mentionsEvaluationDate } from "#lib/ai-assistant/evaluation-choice-parser";
import { normalizeEvaluationDate } from "#lib/ai-assistant/evaluation-reply-segments";

const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
const weekdays = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const dayMs = 86_400_000;
const reschedule = /\b(?:remarc\w*|reagend\w*|(?:trocar|mudar|alterar) (?:a |o |de )?(?:dia|data|horario|avaliacao))\b/u;
const cancel = /\b(?:cancel\w*|desmarc\w*)\b/u;
// O pedido termina em "Podemos confirmar a sua presença?": "Pode", "Podemos sim" e
// "Ok, combinado" respondem a ele tanto quanto "Confirmo".
const confirm = /^(?:(?:sim[,!. ]+)*(?:confirmo(?: sim)?(?: (?:minha |a )?(?:presenca|avaliacao|consulta))?|(?:eu )?(?:vou (?:sim|comparecer|estar ai)|estarei (?:ai|la|presente)|comparecerei)|pode(?:m|mos)?(?: sim)?(?: confirmar?)?(?: (?:a |minha |a minha )?presenca)?(?: sim)?|confirmad[oa]|presenca confirmada)|sim(?:[, ]+(?:sim|com certeza|(?:eu )?vou(?: sim)?|estarei (?:ai|la|presente)|blz|beleza))*|pode ser|(?:ok[, ]+)?(?:combinado|sim|confirmado)|ok)(?:[,! .]*(?:obrigad[oa]|ate (?:la|amanha)))?[.! ]*$/u;
const cannotAttend = /\b(?:(?:nao|n) (?:vou (?:poder|conseguir)|posso|consigo|conseguirei|poderei|irei|vou|vai dar|dara|da pra ir)|imprevisto)\b/u;
const noNewDate = /\b(?:nao (?:quero|tenho interesse|preciso|vou mais)|sem interesse|desisti|(?:te |eu )?(?:aviso|chamo|procuro) depois|depois (?:eu )?(?:te )?(?:aviso|chamo|procuro)|mas (?:eu )?vou (?:sim|ir|comparecer)|pagar|pagamento|cartao|pix|boleto)\b/u;
const conditional = /\b(?:se (?:eu|for|precisar|conseguir)|talvez|nao sei|ainda nao sei|nao (?:quero|precisa|e para) (?:cancelar|desmarcar|remarcar|reagendar)|como (?:faco|funciona)|qual (?:e )?a (?:taxa|multa|politica))\b/u;
const changeCondition = /\b(?:se|caso|depende|taxas?|multa|custo|custa|cobram|cobranca|valor|pagar|politica|prazo|manter|mantenha|deixa como|sem precisar|desisti|melhor nao|nao quero mais)\b/u;
const requestChange = /^(?:(?:sim|por favor) )?(?:(?:eu )?(?:quero|queria|preciso|precisamos|gostaria de|tenho que|vou(?: precisar| ter que)?|prefiro|vamos|podemos|pode(?:m)?(?: me)?) )?(?:remarcar|remarca|remarque|reagendar|reagenda|reagende|trocar|mudar|alterar)\b/u;
const timeReference = /\d|\b(?:hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo|manha|tarde|noite)\b/u;
const nextYear = String.raw`(?:(?:o |no )?(?:proximo ano|ano que vem)|janeiro|(?:depois|apos|passando) (?:d?as |d?o )?(?:festas|virada|ano novo|recesso))`;
const nextYearReference = new RegExp(String.raw`\b${nextYear}\b`, "u");
// "Pode deixar para o próximo ano" e "só consigo em janeiro" pedem outra data tanto quanto "quero remarcar".
const postponement = new RegExp([
  String.raw`\b(?:deixar?|deixe|ficar?|fique|passar?|passe|jogar?|marcar?|agendar?|adiar?|adie|transferir|transfere) (?:isso |ela |a avaliacao |a consulta )?(?:so |entao )?(?:para |pra |pro |em |no |ao )?(?:a |o )?(?:(?:primeira|segunda|terceira|quarta|ultima) semana de |(?:dia )?\d{1,2} (?:de )?)?${nextYear}\b`,
  String.raw`\b(?:so|somente|apenas) (?:vou )?(?:posso|consigo|conseguir|conseguirei|poder|poderei|da|tenho disponibilidade)(?: ir)?(?: agora)? (?:em |no |na |para |pra |pro |a partir de )?(?:o )?${nextYear}\b`,
  String.raw`\b(?:prefiro|pode ser|melhor)(?: ir)? (?:so )?(?:em |no |para |pra |pro )?(?:o )?${nextYear}\b`,
].join("|"), "u");
const refusesPostponement = /\b(?:nao|n) (?:(?:quero|posso|vou|precisa|preciso|consigo|da(?: para| pra)?) )?(?:deixar?|deixe|ficar?|passar?|passe|jogar?|marcar?|agendar?|adiar?|adie|transferir)\b/u;
const onlyDay = /^(?:(?:pode ser|prefiro|melhor|quero|sim)[, ]+)?(?:(?:a|na|no|em|para|pra|pro) )?(?:(?:segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]?feira)?|(?:dia )?\d{1,2}\/\d{1,2}|dia \d{1,2})(?:[, ]+por favor)?[.! ]*$/u;
const willReachOut = /\b(?:me organizo|entr(?:o|arei) em contato|(?:eu |te )(?:aviso|chamo|procuro|retorno)|vou ver|vejo (?:isso|depois))\b/u;

export type AttendanceIntent = "confirm" | "cancel" | "reschedule" | "availability" | "unavailable" | "clarify" | "question";

const greeting = String.raw`(?:oi+e*|ola+|opa|bom dia|boa tarde|boa noite|tudo bem|td bem)`;
const leadingGreetings = new RegExp(String.raw`^(?:${greeting}(?:[!,.?\s]+|$))+`, "u");
const trailingCourtesy = new RegExp(String.raw`(?:[!,.?\s]+(?:${greeting}|por favor|pfv?|querida))+[!,.?\s]*$`, "u");
const emoji = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]/gu;

/** Tira cumprimentos, emojis, letras esticadas ("Podeeee") e o erro comum "comfirm". */
function attendanceText(input: string) {
  return normalize(input).replace(emoji, " ").replace(/…/gu, ".").replace(/(\p{L})\1{2,}/gu, "$1").replace(/\bcomfirm/gu, "confirm")
    .replace(/\s+/gu, " ").trim().replace(leadingGreetings, "").replace(trailingCourtesy, "").trim();
}

/** "Boa noite… / Pode confirmar a minha presença sim… / Amanhã estarei aí…": cada frase confirma. */
function confirmsEverySentence(input: string) {
  const sentences = normalize(input).split(/[.!\n…]+/u).map(attendanceText).filter(Boolean);
  return sentences.length > 1 && sentences.every(sentence => confirm.test(sentence.replace(/^amanha /u, "")));
}

/** Pedido claro para deixar a avaliação para o ano seguinte, sem ressalva nem promessa de voltar a chamar. Recebe o texto já normalizado. */
function postponesToNextYear(text: string) {
  return nextYearReference.test(text) && postponement.test(text) && !noNewDate.test(text) && !changeCondition.test(text)
    && !willReachOut.test(text) && !refusesPostponement.test(text);
}

export function mentionsNextYear(input: string) {
  return nextYearReference.test(normalize(normalizeEvaluationDate(input)));
}

/** Só cumprimento ou agradecimento não devolve à Alice a conversa que ela passou para a equipe. */
export function attendanceReplyNeedsAlice(bodies: readonly string[]) {
  return Boolean(attendanceText(bodies.join(" ")).replace(/\b(?:muito )?(?:obrigad[oa]|obg|valeu)\b/gu, "").replace(/[!,.?\s]+/gu, ""));
}

export function attendanceIntent(input: string, direct: boolean, awaitingSlot: boolean): AttendanceIntent {
  const text = attendanceText(input);
  if (!text || conditional.test(text) || changeCondition.test(text) && (reschedule.test(text) || cancel.test(text))) return "question";
  if (reschedule.test(text)) {
    if (/\bou\b.*(?:cancelar|remarcar|reagendar)|(?:cancelar|remarcar|reagendar).*\bou\b/u.test(text)) return "clarify";
    if (/\b(?:posso|poderia|consigo|teria|tem como)\b/u.test(text) && cancel.test(text)) return "clarify";
    // "Não posso ir, quero remarcar" nega a presença, não a troca.
    const clause = text.split(/[.!,:]\s*/u).find(part => reschedule.test(part)) || text;
    const request = clause.trim().replace(/^(?:nao|n) (?:vou )?(?:poder|conseguir|consigo|posso) (?:ir|comparecer)(?: hoje| hj)? (?:e )?/u, "");
    if (/\b(?:nao|n)\b/u.test(request)) return "question";
    // Consultar alternativas permite oferecer horários, mas não libera a vaga.
    if (text.includes("?") || /\b(?:posso|poderia|teria como|tem como|e possivel)\b/u.test(request)) {
      return timeReference.test(text) ? "availability" : "question";
    }
    return requestChange.test(request) ? "reschedule" : "question";
  }
  if (cancel.test(text)) {
    const request = text.replace(/^nao (?:vou )?(?:poder|conseguir|consigo|posso)(?: (?:ir|comparecer))?[,!. ]+/u, "");
    if (/^(?:(?:sim[, ]+)?(?:pode|quero|preciso|gostaria de|vou) )?(?:cancelar|desmarcar|cancela|desmarca|cancele|desmarque)(?: (?:a |minha |meu |o )?(?:avaliacao|consulta|agendamento|horario))?(?:[, .]*(?:por favor|obrigad[oa]|sim))?[.! ]*$/u.test(request)) return "cancel";
    return "clarify";
  }
  if ((direct || awaitingSlot) && postponesToNextYear(text)) return text.includes("?") ? "availability" : "reschedule";
  if (cannotAttend.test(text)) {
    if (noNewDate.test(text) || changeCondition.test(text)) return "question";
    if (direct || awaitingSlot) return "unavailable";
  }
  if (awaitingSlot && !/\b(?:preco|valor|custa|procedimento|endereco|pagar|pagamento)\b/u.test(text)
    && (timeReference.test(text) || /\b(?:primeir[oa]|segundo|terceir[oa]|pode ser|sim)\b/u.test(text))) return "reschedule";
  const confirms = confirm.test(text) || confirmsEverySentence(input);
  if (!awaitingSlot && confirms && (direct || /confirmo|confirmar|comparecer/u.test(text))) return "confirm";
  if (direct && /^nao[.! ]*$/u.test(text)) return "unavailable";
  return "question";
}

const cannot = String.raw`(?:nao|n) (?:vou (?:mais )?(?:poder|conseguir?)|posso|consigo|conseguirei|poderei|irei (?:conseguir?|poder))(?: mais)?`;
const going = String.raw`(?:ir|comparecer|estar|esta|sair|chegar)(?: (?:ai|la|presente))?`;
const partial = String.raw`(?:de|com|sem|sozinh[oa]|as|antes|cedo|a tempo|n?(?:o|a|os|as|esse|este|essa|esta|esses|estes)(?: mesmo)? (?:horarios?|hora|manha|tarde|noite|consulta de)|nei|nem)`;
const absent = new RegExp(String.raw`\b(?:${cannot} ${going}\b(?! ${partial}\b)|(?:nao|n) (?:(?:vai )?(?:dar|da)|dara)(?: mais)? (?:pra|para)(?: (?:eu|mim))? (?:ir|comparecer)\b(?! ${partial}\b)|(?:nao|n) (?:irei|comparecerei)(?= *(?:$|[.,!?;]|mais\b|hoje\b|hj\b|amanha\b|nesta data\b))|(?:${cannot}|(?:nao|n) (?:vou|vai dar))(?= *(?:mesmo|hoje|hj|amanha|nao|(?:(?:n[ao] )?(?:segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?))* *(?:$|[.,!?;]|(?:pois|porque|pq|por conta|tive|aconteceu|estou|to|desculp\w*|obrigad[oa]|podemos|pode)\b)))`, "u");
const narrowsAbsence = /\b(?:acho|talvez|so nao|se|agora|no momento|nesse caso|cedo|manha|tarde|noite|horarios?|semana que vem|proxim[ao]|atras\w*|chego|mas (?:eu )?(?:vou|irei|estarei))\b/u;
const withoutDate = /\b(?:nao (?:quero(?! (?:cancelar|desmarcar|perder|desistir)\b)|tenho interesse)|sem interesse|desisti|(?:te |eu )?(?:aviso|chamo|procuro) depois|depois (?:eu )?(?:te )?(?:aviso|chamo|procuro)|reagendaremos|remarcaremos|(?:reagendo|remarco) depois)\b/u;

/**
 * Ausência inequívoca no dia marcado: só ela libera a vaga antes da nova escolha.
 * Atraso, horário recusado, outro dia ou dúvida mantêm a avaliação na agenda.
 */
export function announcesAbsence(input: string, startTime: Date, saidAt: Date, direct = false) {
  const text = normalize(input).replace(emoji, " ").replace(/…/gu, ". ").replace(/\n+/gu, ". ")
    .replace(new RegExp(String.raw`\b${greeting}\b`, "gu"), " ").replace(/\s+/gu, " ").trim();
  if (direct && /^(?:nao|n)(?: *(?:$|[.!]))/u.test(text) && !narrowsAbsence.test(text)) return true;
  const match = absent.exec(text);
  if (!match) return false;
  const before = text.slice(0, match.index);
  const tail = text.slice(match.index).split(/[.!?;]/u)[0];
  const clause = before.split(/[.!?;]/u).at(-1) + tail.split(",")[0];
  if (narrowsAbsence.test(clause) || /\b(?:atrasad[oa]|mas (?:eu )?(?:vou|irei|estarei))\b/u.test(text)) return false;
  const booked = saoPauloDateKey(startTime);
  const days = [...(before + tail.split(",")[0]).matchAll(/\b(hoje|hj|amanha|domingo|segunda|terca|quarta|quinta|sexta|sabado|dia (\d{1,2}))\b/gu)].map(([, day, number]) =>
    number ? Number(number) === Number(booked.slice(8))
      : day === "hoje" || day === "hj" ? booked === saoPauloDateKey(saidAt)
      : day === "amanha" ? booked === saoPauloDateKey(new Date(+saidAt + dayMs))
      : weekdays[new Date(booked + "T12:00:00Z").getUTCDay()] === day);
  if (days.length) return days.some(Boolean);
  // Só uma hora, sem o dia, recusa o horário e não a visita.
  return !/\d/u.test(clause);
}

/** Avisou que não vem e encerrou o assunto: desmarcar sem insistir em nova data. */
export function leavesWithoutNewDate(input: string) {
  const text = normalize(input);
  return withoutDate.test(text) && !/\?|\b(?:taxas?|multa|valor|custa|pagar|pagamento)\b/u.test(text);
}

/** Em "amanhã não consigo, pode ser quinta?", só quinta é candidata. */
export function alternativeAfterAbsence(input: string) {
  const text = normalize(input);
  const proposal = text.match(/\b(?:pode ser|poderia ser|prefiro|tem horario|teria horario) (.+)$/u);
  if (!proposal || !cannotAttend.test(text.slice(0, proposal.index)) || /\b(?:nao|n) $/u.test(text.slice(0, proposal.index))) return null;
  const date = proposal[1];
  return mentionsEvaluationDate(date) && isEvaluationSelectionPhrase(date) ? date : null;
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
  availableSlots?: readonly string[], carried?: CarriedChoice, saidAt = now): Options {
  // A data abreviada usa ponto, assim como a hora em "10.30h".
  const normalized = normalize(normalizeEvaluationDate(input.replace(clockPattern, clock => clock.replace(".", ":"))))
    .replace(/\b(\d{1,2}\/\d{1,2}\/)(\d{2})\b/gu, (_, prefix, year) => prefix + "20" + year)
    .replace(/\b(\d{1,2})\s*hrs?\b/gu, "$1h");
  const text = availableSlots ? normalized : normalized
    .replace(/\b(?:nao|n) (?:vou (?:poder|conseguir)|posso|consigo|poderei|irei|vou) (?:ir|comparecer) (?:hoje|hj)\b/gu, " ")
    .replace(/\bsegdas?\b/gu, "segunda")
    .replace(/\bsegunda(?:[ -]feira)?\s+prox(?:ima)?\b/gu, "segunda semana que vem")
    .replace(/\bprox(?:ima)?\s+segunda\b/gu, "segunda semana que vem");
  const slotsOn = (key: string) => availableSlots?.filter(slot => slot.startsWith(key + "T")) ?? sbcEvaluationOptionsOn(key, now);
  // "Amanhã" e os dias da semana contam a partir da mensagem, não da hora em que a fila a processou.
  const anchor = new Date(saoPauloDateKey(saidAt) + "T12:00:00Z");
  const calendar = text.replace(/\bdia (\d{1,2})\b(?!\/)/gu, (_, day) => {
    const month = anchor.getUTCMonth() + (Number(day) < anchor.getUTCDate() ? 1 : 0);
    return day + "/" + (month % 12 + 1);
  });
  const dateParts = [...calendar.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)];
  const days = [...text.matchAll(/\b(hoje|amanha|domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/gu)].map(match => match[1]);
  // Leitor único de hora: um regex próprio aqui não lia "11hs" nem "19horas",
  // e a Alice reenviava a oferta idêntica em vez de fechar a escolha.
  const clocks = parseClockTokens(text);
  // Horário impossível não vira escolha; a Alice volta a perguntar.
  const invalidChoice: Options = { slots: [], chosen: false, specified: true, dayKey: null, time: null };
  if (!availableSlots && /\bjaneiro\b/u.test(text)) {
    const january = sbcJanuaryOptions(text, now);
    if (january) return { ...invalidChoice, slots: january };
  }
  if (!dateParts.length && nextYearReference.test(text)) {
    // Sem dia citado, "próximo ano" nunca vira oferta para esta semana.
    const week = text.match(/\b(?:primeira|segunda|terceira|quarta|ultima) semana de janeiro\b/u)?.[0];
    const part = text.match(/\b(?:de|pela|a) (?:manha|tarde|noite)\b/u)?.[0];
    const upcoming = text.includes("janeiro") || saoPauloDateKey(now).slice(5, 7) !== "01";
    const january = !availableSlots && upcoming && (!days.length || week)
      ? sbcJanuaryOptions((week ?? "janeiro") + (part ? " " + part : ""), now) : null;
    return { ...invalidChoice, slots: january ?? [] };
  }
  if (!clocks) return invalidChoice;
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
    // Uma data recusada pela grade é uma nova escolha, nunca ausência de dia.
    const dateKey = key();
    if (!slotsOn(dateKey).length) return invalidChoice;
    const weekday = weekdays[new Date(dateKey + "T12:00:00Z").getUTCDay()];
    if (days.some(day => day === "hoje" || day === "amanha"
      ? dateKey !== saoPauloDateKey(new Date(+anchor + (day === "amanha" ? dayMs : 0)))
      : day !== weekday)) return invalidChoice;
    keys.add(dateKey);
  }
  if (!dateParts.length) {
    const firstOffered = previous.length ? new Date([...previous].sort()[0].slice(0, 10) + "T12:00:00Z") : null;
    const offeredFrom = firstOffered && +firstOffered - +anchor > 6 * dayMs ? firstOffered : null;
    for (const day of days) {
      const dow = weekdays.indexOf(day);
      // "Terça às 15h" depois de uma oferta para janeiro é a terça ofertada, não a desta semana.
      if (dow >= 0 && offeredFrom && !/semana que vem|proxima semana/u.test(text)) {
        keys.add(saoPauloDateKey(new Date(+offeredFrom + (dow - offeredFrom.getUTCDay() + 7) % 7 * dayMs)));
        continue;
      }
      const offset = day === "hoje" ? 0 : day === "amanha" ? 1 : /semana que vem|proxima semana/u.test(text)
        ? 7 - (anchor.getUTCDay()+6)%7 + (dow+6)%7 : (dow - anchor.getUTCDay()+7)%7;
      keys.add(saoPauloDateKey(new Date(+anchor + offset*dayMs)));
    }
  }
  // O dia dito antes vale enquanto a cliente não indicar outro.
  const carriedDay = !keys.size && carried?.dayKey && slotsOn(carried.dayKey).length ? carried.dayKey : null;
  if (carriedDay) keys.add(carriedDay);
  const hasDay = Boolean(dateParts.length || days.length || carriedDay);
  // "Terça" sozinha, com uma única terça na oferta, aceita o horário ofertado.
  if (keys.size === 1 && previous.length > 1 && onlyDay.test(text)) {
    const accepted = previous.filter(slot => keys.has(slot.slice(0, 10)));
    if (accepted.length === 1) return { slots: accepted, chosen: true, specified: true, dayKey: dayOf(accepted[0]), time: timeOf(accepted[0]) };
  }
  const bounded = /\b(?:depois|apos|antes|a partir|ate|entre|por volta|umas)\b/u.test(text);
  const exact = !!time && !bounded && clocks.length <= 1;
  const previousDays = new Set(previous.map(slot => slot.slice(0, 10)));
  const uniquePreviousDay = previousDays.size === 1 ? previous[0].slice(0, 10) : null;
  let slots = hasDay ? [...keys].flatMap(slotsOn)
    : !availableSlots && uniquePreviousDay ? slotsOn(uniquePreviousDay) : [...previous];
  if (!slots.length && !hasDay && !previous.length) {
    if (!availableSlots) slots = buildSbcEvaluationOptions(now);
    else for (let i=0; i<7; i++) slots.push(...slotsOn(saoPauloDateKey(new Date(+anchor+i*dayMs))));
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
  // A hora em uma resposta livre pode ser a de outro compromisso.
  if (!asks && exact && !reschedule.test(text) && (previous.length || carried)) {
    const selection = text.replace(/\bas (\d{1,2})\b(?![:h/])/gu, "as $1h").replace(/\b(?:semana que vem|proxima semana)\b/gu, "");
    if (!isEvaluationSelectionPhrase(selection)) return invalidChoice;
  }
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
