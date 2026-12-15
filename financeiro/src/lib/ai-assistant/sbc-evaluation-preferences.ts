import { evaluationDayRequestText } from '#lib/ai-assistant/evaluation-reply-segments';
import { saoPauloDateKey } from '#lib/date-filter';
import { evaluationRequestedPeriod, evaluationSlotPeriod } from '#lib/ai-assistant/evaluation-offer-policy';
import { sbcEvaluationOptionsOn } from '#lib/ai-assistant/sbc-scheduling-policy';
import { SBC_JANUARY_OPEN, sbcSchedulingHorizonDays } from '#lib/ai-assistant/sbc-attendance-hours';

type Message = { body: string; fromMe: boolean; type?: string; status: string; timestamp?: Date;
  messageId?: string; respondedByName?: string | null; respondedBy?: string | null; quotedMessageId?: string | null };
const days = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
const day = '(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?|\\d{1,2}/\\d{1,2}(?:/\\d{4})?';
const daySet = new RegExp(`\\b(?:(entre) (?:a |o )?)?(${day})(?:\\s+(a|ate|ou|e)\\s+(?:(?:na|no|a|o) )?(${day}))?(?![\\d/])\\b`, 'u');
const clock = /\b(?:(antes das?|depois das?|a partir das?|as|umas|por volta das?)\s+)?(\d{1,2})(?:h(\d{2})?|:(\d{2})|\s+horas?)?\b/u;
const normalize = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
const dayMs = 86_400_000;
const nextWeek = /\b(?:semana que vem|proxima semana|semana seguinte)\b/u;

function parsePreference(body: string) {
  let text = normalize(body);
  text = text.replace(nextWeek, ' ');
  const dates = text.match(daySet);
  if (dates) text = text.replace(dates[0], ' ');
  const period = text.match(/\b(manha|tarde|noite)\b/u)?.[1];
  if (period) text = text.replace(period, ' ');
  const time = text.match(clock);
  if (time) text = text.replace(time[0], ' ');
  // Só consumimos uma fala integralmente reconhecida. Ressalvas, recusas e
  // perguntas de outro assunto ficam para o fluxo que entende o restante.
  text = text.replace(/[.,!?]/gu, ' ').trim();
  if (text && !text.split(/\s+/u).every(word => /^(?:a|o|as|os|da|das|do|de|no|na|pela|parte|periodo|por|volta|para|pra|mim|seria|bom|pode|ser|so|infelizmente|qual|dia|horario|melhor|prefiro|consigo|posso|podemos|agendar|avaliacao|sim|oi|ola|eu|entao|feira)$/u.test(word))) return null;
  const minutes = time ? Number(time[2]) * 60 + Number(time[3] || time[4] || 0) : null;
  if (time && (Number(time[2]) > 23 || Number(time[3] || time[4] || 0) > 59)) return null;
  return { dates, qualifier: time?.[1] || '', minutes, period: period ? evaluationRequestedPeriod(period) : null };
}

function resolveDay(value: string, anchor: Date, week: Date | null, availableSlots?: readonly string[]) {
  const weekday = days.indexOf(value.replace(/[ -]feira$/u, ''));
  const [dayOfMonth, month, year] = value.split('/').map(Number);
  const first = week || anchor;
  const horizon = availableSlots ? 32 : Math.max(32, sbcSchedulingHorizonDays(saoPauloDateKey(anchor)) + 1);
  for (let i = 0; i < (week ? 7 : horizon); i++) {
    const date = new Date(+first + i * dayMs);
    if (weekday >= 0 ? date.getUTCDay() === weekday
      : date.getUTCDate() === dayOfMonth && date.getUTCMonth() + 1 === month && (!year || date.getUTCFullYear() === year)) return date;
  }
  return null;
}

const lowerBound = /\b(depois (?:das?|de)|apos(?: as?)?|a partir (?:das?|de))\s+(\d{1,2})(?:(?:h|:)(\d{2})h?|\s*(?:horas?|hrs?|hs?))?\b/u;
const windowDay = new RegExp(`^(?:(?:pode ser|prefiro) )?(?:(?:na|no|dia) )?(${day}|hoje|amanha)[.!]*$`, 'u');
const inquiry = /\b(?:(?:voce |voces )?(?:nao )?(?:teriam?|tem(?: como)?|temos|ha|existe)|sera que|qual horario|tudo bem)\b/u;

export const SBC_NO_TIME_IN_WINDOW = 'Nesse dia não há horário de avaliação dentro do período que você pediu. Qual outro dia funciona para você nesse mesmo período?';

