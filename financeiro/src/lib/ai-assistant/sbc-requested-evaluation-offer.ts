import { sbcReportedOfferDay } from '#lib/ai-assistant/autonomy/reported-appointment';
import { SBC_NO_TIME_IN_WINDOW, formatEvaluationOptions, sbcJanuaryOptions, sbcEvaluationPreferenceOffer, sbcEvaluationTimeWindow } from '#lib/ai-assistant/sbc-evaluation-preferences';
import { sbcAttendanceHoursOn, sbcSchedulingHorizonDays } from '#lib/ai-assistant/sbc-attendance-hours';
import { saoPauloDateKey } from '#lib/date-filter';
import { evaluationSlotPeriod } from '#lib/ai-assistant/evaluation-offer-policy';
import { buildSbcEvaluationOptions, sbcEvaluationOptionsOn } from '#lib/ai-assistant/sbc-scheduling-policy';
import { parseClockTokens } from '#lib/ai-assistant/clock-parser';
import { normalizeEvaluationDate } from '#lib/ai-assistant/evaluation-reply-segments';

type Message = { id: string; body: string; fromMe: boolean; status: string; type?: string;
  timestamp?: Date; respondedBy?: string | null; respondedByName?: string | null;
  messageId?: string; quotedMessageId?: string | null };

