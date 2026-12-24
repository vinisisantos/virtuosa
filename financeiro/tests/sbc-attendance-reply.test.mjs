import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === "next/server" ? "next/server.js" : specifier, context);
} });
import { LEADS_OSASCO_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/unit-window.ts";
import { scheduledEvaluationStatus } from "../src/lib/sbc-evaluation-eve.ts";
import { attendanceIntent, rescheduleOptions } from "../src/lib/ai-assistant/sbc-attendance-reply.ts";

const now = new Date("2026-12-07T17:00:00Z");
const start = new Date("2026-12-08T18:00:00Z");
test("confirma imediatamente só avaliação SBC para o próximo dia civil, inclusive após as 14h", () => {
  const late = new Date("2026-12-08T02:59:59Z");
  for (const clock of [new Date("2026-12-07T03:00:00Z"), now,late]) {
    assert.equal(scheduledEvaluationStatus("SBC","Avaliação",start,"pendente",clock),"confirmado");
  }
  for (const unit of ["SCS","Osasco"]) assert.equal(scheduledEvaluationStatus(unit,"Avaliação",start,"pendente",now),"pendente");
  assert.equal(scheduledEvaluationStatus("SBC","Sessão",start,"pendente",now),"pendente");
  assert.equal(scheduledEvaluationStatus("SBC","Avaliação",start,"desmarcou",now),"desmarcou");
  assert.equal(scheduledEvaluationStatus("SBC","Avaliação",start,"pendente",new Date("2026-12-08T03:01Z")),"pendente");
});
test("interpreta respostas claras e conserva a reserva diante de dúvidas", () => {
  for (const input of ["sim","Confirmo minha presença","Pode confirmar","Sim, estarei presente", "Sim, eu vou 😊", "Pode confirmar sim 🙏"]) assert.equal(attendanceIntent(input,true,false),"confirm");
  for (const input of ["quero desmarcar","pode cancelar, por favor"]) assert.equal(attendanceIntent(input,true,false),"cancel");
  for (const input of ["Qual é a taxa para cancelar?", "não quero cancelar", "se eu precisar cancelar, como faço?", "Qual é o valor?"]) assert.equal(attendanceIntent(input,true,false),"question");
  assert.equal(attendanceIntent("sim",false,false),"question");
  assert.equal(attendanceIntent("não consigo ir",true,false),"unavailable");
  assert.equal(attendanceIntent("quero reagendar",true,false),"reschedule");
});
test("reserva a data específica e só vincula uma hora isolada às opções do mesmo diálogo", () => {
  assert.deepEqual(rescheduleOptions("Pode remarcar para quinta às 15h", [], now),
    {slots:["2026-12-10T15:00"],chosen:true,specified:true,dayKey:"2026-12-10",time:"15:00"});
  const offered=["2026-12-10T14:00","2026-12-10T15:00"];
  assert.deepEqual(rescheduleOptions("às 15h",offered,now).slots,[offered[1]]);
  assert.equal(rescheduleOptions("às 15h",[],now).chosen,false);
  assert.equal(rescheduleOptions("tem quinta às 15h?",[],now).chosen,false);
  assert.equal(rescheduleOptions("31/02/2027 às 15h",[],now).slots.length,0);
});
const instanceId = "a6871ee7-8352-4b66-bfb2-b8dba9e4f8e3";
const requestId="sent-reminder";
let state;
function fixture(unit = "SBC") {
  const box = unit === "Osasco" ? LEADS_OSASCO_INSTANCE_ID : instanceId;
  const appointment={id:"evaluation",unit,procedimento:"Avaliação",status:"pendente",startTime:start,endTime:new Date(+start+1_800_000),
    createdAt:new Date(+now-2*86400000),updatedAt:now,clientPhone:"5511999990000",clientName:"Teste",evaluationProcedure:"Teste"};
  const data={appointmentId:appointment.id,startTime:start.toISOString(),topic:"AGENDA",instanceId:box,conversationId:"chat",confirmationMessageId:requestId};
  state={box,unit,appointment, data, notices:[],audits:[],busy:[], source:"source",mode:"agent"};
}
const db = {
  automationLog:{findMany:async(args)=>{state.query=args?.where;return [{id:"log",triggerData:state.data,executedAt:state.reminderSentAt}];},update:async({data})=>{state.data=data.triggerData;}},
  whatsAppConversation:{findUnique:async()=>({instanceId:state.box,aiMode:state.mode,status:"open",archivedAt:null,blockedAt:null,commercialPaused:false,commercialHolds:[]})},
  whatsAppMessage:{findFirst:async()=>({id:state.source})},
  agendamento:{findFirst:async({where})=>state.appointment.unit===where.unit && +state.appointment.startTime===+where.startTime && where.status.in.includes(state.appointment.status)?state.appointment:null,
    findMany:async()=>state.busy.map(startTime=>({startTime, endTime:new Date(+startTime+40*60000)})),update:async({data})=>state.appointment={...state.appointment,...data,updatedAt:now}},
  appSetting:{findUnique:async()=>({value:JSON.stringify({enabled:true,instanceId:state.box,approvedBy:"Teste",activatedAt:"2026-11-01T10:00:00Z",
    confirmationsActivatedAt:"2026-11-01T10:00:00Z",cancellationsActivatedAt:"2026-11-01T10:00:00Z",reschedulesActivatedAt:"2026-11-01T10:00:00Z",groupJid:"120363000000000000@g.us",groupName:state.unit==="Osasco"?"Lead Osasco":"AVALIAÇOES SBC"})})},
  $executeRaw:async()=>1,$queryRaw:async()=>[{eligible:true}],whatsAppEvaluationGroupNotice:{findUnique:async()=>null,
    upsert:async({create})=>{state.notices.push(create);return create;},updateMany:async()=>({count:0})},
  auditLog:{create:async({data})=>state.audits.push(data)},aliceAutonomousTurn:{updateMany:async()=>({count:1})},
  $transaction:async fn=>fn(db),
};
globalThis.prisma=db;
const {prepareSbcAttendanceReply}=await import("../src/lib/ai-assistant/autonomy/attendance-reply.ts");
const outgoing={id:"request",fromMe:true,messageId:requestId,respondedByName:"Automação de agenda",body:"Confirma sua presença?",timestamp:new Date(+now-60_000)};
async function reply(body, later=[], at=now, grid=[], includeOriginal=true) {
  const source={id:"source",fromMe:false,type:"text",body,timestamp:at};
  const outcome = await prepareSbcAttendanceReply({turn:{id:"turn",origin:"inbound",sourceMessageId:source.id,instanceId:state.box,unit:state.unit,conversationId:"chat",messagesJson:null},
    token:"claim",now:at,context:{source,prompt:{HORARIOS_OSASCO:grid, DADOS_AGENDA_ATUAIS:{estado:"AGENDADO"}},messages:[...(includeOriginal ? [{...outgoing,timestamp:new Date(+at-60_000)}] : []),...later,source],conversation:{instance:{unit:state.unit},contact:{phone:"5511999990000"}}}});
  // Encaminhamento continua visível para os testes que o esperam.
  return outcome?.kind === "reply" ? outcome.reply : outcome;
}
test("aceite, cancelamento e remarcação usam a mesma fila de grupo e gravam a decisão",async()=>{
  for(const [input,status,event] of [["sim","confirmado","confirmed"],["pode cancelar","desmarcou","cancelled"],["quero remarcar para quinta às 15h","pendente","rescheduled"]]){
    fixture();
    assert.ok(await reply(input));assert.equal(state.appointment.status,status);assert.equal(state.notices[0]?.eventType,event);assert.equal(state.audits.length,1);
  }
});
test("pedir remarcação libera a vaga na hora e o horário só muda com a escolha",async()=>{
  fixture();
  state.busy=[new Date("2026-12-10T13:00Z")];
  const offer=await reply("Quero remarcar para quinta");
  // Quem pede remarcação não vem no horário atual: a vaga é liberada já aqui.
  assert.equal(state.appointment.status,"desmarcou");
  assert.equal(state.notices[0].eventType,"cancelled");
  assert.equal(+state.appointment.startTime,+start);
  assert.equal(state.data.attendance.unmarked,true);
  assert.ok(state.data.attendance.slots.includes("2026-12-10T10:00"));
  const answer=await reply("O primeiro",[{...outgoing,id:"prompt",messageId:"option",respondedByName:"Alice",body:offer.body}]);
  assert.match(answer.body,/foi remarcada/);
  // Com o novo horário gravado, a avaliação volta ao fluxo normal.
  assert.equal(state.appointment.status,"pendente");
  assert.notEqual(+state.appointment.startTime,+start);
  assert.equal(state.notices[1].eventType,"rescheduled");
  assert.equal(state.data.attendance.unmarked,false);
});
test("SBC junta mensagens e remarca depois do início da avaliação do dia",async()=>{
  const afternoon = new Date("2026-12-07T19:43:00Z");
  const today = new Date("2026-12-07T18:00:00Z");
  fixture();
  Object.assign(state.appointment, { startTime: today, endTime: new Date(+today + 1_800_000), status: "confirmado" });
  Object.assign(state.data, { startTime: today.toISOString(), action: "evaluation_day_reminder", source: "automatic" });
  delete state.data.confirmationMessageId;
  state.reminderSentAt = new Date("2026-12-07T16:00Z");
  state.busy = [new Date("2026-12-14T14:00Z")];
  const originalReminder = { ...outgoing, timestamp: state.reminderSentAt };
  const monday = { id:"monday", fromMe:false, type:"text", body:"Pra segda próx? Só consigo nas segdas", timestamp:new Date(+afternoon-3_000) };
  const first = { ...monday, id:"request-reschedule", body:"Tive um imprevisto. N vou conseguir ir hj. Podemos reagendar", timestamp:new Date(+afternoon-5_000) };
  const last = { ...monday, id:"period", body:"De manhã", timestamp:new Date(+afternoon-1_000) };
  const offer = await reply("Q é minha folga", [originalReminder,first,monday,last], afternoon, [], false);
  assert.match(offer?.body || "", /14\/12/);
  assert.ok(state.data.attendance.slots.includes("2026-12-14T11:00"));
  assert.equal(+state.appointment.startTime, +today);
  assert.equal(state.notices.length,0);
  const prompt = { ...outgoing, id:"offer", messageId:"offer", respondedByName:"Alice", body:offer.body, timestamp:new Date(+afternoon+1_000) };
  const accepted = await reply("11 hrs tá ótimo", [prompt], new Date(+afternoon+30_000), [], false);
  assert.match(accepted?.body || "", /foi remarcada/);
  assert.equal(state.appointment.startTime.toISOString(),"2026-12-14T14:00:00.000Z");
  assert.equal(state.notices.length,1);
  assert.equal(state.notices[0].eventType,"rescheduled");
  assert.equal(await reply("11 hrs tá ótimo", [prompt], new Date(+afternoon+40_000), [], false), null);
  assert.equal(state.notices.length,1);
});
test("SBC aproveita a reserva do dia sem lembrete visível e exige instrução para mover",async()=>{
  const afternoon = new Date("2026-12-07T19:43:00Z");
  const today = new Date("2026-12-07T18:00:00Z");
  fixture();
  Object.assign(state.appointment, { startTime: today, endTime: new Date(+today+1_800_000), status:"confirmado" });
  Object.assign(state.data, { startTime: today.toISOString() });
  delete state.data.confirmationMessageId;
  const team = { ...outgoing, body:"Como posso ajudar?", respondedByName:"Alice" };
  assert.equal(await reply("Não vou conseguir ir hoje", [team], afternoon, [], false), null);
  const result = await reply("Não vou conseguir ir hoje. Pode reagendar pra próxima segunda às 11 hrs", [team], afternoon, [], false);
  assert.match(result?.body || "", /14\/12, 11:00/);
  assert.equal(state.notices.length,1);
});
test("pergunta, sim a outra mensagem e ocorrência antiga preservam a avaliação",async()=>{
  fixture();assert.equal(await reply("Qual é o endereço?"),null);
  assert.equal(await reply("sim",[{...outgoing,id:"other",messageId:"other",body:"Deseja informações?",respondedByName:"Alice"}]),null);
  state.appointment.startTime=new Date(+start+86400000);assert.equal(await reply("confirmo"),null);
  assert.equal(state.notices.length,0);assert.equal(state.audits.length,0);
});
test("intervenção humana e mensagem mais recente invalidam uma decisão antes da gravação",async()=>{
  fixture();state.mode="manual";await assert.rejects(()=>reply("confirmo"));assert.equal(state.audits.length,0);
  fixture();state.source="new";await assert.rejects(()=>reply("pode cancelar"));assert.equal(state.audits.length,0);
});
test("escolhe o primeiro horário na faixa autorizada e mantém a hora se a pessoa apenas consulta",async()=>{
  fixture();
  state.busy=[new Date("2026-12-10T21:30:00Z")];
  const question=await reply("Teria como remarcar para quinta depois das 18h?");
  assert.match(question.body,/Qual horário/);
  assert.equal(+state.appointment.startTime,+start);
  const accepted=await reply("Pode remarcar para quinta depois das 18h");
  assert.match(accepted.body,/foi remarcada/);
  assert.equal(state.appointment.startTime.toISOString(),"2026-12-10T21:30:00.000Z");
});

test("Osasco acompanha uma reserva já feita no fim de semana e usa a caixa e a agenda locais", async () => {
  const sunday = new Date("2026-12-06T15:00:00Z");
  for (const [message, status, eventType] of [
    ["Confirmo minha presença", "confirmado", "confirmed"],
    ["Pode cancelar", "desmarcou", "cancelled"],
    ["Pode remarcar para quinta às 15h", "pendente", "rescheduled"],
  ]) {
    fixture("Osasco");
    state.data.bookingMessageId = state.data.confirmationMessageId;
    delete state.data.confirmationMessageId;
    const response = await reply(message, [], sunday, ["2026-12-10T15:00"]);
    assert.equal(response.status, status);
    assert.equal(state.notices[0].instanceId, LEADS_OSASCO_INSTANCE_ID);
    assert.equal(state.notices[0].eventType, eventType);
    assert.equal(state.audits[0].unit, "Osasco");
  }
  fixture("Osasco");
  state.busy = [new Date("2026-12-10T17:45:00Z")];
  const result = await reply("Pode remarcar para quinta às 15h", [], sunday, ["2026-12-10T15:00"]);
  assert.match(result.body, /outro dia e horário/u);
  assert.equal(+state.appointment.startTime, +start);
  assert.equal(await reply("Pode cancelar", [], now), null);
  // A vaga foi liberada ao pedir a remarcação; cancelar depois não avisa de novo.
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].eventType, "cancelled");
});

