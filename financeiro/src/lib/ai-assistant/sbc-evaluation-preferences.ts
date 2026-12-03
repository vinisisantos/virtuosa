import { saoPauloDateKey } from '#lib/date-filter';
import { evaluationRequestedPeriod, evaluationSlotPeriod } from '#lib/ai-assistant/evaluation-offer-policy';
import { sbcEvaluationOptionsOn } from '#lib/ai-assistant/sbc-scheduling-policy';

type Message = { body: string; fromMe: boolean; type?: string; status: string; timestamp?: Date;
  respondedByName?: string | null; respondedBy?: string | null; quotedMessageId?: string | null };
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

function resolveDay(value: string, anchor: Date, week: Date | null) {
  const weekday = days.indexOf(value.replace(/[ -]feira$/u, ''));
  const [dayOfMonth, month, year] = value.split('/').map(Number);
  const first = week || anchor;
  for (let i = 0; i < (week ? 7 : 32); i++) {
    const date = new Date(+first + i * dayMs);
    if (weekday >= 0 ? date.getUTCDay() === weekday
      : date.getUTCDate() === dayOfMonth && date.getUTCMonth() + 1 === month && (!year || date.getUTCFullYear() === year)) return date;
  }
  return null;
}

export function sbcEvaluationPreferenceOffer(messages: readonly Message[], now: Date) {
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
      week = new Date(+anchor + (7 - (anchor.getUTCDay() + 6) % 7) * dayMs);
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
  const first = resolveDay(from, dayRequest.anchor, week);
  const last = to && resolveDay(to, dayRequest.anchor, week);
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
    const match = sbcEvaluationOptionsOn(key, now).find(slot => {
      const [hour, minute] = slot.slice(11).split(':').map(Number);
      const min = hour * 60 + minute;
      return min < upper && min >= lower && (exact === null || min === exact)
        && (!period || evaluationSlotPeriod(slot.slice(11)) === period);
    });
    if (match) slots.push(match);
    if (slots.length === 3) break;
  }
  if (!slots.length) return { slots, body: 'Nesses dias não encontrei uma opção no horário que você pediu. Prefere manter o horário e procurar outro dia ou verificar outro horário nesses dias?' };
  const lines = slots.map(slot => {
    const [key, time] = slot.split('T');
    const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'UTC' }).format(new Date(key + 'T12:00:00Z'));
    return key.split('-').reverse().join('/') + ' (' + weekday + ') às ' + time.replace(':', 'h').replace(/h00$/u, 'h');
  });
  return { slots, body: 'Para sua avaliação, posso oferecer:\n' + lines.join('\n') + (slots.length === 1 ? '\nPode ser?' : '\nQual opção fica melhor para você?') };
}
