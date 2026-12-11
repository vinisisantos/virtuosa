import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSbcEvaluationOptions, deriveSbcEvaluationChoice } from '../src/lib/ai-assistant/sbc-scheduling-policy.ts';
import { selectSbcSchedulingExchange, SBC_BOOKING_CHOICE_CLARIFICATION, thanksForQuotedEvaluationAddress } from '../src/lib/ai-assistant/sbc-scheduling-exchange.ts';
import { sbcOutOfHoursReply } from '../src/lib/ai-assistant/autonomy/out-of-hours.ts';

const now = new Date('2026-11-09T15:00:00Z');
const offer = (body) => ({ body, fromMe: true, status: 'delivered' });
const reply = (body) => ({ body, fromMe: false, status: 'received' });

test('primeiro horário refere-se à primeira hora ofertada de um dia, não à primeira vaga ainda no futuro', () => {
  const pick = (text, answer, clock = now) => deriveSbcEvaluationChoice({ offer: offer(text), reply: reply(answer), now: clock });
  const range = '14/11/2026 temos horários a partir das 8h até às 13h. Alguma preferência?';
  assert.equal(pick(range, 'Primeiro horário'), '2026-11-14T08:00');
  assert.equal(pick(range, '10h30'), '2026-11-14T10:30');
  for (const answer of ['não quero o primeiro horário', 'tem o primeiro horário?', 'se der no primeiro horário', 'primeiro horário ou 10h', 'pode ser']) {
    assert.equal(pick(range, answer), null, answer);
  }
  assert.equal(pick(range, 'o primeiro horário', new Date('2026-11-14T11:15Z')), null);
  const options = 'Opções: 11/11 às 14h ou 13h e 14/11 às 9h ou 8h.';
  assert.equal(pick(options, 'primeiro horário'), null);
  assert.equal(pick(options, 'sábado no primeiro horário'), '2026-11-14T08:00');
});

test('escolhe quarta às 14h entre três dias realmente oferecidos, sem inventar data', () => {
  const offered = offer('Aqui vão algumas opções à tarde\n09/11 (segunda) às 14h\n10/11 (terça) às 14h\n11/11 (quarta) às 14h\nQual delas fica melhor pra você?');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('quarta às 14h'), now }), '2026-11-11T14:00');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('às 14h'), now }), null);
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('quinta às 14h'), now }), null);
});

test('não agenda aceite de uma oferta cujo dia da semana contradiz a data', () => {
  const inconsistent = offer('Na quarta (12/11) à noite temos horários às 19h ou 19h30. Qual fica melhor para você?');
  assert.equal(deriveSbcEvaluationChoice({ offer: inconsistent, reply: reply('19h30'), now }), null);
});

const message = (id, body, fromMe) => ({ id, body, fromMe, status: fromMe ? 'delivered' : 'received', type: 'text',
  ...(fromMe ? { respondedByName: 'Alice', respondedBy: null } : {}) });

test('somente em 05/12 a grade bloqueia 13h e oferece 12h30 quando a cliente pede 13h', () => {
  const today = new Date('2026-12-01T19:17:00Z');
  const offer = message('offer', 'Para sábado, 05/12, tenho horários de avaliação às 8h, 9h ou 10h.', true);
  const source = message('reply', 'Sábado às 13h', false);
  const context = { messages: [offer, source], source, prompt: { UNIDADE: 'SBC' } };
  assert.equal(selectSbcSchedulingExchange(context.messages, today, { allowDirectRequest: true })?.slot ?? null, null);
  const alternative = sbcOutOfHoursReply(context, today);
  assert.match(alternative, /05\/12\/2026.+12h30/);
  const alternativeOffer = message('alternative', alternative, true);
  assert.equal(selectSbcSchedulingExchange([alternativeOffer, message('accept', 'Pode ser', false)], today)?.slot, '2026-12-05T12:30');
  const nextWeek = new Date('2026-12-08T19:17:00Z');
  assert.ok(buildSbcEvaluationOptions(nextWeek).includes('2026-12-12T13:00'));
  assert.equal(sbcOutOfHoursReply({ ...context, messages: [{ ...offer, body: offer.body.replace('05/12', '12/12') }, source] }, nextWeek), null);
});

test('reserva o dia pedido com ponto fora da lista semanal e preserva a trava de datas ambíguas', () => {
  const clock = new Date('2026-11-30T13:26:30Z');
  const prompt = message('offer', 'Quer agendar sua avaliação gratuita? Qual dia funciona melhor?', true);
  const incoming = (body) => message('reply', body, false);
  for (const body of ['Pode ser dia 8.12 as 15:30 se possível', 'Pode ser dia 8/12 às 15h30?']) {
    assert.equal(selectSbcSchedulingExchange([prompt, incoming(body)], clock, { allowDirectRequest: true })?.slot,
      '2026-12-08T15:30', body);
  }
  for (const body of ['Pode ser dia 8.12 as 15:30 ou dia 9.12 às 15h30?', 'Dia 8.12 às 15:30, mas ainda vou ver',
    'Dia 8.12 às 21h', 'Dia 8.12 às 15h30, estou grávida', 'Posso dia 08/02/2027 às 15h30?']) {
    assert.equal(selectSbcSchedulingExchange([prompt, incoming(body)], clock, { allowDirectRequest: true })?.slot ?? null, null, body);
  }
});

test('aproveita o aceite exato entre a pergunta de localização e o agradecimento', () => {
  const clock = new Date('2026-11-30T18:45:12Z');
  const offer = message('offer', '03/12/2026 (quinta-feira) temos 16h, 17h ou 18h30. Qual horário fica melhor?', true);
  const prompt = message('ask', SBC_BOOKING_CHOICE_CLARIFICATION, true);
  const place = message('place', 'Vcs ficam próximos a Av Redenção, né?', false);
  const choice = message('choice', 'Dia 3 as 16 horas.', false);
  const thanks = message('thanks', '🙏❤️', false);
  const messages = [offer, prompt, place, choice, thanks];
  const exchange = selectSbcSchedulingExchange(messages, clock, { allowDirectRequest: true });
  assert.equal(exchange?.slot, '2026-12-03T16:00');
  assert.equal(exchange?.reply.id, 'thanks');
  assert.deepEqual(exchange?.pendingQuestions, [place.body]);
  const declined = selectSbcSchedulingExchange([...messages, message('stop', 'Não posso mais', false)],
    clock, { allowDirectRequest: true });
  assert.equal(declined?.slot ?? null, null);
});