const periods: Record<string, string> = { manha: 'morning', tarde: 'afternoon', noite: 'evening' };
const DAY_MS = 86_400_000;
const weekdays = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
const normalize = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
const asksForDay = /^(?:qual dia e periodo ficam melhores para voce fazer sua avaliacao|qual dia da semana e periodo ficam melhores para voce fazer sua avaliacao|qual dia posso agendar o seu horario de avaliacao)\?$/u;
/** Perguntas de dia que a própria Alice faz ao retomar a agenda. Sem elas, nem "23/12" era lido como resposta. */
const asksOnlyForDay = /^qual dia (?:da semana )?funciona para voce(?: fazer (?:a|sua) avaliacao)?(?: (?:a|de|pela) (manha|tarde|noite))?\?$/u;
const asksForPeriodOnDay = /^qual periodo d[oa] (?:segunda(?:-feira)?|terca(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|sabado) fica melhor para voce fazer sua avaliacao\?$/u;
const SBC_LOCATION_CONFIRMATION = 'Sim, a avaliação é em São Bernardo do Campo.\n\n';
/** Sem "não" nem "fechado": o leitor do aceite descarta ofertas com essas palavras. */
const SBC_CLOSED_DAY = 'Nesse dia estaremos sem atendimento.\n\n';
const offerLead = `^(?:${SBC_LOCATION_CONFIRMATION}|${SBC_CLOSED_DAY})?Para [^,]+, \\d{2}/\\d{2}/\\d{4}, `.replace(/\.\n/gu, '\\.\n');
const offeredRequestedDay = new RegExp(`${offerLead}posso agendar sua avaliação às `, 'u');
const datedOfferBody = new RegExp(`${offerLead}(?:o primeiro horário de avaliação|posso agendar sua avaliação)`, 'u');
const explicitDate = /^(?:(?:pode ser|prefiro) )?(?:(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?[ ,]+)?(?:dia (\d{1,2})|(?:dia )?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?)(?: (?:pela|de|a) (manha|tarde|noite))?[.!?]*$/u;

export function isFirstEvaluationHourInquiry(body: string) {
  return /^qual (?:e )?(?:o )?primeiro horario(?: disponivel)?[.!?]*$/u.test(normalize(body));
}

function recent(message: Message, now: Date) {
  const time = message.timestamp?.getTime();
  return time === undefined || time <= now.getTime() && now.getTime() - time < DAY_MS;
}

function recentAlice(message: Message | undefined, now: Date) {
  return message?.fromMe === true && !message.respondedBy && /^alice(?: \(automação\))?$/iu.test(message.respondedByName || '')
    && ['sent', 'delivered', 'read', 'played'].includes(message.status) && recent(message, now);
}

function schedulingQuestion(message: Message, now: Date) {
  return recentAlice(message, now)
    && (asksForDay.test(normalize(message.body)) || asksOnlyForDay.test(normalize(message.body)) || asksForPeriodOnDay.test(normalize(message.body)) || offeredRequestedDay.test(message.body));
}

function requestedDate(message: Message, now: Date) {
  if (message.fromMe || message.type && message.type !== 'text' || !recent(message, now)) return null;
  const body = normalize(normalizeEvaluationDate(message.body))
    .replace(/^(?:(?:segunda|terca|quarta|quinta|sexta|sabado) )?so que ess[ea] (?:segunda|terca|quarta|quinta|sexta|sabado),? nao consigo so (?=dia \d)/u, '');
  const match = body.match(explicitDate);
  if (!match) return null;
  const [, weekday, dayOfMonth, day, month, year, period] = match;
  const anchor = new Date(`${saoPauloDateKey(message.timestamp || now)}T12:00:00-03:00`);
  // A janela comum de sugestões continua com sete dias. Um dia pedido pela
  // cliente pode ser resolvido até a próxima ocorrência desse dia do mês.
  const days = month ? Math.max(31, sbcSchedulingHorizonDays(saoPauloDateKey(anchor))) : 31;
  for (const date = anchor, end = +anchor + days * DAY_MS; +date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
    if (date.getUTCDate() !== Number(dayOfMonth || day)
      || month && date.getUTCMonth() + 1 !== Number(month) || year && date.getUTCFullYear() !== Number(year)) continue;
    if (weekday && weekdays[date.getUTCDay()] !== weekday) return null;
    return { key: saoPauloDateKey(date), period: period ? periods[period] : null };
  }
  return null;
}

const asksDayOrTime = /\b(?:dia|periodo|horario|data|semana|sabado)\b/u;
const asksIfInSbc = /^(?:(?:e|a avaliacao) )?(?:seria|sera|e|fica|vai ser)(?: ai)? (?:em|no) (?:sbc|sao bernardo(?: do campo)?)(?: mesmo| ne)?$/u;
const dayRequestOpening = /^(?:(?:oi|ola|sim|ok|entao|perfeito|otimo|certo) )*(?:(?:eu )?(?:quero|queria|gostaria de|posso|podemos|pode|vamos|prefiro) )?(?:(?:ser|agendar|marcar|ir)(?: (?:a |minha |a minha )?avaliacao)? )?(?:(?:para|pra|em|no|na) )?(?:o )?(?=dia \d|\d|(?:segunda|terca|quarta|quinta|sexta|sabado)\b)/u;
const requestedPeriod = /[ ,]+(?:(?:no|pelo|em) )?(?:(?:periodo|parte) (?:da|de) |(?:na|a|de|pela) (?:parte (?:da|de) )?)?(manha|tarde|noite)$/u;
const preferredTimes: Record<string, string[]> = { morning: ['10:00', '11:00'], afternoon: ['14:00', '16:00'],
  evening: ['18:00', '19:00'], any: ['10:00', '14:00', '18:00'] };

/**
 * "12/01 período da tarde", "12 tarde" ou "podemos agendar para o dia 12" respondem à Alice, mas ficam além
 * da semana que ela recebe pronta. Vira oferta com a data completa, nunca reserva direta. Qualquer outra fala
 * junto da data segue para a conversa normal.
 */
function sbcSpokenDayOffer(messages: readonly Message[], now: Date) {
  const teamIndex = messages.findLastIndex(message => message.fromMe);
  const team = messages[teamIndex];
  const pending = messages.slice(teamIndex + 1);
  const question = normalize(team?.body || '').match(/[^.!?]+\?/gu)?.at(-1) || '';
  if (!recentAlice(team, now) || !pending.length || pending.length > 4
    || !asksDayOrTime.test(question)
    || pending.some(message => message.type && message.type !== 'text' || !recent(message, now)
      || message.quotedMessageId && message.quotedMessageId !== team.messageId)) return null;
  let request = null as { key: string; period: string | null } | null;
  let location = false;
  let onlyPeriod = null as string | null;
  for (const message of pending) {
    const text = normalize(normalizeEvaluationDate(message.body)).replace(/[.!?]+/gu, ' ').replace(/\s+/gu, ' ').trim();
    if (asksIfInSbc.test(text)) { location = true; continue; }
    const alone = ` ${text}`.match(requestedPeriod);
    if (alone?.[0] === ` ${text}`) { onlyPeriod = periods[alone[1]]; continue; }
    const [suffix, spoken] = text.match(requestedPeriod) || [];
    const day = text.replace(requestedPeriod, '').replace(dayRequestOpening, '').trim();
    // Um número sem "dia" pode ser a hora ("10 de manhã"). Só é data quando a pergunta foi o dia e o período.
    const bareDay = suffix && !/^[ ,]+(?:a|de|na|pela) (?:manha|tarde|noite)$/u.test(suffix)
      && /\bdia\b/u.test(question) && !/\bhorario\b/u.test(question);
    if (/^\d{1,2}$/u.test(day) && !bareDay) return null;
    const canonical = /^\d{1,2}$/u.test(day) ? `dia ${day}` : day;
    const date = /^(?:(?:segunda|terca|quarta|quinta|sexta|sabado)(?:[ -]feira)?[ ,]+)?(?:dia )?\d{1,2}(?:\/\d{1,2}(?:\/\d{4})?)?$/u.test(canonical) ? requestedDate({ ...message, body: canonical }, now) : null;
    if (!date || request && request.key !== date.key) return null;
    request = { key: date.key, period: spoken ? periods[spoken] : request?.period ?? null };
  }
  // Dentro da semana corrente a grade já está com a Alice, que responde considerando toda a conversa.
  if (!request) return null;
  const { key } = request;
  if (buildSbcEvaluationOptions(now).some(slot => slot.startsWith(key))) return null;
  const period = onlyPeriod ?? request.period;
  const open = sbcEvaluationOptionsOn(key, now).filter(slot => !period || evaluationSlotPeriod(slot.slice(11)) === period);
  return open.length ? dayOffer(key, suggestedTimes(open, period), location ? SBC_LOCATION_CONFIRMATION : '') : null;
}

function suggestedTimes(open: string[], period: string | null) {
  const preferred = open.filter(slot => preferredTimes[period || 'any'].includes(slot.slice(11)));
  return preferred.length > 1 ? preferred : open.slice(0, 2);
}

function dayOffer(key: string, slots: string[], lead: string) {
  const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${key}T12:00:00Z`));
  const times = slots.map(slot => slot.slice(11).replace(':', 'h').replace(/h00$/u, 'h'));
  const list = times.length > 1 ? `${times.slice(0, -1).join(', ')} ou ${times.at(-1)}` : times[0];
  return { day: key, slots, body: `${lead}Para ${weekday}, ${key.split('-').reverse().join('/')}, posso agendar sua avaliação às ${list}. ${slots.length > 1 ? 'Qual horário fica melhor?' : 'Pode ser?'}` };
}

const schedulingSubject = /\b(?:avaliacao|agend\w*|horarios?|dia|periodo|semana|sabado)\b/u;
const greeting = /\b(?:oi|oie|ola|bom dia|boa tarde|boa noite|tudo bem)\b/gu;
const spokenDay = /\b(?:(?:dia )?\d{1,2}\/\d{1,2}(?:\/\d{4})?|dia \d{1,2}|hoje|hj|amanha|domingo)\b/gu;
const spokenTime = /\b(?:(?:as )?(\d{1,2})(?:h(\d{2})?|:(\d{2})(?: ?h(?:rs?)?)?| ?hrs?| ?hs| horas?)|as (\d{1,2}))(?![\d:/])\b/gu;
/** Sobrar qualquer outra palavra (recusa, preço, condição) devolve a conversa ao fluxo normal. */
const dayRequestWords = /^(?:a|o|as|no|na|em|de|da|do|e|pra|para|pela|sim|ok|entao|dia|periodo|parte|manha|tarde|noite|pode|poderia|posso|podemos|consigo|quero|queria|gostaria|prefiro|ir|vir|ser|seria|possivel|tem|teria|teriam|ha|horarios?|vagas?|disponivel|disponibilidade|voces?|vcs?|atendem?|atendimento|abrem?|funcionam?|clinica|alice|agendar|marcar|avaliacao|minha|uma|por|favor)$/u;

/** Dia fechado não tem horário na grade: a resposta era barrada e a Alice perguntava o dia outra vez. */
function sbcClosedDayOffer(messages: readonly Message[], now: Date) {
  const teamIndex = messages.findLastIndex(message => message.fromMe);
  const team = messages[teamIndex];
  const pending = messages.slice(teamIndex + 1);
  if (!recentAlice(team, now) || !schedulingSubject.test(normalize(team.body)) || !pending.length || pending.length > 3
    || pending.some(message => message.type && message.type !== 'text' || !recent(message, now)
      || message.quotedMessageId && message.quotedMessageId !== team.messageId)) return null;
  const text = normalize(normalizeEvaluationDate(pending.map(message => message.body).join(' '))).replace(greeting, ' ');
  const days = text.match(spokenDay) || [];
  const withoutDay = text.replace(spokenDay, ' ');
  const times = [...withoutDay.matchAll(spokenTime)];
  const spokenPeriods = withoutDay.match(/\b(?:manha|tarde|noite)\b/gu) || [];
  if (days.length !== 1 || times.length > 1 || spokenPeriods.length > 1
    || !withoutDay.replace(spokenTime, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean).every(word => dayRequestWords.test(word))) return null;
  const source = pending.at(-1)!;
  const date = new Date(`${saoPauloDateKey(source.timestamp || now)}T12:00:00-03:00`);
  if (days[0] === 'amanha') date.setUTCDate(date.getUTCDate() + 1);
  else if (days[0] === 'domingo') date.setUTCDate(date.getUTCDate() + (7 - date.getUTCDay()) % 7);
  const key = /\d/u.test(days[0]) ? requestedDate({ ...source, body: days[0] }, now)?.key : saoPauloDateKey(date);
  if (!key || key < saoPauloDateKey(now) || sbcAttendanceHoursOn(key, new Date(`${key}T12:00:00Z`).getUTCDay())) return null;
  // "Qual dia funciona à tarde?" seguido de "amanhã" continua sendo um pedido para a tarde.
  const asked = [...new Set((normalize(team.body).match(/[^.!?]+\?/gu)?.at(-1) || '').match(/\b(?:manha|tarde|noite)\b/gu))];
  const spokenPeriod = spokenPeriods[0] ?? (!times.length && asked.length === 1 ? asked[0] : null);
  const period = spokenPeriod ? periods[spokenPeriod] : null;
  const [, hour, compact, colon, bare] = times[0] || [];
  const time = times.length ? `${(hour || bare).padStart(2, '0')}:${compact || colon || '00'}` : null;
  for (let offset = 1; offset <= 10; offset++) {
    const next = new Date(Date.parse(`${key}T12:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
    const all = sbcEvaluationOptionsOn(next, now);
    const open = all.filter(slot => !period || evaluationSlotPeriod(slot.slice(11)) === period);
    const same = open.filter(slot => slot.endsWith(`T${time}`));
    if (open.length) return dayOffer(next, same.length ? same : suggestedTimes(open, period), SBC_CLOSED_DAY);
  }
  return null;
}

export function sbcRequestedEvaluationOffer(messages: readonly Message[], now: Date, availableSlots?: readonly string[]) {
  return requestedEvaluationOffer(messages, now, availableSlots) ?? (availableSlots ? null : sbcSpokenDayOffer(messages, now) ?? sbcClosedDayOffer(messages, now));
}

function requestedEvaluationOffer(messages: readonly Message[], now: Date, availableSlots?: readonly string[]) {
  const teamIndex = messages.findLastIndex(message => message.fromMe);
  const team = messages[teamIndex];
  const pending = messages.slice(teamIndex + 1);
  if (!availableSlots && pending.length > 0 && pending.length <= 3 && recentAlice(team, now)
    && /\b(?:avaliacao|agendar|reagendar|horarios?|dia em janeiro)\b/u.test(normalize(team.body))
    && pending.every(m => (!m.type || m.type === 'text') && recent(m, now) && (!m.quotedMessageId || m.quotedMessageId === team.messageId))) {
    const slots = sbcJanuaryOptions(pending.map(m => m.body).join(' '), now);
    if (slots?.length) return { ...formatEvaluationOptions(slots), day: null };
  }
  const window = sbcEvaluationTimeWindow(messages, now, availableSlots);
  if (window) {
    if (!window.slot) return { day: window.day, slots: [], body: SBC_NO_TIME_IN_WINDOW };
    if (!window.asks) return null;
    const time = window.slot.slice(11).replace(':', 'h').replace(/h00$/u, 'h');
    const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'UTC' }).format(new Date(window.day + 'T12:00:00Z'));
    return { day: window.day, slots: [window.slot], body: `Para ${weekday}, ${window.day.split('-').reverse().join('/')}, posso agendar sua avaliação às ${time}. Pode ser?` };
  }
  const preference = sbcEvaluationPreferenceOffer(messages, now, availableSlots);
  if (preference) return { ...preference, day: null };
  const latest = messages.at(-1);
  if (!latest || latest.fromMe || latest.type && latest.type !== 'text' || !recent(latest, now)) return null;
  if (!schedulingQuestion(team, now) || latest.quotedMessageId && latest.quotedMessageId !== team.messageId) return null;

  const first = isFirstEvaluationHourInquiry(latest.body);
  const dayQuestion = normalize(team.body).match(asksOnlyForDay);
  let dateSource: Message = latest;
  if (first) {
    if (pending.length === 2) dateSource = pending[0];
    else if (pending.length === 1 && teamIndex >= 2 && (schedulingQuestion(messages[teamIndex - 2], now)
      || asksForPeriodOnDay.test(normalize(team.body)))) {
      dateSource = messages[teamIndex - 1];
    } else return null;
  } else if (pending.length !== 1 || !asksForDay.test(normalize(team.body)) && !dayQuestion) return null;

  // Depois de "Qual dia funciona…?", um "23" sozinho é o dia do mês. Vira oferta com data completa, nunca reserva direta.
  const bareDay = !availableSlots && dayQuestion && !first ? normalize(latest.body).match(/^(?:(?:no|pode ser(?: no)?) )?(\d{1,2})[.! ]*$/u)?.[1] : null;
  const date = requestedDate(bareDay ? { ...dateSource, body: `dia ${bareDay}` } : dateSource, now);
  if (!date || dateSource.quotedMessageId && dateSource.quotedMessageId !== (pending.includes(dateSource) ? team.messageId : messages[teamIndex - 2]?.messageId)) return null;
  if (!first && !availableSlots && !bareDay && buildSbcEvaluationOptions(now).some((slot) => slot.startsWith(date.key))) return null;
  const period = date.period ?? (dayQuestion?.[1] ? periods[dayQuestion[1]] : null);
  const open = availableSlots?.filter(slot => slot.startsWith(date.key + 'T')) ?? sbcEvaluationOptionsOn(date.key, now);
  // O horário que a cliente acabou de dizer continua valendo quando só faltava o dia.
  const said = dayQuestion && !first ? parseClockTokens(normalize(messages[teamIndex - 1]?.fromMe === false ? messages[teamIndex - 1].body : '').replace(/\b(\d{1,2})\s*hrs?\b/gu, '$1h')) : null;
  const kept = said?.length === 1 ? open.filter(slot => slot.endsWith(`T${said[0].time}`)) : [];
  const slots = kept.length ? kept : open.filter((slot) => !period || evaluationSlotPeriod(slot.slice(11)) === period)
    .slice(0, first ? 1 : 2);
  if (!slots.length) return null;
  const day = new Date(`${date.key}T12:00:00-03:00`);
  const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'America/Sao_Paulo' }).format(day);
  const label = `${weekday}, ${date.key.split('-').reverse().join('/')}`;
  const time = slots.map((slot) => slot.slice(11).replace(':', 'h').replace(/h00$/u, 'h')).join(' ou ');
  const body = kept.length ? `Para ${label}, posso agendar sua avaliação às ${time}. Pode ser?` : first ? `Para ${label}, o primeiro horário de avaliação é às ${time}. Posso te agendar?`
    : `Para ${label}, posso agendar sua avaliação às ${time}. Qual horário fica melhor?`;
  return { body, slots, day: date.key };
}

