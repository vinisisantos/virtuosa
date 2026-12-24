import { nameGivenForEvaluation, SBC_EVALUATION_NAME_QUESTION, SBC_PENDING_NAME_QUESTION } from '#lib/ai-assistant/evaluation-name-reply';
import { buildSbcEvaluationOptions, deriveSbcEvaluationChoice, sbcEvaluationOptionsOn } from '#lib/ai-assistant/sbc-scheduling-policy';
import { chooseRequestedEvaluationSlot, isEvaluationSelectionPhrase, mentionsEvaluationDate,
  offeredWeekdaysMatchDates, readEvaluationRequest } from '#lib/ai-assistant/evaluation-choice-parser';
import { sbcEvaluationTimeWindow } from '#lib/ai-assistant/sbc-evaluation-preferences';
import { saoPauloDateKey } from '#lib/date-filter';
import { evaluationDayRequestText, evaluationReplyBlocksBooking, evaluationTemporalReference, isEvaluationLocationRequest, splitDirectEvaluationReplies, splitEvaluationReply } from '#lib/ai-assistant/evaluation-reply-segments';
import { aliceAutonomyResponseClaimsBooking } from '#lib/ai-assistant/autonomy/policy';
import { evaluationReplyAffirms } from '#lib/ai-assistant/evaluation-confirmation';
import { evaluationRequestedPeriod, evaluationSlotPeriod } from '#lib/ai-assistant/evaluation-offer-policy';
import { isFirstEvaluationHourInquiry, sbcOptionByPosition, slotsOnExplicitEvaluationDate, slotsOnRequestedEvaluationDay } from '#lib/ai-assistant/sbc-requested-evaluation-offer';
import { findQuotedMessage, pointsToQuotedMessage } from '#lib/ai-assistant/quoted-message';
import { resolveSchedulingSlot, schedulingDayKey, type SchedulingState } from '#lib/ai-assistant/scheduling-state';

type Message = { id: string; body: string; fromMe: boolean; status: string; type?: string; audioTranscribed?: boolean;
  respondedBy?: string | null; respondedByName?: string | null; timestamp?: Date; createdAt?: Date;
  messageId?: string; quotedMessageId?: string | null };
const normalize = (text: string) => text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/gu, ' ').trim();

export const SBC_PROCEDURE_QUESTION = 'Já tenho o dia e o horário que você escolheu. Qual procedimento você gostaria de avaliar?';
export const EVALUATION_PROCEDURE_CLARIFICATION = 'Entendi o que você quer melhorar. Para continuar com o horário escolhido, qual é o nome do tratamento que você viu no anúncio?';

export function describesEvaluationGoal(body: string) {
  const goal = normalize(body);
  return !body.includes('?') && /^(?:(?:eu )?(?:quero|busco|gostaria de) )?(?:(?:mais|aumentar o|ganhar) )?(?:preenchimento lateral|volume|contorno|afundamento(?: lateral)?|flacidez|celulite|gordura localizada)(?: (?:e )?(?:volume|contorno|afundamento(?: lateral)?|flacidez|celulite))*$/u.test(goal);
}

export const EVALUATION_PROCEDURE_CONFIRMATION = 'Quero ter certeza do tratamento antes de continuar com o horário escolhido. Qual é o nome dele?';

/** O nome dito pela cliente sem as fórmulas de cortesia. Negativas e dúvidas ficam intactas e não batem com o catálogo. */
export function procedureAnswerName(body: string) {
  return body.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]/gu, ' ').replace(/\s+/gu, ' ').trim()
    .replace(/^(?:(?:oi|ol[áa]|sim|ah|ent[ãa]o|bom dia|boa tarde|boa noite)[,!.\s]+)+/iu, '')
    .replace(/(?:[,.!\s]+(?:por favor|por gentileza|pfv|pf|obrigad[oa]|mesmo))*[,.!\s]*$/iu, '')
    .replace(/^(?:(?:eu )?(?:quero|queria|gostaria(?: de)?|vou querer|prefiro|tenho interesse(?: em)?) )?(?:(?:fazer|avaliar|agendar) )?(?:(?:[ée]|seria) )?(?:(?:s[óo]|apenas) )?(?:(?:(?:a |uma )?avalia[çc][ãa]o )?(?:de|do|da|para|pra|no|na) )?(?:(?:o|a) )?/iu, '');
}

/** Uma resposta curta e sem ressalva pode ser esclarecida uma vez; retirada, saúde, preço ou agenda seguem para revisão. */
export function canConfirmProcedureAnswer(body: string) {
  const text = normalize(body);
  return text.length > 1 && text.length <= 80 && !body.includes('?') && !describesEvaluationGoal(body)
    && !evaluationReplyBlocksBooking(body) && !evaluationTemporalReference.test(text)
    && !/\b(?:valor(?:es)?|precos?|quanto|endereco|onde|atendente|humano|pessoa|equipe)\b/u.test(text);
}

export const SBC_BOOKING_CHOICE_CLARIFICATION = 'Para concluir sua avaliação, me confirme o dia e um único horário que funcione para você 😊';

