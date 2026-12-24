import { evaluationReplyAffirms } from '#lib/ai-assistant/evaluation-confirmation';
import { clockPattern, parseClockTokens, type ClockToken } from '#lib/ai-assistant/clock-parser';

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\p{Cf}/gu, '');
const datePattern = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/gu;
const weekdayPattern = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?\b/gu;
const bareNumberPattern = /(?<![\p{L}\p{N}:/])(\d{1,2})(?![\p{L}\p{N}:/])/gu;
const weekdays = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

const clocks = parseClockTokens;

function dateMatches(key: string, date: RegExpMatchArray): boolean {
  const [year, month, day] = key.split('-');
  return day === date[1].padStart(2, '0') && month === date[2].padStart(2, '0') && (!date[3] || date[3] === year);
}

/** Lê "11" como 11h. Um número que também é dia ofertado fica ambíguo (undefined). */
function readBareReplyHour(reply: string, offeredDates: readonly RegExpMatchArray[]): ClockToken[] | undefined {
  const numbers = [...reply.replace(datePattern, ' ').matchAll(bareNumberPattern)];
  if (!numbers.length) return [];
  const hour = Number(numbers[0][1]);
  if (numbers.length > 1 || hour > 23 || offeredDates.some((date) => Number(date[1]) === hour)) return undefined;
  return [{ index: numbers[0].index!, length: numbers[0][0].length, minute: hour * 60, time: `${String(hour).padStart(2, '0')}:00` }];
}

/** Compartilha a leitura de faixa entre o envio e a reserva, inclusive quando há opções depois dela. */
export function readEvaluationOfferRange(text: string, times: readonly ClockToken[]) {
  let range: { start: ClockToken; end: ClockToken; options: readonly ClockToken[] } | undefined;
  for (let index = 0; index < times.length - 1; index++) {
    const start = times[index];
    const end = times[index + 1];
    const before = text.slice(index ? times[index - 1].index + times[index - 1].length : 0, start.index);
    const between = text.slice(start.index + start.length, end.index).trim();
    const introduced = /\b(?:das|de|entre)\s*$/u.test(before);
    const bounded = /^(?:as|a|ate(?: as?)?|[-–—])$/u.test(between) || introduced && between === 'e';
    if (!bounded) {
      if (introduced && !/\ba partir (?:das?|de)\s*$/u.test(before)) return null;
      continue;
    }
    if (range || index !== 0 || start.minute >= end.minute) return null;
    const options = times.slice(2);
    if (options.length && (!/[.;:\n]|\b(?:opcoes|oferec\w*|prefere|escolh\w*)\b/u.test(text.slice(end.index + end.length, options[0].index))
      || options.some((time) => time.minute < start.minute || time.minute > end.minute))) return null;
    range = { start, end, options };
  }
  return range;
}

/** Recusa uma oferta quando um dia da semana próximo à data a contradiz. */
export function offeredWeekdaysMatchDates(text: string, dateKeys: readonly string[]): boolean {
  const normalized = normalize(text);
  const dates = [...normalized.matchAll(datePattern)];
  const days = [...normalized.matchAll(weekdayPattern)];
  for (const day of days) {
    const dayStart = day.index!;
    const dayEnd = dayStart + day[0].length;
    const nearest = dates.map((date) => {
      const dateStart = date.index!;
      const dateEnd = dateStart + date[0].length;
      return { date, distance: dayEnd < dateStart ? dateStart - dayEnd : dateEnd < dayStart ? dayStart - dateEnd : 0 };
    }).sort((left, right) => left.distance - right.distance)[0];
    if (!nearest || nearest.distance > 24) continue;
    const matchingKeys = [...new Set(dateKeys.filter((key) => dateMatches(key, nearest.date)))];
    if (matchingKeys.length !== 1) return false;
    const weekday = new Date(`${matchingKeys[0]}T12:00:00-03:00`).getUTCDay();
    if (weekdays[weekday] !== day[1]) return false;
  }
  return true;
}

