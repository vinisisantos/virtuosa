import assert from 'node:assert/strict';
import test from 'node:test';
import { selectSbcSchedulingExchange } from '#lib/ai-assistant/sbc-scheduling-exchange';
import { aliceAutonomySchedulingFailure } from '#lib/ai-assistant/autonomy/content-policy';
import { osascoEvaluationInquiryReply } from '#lib/ai-assistant/autonomy/osasco-agenda';
const now = new Date('2026-12-06T20:00:00Z');
const slots = ['2026-12-07T10:00','2026-12-07T18:30','2026-12-08T13:30','2026-12-08T17:30','2026-12-12T11:00','2026-12-12T11:30'];
function messages(parts) {
  return ['Quer agendar sua avaliação durante a semana ou no sábado?', ...parts].map((body,i)=>({
    id:String(i), fromMe:i===0, respondedByName:i===0?'Alice':null, status:'read', body, type:'text', timestamp:new Date(+now-60000+i*1000), createdAt:new Date(+now-60000+i*1000)
  }));
}
test('aplica a janela de sábado e preserva a pergunta de endereço na mesma negociação',()=>{
  const exchange=selectSbcSchedulingExchange(messages(['No sábado','De preferência depois das 11:00 horas','Vcs ficam localizados em Osasco né?']),now,{allowDirectRequest:true,availableSlots:slots});
  assert.equal(exchange?.slot,'2026-12-12T11:30');
  assert.equal(exchange.reply.id,'3');
  assert.equal(exchange.pendingQuestions.length,1);
  assert.equal(selectSbcSchedulingExchange(messages(['No sábado','Depois das 11:00','Se for em Osasco, talvez consiga']),now,{allowDirectRequest:true,availableSlots:slots})?.slot,undefined);
});
test('oferece dias diferentes, usa o horário de saída e responde marca e prazo', async()=>{
  for(const [parts,matches] of [
    [['Quais horários disponíveis'],[/07\/12\/2026/,/08\/12\/2026/]],
    [['Quais dias teria horário para uma avaliação?'],[/07\/12\/2026/,/08\/12\/2026/]],
    [['Qual é o prazo para agendar a aplicação do Botox?','Qual a marca do botox!?'],[/Dysport/,/07\/12\/2026/,/disponibilidade/]],
    [['No sábado depois das 17','Saiu do serviço as 16','No sábado','Na semana trabalho ate as 19 ou ate as 17'],[/13h/,/07\/12\/2026/,/18h30/,/08\/12\/2026/,/17h30/]]
  ]) {
    const reply=osascoEvaluationInquiryReply(parts,slots);
    for(const expected of matches) assert.match(reply,expected);
    assert.equal(aliceAutonomySchedulingFailure([reply],now,{UNIDADE:'Osasco',HORARIOS_OSASCO:slots}),null);
  }
  assert.equal(osascoEvaluationInquiryReply(['Quais horários disponíveis à noite para hoje?'],slots),null);
  assert.equal(osascoEvaluationInquiryReply(['qual a marca do botox?', 'Tenho alergia, posso fazer?'],slots),null);
});

test('pergunta sobre um dia de Osasco oferece somente esse dia e a escolha seguinte resolve a vaga', () => {
  const grid = ['10:00','10:30','11:00','14:00','15:30','16:00','19:00'].map(t => '2026-12-07T'+t).concat(slots.slice(2));
  const prompt = { UNIDADE: 'Osasco', HORARIOS_OSASCO: grid };
  for (const parts of [['Segunda vc tem qual horário'], ['E na segunda-feira, quais horários vocês têm?'],
    ['Oi','Quais horários para segunda?'], ['Segunda', 'vcs têm quais horários?']]) {
    const reply = osascoEvaluationInquiryReply(parts, grid, prompt, now);
    assert.match(reply, /segunda-feira.*07\/12\/2026.*10h.*14h.*19h/u);
    assert.doesNotMatch(reply, /08\/12|12\/12|agendad|confirmad/iu);
    assert.equal(aliceAutonomySchedulingFailure([reply], now, prompt), null);
    const history = messages(['14h']);
    history[0].body = reply;
    assert.equal(selectSbcSchedulingExchange(history, now, { availableSlots: grid })?.slot, '2026-12-07T14:00');
  }
});

test('respeita o período, as vagas de Osasco e o restante da pergunta', () => {
  const prompt = { UNIDADE: 'Osasco', HORARIOS_OSASCO: slots };
  const answer = (...parts) => osascoEvaluationInquiryReply(parts, slots, prompt, now);
  assert.match(answer('Na terça de tarde tem horário?'), /08\/12\/2026.*13h30.*17h30/u);
  assert.match(answer('Que horas tem segunda de manhã?'), /10h/u);
  assert.doesNotMatch(answer('Que horas tem segunda de manhã?'), /18h30/u);
  const preferred = { ...prompt, MENSAGENS_RECENTES_SEM_RESPOSTA: [{ text: 'Só consigo à noite' }] };
  const evening = osascoEvaluationInquiryReply(['Segunda vc tem qual horário'], slots, preferred, now);
  assert.match(evening, /18h30/u);
  assert.doesNotMatch(evening, /10h/u);
  for (const question of ['Quarta tem horário?', 'Tem horários no domingo?', 'Segunda tem horário à tarde?']) {
    assert.match(answer(question), /outro dia/u);
    assert.doesNotMatch(answer(question), /\d/u);
  }
  for (const question of ['Segunda ou terça tem horário?', 'Segunda tem qual horário e qual valor?',
    'Segunda às 10h', 'Não posso segunda, qual horário?', 'Qual horário na segunda para aplicação?',
    'Qual horário na segunda depois das 17h?', 'Qual horário na segunda 21/12?', 'Segunda']) {
    assert.equal(answer(question), null, question);
  }
  assert.equal(answer('Segunda tem qual horário?', 'Estou com dor'), null);
});

test('limita a cinco conversas de Osasco e preserva a exclusão por conversa e de SBC', async()=>{
  const { PGlite } = await import('@electric-sql/pglite');
  const { aliceWorkerCapacitySql, LEADS_OSASCO_INSTANCE_ID: osasco } = await import('#lib/ai-assistant/autonomy/unit-window');
  const { LEADS_SBC_INSTANCE_ID: sbc } = await import('#lib/whatsapp/evaluation-schedule-confirmation-message');
  const db = new PGlite();
  try {
    await db.exec('CREATE TABLE "AliceAutonomousTurn" ("instanceId" text, "conversationId" text, status text, "claimedAt" timestamptz)');
    const add = (unit,id)=>db.query('INSERT INTO "AliceAutonomousTurn" VALUES ($1,$2,\'processing\',now())',[unit,id]);
    const accepts = async(unit,id)=>(await db.query('SELECT '+aliceWorkerCapacitySql('q')+' AS allowed FROM (SELECT $1::text AS "instanceId", $2::text AS "conversationId") q',[unit,id])).rows[0].allowed;
    await add(osasco,'a');
    assert.equal(await accepts(osasco,'a'),false);
    assert.equal(await accepts(osasco,'b'),true);
    assert.equal(await accepts(sbc,'b'),false);
    for(const id of ['b','c','d','e']) await add(osasco,id);
    assert.equal(await accepts(osasco,'f'),false);
    await db.exec('DELETE FROM "AliceAutonomousTurn"');
    await add(sbc,'s');
    assert.equal(await accepts(osasco,'a'),false);
  } finally {await db.close();}
});