// Quando a escolha acumulada já tem um dos campos, repetir o pedido inteiro faz
// a cliente responder de novo o que acabou de dizer; pergunta-se só o que falta.
// Sem verbo de registro: "anotei o horário" era lido como anúncio de reserva
// pela trava de agendamento não comprovado, e a resposta nunca saía.
const SBC_EXACT_TIME_QUESTION = 'Qual horário fica melhor para você nesse dia? Me mande uma opção com hora e minutos 😊';
export const SBC_BOOKING_TIME_QUESTION = 'Certo! Para concluir sua avaliação, me confirme um único horário nesse dia 😊';
export const SBC_BOOKING_DAY_QUESTION = 'Certo! Para concluir sua avaliação, me confirme em qual dia você prefere esse horário 😊';

/** O pedido a enviar quando falta escolha: só o campo em branco, ou o pedido inteiro. */
export function sbcBookingChoiceQuestion(state?: SchedulingState | null) {
  if (!state?.offeredSlots.length) return SBC_BOOKING_CHOICE_CLARIFICATION;
  const dayKey = schedulingDayKey(state);
  if (dayKey && !state.time) return SBC_BOOKING_TIME_QUESTION;
  if (state.time && !dayKey) return SBC_BOOKING_DAY_QUESTION;
  return SBC_BOOKING_CHOICE_CLARIFICATION;
}