const standaloneWeek = /^(?:so |apenas )?(?:na |a )?(?:semana que vem|proxima semana|semana seguinte)(?:,? infelizmente)?[.!]*$/u;
const dateAtNoon = (timestamp: Date) => new Date(saoPauloDateKey(timestamp) + 'T12:00:00Z');

function nextMonday(reference: Date) {
  const anchor = dateAtNoon(reference);
  return new Date(+anchor + (7 - (anchor.getUTCDay() + 6) % 7) * dayMs);
}

/** A cliente pode delegar um início dentro da janela. Uma pergunta sobre a grade gera somente uma oferta. */
export function sbcEvaluationTimeWindow<T extends Message>(messages: readonly T[], now: Date, availableSlots?: readonly string[]) {
  const teamIndex = messages.findLastIndex(message => message.fromMe);
  const prompt = messages[teamIndex];
  const pending = messages.slice(teamIndex + 1);
  const promptText = normalize(prompt?.body || '');
  if (!prompt?.timestamp || prompt.respondedBy || !/^alice(?: \(automação\))?$/iu.test(prompt.respondedByName || '')
    || !['sent', 'delivered', 'read', 'played'].includes(prompt.status)
    || !/\b(?:avaliacao|agendar|agendamento|horarios?)\b/u.test(promptText)
    || (!promptText.includes('?') && !/\bme confirme o dia\b/u.test(promptText))
    || !pending.length || pending.length > 3 || +now - +prompt.timestamp >= dayMs
    || pending.some(message => !message.timestamp || +message.timestamp < +prompt.timestamp! || +message.timestamp > +now
      || (message.type && message.type !== 'text') || !message.body.trim()
      || (message.quotedMessageId && message.quotedMessageId !== prompt.messageId))) return null;

  // Uma pergunta independente sobre o endereço não muda a janela escolhida para Osasco.
  const addressQuestion = (message: T) => /^(?:(?:vcs|voces) (?:ficam|estao) (?:localizad[oa]s? )?em osasco(?: ne)?|qual (?:e )?o endereco(?: da unidade)?)[?!., ]*$/u.test(normalize(message.body));
  const location = availableSlots ? pending.filter(addressQuestion) : [];
  const preference = pending.filter(message => !location.includes(message));
  const original = normalize(preference.map(message => message.body).join(' ')).replace(/\bde preferencia\b/gu,'prefiro').replace(/(\d:\d{2}) horas?\b/gu,'$1');
  const asks = original.includes('?') || inquiry.test(original);
  let text = original.replace(inquiry, ' ').replace(nextWeek, ' ');
  const context = [prompt];
  const previous = messages[teamIndex - 1];
  const prior = previous && !previous.fromMe && !previous.quotedMessageId && (!previous.type || previous.type === 'text')
    && previous.timestamp && +previous.timestamp <= +prompt.timestamp && +now - +previous.timestamp < dayMs ? previous : null;
  let bound = text.match(lowerBound);
  // A Alice já confirmou que manteria o período se a cliente indicasse outro dia.
  if (!bound && prior && prompt.body === SBC_NO_TIME_IN_WINDOW && windowDay.test(text)) {
    bound = normalize(prior.body).match(lowerBound);
    context.unshift(prior);
  }
  if (!bound) return null;
  const dates = text.match(daySet);
  if (dates?.[4]) return null;
  const relativeDay = text.match(/\b(?:hoje|amanha)\b/u)?.[0];
  let dayLabel = dates?.[2] || relativeDay;
  let daySource = pending.find(message => dayLabel && normalize(message.body).includes(dayLabel)) || pending[0];
  if (dayLabel) text = text.replace(dates?.[0] || dayLabel, ' ');
  else {
    if (!prior || !/\b(?:qual|que) (?:periodo|horario)\b/u.test(promptText) || /\d/u.test(promptText)) return null;
    dayLabel = evaluationDayRequestText(prior.body).match(windowDay)?.[1];
    if (!dayLabel) return null;
    daySource = prior;
    context.unshift(prior);
  }
  text = text.replace(bound[0], ' ').replace(/[,.!?]/gu, ' ').trim();
  // Qualquer ressalva, segunda opção ou assunto extra deve ser interpretado antes de reservar.
  if (text && !text.split(/\s+/u).every(word => /^(?:a|o|as|na|no|de|da|do|dia|semana|pode|ser|me|agendar|marcar|quero|prefiro|poderia|posso|consigo|ir|pra|para|mim|eu|so|qualquer|horarios?|tenho|disponibilidade|estou|disponivel|livre|fica|seria|bom|melhor|sim|por|favor)$/u.test(word))) return null;
  const hour = Number(bound[2]);
  const minutes = Number(bound[3] || 0);
  if (hour > 23 || minutes > 59) return null;
  const firstMinute = hour * 60 + minutes + (bound[1].startsWith('a partir') ? 0 : 1);
  const anchor = dateAtNoon(daySource.timestamp!);
  const weekSource = pending.find(message => nextWeek.test(normalize(message.body)))
    || (nextWeek.test(promptText) && !/\bou\b/u.test(promptText) ? prompt : null)
    || (prior && standaloneWeek.test(normalize(prior.body)) && !/\d/u.test(promptText) ? prior : null);
  const week = weekSource?.timestamp ? nextMonday(weekSource.timestamp) : null;
  if (prior && weekSource === prior && !context.includes(prior)) context.unshift(prior);
  if (week && /^(hoje|amanha)$/u.test(dayLabel)) return null;
  let date = dayLabel === 'hoje' ? anchor : dayLabel === 'amanha' ? new Date(+anchor + dayMs) : resolveDay(dayLabel, anchor, week, availableSlots);
  const weekday = days.indexOf(dayLabel.replace(/[ -]feira$/u, ''));
  if (weekday >= 0 && !week) {
    // Se a oferta identificou a segunda de outra semana, o dia por extenso retoma aquela data.
    const offeredDates = [...new Set(prompt.body.match(/\b\d{1,2}\/\d{1,2}(?:\/\d{4})?\b/gu))];
    const candidates = offeredDates.map(value => resolveDay(value, anchor, null, availableSlots)).filter(candidate => candidate?.getUTCDay() === weekday);
    if (candidates.length > 1) return null;
    if (candidates.length === 1) date = candidates[0];
  }
  if (!date) return null;
  const key = saoPauloDateKey(date);
  const slot = (availableSlots || sbcEvaluationOptionsOn(key, now)).find(option => {
    if (!option.startsWith(key + "T")) return false;
    const [h, m] = option.slice(11).split(':').map(Number);
    return h * 60 + m >= firstMinute;
  });
  return { day: key, slot, asks, context, pending, location };
}