test("a escolha da remarcação soma o que a cliente já disse", () => {
  const carried = (dayKey, time) => ({ dayKey, time });
  // Conversa de 06/12: 19h acordado e, duas mensagens depois, só o dia.
  // Antes disso a Alice reofertava a manhã inteira e perdia as 19h.
  const dia = rescheduleOptions("Pode marcar para quinta-feira 10/12", [], now, undefined, carried(null, "19:00"));
  assert.equal(dia.chosen, true);
  assert.deepEqual(dia.slots, ["2026-12-10T19:00"]);

  // O inverso: dia acordado antes e agora só a hora.
  const hora = rescheduleOptions("As 10:00hs", [], now, undefined, carried("2026-12-10", null));
  assert.equal(hora.chosen, true);
  assert.deepEqual(hora.slots, ["2026-12-10T10:00"]);

  // Trocar de dia preserva a hora combinada.
  assert.deepEqual(rescheduleOptions("na verdade sexta 11/12", [], now, undefined, carried("2026-12-10", "19:00")).slots,
    ["2026-12-11T19:00"]);

  // Pedir outro período descarta a hora combinada em vez de travar.
  const tarde = rescheduleOptions("quinta de tarde", [], now, undefined, carried(null, "19:00"));
  assert.equal(tarde.chosen, false);
  assert.equal(tarde.time, null);
  assert.ok(tarde.slots.length > 1);

  // Dúvida e incerteza continuam sem fechar escolha.
  for (const texto of ["Tem quinta de tarde?", "talvez quinta"]) {
    assert.equal(rescheduleOptions(texto, [], now, undefined, carried(null, "19:00")).chosen, false, texto);
  }
});