test('recupera o sábado datado por extenso e entende as 8 da manhã', async () => {
  const { sbcRequestedEvaluationOffer } = await import('../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts');
  const clock = new Date('2026-11-26T12:15:45Z');
  const preferred = message('day', 'Sábado\nSó que esse sábado, não consigo só dia 5 de dezembro', false);
  const period = { ...message('period', 'Qual período do sábado fica melhor para você fazer sua avaliação?', true), messageId: 'period-id' };
  const ask = { ...message('ask', 'Qual o primeiro horário', false), quotedMessageId: 'period-id' };
  const intro = message('intro', 'Você prefere vir durante a semana ou no sábado?', true);
  assert.deepEqual(sbcRequestedEvaluationOffer([intro, preferred, period, ask], clock)?.slots, ['2026-12-05T08:00']);
  const direct = message('direct', 'Sábado 5 dezembro ás 8 da manhã', false);
  assert.equal(selectSbcSchedulingExchange([period, direct], clock, { allowDirectRequest: true })?.slot, '2026-12-05T08:00');
  assert.equal(selectSbcSchedulingExchange([period, { ...direct, body: 'Sexta 5 dezembro às 8 da manhã' }], clock,
    { allowDirectRequest: true })?.slot ?? null, null);
});

test('retoma dia 8 fora da semana corrente e só reserva o primeiro horário quando a cliente aceita', async () => {
  const { sbcRequestedEvaluationOffer } = await import('../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts');
  const clock = new Date('2026-11-30T12:32:25Z');
  const at = (item, seconds) => ({ ...item, timestamp: new Date(+clock + seconds * 1000) });
  const askDay = at(message('earlier', 'Qual dia e período ficam melhores para você fazer sua avaliação?', true), -110);
  const chosenDay = at(message('day', 'Dia 8', false), -93);
  const repeated = at(message('repeat', askDay.body, true), -48);
  const first = at(message('first', 'Qual o primeiro horário', false), -36);
  const discussion = [askDay, chosenDay, repeated, first];
  assert.deepEqual(sbcRequestedEvaluationOffer([askDay, chosenDay], clock)?.slots, ['2026-12-08T10:00', '2026-12-08T10:30']);
  const open = sbcRequestedEvaluationOffer(discussion, clock);
  assert.deepEqual(open?.slots, ['2026-12-08T10:00']);
  assert.match(open?.body, /terça-feira, 08\/12\/2026.*10h/u);
  assert.equal(selectSbcSchedulingExchange(discussion, clock, { allowDirectRequest: true })?.slot ?? null, null);
  const sent = at(message('opening', open.body, true), 0);
  const accept = at(message('accept', 'Pode ser', false), 20);
  assert.equal(selectSbcSchedulingExchange([...discussion, sent, accept], at(accept, 25).timestamp, { allowDirectRequest: true })?.slot,
    '2026-12-08T10:00');
  assert.equal(selectSbcSchedulingExchange([...discussion, sent, { ...accept, body: 'Ainda vou ver' }], at(accept, 25).timestamp,
    { allowDirectRequest: true })?.slot ?? null, null);
  assert.equal(selectSbcSchedulingExchange([sent, accept], at(accept, 25).timestamp,
    { allowDirectRequest: true })?.slot ?? null, null);
  assert.equal(sbcRequestedEvaluationOffer([askDay, { ...chosenDay, body: 'Dia 8 ou dia 9' }, repeated, first], clock), null);
  assert.equal(sbcRequestedEvaluationOffer([askDay, chosenDay, { ...repeated, respondedBy: 'human' }, first], clock), null);
  assert.equal(sbcRequestedEvaluationOffer([askDay, chosenDay, repeated, { ...first, body: 'Qual o primeiro horário? Estou grávida' }], clock), null);
});
test('preferência só pelo sábado com vários horários mantém o diálogo, sem gravar nem escalar', () => {
  const offered = message('offer', 'Sábado 14/11 temos horários das 8h às 13h.', true);
  assert.equal(selectSbcSchedulingExchange([offered, message('reply', 'Prefiro sábado', false)], now), null);
});
test('recusar a manhã deste sábado é negociação; só agenda após aceitar uma alternativa da grade', () => {
  const offered = message('am', 'Temos horários disponíveis no sábado, 14/11/2026. Você prefere de manhã cedo (8h, 8h30 ou 9h) ou um pouco mais tarde (9h30, 10h ou 10h30)?', true);
  for (const replies of [
    ['eu não posso no periodo da manhã', 'neste sábado'],
    ['Neste sábado, não consigo de manhã.'],
    ['não dá de manhã nesse sábado'],
    ['prefiro à tarde no sábado'],
  ]) {
    assert.equal(selectSbcSchedulingExchange([offered, ...replies.map((text, i) => message(String(i), text, false))], now), null, replies.join(' / '));
  }
  const grid = buildSbcEvaluationOptions(now);
  assert.ok(['12:30', '13:00'].every(time => grid.includes('2026-11-14T' + time)));
  assert.ok(!grid.includes('2026-11-14T13:30'));
  const alternative = message('new', 'No sábado, 14/11/2026, temos 12h30 ou 13h. Qual horário você prefere?', true);
  const history = [offered, message('reject', 'Não posso de manhã neste sábado', false), alternative];
  assert.equal(selectSbcSchedulingExchange([...history, message('pick', 'As 13h', false)], now)?.slot, '2026-11-14T13:00');
  for (const unsafe of ['13h ou 12h30', '13h, mas estou grávida', 'não quero mais sábado']) {
    const result = selectSbcSchedulingExchange([...history, message('change', unsafe, false)], now);
    assert.ok(result && result.slot === null, unsafe);
  }
});
test('oferta de sábado com só um horário não transforma negativa, pergunta ou ressalva em aceite', () => {
  const offered = message('offer', 'No sábado, 14/11/2026, temos um horário às 13h. Pode ser?', true);
  const respond = (...texts) => selectSbcSchedulingExchange([offered, ...texts.map((t, i) => message(String(i), t, false))], now);
  assert.equal(respond('pode ser sábado')?.slot, '2026-11-14T13:00');
  for (const texts of [['não posso neste sábado'], ['não posso de manhã neste sábado'], ['não posso de manhã', 'neste sábado']]) {
    assert.equal(respond(...texts), null, texts.join(' / '));
  }
  for (const texts of [['pode ser sábado?'], ['pode ser sábado', 'mas estou grávida'], ['pode ser sábado, mas não às 13h']]) {
    assert.equal(respond(...texts)?.slot, null, texts.join(' / '));
  }
});
test('une saudação e escolha mantendo a oferta enviada e a última entrada como origem', () => {
  const messages = [
    message('offer', 'Na quarta-feira (11/11) temos horários disponíveis a partir das 13h. Você prefere 13h, 13h30 ou 14h?', true),
    message('greeting', 'Bom dia', false), message('choice', 'As 14 horas', false),
  ];
  const result = selectSbcSchedulingExchange(messages, now);
  assert.equal(result?.slot, '2026-11-11T14:00');
  assert.equal(result?.offer, messages[0]);
  assert.equal(result?.reply, messages[2]);
});