/** "Sim" a duas ou três horas do mesmo dia não escolhe nenhuma: a pergunta seguinte traz só essas opções. */
export function affirmedOptionsQuestion(state: SchedulingState | null | undefined, replies: readonly string[], now: Date,
  availableSlots?: readonly string[]) {
  const dayKey = state && schedulingDayKey(state);
  if (!dayKey || state.time || !state.offerExpiresAt || state.offerExpiresAt.getTime() <= now.getTime()
    || !replies.length || !replies.every(reply => evaluationReplyAffirms(normalize(reply)))) return null;
  const free = availableSlots ?? sbcEvaluationOptionsOn(dayKey, now);
  const hours = state.offeredSlots.filter(slot => slot.startsWith(dayKey + 'T') && free.includes(slot)
    && (!state.period || evaluationSlotPeriod(slot.slice(11)) === state.period))
    .map(slot => slot.slice(11).replace(':', 'h').replace(/h00$/u, 'h'));
  if (hours.length < 2 || hours.length > 3) return null;
  const weekday = new Date(`${dayKey}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'long', timeZone: 'UTC' });
  return `Para ${weekday}, ${dayKey.split('-').reverse().join('/')}, você prefere ${hours.slice(0, -1).join(', ')} ou ${hours.at(-1)}?`;
}

const PERIOD_LABELS: Record<string, string> = { morning: 'de manhã', afternoon: 'à tarde', evening: 'à noite' };
const dayForPeriodQuestion = (period: string) => `Qual dia da semana funciona para você ${PERIOD_LABELS[period]}?`;
const timeForPeriodQuestion = (period: string) => `Qual horário ${PERIOD_LABELS[period]} funciona para você nesse dia?`;
const periodQuestions = new Set(Object.keys(PERIOD_LABELS).flatMap(period => [dayForPeriodQuestion(period), timeForPeriodQuestion(period)]));

/** Responde a uma escolha parcial persistida sem repetir um campo já preenchido nem a pergunta que acabou de ser feita. */
export function sbcSchedulingChoiceReply(state: SchedulingState | null | undefined, sourceMessageId: string, now: Date,
  lastQuestion?: string | null) {
  if (!state?.offerMessageId || state.filledFromMessageId !== sourceMessageId
    || !state.offerExpiresAt || state.offerExpiresAt.getTime() <= now.getTime()) return null;
  const dayKey = schedulingDayKey(state);
  if (dayKey && state.time) return null;
  const period = state.period && PERIOD_LABELS[state.period] ? state.period : null;
  const asksTime = lastQuestion === SBC_BOOKING_TIME_QUESTION || Boolean(period && lastQuestion === timeForPeriodQuestion(period));
  const question = dayKey ? period && asksTime ? timeForPeriodQuestion(period) : SBC_BOOKING_TIME_QUESTION
    : state.time ? SBC_BOOKING_DAY_QUESTION
      : period ? dayForPeriodQuestion(period) : SBC_BOOKING_CHOICE_CLARIFICATION;
  return question === lastQuestion ? null : question;
}

/** Perguntas que só completam uma escolha em curso: não abrem negociação nova nem renovam a validade da anterior. */
export function asksOnlyMissingBookingChoice(body?: string | null) {
  return isSbcBookingChoiceClarification(body) || body === SBC_EXACT_TIME_QUESTION || periodQuestions.has(body || '');
}

export function isSbcBookingChoiceClarification(body?: string | null) {
  return body === SBC_BOOKING_CHOICE_CLARIFICATION
    || body === SBC_BOOKING_TIME_QUESTION
    || body === SBC_BOOKING_DAY_QUESTION
    || body === 'Para concluir sua avaliação, me confirme o dia e um único horário das opções que te enviei 😊';
}

const day = /(?:(?:na|no|de|neste|nesta|nesse|nessa|este|esta|esse|essa) )?(?:(?:segunda|terca|quarta|quinta|sexta)(?:[ -]feira)?|sabado)/u.source;
const period = /(?:(?:(?:no|nesse|neste) periodo (?:da|de)|durante a|de|da|pela|a) )?(?:manha|tarde|noite)/u.source;
const preference = /(?:(?:eu )?(?:prefiro|nao (?:posso|consigo|da)|so posso)|pode ser|(?:para|pra) mim e melhor)/u.source;
const periodPreference = `(?:${preference} )?${period}`;
const negotiating = new RegExp(`^(?:(?:${preference} )?${day}|${periodPreference}(?: ${day})?|${day} ${periodPreference})$`, 'u');
const periodOnChosenDay = /^(?:qual|que) (?:periodo|horario) (?:(?:fica|ficaria) melhor (?:para|pra) voce(?: (?:fazer|realizar) sua avaliacao)?|voce prefere)(?: (?:nesse|neste) dia)?$/u;
const numericDate = /(?:(?:dia )?\d{1,2}\/\d{1,2}(?:\/\d{4})?|dia \d{1,2})/u.source;
const onlyChosenDate = new RegExp(`^(?:(?:pode ser|prefiro|quero) )?(?:${day}(?: ${numericDate})?|${numericDate}|hoje|hj|amanha)$`, 'u');
const dateAndTime = (text: string) => /\b\d{1,2}\/\d{1,2}\b/u.test(text) && /\b\d{1,2}(?:h|:\d{2}|\s+horas?)/iu.test(text);
const withdrewOffer = (text: string) => /\b(?:nao (?:tenho|temos|ha|existe\w*) mais|nao (?:esta|estao|e|sera).{0,20}disponiv\w*|indisponiv\w*|ja (?:foi preenchid\w*|preencheram)|cancelad\w*|fech(?:ou|ad\w*)|outro dia|outro horario|alterad\w*)\b/u.test(normalize(text));

const unreadVisualAttachment = (message: Message) => !message.fromMe && !message.body.trim()
  && ['image', 'associatedChildMessage'].includes(message.type || '');

function changesOffer(message: Message, offer: Message) {
  if (aliceAutonomyResponseClaimsBooking([message.body])) return true;
  if (withdrewOffer(message.body)) return true;
  const text = normalize(message.body);
  if (/\b\d{1,2}(?:\/\d{1,2}|h(?:\d{2})?|:\d{2}|\s+horas?)\b/u.test(text)) return true;
  const labels = (body: string) => [...body.matchAll(/\b(domingo|segunda|terca|quarta|quinta|sexta|sabado|manha|tarde|noite)(?: ?feira)?\b/gu)].map((match) => match[1]);
  const offeredLabels = new Set(labels(normalize(offer.body)));
  return labels(text).some((reference) => !offeredLabels.has(reference));
}

function authoredByAlice(message: Message): boolean | null {
  if (message.respondedBy) return false;
  if (!message.respondedByName) return null;
  return /^alice(?: automacao)?$/u.test(normalize(message.respondedByName));
}

function offerExpired(offer: Message, reply: Pick<Message, 'timestamp'>, now: Date) {
  if (!offer.timestamp) return false;
  const from = offer.timestamp.getTime();
  const until = (reply.timestamp || now).getTime();
  return !Number.isFinite(from) || !Number.isFinite(until) || from > now.getTime() || until < from
    || until - from >= 24 * 60 * 60_000 || now.getTime() - from >= 24 * 60 * 60_000;
}

export type SchedulingReply = Pick<Message, 'id' | 'body' | 'timestamp' | 'type' | 'quotedMessageId'> & { fromMe?: boolean };
export type SbcSchedulingPrompt = { message: Message | undefined; now: Date };

function asksForTimeOnChosenDay(body: string) {
  return body === SBC_BOOKING_TIME_QUESTION || body === SBC_EXACT_TIME_QUESTION
    || Object.keys(PERIOD_LABELS).some(period => body === timeForPeriodQuestion(period))
    || /^(?:qual|que) horario (?:fica melhor para voce|voce prefere)(?: nesse dia)?$/u.test(normalize(body));
}

function activeSbcReply(prompt: Message | undefined, replies: readonly SchedulingReply[],
  state: SchedulingState | null | undefined, now: Date): prompt is Message {
  const first = replies[0], last = replies.at(-1);
  if (!state?.offerMessageId || !state.offerExpiresAt || state.offerExpiresAt <= now
    || !prompt?.fromMe || authoredByAlice(prompt) !== true || !['sent', 'delivered', 'read', 'played'].includes(prompt.status)
    || (prompt.id !== state.offerMessageId && !asksOnlyMissingBookingChoice(prompt.body))
    || !prompt.timestamp || !first?.timestamp || !last?.timestamp || first.timestamp < prompt.timestamp
    || +last.timestamp - +first.timestamp > 120_000 || offerExpired(prompt, last, now)
    || replies.some(m => m.fromMe || m.type !== 'text' || m.quotedMessageId && m.quotedMessageId !== prompt.messageId)) return false;
  return true;
}

function hourOnChosenDay(state: SchedulingState, number: string, now: Date, minutes = '00') {
  const day = schedulingDayKey(state);
  const time = number.padStart(2, '0') + ':' + minutes;
  if (!day || state.period && evaluationSlotPeriod(time) !== state.period) return null;
  const slot = day + 'T' + time;
  return sbcEvaluationOptionsOn(day, now).includes(slot) ? slot : null;
}

export function sbcTimeAnswer(prompt: Message | undefined, replies: readonly SchedulingReply[]) {
  if (!prompt?.fromMe || authoredByAlice(prompt) !== true || !asksForTimeOnChosenDay(prompt.body)
    || !replies.length || replies.length > 2 || replies.some(m => m.type !== 'text' || m.quotedMessageId)) return null;
  const text = replies.map(m => m.body.trim()).join(' ');
  const match = /^(\d{1,2})(?:[:h](\d{2})|\s*(?:h|horas?))?(?: (?:ou )?(\d{1,2})(?:[:h]\d{2}|\s*(?:h|horas?))?)?\s*(\?*)$/iu.exec(text);
  return match ? { hour: match[3] ? null : match[1], minutes: match[2], question: Boolean(match[4]) } : null;
}

export function clarifySbcTime(answer: NonNullable<ReturnType<typeof sbcTimeAnswer>>, prompt: Message | undefined, replies: readonly SchedulingReply[],
  state: SchedulingState | null, now: Date) {
  if (!state || !activeSbcReply(prompt, replies, state, now) || !schedulingDayKey(state)) return null;
  const slot = answer.hour && hourOnChosenDay(state, answer.hour, now, answer.minutes);
  if (!slot) return prompt.body === SBC_EXACT_TIME_QUESTION ? null : SBC_EXACT_TIME_QUESTION;
  if (!answer.question) return null;
  const date = slot.slice(0, 10).split('-').reverse().join('/');
  const time = slot.slice(11).replace(':', 'h').replace(/h00$/u, 'h');
  return `Posso reservar sua avaliação para ${date} às ${time}?`;
}

// Só a leitura muda. A reserva volta a conferir cada mensagem original dentro da transação.
export function sbcSchedulingParts(prompt: Message | undefined, replies: readonly SchedulingReply[],
  state: SchedulingState | null | undefined, now: Date) {
  const bodies = replies.map(reply => reply.body);
  if (!state || !activeSbcReply(prompt, replies, state, now)) return bodies;
  const text = bodies.map(body => body.trim()).join(' ');
  if (bodies.length === 1 && /^\d{1,2}$/u.test(text) && asksForTimeOnChosenDay(prompt.body)
    && hourOnChosenDay(state, text, now)) return [text + 'h'];
  if (bodies.length === 2 && /^\d{1,2} (?:horas?|h|hs|hrs)[.!]?$/iu.test(text)) {
    return [bodies[0].trim() + 'h'];
  }
  if (bodies.length >= 2 && bodies.length <= 4 && !text.includes('?')
    && negotiating.test(normalize(text)) && bodies.every(body =>
      /^(?:segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|feira|de|da|pela|[aà]|manh[aã]|tarde|noite)$/iu.test(body.trim()))) {
    return [text];
  }
  return bodies;
}

function correspondingDateReply<T extends Message>(dayReply: T, prompt: T, now: Date, latest: T) {
  if (!dayReply || !prompt || dayReply.fromMe || (dayReply.type && dayReply.type !== 'text') || dayReply.quotedMessageId
    || authoredByAlice(prompt) !== true || !['sent', 'delivered', 'read', 'played'].includes(prompt.status)
    || !periodOnChosenDay.test(normalize(prompt.body)) || offerExpired(dayReply, prompt, now) || offerExpired(prompt, latest, now)) return null;
  const date = evaluationDayRequestText(dayReply.body);
  return onlyChosenDate.test(date) ? { message: dayReply, date } : null;
}

/** Uma cortesia citando a localização responde àquela mensagem, mesmo se houver uma oferta anterior. */
export function thanksForQuotedEvaluationAddress(messages: readonly Message[]) {
  const teamIndex = messages.findLastIndex(message => message.fromMe);
  const replies = messages.slice(teamIndex + 1);
  const quotedId = replies.find(message => message.quotedMessageId)?.quotedMessageId;
  if (!quotedId) return false;
  const address = messages.findLast(message => message.fromMe && message.messageId === quotedId);
  if (!address || !['sent', 'delivered', 'read', 'played'].includes(address.status)
    || address.body.includes('?') || dateAndTime(address.body)
    || !/\b(?:endereco|localizacao|(?:clinica|unidade) fica|ficamos n[ao])\b/u.test(normalize(address.body))) return false;
  return replies.every(message => (!message.type || message.type === 'text') && (!message.quotedMessageId || message.quotedMessageId === quotedId)
    && !message.body.includes('?') && /^(?:(?:ok|certo|entendi|ta bom|tudo bem) )?(?:muito )?(?:obrigad[ao]|obg(?:d[ao]?)?)$|^ok$/u.test(normalize(message.body)));
}

type ExchangeOptions = { allowNameReply?: boolean; availableSlots?: readonly string[]; allowHumanOffer?: boolean;
  allowDirectRequest?: boolean; allowNameLocationQuestion?: boolean; state?: SchedulingState | null };

/** "Amanhã" vale a partir do dia em que a cliente escreveu, mesmo que a fila passe da meia-noite. */
export function spokenDateKey(replies: readonly Pick<Message, 'body' | 'timestamp'>[], now: Date) {
  const relative = replies.findLast(message => /\b(?:hoje|hj|amanha)\b/u.test(normalize(message.body)));
  return saoPauloDateKey(relative?.timestamp || now);
}

/**
 * Escolha que só existe somada ao que a cliente disse antes: o dia veio em uma
 * mensagem e o horário em outra, longe demais para `correspondingDateReply`
 * ligar as duas. Exige que uma mensagem do bloco atual tenha alimentado o
 * estado, para nunca reservar a partir de uma escolha velha.
 */
function slotFromState(options: ExchangeOptions, replies: readonly Message[], selections: readonly string[], permitted: readonly string[], now: Date) {
  const state = options.state;
  if (!state?.filledFromMessageId || !replies.some((message) => message.id === state.filledFromMessageId)) return null;
  const slot = resolveSchedulingSlot(state, permitted, now);
  if (!slot) return null;
  // O estado pode ter sido preenchido por um leitor anterior ou por só uma parte
  // da sequência atual. Nunca sobrepor uma data ou hora que a cliente mencionou.
  const choice = readEvaluationRequest(selections, permitted, spokenDateKey(replies, now));
  if (!choice || !choice.dayKey && !choice.time) return null;
  if (choice.dayKey && choice.dayKey !== slot.slice(0, 10) || choice.time && choice.time !== slot.slice(11)) return null;
  return slot;
}

/**
 * Escolha de uma oferta da Alice; sem escolha válida e com `allowDirectRequest`,
 * aceita o dia e horário pedidos diretamente pela cliente nas últimas mensagens.
 */
export function selectSbcSchedulingExchange<T extends Message>(messages: readonly T[], now = new Date(), options: ExchangeOptions = {}) {
  if (thanksForQuotedEvaluationAddress(messages)) return null;
  const history = messages.slice(-30);
  const followups: T[] = [];
  const answers: T[] = [];
  const nameLocationQuestions: string[] = [];
  let procedureAnswer: string | null = null;
  let procedureReference: string | null = null;
  let nameAnswer: string | null = null;
  let choiceTime = now;
  const isNameQuestion = (body?: string) => options.allowNameReply
    && (body === SBC_EVALUATION_NAME_QUESTION || body === SBC_PENDING_NAME_QUESTION);
  while (options.allowDirectRequest) {
    const sideQuestion = history.at(-2);
    const asksLocation = options.allowNameLocationQuestion === true && isNameQuestion(history.at(-3)?.body)
      && sideQuestion && !sideQuestion.fromMe && (!sideQuestion.type || sideQuestion.type === 'text')
      && isEvaluationLocationRequest(sideQuestion.body);
    const questionIndex = history.length - (asksLocation ? 3 : 2);
    const question = history[questionIndex], answer = history.at(-1);
    const clarification = question?.body === EVALUATION_PROCEDURE_CLARIFICATION || question?.body === EVALUATION_PROCEDURE_CONFIRMATION;
    if (!question?.fromMe || !(question.body === SBC_PROCEDURE_QUESTION || clarification || isNameQuestion(question.body))) break;
    if (!answer || answer.fromMe || answer.type && answer.type !== 'text'
      || authoredByAlice(question) !== true || !['sent', 'delivered', 'read', 'played'].includes(question.status)
      || offerExpired(question, answer, now)) return null;
    // Marcar outra mensagem ao dizer o procedimento aponta o tratamento; não desfaz o dia e o horário já escolhidos.
    const quotesAnother = Boolean(answer.quotedMessageId && answer.quotedMessageId !== question.messageId);
    if (quotesAnother && (isNameQuestion(question.body) || !canConfirmProcedureAnswer(answer.body))) return null;
    const replies = history.slice(questionIndex + 1);
    if (question.body === SBC_PROCEDURE_QUESTION || clarification) {
      if (procedureAnswer !== null) {
        const clarified = followups[0]?.body === EVALUATION_PROCEDURE_CLARIFICATION ? describesEvaluationGoal(answer.body)
          : followups[0]?.body === EVALUATION_PROCEDURE_CONFIRMATION && canConfirmProcedureAnswer(answer.body);
        if (clarification || !clarified) return null;
      } else {
        if (clarification && history.at(-4)?.body !== SBC_PROCEDURE_QUESTION) return null;
        procedureAnswer = answer.body.trim();
        if (quotesAnother && pointsToQuotedMessage(answer.body)) procedureReference = quotedTeamText(answer, messages);
      }
    } else {
      if (nameAnswer !== null) return null;
      nameAnswer = nameGivenForEvaluation([question, ...replies], now, { allowLocationQuestion: Boolean(asksLocation) });
      if (!nameAnswer) return null;
      if (asksLocation) nameLocationQuestions.unshift(sideQuestion.body);
    }
    followups.unshift(question);
    answers.unshift(...replies);
    history.splice(questionIndex);
    const selectedAt = history.at(-1)?.timestamp;
    if (!selectedAt) return null;
    choiceTime = selectedAt;
  }
  const exchange = resolveSlot(history, choiceTime, options);
  if (!exchange) return null;
  const last = answers.at(-1);
  if (!last) return { ...exchange, procedureAnswer, procedureReference, nameAnswer };
  if (!exchange.slot || offerExpired(exchange.offer, last, now) || offerExpired(exchange.reply, last, now)
    || !(options.availableSlots ?? sbcEvaluationOptionsOn(exchange.slot.slice(0, 10), now)).includes(exchange.slot)) return null;
  return { ...exchange, reply: last, replies: [...exchange.replies, ...answers],
    continuationMessages: [...exchange.continuationMessages, ...followups],
    pendingQuestions: [...exchange.pendingQuestions, ...nameLocationQuestions], procedureAnswer, procedureReference, nameAnswer };
}

/** Texto da mensagem da clínica que a resposta marcou, se chegou à cliente. */
function quotedTeamText(answer: Message, messages: readonly Message[]) {
  const quoted = findQuotedMessage(answer, messages);
  return quoted?.fromMe && (!quoted.type || quoted.type === 'text')
    && ['sent', 'delivered', 'read', 'played'].includes(quoted.status) ? quoted.body : null;
}

function resolveSlot<T extends Message>(messages: readonly T[], now: Date, options: ExchangeOptions) {
  if (options.allowDirectRequest && !options.availableSlots) {
    const quoted = selectQuotedCustomerChoice(messages, now);
    if (quoted) return quoted;
  }
  const window = options.allowDirectRequest && sbcEvaluationTimeWindow(messages, now, options.availableSlots);
  if (window) {
    if (!window.slot || window.asks) return null;
    return { offer: window.pending[0], reply: window.pending[window.pending.length - 1], replies: window.pending,
      slot: window.slot, continuationMessages: window.context, pendingQuestions: window.location.map(message => message.body), asksEvaluationCost: false };
  }
  // A resposta ao pedido de hora pertence ao dia escolhido, mesmo se outra data foi oferecida antes.
  if (options.allowDirectRequest && !options.availableSlots && options.state?.dayKey) {
    const index = messages.findLastIndex(m => m.fromMe);
    const prompt = messages[index];
    const replies = messages.slice(index + 1);
    if (prompt && asksForTimeOnChosenDay(prompt.body) && activeSbcReply(prompt, replies, options.state, now)) {
      const answer = sbcTimeAnswer(prompt, replies);
      if (answer && (answer.question || !answer.hour)) return null;
      const direct = selectDirectRequestExchange(messages, now, null, options);
      return direct?.slot.startsWith(options.state.dayKey + 'T') ? direct : null;
    }
  }
  const offered = selectOfferedExchange(messages, now, options);
  if (offered?.slot || !options.allowDirectRequest) return offered;
  const direct = selectDirectRequestExchange(messages, now, offered, options);
  if (direct || !offered) return direct;
  // Só após testar o pedido direto podemos descartar a oferta. Até aqui ela
  // ainda pode fornecer o dia de uma resposta curta após um esclarecimento.
  const replies = messages.slice(messages.findLastIndex(message => message.fromMe) + 1);
  const parsed = splitDirectEvaluationReplies(replies.map(message => message.body));
  if (replies.some(message => mentionsEvaluationDate(message.body))
    || parsed.selections.some(part => !isEvaluationSelectionPhrase(part))) return null;
  return offered;
}

function selectQuotedCustomerChoice<T extends Message>(messages: readonly T[], now: Date) {
  const reply = messages.at(-1);
  if (!reply || reply.fromMe || !reply.quotedMessageId || reply.type && reply.type !== "text"
    || !/^(?:esse|essa|isso|esse mesmo|essa mesma|sim|pode ser)$/u.test(normalize(reply.body))) return null;
  const index = messages.findLastIndex(message => message.messageId === reply.quotedMessageId);
  const offer = messages[index];
  if (!offer || offer.fromMe || !offer.timestamp || offer.type && offer.type !== "text" || offerExpired(offer, reply, now)) return null;
  const request = offer.body.match(/^\s*(?:vamos colocar|pode (?:ser|agendar)|quero (?:marcar|agendar))\s+(dia \d{1,2}(?:\/\d{1,2}(?:\/\d{4})?)?\s+[àa]s\s+\d{1,2}(?:h\d{0,2}|:\d{2}|\s+horas?))(?:[, ]+vou tentar ir)?[.!? ]*$/iu)?.[1];
  if (!request) return null;
  const continuationMessages = messages.slice(index + 1, -1);
  if (continuationMessages.some(message => message.fromMe
    ? authoredByAlice(message) !== true || !/^(?:qual dia e periodo ficam melhores|para concluir sua avaliacao me confirme o dia)/u.test(normalize(message.body))
    : !/^pode ser$/u.test(normalize(message.body)))) return null;
  const slots = slotsOnExplicitEvaluationDate(request, offer, now);
  const slot = chooseRequestedEvaluationSlot([request], slots, saoPauloDateKey(offer.timestamp));
  return slot ? { offer, reply, replies: [reply], slot, continuationMessages, pendingQuestions: [], asksEvaluationCost: false } : null;
}

/** A primeira mensagem do pedido ocupa o lugar da oferta na lease e no registro da reserva. */
function selectDirectRequestExchange<T extends Message>(messages: readonly T[], now: Date,
  offered: ReturnType<typeof selectOfferedExchange<T>>, options: ExchangeOptions) {
  const availableSlots = options.availableSlots;
  const recent = messages.slice(-30);
  const reply = recent.at(-1);
  if (!reply || reply.fromMe) return null;
  const lastTeamIndex = recent.findLastIndex((message) => message.fromMe);
  const lastTeam = recent[lastTeamIndex];
  const burst = recent.slice(lastTeamIndex + 1);
  if (burst.length > 8 || burst.some((message) => !unreadVisualAttachment(message)
    && ((message.type && message.type !== 'text' && !message.audioTranscribed) || !message.body.trim()))) return null;
  const replies = burst.filter((message) => message.body.trim());
  const parsed = splitDirectEvaluationReplies(availableSlots ? replies.map(message => message.body)
    : sbcSchedulingParts(lastTeam, burst, options.state, now));
  if (!replies.length || parsed.blocked) return null;
  const asksMissing = Boolean(lastTeam) && authoredByAlice(lastTeam) === true && asksOnlyMissingBookingChoice(lastTeam.body);
  const dateOffer = isSbcBookingChoiceClarification(lastTeam?.body) ? offered?.offer : lastTeam;
  const stateDaySlots = options.state?.dayKey ? sbcEvaluationOptionsOn(options.state.dayKey, now) : [];
  const permitted = availableSlots ?? [...new Set([...buildSbcEvaluationOptions(now), ...stateDaySlots, ...slotsOnRequestedEvaluationDay(recent, dateOffer, now),
    ...slotsOnExplicitEvaluationDate(parsed.selections.join(' '), replies[0], now)])];
  const dateKeys = [...new Set(permitted.map((slot) => slot.slice(0, 10)))];
  if (replies.some((message) => message.quotedMessageId && message.quotedMessageId !== dateOffer?.messageId
    && !(asksMissing && message.quotedMessageId === lastTeam.messageId))) return null;
  const dates = dateOffer && authoredByAlice(dateOffer) === true && !offerExpired(dateOffer, reply, now)
    && ['sent', 'delivered', 'read', 'played'].includes(dateOffer.status) && dateAndTime(dateOffer.body)
    && !withdrewOffer(dateOffer.body) && !aliceAutonomyResponseClaimsBooking([dateOffer.body])
    && offeredWeekdaysMatchDates(dateOffer.body, dateKeys)
    ? [...dateOffer.body.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)] : [];
  // Datas diferentes nunca viram uma opção única por uma delas ter saído da grade.
  const offeredDays = dates.length === 1 ? dateKeys.filter((key) => {
    const [, day, month, year] = dates[0];
    return key.slice(5) === `${month.padStart(2, '0')}-${day.padStart(2, '0')}` && (!year || key.startsWith(year));
  }) : [];
  const offeredDayKey = offeredDays.length === 1 ? offeredDays[0] : null;
  const today = spokenDateKey(replies, now);
  let slot = chooseRequestedEvaluationSlot(parsed.selections, permitted, today, offeredDayKey);
  let continuationMessages = dateOffer && offeredDayKey ? recent.slice(recent.indexOf(dateOffer), lastTeamIndex + 1) : [];
  if (!slot && !offeredDayKey) {
    const dateReply = correspondingDateReply(recent[lastTeamIndex - 1], lastTeam, now, reply);
    if (dateReply) {
      const chosenAt = dateReply.message.timestamp || now;
      const candidate = chooseRequestedEvaluationSlot([dateReply.date, ...parsed.selections],
        availableSlots ?? [...buildSbcEvaluationOptions(chosenAt), ...slotsOnExplicitEvaluationDate(dateReply.date, dateReply.message, chosenAt)],
        saoPauloDateKey(chosenAt));
      if (candidate && (availableSlots ?? sbcEvaluationOptionsOn(candidate.slice(0, 10), now)).includes(candidate)) slot = candidate;
      continuationMessages = [dateReply.message, lastTeam];
    }
  }
  if (!slot) slot = slotFromState(options, replies, parsed.selections, permitted, now);
  if (!slot || slot.slice(11) === parsed.rejectedTime) return null;
  return { offer: replies[0], reply, replies, slot, continuationMessages,
    pendingQuestions: parsed.questions, asksEvaluationCost: parsed.asksEvaluationCost };
}

/** Mantém a última entrada como âncora da lease, mesmo quando o aceite veio antes da saudação/pergunta. */
function selectOfferedExchange<T extends Message>(messages: readonly T[], now: Date, options: ExchangeOptions) {
  const recent = messages.slice(-30);
  const reply = recent.at(-1);
  if (!reply || reply.fromMe) return null;
  const offerIndex = recent.findLastIndex((message) => message.fromMe && dateAndTime(message.body)
    && !aliceAutonomyResponseClaimsBooking([message.body]));
  const offer = recent[offerIndex];
  if (!offer || (!options.allowHumanOffer && authoredByAlice(offer) !== true) || offerExpired(offer, reply, now)) return null;
  const continuation = recent.slice(offerIndex + 1);
  const continuationOutputs = continuation.filter((message) => message.fromMe);
  if (continuationOutputs.some((message) => authoredByAlice(message) !== true || changesOffer(message, offer)
    || !['sent', 'delivered', 'read', 'played'].includes(message.status))) return null;
  const lastTeamIndex = recent.findLastIndex((message) => message.fromMe);
  const continuationMessages = recent.slice(offerIndex + 1, lastTeamIndex + 1);
  const clarificationIndex = recent.findLastIndex((message, index) => index > offerIndex && message.fromMe
    && authoredByAlice(message) === true && isSbcBookingChoiceClarification(message.body));
  // O esclarecimento encerra o aceite ambíguo, sem renovar a oferta, sua validade ou sua autoria.
  const replyStart = Math.max(offerIndex + 1, clarificationIndex + 1);
  // Uma pergunta sobre fotos não invalida a oferta; renegociar o período antes
  // de uma resposta da Alice exige que ela envie uma nova oferta inequívoca.
  if (recent.slice(replyStart, lastTeamIndex).some((message) => !message.fromMe
    && (evaluationTemporalReference.test(normalize(message.body)) || evaluationReplyBlocksBooking(message.body)))) return null;
  const replies = recent.slice(replyStart).filter((message) => !message.fromMe);
  if (replies.length > 8) return null;
  // Foto sem legenda não muda a escolha; a Alice não a interpreta e a dúvida em texto segue para depois da reserva.
  const hasUnsupportedContent = replies.some((message) => !unreadVisualAttachment(message)
    && ((message.type && message.type !== 'text' && !message.audioTranscribed) || !message.body.trim()));
  const position = !options.availableSlots && options.allowDirectRequest && continuation.length === 1
    ? sbcOptionByPosition(recent, offer, reply.body, now) : null;
  const parsed = replies.map((message) => ({ message, segments: splitEvaluationReply(position || message.body) }));
  const selectionBody = parsed.flatMap(({ segments }) => segments.selections).join(' ');
  if (!selectionBody && !replies.some((message) => /\b(?:sim|pode|ok|certo|combinado|confirmo|fechado|prefiro|quero|primeiro horario|segunda|terca|quarta|quinta|sexta|sabado)\b|\b\d/u.test(normalize(message.body)))) return null;
  const conflictingQuote = parsed.some(({ message, segments }) => segments.selections.length
    && message.quotedMessageId && message.quotedMessageId !== offer.messageId
    && message.quotedMessageId !== recent[clarificationIndex]?.messageId);
  const slot = hasUnsupportedContent || conflictingQuote || parsed.some(({ segments }) => segments.blocked) ? null
    : deriveSbcEvaluationChoice({ offer, reply: { ...reply, body: selectionBody }, now,
      availableSlots: options.availableSlots,
      requestedDaySlots: !options.availableSlots && options.allowDirectRequest ? slotsOnRequestedEvaluationDay(recent, offer, now) : undefined });
  // Escolher um dia ou recusar um período pede opções, não revisão de uma reserva.
  const currentText = recent.slice(lastTeamIndex + 1).map((message) => message.body).join(' ');
  if (!slot && !hasUnsupportedContent && (isFirstEvaluationHourInquiry(currentText) || evaluationRequestedPeriod(currentText)
    || !currentText.includes('?') && negotiating.test(normalize(currentText)))) return null;
  const currentIds = new Set(recent.slice(lastTeamIndex + 1).map((message) => message.id));
  const currentParsed = parsed.filter(({ message }) => currentIds.has(message.id));
  return { offer, reply, replies, slot, continuationMessages,
    pendingQuestions: currentParsed.flatMap(({ segments }) => segments.questions),
    asksEvaluationCost: currentParsed.some(({ segments }) => segments.asksEvaluationCost) };
}