test("repetir a mesma oferta encaminha para a equipe", async () => {
  fixture();
  const offer = await reply("Quero remarcar para quinta");
  assert.match(offer.body, /Para remarcar sua avaliação/);

  // A cliente responde sem fechar a escolha e a oferta sairia idêntica.
  const repeated = await reply("quinta", [{ ...outgoing, id: "prompt", messageId: "option",
    respondedByName: "Alice", body: offer.body }]);
  assert.equal(repeated.kind, "handoff");
  assert.equal(repeated.reason, "repeated_reschedule_clarification");
  // A agenda não se move num encaminhamento.
  assert.equal(+state.appointment.startTime, +start);
});

test("oferece outra data após lembrete manual, aviso de agendamento ou lembrete do dia, e já desmarca a avaliação", async () => {
  for (const kind of ["manual", "booking", "day"]) {
    fixture();
    const reminder = { ...outgoing };
    if (kind === "manual") {
      state.data.action = "evaluation_confirmation_no_response";
      state.data.messageId = reminder.messageId;
      reminder.respondedByName = "Equipe";
      reminder.body = "Podemos contar com sua presença? Se precisar, ajudamos a reagendar.";
    } else if (kind === "booking") {
      state.data.bookingMessageId = reminder.messageId;
      reminder.respondedByName = "Automação de agendamento";
      reminder.body = "Sua avaliação ficou agendada para amanhã.";
    } else {
      state.data.action = "evaluation_day_reminder";
      state.reminderSentAt = reminder.timestamp;
      const today = new Date(+now + 3_600_000);
      state.data.startTime = today.toISOString();
      Object.assign(state.appointment, { startTime: today, endTime: new Date(+today + 1_800_000) });
    }
    delete state.data.confirmationMessageId;
    const answer = await reply("Não vou poder comparecer", [reminder], now, [], false);
    assert.match(answer?.body ?? "", /reagend/iu, kind);
    assert.doesNotMatch(answer.body, /cancel|desmarc/iu);
    assert.equal(state.appointment.status, "desmarcou", kind);
    assert.deepEqual(state.notices.map(notice => notice.eventType), ["cancelled"], kind);
    assert.equal(state.audits.length, 1, kind);
  }
});