test('preserva escolha anterior à dúvida sobre avaliação gratuita sem usar pergunta como aceite', () => {
  const messages = [message('offer', 'Opções: 10/11 (terça) às 14h ou 11/11 (quarta) às 14h.', true),
    message('choice', 'quarta às 14h', false), message('question', 'Tem algum custo a avaliação?', false)];
  const result = selectSbcSchedulingExchange(messages, now);
  assert.equal(result?.slot, '2026-11-11T14:00');
  assert.equal(result?.reply.id, 'question');
  assert.equal(result?.asksEvaluationCost, true);
  assert.equal(selectSbcSchedulingExchange([messages[0], messages[2]], now), null);
});

test('não cruza intervenção humana, mídia, escolha contraditória ou condição clínica', () => {
  const offered = message('offer', 'Podemos agendar 11/11 às 14h ou 15h?', true);
  const choice = message('choice', '14h', false);
  for (const extra of [message('health', 'Mas estou grávida', false),
    message('cancel', 'Não quero mais', false), message('change', '15h', false),
    { ...message('audio', '', false), type: 'audio' }]) {
    assert.equal(selectSbcSchedulingExchange([offered, choice, extra], now)?.slot ?? null, null);
  }
  assert.equal(selectSbcSchedulingExchange([offered, choice, { ...message('human', 'Vou conferir', true), respondedByName: 'Claudinice' }, message('ok', 'Sim', false)], now), null);
  assert.equal(selectSbcSchedulingExchange([{ ...offered, status: 'pending' }, choice], now)?.slot ?? null, null);
});

test('aceita o horário explícito no fim da faixa de sábado, sem escolher pela cliente', () => {
  const offered = offer('No sábado 14/11/2026 temos horários disponíveis das 8h às 13h. Qual horário fica melhor para você?');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('As 13h'), now }), '2026-11-14T13:00');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('Pode ser'), now }), null);
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('13h30'), now }), null);
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('7h30'), now }), null);
});

test('não transforma oferta ambígua em aceite só porque uma opção passou ou está fora da grade', () => {
  const offered = offer('Opções: 09/11 às 10h ou 11/11 às 14h. Qual prefere?');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('Sim'), now }), null);
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('quarta às 14h'), now }), '2026-11-11T14:00');
  const sameHour = offer('Opções: 09/11 às 14h ou 11/11 às 14h. Qual prefere?');
  const later = new Date('2026-11-09T23:30:00Z');
  assert.equal(deriveSbcEvaluationChoice({ offer: sameHour, reply: reply('14h'), now: later }), null);
  assert.equal(deriveSbcEvaluationChoice({ offer: sameHour, reply: reply('quarta às 14h'), now: later }), '2026-11-11T14:00');
});

test('oferta legítima com todos os horários de sábado continua reconhecível', () => {
  const offered = offer('Para sábado, 14/11/2026, tenho 8h, 8h30, 9h, 9h30, 10h, 10h30, 11h, 11h30, 12h, 12h30 ou 13h. Qual prefere?');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('10h'), now }), '2026-11-14T10:00');
  assert.equal(deriveSbcEvaluationChoice({ offer: offered, reply: reply('13h'), now: new Date('2026-11-14T15:45Z') }), '2026-11-14T13:00');
});

const aliceMessage = (id, body) => ({ ...message(id, body, true), respondedByName: 'Alice', respondedBy: null });

test('aceite da oferta única sobrevive ao agradecimento e à citação da oferta original', () => {
  const clock = new Date('2026-11-28T18:31:00Z');
  const timely = (item) => ({ ...item, timestamp: new Date('2026-11-28T18:13:30Z') });
  const offered = { ...timely(aliceMessage('offer', 'Quinta-feira, 03/12/2026 às 14h está ótimo! 😊\n\nA especialista orienta você na avaliação.\n\nPosso confirmar sua avaliação para 03/12 às 14h?')), messageId: 'provider-offer' };
  const ok = timely(message('ok', 'Ok', false));
  const thanks = timely(message('thanks', 'Obgda', false));
  const clarification = timely(aliceMessage('clarification', SBC_BOOKING_CHOICE_CLARIFICATION));
  const accepted = { ...timely(message('accept', 'Pode ser esse hr', false)), quotedMessageId: 'provider-offer' };
  const choose = (messages) => selectSbcSchedulingExchange(messages, clock, { allowDirectRequest: true })?.slot ?? null;
  assert.equal(choose([offered, ok, thanks]), '2026-12-03T14:00');
  assert.equal(choose([offered, ok, thanks, clarification, accepted]), '2026-12-03T14:00');
  assert.equal(choose([offered, clarification, { ...accepted, quotedMessageId: 'old-or-other-offer' }]), null);
  assert.equal(choose([offered, { ...accepted, body: 'Pode ser esse hr, se eu sair cedo' }]), null);
  const multiple = { ...offered, body: 'Quinta-feira, 03/12/2026, temos horários às 14h ou 16h. Qual prefere?' };
  assert.equal(choose([multiple, accepted]), null);
});