export function sbcEvaluationPreferenceOffer(messages: readonly Message[], now: Date, availableSlots?: readonly string[]) {
  const tail = messages.slice(-30);
  const latest = tail.at(-1);
  if (!latest || latest.fromMe) return null;
  let start = tail.length;
  let prompted = false;
  for (let i = tail.length - 1; i >= 0; i--) {
    const msg = tail[i];
    if (!msg.timestamp || +msg.timestamp > +now || +now - +msg.timestamp >= dayMs || msg.quotedMessageId || msg.type && msg.type !== 'text') break;
    if (msg.fromMe) {
      if (msg.respondedBy || !/^Alice(?: \(automação\))?$/iu.test(msg.respondedByName || '')
        || !['read','sent','delivered','played'].includes(msg.status) || !/\?/u.test(msg.body)
        || !/\b(?:dia|periodo|horario|durante a semana)\b/u.test(normalize(msg.body))
        || /\d{1,2}\/\d{1,2}/u.test(msg.body)) break;
      prompted = true;
    } else if (!parsePreference(msg.body)) break;
    start = i;
  }
  if (!prompted || start === tail.length) return null;
  let week: Date | null = null;
  let dayRequest: { dates: RegExpMatchArray; anchor: Date } | undefined;
  let hasMultipleDays = false;
  let exact: number | null = null;
  let upper = 1440;
  let lower = 0;
  let period: ReturnType<typeof evaluationRequestedPeriod> = null;
  for (const msg of tail.slice(start)) {
    const anchor = new Date(saoPauloDateKey(msg.timestamp!) + 'T12:00:00Z');
    const weekText = normalize(msg.body).split(/[?!.]/u).find(part => nextWeek.test(part));
    if (weekText && (!msg.fromMe || !/\bou\b/u.test(weekText))) {
      week = nextMonday(msg.timestamp!);
    }
    if (msg.fromMe) continue;
    const pref = parsePreference(msg.body)!;
    if (pref.dates) {
      dayRequest = { dates: pref.dates, anchor };
      hasMultipleDays ||= Boolean(pref.dates[4]);
    }
    if (pref.period) period = pref.period;
    if (pref.minutes !== null) {
      if (pref.qualifier.startsWith('antes')) upper = pref.minutes;
      else if (pref.qualifier.startsWith('depois')) lower = pref.minutes + 1;
      else if (pref.qualifier.startsWith('a partir')) lower = pref.minutes;
      else exact = pref.minutes;
    }
  }
  if (!hasMultipleDays || !dayRequest || (exact === null && upper === 1440 && lower === 0 && !period)) return null;
  const [, between, from, join, to] = dayRequest.dates;
  const first = resolveDay(from, dayRequest.anchor, week, availableSlots);
  const last = to && resolveDay(to, dayRequest.anchor, week, availableSlots);
  if (!first || (to && !last)) return null;
  let dates = [first];
  if (last) {
    const range = join === 'a' || join === 'ate' || (between && join === 'e');
    if (range) {
      let end = +last;
      if (end < +first && !week && !to.includes('/')) end += 7 * dayMs;
      if (end < +first || end - +first > 31 * dayMs) return null;
      dates = Array.from({ length: (end - +first) / dayMs + 1 }, (_, i) => new Date(+first + i * dayMs));
    } else dates.push(last);
  }
  const chosen = [...new Set(dates.map(saoPauloDateKey))].sort();
  const slots: string[] = [];
  for (const key of chosen) {
    const match = (availableSlots ?? sbcEvaluationOptionsOn(key, now)).find(slot => {
      if (!slot.startsWith(key + "T")) return false;
      const [hour, minute] = slot.slice(11).split(':').map(Number);
      const min = hour * 60 + minute;
      return min < upper && min >= lower && (exact === null || min === exact)
        && (!period || evaluationSlotPeriod(slot.slice(11)) === period);
    });
    if (match) slots.push(match);
    if (slots.length === 3) break;
  }
  if (!slots.length) return { slots, body: 'Nesses dias não encontrei uma opção no horário que você pediu. Prefere manter o horário e procurar outro dia ou verificar outro horário nesses dias?' };
  return formatEvaluationOptions(slots);
}