test("responder à cobrança manual de confirmação abre a remarcação", async () => {
  fixture();
  // Caso real de 08/12: a equipe cobrou a confirmação à mão, a cliente respondeu
  // a essa cobrança e o leitor não enxergava o registro desse tipo de automação,
  // então a remarcação nunca chegava ao fluxo que grava na agenda.
  const cobranca = { ...outgoing, id: "nudge", messageId: "nudge-id", respondedByName: "Vinicius Santos",
    body: "Olá! Ainda não recebemos sua confirmação. Se precisar, ajudamos a reagendar.",
    timestamp: new Date(+now - 30_000) };
  state.data = { ...state.data, action: "evaluation_confirmation_no_response", messageId: cobranca.messageId };

  const resposta = await reply("Precisamos reagendar", [cobranca]);
  assert.ok(resposta, "a remarcação precisa chegar ao fluxo determinístico");
  // O registro da cobrança só é encontrado se o tipo dela entrar na consulta.
  assert.ok(state.query.automation.triggerType.in.includes("evaluation_confirmation_no_response"));
  assert.match(resposta.body, /remarcar sua avaliação/);
  // Ofertou horários concretos e guardou o que ofertou.
  assert.ok(state.data.attendance.slots.length > 0);
  assert.equal(state.data.attendance.awaitingSlot, true);
  // A vaga é liberada, mas o horário só muda quando a escolha chega.
  assert.equal(state.appointment.status, "desmarcou");
  assert.equal(+state.appointment.startTime, +start);

  // E a escolha seguinte fecha a remarcação de verdade.
  const escolha = await reply("O primeiro", [cobranca,
    { ...outgoing, id: "prompt", messageId: "option", respondedByName: "Alice", body: resposta.body }]);
  assert.match(escolha.body, /foi remarcada/);
  assert.equal(state.notices[1].eventType, "rescheduled");
  assert.equal(state.appointment.status, "pendente");
  assert.notEqual(+state.appointment.startTime, +start);
});