test('mantém a data da cliente quando a Alice pergunta apenas o período desse dia', () => {
  const clock = new Date('2026-11-28T20:20:00Z');
  const at = (item, minutes) => ({ ...item, timestamp: new Date(+clock - minutes * 60_000) });
  const date = at(message('date', 'Pode ser segunda dia 30', false), 2);
  const period = at(aliceMessage('period', 'Qual período fica melhor para você fazer sua avaliação nesse dia?'), 1);
  const time = at(message('time', '13h', false), 0);
  const options = { allowDirectRequest: true };
  const select = (history) => selectSbcSchedulingExchange(history, clock, options);
  assert.equal(select([date, period, time])?.slot, '2026-11-30T13:00');
  assert.deepEqual(select([date, period, time])?.continuationMessages.map((item) => item.id), ['date', 'period']);
  for (const history of [[date, { ...period, respondedBy: 'human' }, time],
    [{ ...date, body: 'Segunda ou terça' }, period, time], [{ ...date, timestamp: new Date(+clock - 86_400_001) }, period, time],
    [date, period, { ...time, body: '13h se eu conseguir' }], [date, period, { ...time, body: '21h' }]]) {
    assert.equal(select(history)?.slot ?? null, null);
  }
  assert.equal(select([date, period, { ...time, body: 'Na terça às 14h' }])?.slot, '2026-12-01T14:00');
});
test('Carol conserva oferta após pergunta de fotos, aceita 10h e mantém somente dúvidas não cobertas pela confirmação', () => {
  const offered = aliceMessage('offer', 'Para sábado, 14/11/2026, tenho 8h, 8h30, 9h, 9h30, 10h, 10h30, 11h, 11h30, 12h ou 12h30. Qual prefere?');
  const followup = aliceMessage('followup', 'Fotos a equipe pode enviar. Qual horário do sábado funciona melhor?');
  const messages = [offered, message('photos', 'Tem mais fotos pra ver?', false), followup,
    message('choice', '10h', false), message('address', 'Manda o endereço pra mim por favor', false),
    message('pain', 'Dói muito?', false), message('fear', 'Morro de medo de agulha', false)];
  const result = selectSbcSchedulingExchange(messages, now);
  assert.equal(result?.slot, '2026-11-14T10:00');
  assert.equal(result?.offer.id, 'offer');
  assert.equal(result?.reply.id, 'fear');
  assert.deepEqual(result?.pendingQuestions, ['Dói muito?', 'Morro de medo de agulha']);
  assert.deepEqual(result?.continuationMessages.map((m) => m.id), ['photos', 'followup']);
});

test('escolha e perguntas na mesma mensagem não apagam o horário inequívoco', () => {
  const offered = aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?');
  for (const text of ['10h, qual o endereço?', '10h. Dói muito? Tenho medo de agulha', '10h tenho medo de agulha']) {
    const result = selectSbcSchedulingExchange([offered, message('choice', text, false)], now);
    assert.equal(result?.slot, '2026-11-14T10:00', text);
  }
  const cost = selectSbcSchedulingExchange([offered, message('choice', '10h, a avaliação é gratuita?', false)], now);
  assert.equal(cost?.slot, '2026-11-14T10:00');
  assert.equal(cost?.asksEvaluationCost, true);
});

test('aceite condicionado, retratação, saúde e complemento desconhecido nunca viram reserva', () => {
  const offered = aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?');
  for (const text of ['10h, ainda não confirma', '10h. Depois eu confirmo', '10h se eu conseguir',
    '10h. Só confirmo depois do endereço', '10h, mas estou grávida', '10h, tenho diabetes',
    '10h. Preciso ver com meu marido', '10h. Não quero mais', '10h, uma coisa qualquer']) {
    assert.equal(selectSbcSchedulingExchange([offered, message('choice', text, false)], now)?.slot ?? null, null, text);
  }
  assert.equal(selectSbcSchedulingExchange([offered, message('availability', '10h, tem esse horário?', false)], now)?.slot ?? null, null);
  for (const question of ['Pode deixar em aberto?', 'Pode ser provisório?', 'Pode desmarcar?', 'Pode mudar para depois?']) {
    assert.equal(selectSbcSchedulingExchange([offered, message('conditional', `10h. ${question}`, false)], now)?.slot ?? null, null, question);
  }
});

test('oferta antiga não cruza saída humana, retirada, renegociação nem uma oferta nova', () => {
  const offered = aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?');
  const intervening = [
    [{ ...aliceMessage('human', 'Vou conferir'), respondedByName: 'Claudinice' }],
    [aliceMessage('withdraw', 'Esse horário já foi preenchido.')],
    [aliceMessage('withdraw-plural', 'Não temos mais esse horário.')],
    [aliceMessage('withdraw-available', 'Esse horário não está mais disponível.')],
    [aliceMessage('partial-change', 'Você prefere quinta-feira?')],
    [message('change', 'Prefiro quinta', false), aliceMessage('followup', 'Qual período fica melhor?')],
  ];
  for (const middle of intervening) assert.equal(selectSbcSchedulingExchange([offered, ...middle, message('choice', '10h', false)], now)?.slot ?? null, null);
  const newer = aliceMessage('newer', 'Na sexta, 13/11/2026, tenho 15h ou 16h. Qual prefere?');
  assert.equal(selectSbcSchedulingExchange([offered, newer, message('choice', '10h', false)], now)?.slot ?? null, null);
  assert.equal(selectSbcSchedulingExchange([offered, newer, message('choice', '15h', false)], now)?.slot, '2026-11-13T15:00');
});