/** Interpreta somente datas/horários presentes na oferta aceita, dentro da grade do servidor. */
export function chooseOfferedEvaluationSlot(offerBody: string, replyBody: string, permitted: readonly string[], dailyOfferLimit?: (dateKey: string) => number): string | null {
  const offer = normalize(offerBody);
  const reply = normalize(replyBody).replace(/\s+/gu, ' ').trim();
  const permittedDateKeys = [...new Set(permitted.map((slot) => slot.slice(0, 10)))];
  if (!/\b(agend\w*|avaliac\w*|horari\w*|vagas?|marcar|prefere|pode ser|tenho|temos?|oferec\w*|opcao|opcoes)\b/u.test(offer)
    || /\b(nao|indisponivel|indisponiveis|cancelad\w*|fechad\w*)\b/u.test(offer) || reply.includes('?')) return null;
  if (!offeredWeekdaysMatchDates(offerBody, permittedDateKeys)) return null;
  const dates = [...offer.matchAll(datePattern)];
  if (!dates.length || dates.length > 7) return null;
  const dateKeys = permittedDateKeys;
  if (!dateKeys.length) return null;
  const offered = new Set<string>();
  const nonGridStart = new Set<string>();
  let requiresExplicitTime = false;
  for (const [index, date] of dates.entries()) {
    const matching = dateKeys.filter((key) => dateMatches(key, date));
    const key = matching[0] || `${date[3] || dateKeys[0].slice(0, 4)}-${date[2].padStart(2, '0')}-${date[1].padStart(2, '0')}`;
    const dateValue = new Date(`${key}T12:00:00Z`);
    if (matching.length > 1 || !Number.isFinite(dateValue.getTime()) || dateValue.toISOString().slice(0, 10) !== key) return null;
    const segment = offer.slice(date.index + date[0].length, dates[index + 1]?.index);
    const times = clocks(segment);
    if (!times?.length || times.length > Math.min(48, dailyOfferLimit?.(key) ?? 48)) return null;
    const range = readEvaluationOfferRange(segment, times);
    if (range === null) return null;
    if (!range && /\ba partir (?:das?|de)\s*$/u.test(segment.slice(0, times[0].index))) requiresExplicitTime = true;
    if (range && !range.options.length) {
      if (range.start.minute % 30 !== 0) nonGridStart.add(key);
      requiresExplicitTime = true;
      for (let minute = Math.ceil(range.start.minute / 30) * 30; minute <= range.end.minute; minute += 30) {
        offered.add(`${key}T${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`);
      }
      continue;
    }
    // Compatibilidade com ofertas já enviadas: a lista explícita restringe a faixa, sem criar opções intermediárias.
    for (const time of range?.options || times) {
      offered.add(`${key}T${time.time}`);
    }
  }
  if (!offered.size) return null;
  const replyDates = [...reply.matchAll(datePattern)];
  const replyDays = [...reply.matchAll(weekdayPattern)];
  // "Dia 15" é uma restrição de data, nunca uma hora avulsa nem um número descartável.
  // O pedido direto abaixo valida o dia do mês contra a grade da unidade.
  if (reply.replace(datePattern, ' ').match(dayOfMonthPattern)) return null;
  const explicitTimes = clocks(reply);
  if (explicitTimes?.length && reply.replace(datePattern, ' ').replace(clockPattern, ' ').match(bareNumberPattern)) return null;
  const replyTimes = explicitTimes?.length ? explicitTimes : explicitTimes && readBareReplyHour(reply, dates);
  if (!replyTimes || replyDates.length > 1 || replyDays.length > 1 || replyTimes.length > 1) return null;
  const firstHour = /\b(?:o |no )?primeiro horario\b/u;
  const earliest = firstHour.test(reply);
  if ((earliest && replyTimes.length) || (requiresExplicitTime && !replyTimes.length && !earliest)) return null;
  const remaining = reply.replace(firstHour, '').replace(datePattern, '').replace(weekdayPattern, '').replace(clockPattern, '').replace(bareNumberPattern, '')
    .replace(/\b(?:as|na|no|dia)\b/gu, '').replace(/[,.!\s]+/gu, ' ').trim();
  if (remaining === 'funciona' && reply.startsWith('funciona')) return null;
  const affirmative = evaluationReplyAffirms(remaining);
  if (!affirmative && (remaining || !(earliest || replyDates.length || replyDays.length || replyTimes.length))) return null;
  const choices = [...offered].filter((slot) => {
    const key = slot.slice(0, 10);
    if (replyDates.length && !dateMatches(key, replyDates[0])) return false;
    if (replyDays.length && weekdays[new Date(`${key}T12:00:00-03:00`).getUTCDay()] !== replyDays[0][1]) return false;
    return !replyTimes.length || slot.slice(11) === replyTimes[0].time;
  });
  // Desambiguar antes de filtrar disponibilidade evita converter “sim” em escolha de uma opção restante.
  if (earliest && new Set(choices.map((slot) => slot.slice(0, 10))).size === 1) {
    const first = choices.sort()[0];
    return !nonGridStart.has(first.slice(0, 10)) && permitted.includes(first) ? first : null;
  }
  return choices.length === 1 && permitted.includes(choices[0]) ? choices[0] : null;
}