test("cumprimento, letra esticada e sim curto ao pedido de presença confirmam a avaliação", async () => {
  const confirms = ["Oie, boa tarde\nPode confirmar 😊", "Olá, boa tarde Pode confirmar a minha presença", "Pode", "Podemos sim", "Olá bom dia podem sim",
    "Bom dia! Pode sim pf", "Podeeee Bom dia", "Oii, pode confirmar", "Sim sim pode confirma!! Boa tarde.", "Ok combinado", "Ok Sim", "Sim Boa noite",
    "Comfirmado", "Comparecerei 🤗🤗", "Bom dia, sim blz.", "Boa noite…\nPode confirmar a minha presença sim…\nAmanhã estarei aí…", "Oi, tudo bem? Pode confirmar"];
  for (const input of confirms) assert.equal(attendanceIntent(input, true, false), "confirm", input);
  for (const input of ["Oi", "Boa noite Não Não estou muito bem", "Sim Amanhã já posso fazer a aplicação?", "Boa tarde Sim 👏🏻 Desculpe Preciso adiar para o dia 09",
    "Oi perdão, mudaram minha escala de amanhã, vou estar no trabalho", "Pode me passar o endereço?", "Boa noite…\nPode confirmar…\nMas não sei se consigo ir",
    "Oie, boa tarde\nNão vou conseguir ir", "Podemos remarcar para a próxima semana?", "Ok, mas como funciona?", "👍🏽"]) assert.notEqual(attendanceIntent(input, true, false), "confirm", input);
  assert.equal(attendanceIntent("Podemos sim", false, false), "question");
  fixture();
  assert.match((await reply("Oie, boa tarde\nPode confirmar 😊")).body, /presença está confirmada/);
  assert.equal(state.appointment.status, "confirmado");
});