// Semanas completas de atendimento a partir da reabertura. Uma semana é
// uma preferência, nunca uma escolha de dia ou autorização para reservar.
export function sbcJanuaryOptions(input: string, now: Date) {
  const today = saoPauloDateKey(now);
  const { since, first, until } = SBC_JANUARY_OPEN;
  if (today < since || today > until) return null;
  const text = normalize(input).replace(/[,.!?]/gu, ' ').replace(/\s+/gu, ' ').trim()
    .replace(/^(?:ta otimo|ok|sim|perfeito|otimo) /u, '')
    .replace(/^(?:(?:eu )?(?:quero|gostaria de|posso|pode|podemos) )?(?:agendar|reagendar|marcar|remarcar)(?: (?:a |minha )?avaliacao)? /u, '')
    .replace(/^(?:pode ser|prefiro|tem horario|tem vaga|tem disponibilidade) /u, '');
  const match = text.match(/^(?:(?:pra|para|em|na|no) )?(?:a )?(?:(primeira|segunda|terceira|quarta|ultima|[1-4][aª]?) semana de )?janeiro(?: (?:de )?2027)?(?: (?:de|pela|a) (manha|tarde|noite))?(?: (?:pois|porque) vou viajar)?$/u);
  if (!match) return null;
  const [, ordinal, period] = match;
  const week = !ordinal ? 0 : /^\d/u.test(ordinal) ? Number(ordinal[0]) - 1
    : ordinal === 'ultima' ? 3 : ['primeira', 'segunda', 'terceira', 'quarta'].indexOf(ordinal);
  const slots: string[] = [];
  for (let i = 7 * week; i < (ordinal ? 7 * (week + 1) : 28) && slots.length < 3; i++) {
    const key = new Date(Date.parse(first) + i * dayMs).toISOString().slice(0, 10);
    if (key < today) continue;
    const options = sbcEvaluationOptionsOn(key, now).filter(slot => !period || evaluationSlotPeriod(slot.slice(11)) === evaluationRequestedPeriod(period));
    if (!options.length) continue;
    const time = ['10:00', '14:00', '18:00'][slots.length];
    slots.push(options.find(slot => slot.endsWith(time)) ?? options[0]);
  }
  return slots;
}

export function formatEvaluationOptions(slots: string[]) {
  const lines = slots.map(slot => {
    const [key, time] = slot.split('T');
    const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'UTC' }).format(new Date(key + 'T12:00:00Z'));
    return key.split('-').reverse().join('/') + ' (' + weekday + ') às ' + time.replace(':', 'h').replace(/h00$/u, 'h');
  });
  return { slots, body: 'Para sua avaliação, posso oferecer:\n' + lines.join('\n') + (slots.length === 1 ? '\nPode ser?' : '\nQual opção fica melhor para você?') };
}