const relativeDayPattern = /\b(hoje|hj|amanha)\b/gu;
const dayOfMonthPattern = /\bdia (\d{1,2})\b/gu;
export function mentionsEvaluationDate(value: string) {
  const text = normalize(value);
  return [datePattern, dayOfMonthPattern, weekdayPattern, relativeDayPattern].some(pattern => text.match(pattern));
}

// Pedido que não aponta um único início: faixa, limite, semana futura ou algo que já aconteceu.
const unclearRequest = /\b(?:apos|depois d\w*|a partir|ate|antes d\w*|entre|das? \d+|que vem|proxim[oa]s?|confirmei|marquei|agendei|remarc\w*|reagend\w*)\b/u;

function nextDateKey(key: string) {
  const date = new Date(`${key}T12:00:00-03:00`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

const periodPattern = /\b(manha|tarde|noite)\b/gu;
const bookingRequest = /^(?:eu )?(?:posso|consigo|quero|queria|gostaria|pode|podemos|poderia|vamos) (?:ir|vir|marcar|agendar|fazer)(?: (?:uma |minha )?avaliacao(?: gratuita)?)?$/u;
const availabilityRequest = /^(?:(?:voce|vc) pode me atender|(?:qual horario )?(?:(?:voce|vc) )?teria|poderia ser|(?:eu )?(?:posso|consigo))$/u;
const preferenceReply = /^(?:(?:pra|para) mim (?:seria bom|fica melhor|pode ser)|(?:funciona|fica melhor) (?:pra|para) mim)$/u;

function selectionText(value: string) {
  return normalize(value).replace(/\s+/gu, ' ').trim()
    .replace(/^(?:oi|ola|bom dia|boa tarde|boa noite)[,!\s]+/u, '')
    .replace(/\b(?:o )?horario das (?=\d)/u, 'as ');
}

/** Uma hora pode ser de um compromisso da cliente ou de funcionamento da clínica. */
export function isEvaluationSelectionPhrase(value: string) {
  const text = selectionText(value);
  if (unclearRequest.test(text) || /\b(?:pra|para) mim (?:ta|esta|fica) bom\s*\?$/u.test(text)) return false;
  const remaining = text.replace(datePattern, ' ').replace(dayOfMonthPattern, ' ').replace(weekdayPattern, ' ')
    .replace(relativeDayPattern, ' ').replace(clockPattern, ' ').replace(periodPattern, ' ')
    .replace(/\b(?:por favor|na verdade|no periodo|na parte|agora|as|a|da|de|pela|na|no|em|dia|umas)\b/gu, ' ')
    .replace(/[,.!?\s]+/gu, ' ').trim().replace(/(?:^| )(?:para|pra)$/u, '').trim();
  if (remaining === 'funciona' && (text.startsWith('funciona') || text.includes('?'))) return false;
  if (!remaining || evaluationReplyAffirms(remaining)) return true;
  return bookingRequest.test(remaining) || availabilityRequest.test(remaining) || preferenceReply.test(remaining);
}

/** Perguntar só o dia em conflito, sem sugerir que o horário já está reservado. */
export function schedulingDateConflictReply(text: string, slots: readonly string[]): string | null {
  const value = normalize(text).replace(/\s+/gu, ' ').trim();
  const named = [...value.matchAll(weekdayPattern)];
  const dates = [...value.matchAll(datePattern)];
  const days = [...value.replace(datePattern, ' ').matchAll(dayOfMonthPattern)];
  if (named.length !== 1 || dates.length + days.length !== 1 || value.match(relativeDayPattern)
    || !isEvaluationSelectionPhrase(value)) return null;
  const keys = [...new Set(slots.map(slot => slot.slice(0, 10)))];
  const numeric = keys.filter(key => dates.length ? dateMatches(key, dates[0]) : Number(key.slice(8)) === Number(days[0][1]));
  const byName = keys.filter(key => weekdays[new Date(key + 'T12:00:00Z').getUTCDay()] === named[0][1]);
  if (numeric.length !== 1 || byName.includes(numeric[0])) return null;
  if (byName.length !== 1) return 'O dia da semana e a data são diferentes. Qual data você prefere para a avaliação?';
  // Se a mesma hora estiver livre nas duas datas, a resposta à pergunta
  // será uma escolha comum entre duas opções já validadas, sem estado extra.
  const times = clocks(value);
  const time = times?.length === 1 ? times[0].time : null;
  const suffix = time && [byName[0], numeric[0]].every(key => slots.includes(key + 'T' + time))
    ? ', às ' + time.replace(':', 'h').replace(/h00$/u, 'h') : '';
  const label = (key: string) => {
    const date = new Date(key + 'T12:00:00Z');
    const weekday = date.toLocaleDateString('pt-BR', { weekday: 'long', timeZone: 'UTC' });
    return weekday + ', ' + key.split('-').reverse().join('/') + suffix;
  };
  return 'Você prefere ' + label(byName[0]) + ' ou ' + label(numeric[0]) + '?';
}

/** A data mencionada precisa ser única e coerente com todas as demais referências. */
export function readEvaluationRequest(selections: readonly string[], permitted: readonly string[], todayKey?: string) {
  const normalized = selections.map(selectionText);
  const parts = normalized.filter(part => !/^(?:eu )?tenho (?:um )?exame\b/u.test(part));
  if (!parts.length || !parts.every(isEvaluationSelectionPhrase)) return null;
  const text = parts.join(' ');
  const times = clocks(text);
  if (!times || new Set(times.map(time => time.time)).size > 1) return null;
  const dateKeys = [...new Set(permitted.map((slot) => slot.slice(0, 10)))];
  const keys = new Set<string>();
  const add = (matching: string[]) => { if (matching.length !== 1) return false; keys.add(matching[0]); return true; };
  for (const date of text.matchAll(datePattern)) if (!add(dateKeys.filter((key) => dateMatches(key, date)))) return null;
  const datesForWeekday = keys.size ? [...keys] : dateKeys;
  for (const day of text.matchAll(weekdayPattern)) {
    if (!add(datesForWeekday.filter((key) => weekdays[new Date(`${key}T12:00:00-03:00`).getUTCDay()] === day[1]))) return null;
  }
  for (const day of text.matchAll(relativeDayPattern)) {
    if (!todayKey) return null;
    const key = day[1] !== 'amanha' ? todayKey : nextDateKey(todayKey);
    if (!add(dateKeys.filter((candidate) => candidate === key))) return null;
  }
  for (const day of text.replace(datePattern, ' ').matchAll(dayOfMonthPattern)) {
    if (!add(dateKeys.filter((key) => Number(key.slice(8, 10)) === Number(day[1])))) return null;
  }
  if (keys.size > 1) return null;
  // Uma explicação de deslocamento só acompanha um pedido que já seria
  // completo sem ela. Não usar a hora do exame nem o dia de uma oferta antiga.
  if (parts.length !== normalized.length && (!keys.size || !times.length
    || !/\b(?:teria|posso ir|agendar|marcar)\b/u.test(text)
    || normalized.some(part => !parts.includes(part) && clocks(part)?.some(time => time.time === times[0].time)))) return null;
  return { dayKey: [...keys][0] ?? null, time: times[0]?.time ?? null, text };
}

/** Só completa uma data ausente. Uma data inválida nunca herda o dia da oferta. */
export function chooseRequestedEvaluationSlot(selections: readonly string[], permitted: readonly string[], todayKey: string, offeredDayKey?: string | null): string | null {
  const choice = readEvaluationRequest(selections, permitted, todayKey);
  const day = choice?.dayKey ?? offeredDayKey;
  if (!day || !choice?.time) return null;
  const slot = day + 'T' + choice.time;
  return permitted.includes(slot) ? slot : null;
}