test("o texto da cliente é lido sem travar mesmo quando é longo", () => {
  const started = Date.now();
  attendanceIntent("oi ".repeat(2000) + "boa tarde ".repeat(500) + "x", true, false);
  attendanceIntent("pode confirmar" + "!".repeat(5000) + " boa tarde".repeat(800) + " x", true, false);
  attendanceIntent("sim, ".repeat(3000) + "x", true, false);
  assert.ok(Date.now() - started < 500);
});
test("adiar para o próximo ano é pedido de outra data, sem confundir ressalva ou promessa de voltar", () => {
  for (const input of ["Pode deixar para o próximo ano", "Só posso no ano que vem", "deixa pra janeiro", "Prefiro depois das festas",
    "Boa tarde Não vou conseguir ir Pode deixar para o próximo ano Obrigada", "Só consigo em janeiro", "Pode marcar para dia 12 de janeiro às 15h"])
    assert.equal(attendanceIntent(input, true, false), "reschedule", input);
  assert.equal(attendanceIntent("Pode deixar para janeiro?", true, false), "availability");
  for (const input of ["Se der pode deixar para janeiro", "Em janeiro eu viajo", "Ano que vem me organizo para marcar", "não quero deixar para janeiro", "Não posso deixar para janeiro", "Não precisa deixar para janeiro"])
    assert.notEqual(attendanceIntent(input, true, false), "reschedule", input);
  assert.notEqual(attendanceIntent("Pode deixar para o próximo ano", false, false), "reschedule");
});
test("SBC libera a vaga, oferece janeiro no horário de costume e remarca na data ofertada", async () => {
  const at = new Date("2026-12-22T17:02:10Z");
  const booked = new Date("2026-12-23T18:00:00Z");
  const absence = [["Boa tarde", 9], ["Não vou conseguir está", 7], ["Pode deixar para o próximo ano", 5]]
    .map(([body, seconds], index) => ({ id: "burst" + index, fromMe: false, type: "text", body, timestamp: new Date(+at - seconds * 1000) }));
  async function open() {
    fixture();
    Object.assign(state.appointment, { startTime: booked, endTime: new Date(+booked + 1_800_000) });
    state.data.startTime = booked.toISOString();
    return reply("Obrigada", absence, at);
  }
  const offer = await open();
  assert.match(offer.body, /^Sem problema, podemos deixar para janeiro/);
  assert.match(offer.body, /Tenho segunda-feira, 04\/01, 15:00; terça-feira, 05\/01, 15:00 ou quarta-feira, 06\/01, 15:00\./);
  assert.match(offer.body, /O horário anterior foi liberado/);
  assert.deepEqual(state.data.attendance.slots, ["2027-01-04T15:00", "2027-01-05T15:00", "2027-01-06T15:00"]);
  assert.equal(state.appointment.status, "desmarcou");
  assert.equal(state.notices[0].eventType, "cancelled");
  for (const [answer, expected] of [["Terça às 15h", "2027-01-05T18:00:00.000Z"], ["dia 6 às 16h", "2027-01-06T19:00:00.000Z"], ["A primeira", "2027-01-04T18:00:00.000Z"],
    ["Terça", "2027-01-05T18:00:00.000Z"], ["Pode ser segunda", "2027-01-04T18:00:00.000Z"], ["Segunda opção", "2027-01-05T18:00:00.000Z"]]) {
    const prompt = await open();
    const accepted = await reply(answer, [{ ...outgoing, id: "offer", messageId: "offer", respondedByName: "Alice", body: prompt.body, timestamp: new Date(+at + 1000) }], new Date(+at + 60_000));
    assert.ok(accepted, answer);
    assert.match(accepted.body, /foi remarcada/, answer);
    assert.equal(state.appointment.startTime.toISOString(), expected, answer);
    assert.equal(state.appointment.status, "pendente");
  }
});
test("consultar janeiro mantém a reserva até a escolha", async () => {
  const at = new Date("2026-12-22T17:02:10Z");
  fixture();
  state.appointment.startTime = new Date("2026-12-23T18:00:00Z");
  state.data.startTime = "2026-12-23T18:00:00.000Z";
  const offer = await reply("Pode deixar para janeiro?", [], at);
  assert.match(offer.body, /janeiro/);
  assert.equal(state.appointment.status, "pendente");
  assert.equal(state.notices.length, 0);
});