test('oferta tem validade de 24 horas e o Ok posterior não substitui uma escolha válida', () => {
  const offered = { ...aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?'), timestamp: new Date('2026-11-08T14:59Z') };
  const choice = { ...message('choice', '10h', false), timestamp: now };
  assert.equal(selectSbcSchedulingExchange([offered, choice], now), null);
  const current = { ...offered, timestamp: new Date('2026-11-09T14:30Z') };
  const result = selectSbcSchedulingExchange([current, choice, { ...message('ok', 'Ok', false), timestamp: now }], now);
  assert.equal(result?.slot, '2026-11-14T10:00');
  assert.equal(result?.reply.id, 'ok');
});

test('fluxo assistido pode usar oferta humana exata, mas não atravessa outra intervenção humana', () => {
  const offered = { ...aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?'), respondedByName: 'Claudinice', respondedBy: 'operator' };
  const choice = message('choice', '10h', false);
  assert.equal(selectSbcSchedulingExchange([offered, choice], now), null);
  assert.equal(selectSbcSchedulingExchange([offered, choice], now, { allowHumanOffer: true })?.slot, '2026-11-14T10:00');
  assert.equal(selectSbcSchedulingExchange([offered, { ...offered, id: 'intervention', body: 'Vou confirmar' }, choice], now, { allowHumanOffer: true }), null);
  assert.equal(selectSbcSchedulingExchange([{ ...offered, respondedBy: null, respondedByName: null }, choice], now), null);
});

test('pedido sem escolha mantém negociação reconhecível sem inventar horário', () => {
  const offered = aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?');
  const result = selectSbcSchedulingExchange([offered, message('open', 'Pode ser no horário que tiver?', false)], now);
  assert.ok(result);
  assert.equal(result.slot, null);
});

test('esclarecimento não renova oferta vencida, ignora tomada humana nem libera ressalvas novas', () => {
  const offered = { ...aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 10h30. Qual prefere?'),
    timestamp: new Date('2026-11-09T14:30Z') };
  const clarify = aliceMessage('clarify', SBC_BOOKING_CHOICE_CLARIFICATION);
  const history = [offered, message('ambiguous', 'Pode ser no horário que tiver?', false), clarify];
  assert.equal(selectSbcSchedulingExchange([...history, message('choice', '10h30 pra mim tá bom', false)], now)?.slot, '2026-11-14T10:30');
  const expired = [{ ...offered, timestamp: new Date('2026-11-08T14:30Z') }, ...history.slice(1)];
  assert.equal(selectSbcSchedulingExchange([...expired, message('choice', '10h30', false)], now), null);
  const human = [...history.slice(0, -1), { ...clarify, respondedBy: 'operator' }, message('choice', '10h30', false)];
  assert.equal(selectSbcSchedulingExchange(human, now), null);
  for (const body of ['10h30, mas ainda não confirma', '10h30, se eu conseguir', '10h30, estou grávida', 'Não quero mais']) {
    assert.equal(selectSbcSchedulingExchange([...history, message('choice', body, false)], now)?.slot ?? null, null, body);
  }
});

test('confirmação de agenda não vira nova oferta nem reativa a oferta antiga após Ok', () => {
  const offered = aliceMessage('offer', 'Sábado, 14/11/2026, tenho 10h ou 11h. Qual prefere?');
  const choice = message('choice', '10h', false);
  for (const confirmation of [
    'Carol sua avaliação ficou agendada para sábado, 14/11/2026, às 10h.',
    'Sua avaliação está confirmada.',
  ]) {
    const history = [offered, choice, aliceMessage('confirmation', confirmation), message('ok', 'Ok', false)];
    assert.equal(selectSbcSchedulingExchange(history, now), null, confirmation);
  }
});

test('hora sem "h" ("11", "SS 11") fecha a escolha quando coincide com uma única opção ofertada', () => {
  const at = (iso) => new Date(iso);
  const timed = (id, body, fromMe, iso) => ({ ...message(id, body, fromMe), timestamp: at(iso), createdAt: at(iso) });
  const offered = timed('offer', 'Tenho algumas opções para esta semana. Qual funciona melhor para você?\n\n26/11/2026 (quinta) — 14h ou 17h\n27/11/2026 (sexta) — 11h ou 16h', true, '2026-11-26T01:44:00Z');
  const clock = at('2026-11-26T02:12:00Z');
  const pick = (...texts) => selectSbcSchedulingExchange([offered, ...texts.map((text, i) => timed(String(i), text, false, '2026-11-26T02:11:00Z'))], clock)?.slot;
  assert.equal(pick('Sexta', 'SS 11'), '2026-11-27T11:00');
  assert.equal(pick('11'), '2026-11-27T11:00');
  assert.equal(pick('às 16'), '2026-11-27T16:00');
  // Depois do pedido de confirmação, a nova resposta curta é lida sozinha.
  const clarified = [offered, timed('a', 'Sexta', false, '2026-11-26T02:11:00Z'), timed('b', 'SS 11', false, '2026-11-26T02:11:10Z'),
    timed('c', SBC_BOOKING_CHOICE_CLARIFICATION, true, '2026-11-26T02:12:00Z'), timed('d', '11', false, '2026-11-26T03:13:00Z')];
  assert.equal(selectSbcSchedulingExchange(clarified, at('2026-11-26T03:14:00Z'))?.slot, '2026-11-27T11:00');
  for (const unsafe of [['quinta 11'], ['5'], ['11 ou 16'], ['26'], ['tenho 2 filhos']]) {
    assert.equal(pick(...unsafe) ?? null, null, unsafe.join(' / '));
  }
  const dayClash = timed('clash', 'Opções: 11/12/2026 (sexta) às 11h ou 16h', true, '2026-12-09T13:00:00Z');
  assert.equal(selectSbcSchedulingExchange([dayClash, timed('r', '11', false, '2026-12-09T13:05:00Z')], at('2026-12-09T13:06:00Z'))?.slot ?? null, null);
});

test('foto sem legenda e pergunta sobre resultado não impedem a escolha "09h"; a pergunta segue para depois da reserva', () => {
  const at = (iso) => new Date(iso);
  const item = (id, body, fromMe, iso, type = 'text') => ({ ...message(id, body, fromMe), type, timestamp: at(iso), createdAt: at(iso) });
  const offered = item('offer', 'Aos sábados atendemos das 8h às 13h.\n\nTe ofereço esses horários para sábado, 28/11/2026:\n\n09h\n09h30\n\nQual fica melhor para você?', true, '2026-11-26T11:31:18Z');
  const photo = [item('img', '', false, '2026-11-26T11:32:29Z', 'image'), item('child', '', false, '2026-11-26T11:32:30Z', 'associatedChildMessage')];
  const result = selectSbcSchedulingExchange([offered, ...photo, item('q', 'Como ficou após o procedimento', false, '2026-11-26T11:32:46Z'),
    item('pick', '09h', false, '2026-11-26T11:33:02Z')], at('2026-11-26T11:33:10Z'));
  assert.equal(result?.slot, '2026-11-28T09:00');
  assert.deepEqual(result?.pendingQuestions, ['Como ficou após o procedimento']);
  // Áudio sem transcrição e documento continuam bloqueando: podem conter uma recusa.
  for (const type of ['audio', 'document']) {
    const blocked = selectSbcSchedulingExchange([offered, item('m', '', false, '2026-11-26T11:32:29Z', type), item('pick', '09h', false, '2026-11-26T11:33:02Z')], at('2026-11-26T11:33:10Z'));
    assert.equal(blocked?.slot ?? null, null, type);
  }
  const condition = selectSbcSchedulingExchange([offered, ...photo, item('q', 'Como ficou? Não sei se posso', false, '2026-11-26T11:32:46Z'),
    item('pick', '09h', false, '2026-11-26T11:33:02Z')], at('2026-11-26T11:33:10Z'));
  assert.equal(condition?.slot ?? null, null);
});

test('pedido direto da cliente com um único dia e horário da grade agenda sem nova oferta', () => {
  const at = (iso) => new Date(iso);
  const item = (id, body, fromMe, iso) => ({ ...message(id, body, fromMe), timestamp: at(iso), createdAt: at(iso) });
  // Quinta, 26/11/2026, 08:30 em São Paulo.
  const clock = at('2026-11-26T11:31:00Z');
  const question = item('q', 'Você prefere vir durante a semana ou no sábado?', true, '2026-11-26T11:21:59Z');
  const ask = (texts, options = { allowDirectRequest: true }, previous = question) => selectSbcSchedulingExchange(
    [previous, ...texts.map((text, i) => item(`c${i}`, text, false, `2026-11-26T11:30:${String(10 + i).padStart(2, '0')}Z`))], clock, options);
  const nanda = ask(['Teria para sabado agora as 9h', 'Tenho um exame ai perto as 7:30 sabado']);
  assert.equal(nanda?.slot, '2026-11-28T09:00');
  assert.equal(nanda?.offer.id, 'c0');
  assert.equal(ask(['Vc pode me atender 11:00 hs ?', 'Hoje'])?.slot, '2026-11-26T11:00');
  assert.equal(ask(['Amanhã pela manhã 10:30 hs ?'])?.slot, '2026-11-27T10:30');
  assert.equal(ask(['Quarta feira as 19h30'])?.slot, '2026-12-02T19:30');
  assert.equal(ask(['Sábado às 9h', 'Quanto tempo dura a avaliação?'])?.pendingQuestions.length, 1);
  for (const unclear of [
    ['Segunda às 8:30'],                      // fora do funcionamento: a Alice explica e oferece
    ['Quinta após as 18:30 tudo bem?'],       // limite, não um início
    ['Segunda 13:30 ou 14h'],                 // dois horários da grade
    ['Ok ja confirmei hoje as 14 horas'],     // relato, não pedido
    ['Sábado que vem às 9h'],                 // semana ambígua
    ['Vou ver se não for viajar sábado', 'Ou segunda 17h'],
    ['Sábado ou segunda às 10h'],             // dois dias
    ['Às 10h'],                               // sem dia nem oferta de um único dia
  ]) assert.equal(ask(unclear)?.slot ?? null, null, unclear.join(' / '));
  // Sem a opção, nada muda: as sugestões e o modo manual continuam exigindo oferta.
  assert.equal(ask(['Teria para sabado agora as 9h'], {}), null);
  // Depois de uma oferta de um único dia, um horário diferente da grade vale para esse dia.
  const offer = item('offer', 'Te ofereço esses horários para sábado, 28/11/2026:\n\n09h\n09h30\n\nQual fica melhor para você?', true, '2026-11-26T11:29:00Z');
  assert.equal(ask(['pode ser 10h?'], { allowDirectRequest: true }, offer)?.slot, '2026-11-28T10:00');
  assert.equal(ask(['09h30'], { allowDirectRequest: true }, offer)?.slot, '2026-11-28T09:30');
  assert.equal(ask(['pode ser 14h?'], { allowDirectRequest: true }, offer)?.slot ?? null, null);
});

test('mantém dias, semana e horário nas ofertas e valida o aceite fora da grade semanal', async () => {
  const { sbcRequestedEvaluationOffer } = await import('../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts');
  const { aliceAutonomySchedulingFailure } = await import('../src/lib/ai-assistant/autonomy/content-policy.ts');
  const clock = new Date('2026-12-02T12:31:40Z');
  const at = (id, text, team = false) => ({...message(id, text, team), timestamp: new Date(+clock-60000+1000*Number(id))});
  const question = at('2','Qual dia da semana que vem fica melhor pra você? E tem preferência de horário, manhã, tarde ou noite?',true);
  const start = [at('1','Só semana que vem, infelizmente'),question];
  for (const [parts,expected] of [
    [['Pode ser umas 10?\nTerca a quinta'], ['08','09','10']],
    [['Terça ou quinta', '10:00'], ['08','10']],
    [['Na terça ou na quinta às 10 da manhã'], ['08','10']],
    [['08/12 ou 10/12 às 10h'], ['08','10']],
    [['Entre terça e quinta às 10 horas'], ['08','09','10']],
  ]) {
    const history=[...start,...parts.map((text,i)=>at(String(i+3),text))];
    const offer=sbcRequestedEvaluationOffer(history,clock);
    const slots=expected.map(day=>'2026-12-'+day+'T10:00');
    assert.deepEqual(offer?.slots, slots);
    assert.equal(aliceAutonomySchedulingFailure([offer.body],clock,{ UNIDADE:'SBC' },offer.slots),null);
    const offered=at('6',offer.body,true);
    assert.equal(selectSbcSchedulingExchange([...history,offered,at('7','Quinta às 10h')],clock,{allowDirectRequest:true})?.slot,slots.at(-1));
    assert.equal(selectSbcSchedulingExchange([...history,offered,at('7','10h')],clock,{allowDirectRequest:true})?.slot ?? null,null);
  }
  const lateWeek = [at('1','Qual dia e horário fica melhor para você?',true),at('2','Terça ou quinta às 10h'),at('3','Só semana que vem')];
  assert.deepEqual(sbcRequestedEvaluationOffer(lateWeek,clock)?.slots,['2026-12-08T10:00','2026-12-10T10:00']);
  const range=at('3','Terça a quinta às 10h');
  const again=[...start,range,at('4','Qual período fica melhor para você fazer sua avaliação nesse dia?',true),at('5','Qual dia?'),at('6','10:00')];
  assert.deepEqual(sbcRequestedEvaluationOffer(again,clock)?.slots,['2026-12-08T10:00','2026-12-09T10:00','2026-12-10T10:00']);
  assert.deepEqual(sbcRequestedEvaluationOffer([...start,at('3','Terça a quinta às 23h')],clock)?.slots,[]);
  for (const text of ['Quero falar com uma pessoa','Não consigo mais','Estou grávida','Quero saber o preço']) {
    assert.equal(sbcRequestedEvaluationOffer([...start,range,at('4',text)],clock),null);
  }
  const first=[at('1','Qual dia e período ficam melhores para você fazer sua avaliação?',true),at('2','Terça e quinta antes das 17h')];
  const refined=sbcRequestedEvaluationOffer([...first,at('3','Qual período fica melhor para você fazer sua avaliação nesse dia?',true),at('4','Na parte da tarde')],clock);
  assert.deepEqual(refined?.slots,['2026-12-03T12:00','2026-12-08T12:00']);
});

test('escolhe o primeiro início permitido depois das 18h da segunda autorizada pela cliente', async () => {
  const now = new Date('2026-12-03T01:19:40Z');
  const item = (id, body, fromMe, minute) => ({ ...message(id, body, fromMe), timestamp: new Date('2026-12-03T01:'+minute+':00Z') });
  const offer = item('offer', 'De segunda a sexta atendemos das 10h às 20h. Que tal um desses horários para sua avaliação gratuita?\n03/12 (quinta) às 14h ou às 17h\n04/12 (sexta) às 11h ou às 16h\nQual funciona melhor para você?', true, '07');
  const friday = item('friday', 'Sexta não teria pra depois das 18hs.', false, '16');
  const clarify = item('clarify', SBC_BOOKING_CHOICE_CLARIFICATION, true, '17');
  const monday = item('monday', 'Pode ser segunda depois das 18 hs.', false, '19');
  const direct = { allowDirectRequest: true };
  assert.equal(selectSbcSchedulingExchange([offer, friday, clarify, monday], now, direct)?.slot, '2026-12-07T18:30');
  assert.equal(selectSbcSchedulingExchange([clarify, monday], now, direct)?.slot, '2026-12-07T18:30');
  const { sbcRequestedEvaluationOffer } = await import('../src/lib/ai-assistant/sbc-requested-evaluation-offer.ts');
  const fridayInquiry = sbcRequestedEvaluationOffer([offer, friday], now);
  assert.deepEqual(fridayInquiry?.slots, ['2026-12-04T18:30']);
  assert.equal(selectSbcSchedulingExchange([offer, friday], now, direct)?.slot ?? null, null);
  const concrete = item('suggestion', fridayInquiry.body, true, '17');
  assert.equal(selectSbcSchedulingExchange([offer, friday, concrete, item('yes', 'Pode ser', false, '19')], now, direct)?.slot, '2026-12-04T18:30');
  assert.equal(sbcRequestedEvaluationOffer([offer, friday, clarify, monday], now), null);
  assert.equal(selectSbcSchedulingExchange([clarify, monday], now)?.slot ?? null, null);
  const pick = (text, team = clarify) => selectSbcSchedulingExchange([team, {...monday, body:text}], now, direct)?.slot ?? null;
  assert.equal(pick('Pode agendar na segunda a partir das 18h'), '2026-12-07T18:00');
  assert.equal(pick('Segunda-feira após as 18:30'), '2026-12-07T19:00');
  assert.equal(pick('Eu prefiro segunda, depois das 18 hrs'), '2026-12-07T18:30');
  assert.equal(pick('Segunda eu estou disponível depois das 18:30h'), '2026-12-07T19:00');
  assert.equal(pick('Depois das 18h15 na segunda'), '2026-12-07T18:30');
  assert.equal(pick('Pode ser amanhã depois das 18h'), '2026-12-03T18:30');
  assert.equal(pick('Pode ser após as 18h no dia 07/12'), '2026-12-07T18:30');
  const priorDay = item('day', 'Segunda-feira', false, '16');
  const hourPrompt = item('time', 'Qual horário fica melhor para sua avaliação?', true, '17');
  assert.equal(selectSbcSchedulingExchange([offer, priorDay, hourPrompt, {...monday, body:'Depois das 18h'}], now, direct)?.slot, '2026-12-07T18:30');
  assert.equal(pick('Pode ser segunda depois das 18h', {...clarify, respondedBy:'human'}), null);
  for (const text of ['Não posso segunda depois das 18h', 'Se eu conseguir, segunda depois das 18h',
    'Segunda depois das 18h, estou grávida', 'Segunda depois das 18h ou terça às 10h',
    'Segunda depois das 18h?', 'Segunda depois das 24h', 'Segunda depois das 20h']) assert.equal(pick(text), null, text);
  const noTimes = sbcRequestedEvaluationOffer([clarify,{...monday,body:'Pode ser segunda depois das 20h'}],now);
  assert.deepEqual(noTimes?.slots, []);
  const saturday = item('sat', 'Sábado depois das 18h', false, '16');
  const newDayPrompt = item('new-day', sbcRequestedEvaluationOffer([offer, saturday], now).body, true, '17');
  assert.equal(selectSbcSchedulingExchange([offer, saturday, newDayPrompt, {...monday, body:'Segunda-feira'}], now, direct)?.slot, '2026-12-07T18:30');
  const week = item('week', 'Só semana que vem, infelizmente', false, '16');
  assert.equal(selectSbcSchedulingExchange([offer, week, hourPrompt, {...monday, body:'Quinta depois das 18h'}], now, direct)?.slot, '2026-12-10T18:30');
});

test('agradecimento citado ao endereço encerra aquele assunto mesmo após uma oferta com data e hora', () => {
  const clock = new Date('2026-12-03T01:41:00Z');
  const item = (id, body, fromMe) => ({ ...message(id, body, fromMe), timestamp: new Date(+clock - 60000), messageId: id });
  const offer = item('offer', 'Terça 08/12 às 15h funciona para sua avaliação?', true);
  const address = item('address', 'A clínica fica na Avenida das Nações Unidas, 30, Jardim do Mar.', true);
  const thanks = {...item('thanks','Ok obrigada',false), quotedMessageId:'address'};
  assert.equal(selectSbcSchedulingExchange([offer, address, thanks], clock, {allowDirectRequest:true}), null);
  assert.equal(selectSbcSchedulingExchange([address, offer, thanks], clock, {allowDirectRequest:true}), null);
  const mixed = {...thanks, body:'Obrigada. Pode ser terça às 15h?'};
  assert.equal(thanksForQuotedEvaluationAddress([offer, address, mixed]), false);
  const promise = {...offer, body:'Dia 08/12 às 15h está anotado. Vou registrar sua avaliação.'};
  assert.equal(selectSbcSchedulingExchange([promise, item('ok', 'Ok', false)], clock, {allowDirectRequest:true}), null);
});

test('o dia contido numa frase afirmativa só autoriza um início quando o restante é inequívoco', () => {
  const clock = new Date('2026-12-03T01:38:00Z');
  const at = (id, body, fromMe, age) => ({...message(id, body, fromMe), timestamp:new Date(+clock-age*1000)});
  const prompt = at('prompt','Qual período fica melhor para você fazer sua avaliação nesse dia?',true,30);
  const choose = (body, time = 'As 15:00', responder = prompt) => selectSbcSchedulingExchange([
    at('day',body,false,60), responder, at('time',time,false,1)], clock, {allowDirectRequest:true})?.slot ?? null;
  for (const day of ['Sim quero marca uma avaliação, pode ser terça feira', 'Queria agendar a minha avaliação na terça-feira',
    'Gostaria de agendar para terça-feira', 'Pra mim pode ser na terça', 'Terça funciona pra mim']) {
    assert.equal(choose(day), '2026-12-08T15:00', day);
  }
  assert.equal(choose('Quero marcar uma avaliação na terça-feira', '15h', {...prompt,body:'Que horário você prefere?'}), '2026-12-08T15:00');
  assert.equal(choose('Pode agendar uma avaliação amanhã', '15h'), '2026-12-03T15:00');
  assert.equal(choose('Quero marcar uma avaliação na terça-feira','Depois das 18h'), '2026-12-08T18:30');
  for (const day of ['Não quero agendar na terça', 'Queria marcar, talvez terça', 'Quero marcar na terça ou na quinta',
    'Quero marcar terça se conseguir', 'Terça dia 08/13/2026']) assert.equal(choose(day), null, day);
  assert.equal(choose('Quero marcar terça', '15h', {...prompt,respondedBy:'staff'}), null);
  assert.equal(choose('Quero marcar na terça', 'Agora prefiro quinta às 15h'), '2026-12-03T15:00');
});

test('resposta ao pedido de nome mantém a escolha e rejeita mudança de planos, citação divergente ou pedido de outra pessoa', async () => {
  const { nameGivenForEvaluation, SBC_EVALUATION_NAME_QUESTION } = await import('#lib/ai-assistant/evaluation-name-reply');
  const clock = new Date('2026-12-02T14:00:00Z');
  const out = (id, body, time) => ({ id, messageId:id, body, type:'text', fromMe:true, status:'delivered', respondedByName:'Alice', timestamp:new Date(time) });
  const incoming = (id, body, time) => ({id, body, type:'text', fromMe:false, status:'delivered', timestamp:new Date(time)});
  const offer = out('offer','Na quinta, 03/12, temos 15h. Pode ser?', '2026-12-02T13:55:00Z');
  const choice = incoming('choice','Pode sim','2026-12-02T13:56:00Z');
  const ask = out('question',SBC_EVALUATION_NAME_QUESTION,'2026-12-02T13:57:00Z');
  const answer = incoming('answer','Karina','2026-12-02T13:58:00Z');
  const pick = (last, question=ask) => selectSbcSchedulingExchange([offer,choice,question,last], clock, {allowDirectRequest:true,allowNameReply:true});
  assert.equal(pick(answer)?.slot, '2026-12-03T15:00');
  assert.equal(pick({...answer, body:'karina'}).nameAnswer, 'Karina');
  assert.equal(pick({...answer, body:'Sou a Karina'}).nameAnswer, 'Karina');
  assert.equal(pick({...answer, body:'meu nome é karina'}).nameAnswer, 'Karina');
  for (const body of ['Pode ser','Karina, mas não consigo','Tenho um imprevisto','desisti','Sábado','Prefiro sexta','5511999999999','Qual o valor?']) {
    assert.equal(pick({...answer,body})?.slot ?? null,null,body);
  }
  assert.equal(pick({...answer,quotedMessageId:'another'}),null);
  assert.equal(pick(answer,{...ask,respondedByName:'Atendente'}),null);
  assert.equal(nameGivenForEvaluation([ask,{...answer, type:'image'}],clock),null);
});
test("mantém dia e hora da própria cliente quando ela cita seu pedido inequívoco", () => {
  const clock = new Date("2026-12-07T15:00:00Z");
  const items = [
    {id:"requested",messageId:"wa-request",fromMe:false,type:"text",status:"delivered",timestamp:new Date("2026-12-07T14:44:00Z"),body:"Vamos colocar dia 21 às 17 horas vou tentar ir"},
    {id:"possible",fromMe:false,type:"text",status:"delivered",body:"Pode ser?"},
    {id:"repeat",fromMe:true,type:"text",status:"delivered",respondedByName:"Alice",body:"Qual dia e período ficam melhores para você fazer sua avaliação?"},
    {id:"chosen",fromMe:false,type:"text",status:"delivered",quotedMessageId:"wa-request",timestamp:new Date("2026-12-07T14:45:00Z"),body:"Esse"},
  ];
  assert.equal(selectSbcSchedulingExchange(items,clock,{allowDirectRequest:true})?.slot,"2026-12-21T17:00");
  assert.equal(selectSbcSchedulingExchange(items,new Date("2026-12-21T21:00:00Z"),{allowDirectRequest:true}),null);
  const changed=[...items.slice(0,-1),{...items.at(-1),quotedMessageId:"different"}];
  assert.equal(selectSbcSchedulingExchange(changed,clock,{allowDirectRequest:true}),null);
});

test("SBC preserva o horário quando a cliente pergunta a localização antes de informar o nome", async () => {
  const { SBC_PENDING_NAME_QUESTION } = await import("#lib/ai-assistant/evaluation-name-reply");
  const clock = new Date("2026-12-10T23:39:00Z");
  const msg = (id, body, fromMe, seconds) => ({
    id, messageId: `wa-${id}`, body, fromMe, status: "delivered", type: "text",
    respondedByName: fromMe ? "Alice" : null, timestamp: new Date(+clock - seconds * 1000),
  });
  const offer = msg("offer", "Para o sábado, temos horários disponíveis em 12/12/2026: 8h, 9h ou 11h. Qual prefere?", true, 142);
  const choice = msg("choice", "9h", false, 105);
  const ask = msg("ask", SBC_PENDING_NAME_QUESTION, true, 70);
  const location = msg("location", "Me passa o endereço e um ponto de referência", false, 63);
  const name = msg("name", "Elisa Andrade Neves", false, 44);
  const options = { allowDirectRequest: true, allowNameReply: true, allowNameLocationQuestion: true };
  const replay = (messages, selected = options, now = clock) => selectSbcSchedulingExchange(messages, now, selected);
  const messages = [offer, choice, ask, location, name];
  const result = replay(messages);
  assert.equal(result?.slot, "2026-12-12T09:00");
  assert.equal(result?.reply.id, "name");
  assert.equal(result?.nameAnswer, "Elisa Andrade Neves");
  assert.deepEqual(result?.pendingQuestions, [location.body]);
  for (const interruption of ["Não vou conseguir", "Qual o valor do tratamento?", "Me passa o endereço, mas preciso ver se consigo", "Pode ser às 11h?"]) {
    assert.equal(replay([offer, choice, ask, { ...location, body: interruption }, name])?.slot ?? null, null);
  }
  assert.equal(replay([offer, choice, ask, location])?.slot ?? null, null);
  assert.equal(replay([offer, choice, ask, { ...location, quotedMessageId: "wa-other" }, name])?.slot ?? null, null);
  assert.equal(replay([offer, choice, { ...ask, respondedByName: "Equipe" }, location, name])?.slot ?? null, null);
  assert.equal(replay(messages, { ...options, allowNameLocationQuestion: false })?.slot ?? null, null);
  assert.equal(replay(messages, options, new Date("2026-12-12T13:00:00Z"))?.slot ?? null, null);
});