export function slotsOnExplicitEvaluationDate(selection: string, source: Message, now: Date) {
  const dates = [...selection.matchAll(/\b(?:(?:dia )?\d{1,2}\/\d{1,2}(?:\/\d{4})?|dia \d{1,2})\b/giu)];
  if (dates.length !== 1) return [];
  const date = requestedDate({ ...source, body: dates[0][0] }, now);
  return date ? sbcEvaluationOptionsOn(date.key, now) : [];
}

/** Além da janela padrão, somente uma oferta de Alice comprovada pela conversa libera o dia pedido. */
export function slotsOnRequestedEvaluationDay(messages: readonly Message[], offer: Message | undefined, now: Date) {
  if (!offer || !offer.timestamp || !recent(offer, now) || offer.respondedBy
    || !/^alice(?: \(automação\))?$/iu.test(offer.respondedByName || '')
    || !['sent', 'delivered', 'read', 'played'].includes(offer.status)) return [];
  const reportedDay = sbcReportedOfferDay(offer.body);
  if (reportedDay) return sbcEvaluationOptionsOn(reportedDay, now);
  if (!offer.body.startsWith('Para sua avaliação, posso oferecer:\n') && !datedOfferBody.test(offer.body)) return [];
  const preceding = messages.slice(0, messages.indexOf(offer));
  const context = sbcRequestedEvaluationOffer(preceding, offer.timestamp);
  if (context?.body !== offer.body) return [];
  return context.day ? sbcEvaluationOptionsOn(context.day, now)
    : context.slots.filter(slot => sbcEvaluationOptionsOn(slot.slice(0, 10), now).includes(slot));
}

/** O ordinal só vale para a lista completa, na ordem exata enviada pela Alice. */
export function sbcOptionByPosition(messages: readonly Message[], offer: Message, answer: string, now: Date) {
  if (!offer.body.startsWith('Para sua avaliação, posso oferecer:\n')) return null;
  const match = normalize(answer).match(/^(?:pode ser )?(?:a )?(primeira|segunda|terceira) opcao[.!]*$/u);
  if (!match) return null;
  const slots = slotsOnRequestedEvaluationDay(messages, offer, now);
  if (!slots.length || formatEvaluationOptions(slots).body !== offer.body) return null;
  const selected = slots[['primeira', 'segunda', 'terceira'].indexOf(match[1])];
  return selected ? selected.slice(0, 10).split('-').reverse().join('/') + ' às ' + selected.slice(11) : null;
}
