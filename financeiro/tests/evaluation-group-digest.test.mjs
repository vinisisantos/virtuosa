import assert from "node:assert/strict";
import test, { before, beforeEach } from "node:test";
import { state, pg, api, database, dispatch, notice, saveConfig } from "./fixtures/evaluation-group-reschedule.mjs";
import { scheduledEvaluationStatus } from "../src/lib/sbc-evaluation-eve.ts";

const at = (time, day = "2026-12-16") => new Date(`${day}T${time}:00-03:00`);
const clock = () => state.now;
const fetcher = async (_url, { body }) => {
  state.sent.push(JSON.parse(body));
  return Response.json({ key: { id: `receipt-${state.sent.length}` } });
};
async function run(time, opts = {}, day) {
  state.now = at(time, day);
  const { processSbcEvaluationDigest } = await import("../src/lib/whatsapp/evaluation-group-digest.ts");
  return processSbcEvaluationDigest({ database: database(), fetcher, now: clock, ...opts });
}
before(async () => {
  await pg.exec('ALTER TABLE "AppSetting" ADD COLUMN id text, ADD COLUMN "updatedAt" timestamp, ADD COLUMN "createdAt" timestamp default now()');
});
beforeEach(async () => {
  await pg.exec('TRUNCATE "Agendamento", "WhatsAppEvaluationGroupNotice"');
  state.now = at("16:30", "2026-12-15");
});
async function book(id, name, time, procedure, status = "confirmado", extra = {}) {
  const appointment = { ...state.appointment, id, clientName: name, startTime: at(time), evaluationProcedure: procedure,
    updatedAt: clock(), createdAt: clock(), status, ...extra };
  await pg.query(`INSERT INTO "Agendamento" (id,"clientName","startTime","evaluationProcedure","createdAt","updatedAt",status,unit,procedimento,"clientPhone")
    VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9)`, [id, name, appointment.startTime, procedure, clock(), status, appointment.unit, appointment.procedimento, appointment.clientPhone]);
  const idNotice = await api.enqueueEvaluationGroupNotice(database(), { appointment, isNew: true }, clock());
  if (idNotice && clock() < at("00:00")) {
    assert.equal((await dispatch(idNotice,{fetcher:async()=>Response.json({id:"previous"})})).status,"submitted");
  }
  return { appointment, idNotice };
}
async function morning() {
  await book("c","Carla Ramos","17:00","Botox — possível aplicação no dia");
  await book("a","Ana Martins","10:00","Lipo Laser");
  await book("b","Beatriz Silva","12:00","Glúteos Perfeitos");
  return book("d","Daniela Gomes","14:00","Preenchimento","pendente");
}
test("às 8h30 sai uma lista ordenada só de confirmadas de SBC com o procedimento manual inteiro", async () => {
  await morning();
  await book("foreign","Outra Unidade","11:00","Laser","confirmado",{unit:"Osasco"});
  await book("future","Outra Data","12:00","Laser","confirmado",{startTime:at("12:00","2026-12-17")});
  await run("08:29");
  assert.equal(state.sent.length,0);
  await run("08:30");
  assert.equal(state.sent.length,1);
  assert.equal(state.sent[0].number,state.config.groupJid);
  assert.match(state.sent[0].text,/Avaliações confirmadas.*16\/12.*SBC.*10h00 — Ana M\..*Lipo Laser.*12h00 — Beatriz S\..*Glúteos Perfeitos.*17h00 — Carla R\..*Botox — possível aplicação no dia.*Total de hoje: 3/s);
  assert.doesNotMatch(state.sent[0].text,/Daniela|Outra|5511|Ramos/);
});

test("duas execuções simultâneas, atrasos e passagem do horário não repetem o resumo", async () => {
  await morning();
  await Promise.all([run("08:30"),run("08:30")]);
  await run("08:45");
  await run("10:15");
  assert.equal(state.sent.length,1);
  const rows = (await pg.query(`SELECT value FROM "AppSetting" WHERE key LIKE 'sbc-evaluation-digest:%'`)).rows;
  assert.equal(rows.length,1);
  assert.doesNotMatch(rows[0].value,/Ana|Botox|5511|Glúteos/);
  assert.equal(JSON.parse(rows[0].value).phase,"submitted");
});
test("sem comprovante, a mesma lista fica para conferência, sem reenvio mesmo após expirar", async () => {
  await morning();
  const noReceipt = async () => { state.sent.push({}); throw Error("timeout"); };
  assert.equal((await run("08:30",{fetcher:noReceipt})).status,"uncertain");
  await run("09:00");
  assert.equal(state.sent.length,1);
});
test("na disputa com edição ou desativação anterior ao envio, não sai lista obsoleta", async () => {
  await morning();
  await run("08:30",{database:database({beforeFence:async()=> {
    await pg.exec(`UPDATE "Agendamento" SET "evaluationProcedure"='Revisado' WHERE id='c'`);
  }})});
  assert.equal(state.sent.length,0);
  await run("08:45",{database:database({beforeFence:async()=> {
    state.config.enabled=false;
    await saveConfig();
  }})});
  assert.equal(state.sent.length,0);
});

async function transition(appointment, status) {
  const previousStatus = appointment.status;
  appointment.status = status;
  await pg.query('UPDATE "Agendamento" SET status=$1 WHERE id=$2',[status,appointment.id]);
  const result = await api.enqueueEvaluationGroupStatusNotice(database(), { appointment, previousStatus }, clock());
  return result.noticeId;
}
async function recover() {
  state.now = new Date(+clock()+60_000);
  return api.recoverEvaluationGroupNotices({database: database(), fetcher, now: clock, limit:3});
}
test("às 11h a confirmação entra com 12h, 14h e 17h sem o aviso avulso nem as 10h", async () => {
  const { appointment } = await morning();
  await run("08:30");
  state.now = at("11:00");
  const id = await transition(appointment,"confirmado");
  assert.equal((await dispatch(id)).status,"skipped");
  await recover();
  assert.equal(state.sent.length,2);
  assert.match(state.sent[1].text,/Agenda atualizada.*12h00.*14h00 — Daniela G\..*Preenchimento.*17h00.*Nova confirmação.*3 avaliações pela frente/s);
  assert.doesNotMatch(state.sent[1].text,/10h00|Ana|Telefone/);
  assert.equal((await notice(id)).state,"submitted");
  assert.equal((await notice(id)).providerMessageId,"receipt-2");
  await run("11:15");
  assert.equal(state.sent.length,2);
});
test("confirmação às 8h30 e cron se encontram em apenas uma mensagem", async () => {
  const { appointment } = await morning();
  state.now = at("08:30");
  const id = await transition(appointment,"confirmado");
  await Promise.all([dispatch(id),run("08:30")]);
  await recover();
  assert.equal(state.sent.length,1);
  assert.match(state.sent[0].text,/Daniela G\..*Total de hoje: 4/s);
});

test("novos encaixes e confirmações próximos usam uma lista, com contagem separada e sem telefone", async () => {
  const { appointment } = await morning();
  await run("08:30");
  state.now=at("11:00");
  const scheduled = await book("e","Eva Luz","13:30","Botox — possível aplicação no dia","pendente");
  const cid = await transition(appointment,"confirmado");
  assert.equal((await dispatch(scheduled.idNotice)).status,"skipped");
  await recover();
  assert.equal(state.sent.length,2);
  assert.match(state.sent[1].text,/12h00.*13h30 — Eva L\..*Botox — possível aplicação no dia.*[Aa]guardando confirmação.*14h00.*17h00.*3 confirmadas.*1 aguardando/s);
  assert.equal((await notice(cid)).providerMessageId,(await notice(scheduled.idNotice)).providerMessageId);
  await transition(scheduled.appointment,"confirmado");
  await recover();
  assert.equal(state.sent.length,3);
  assert.doesNotMatch(state.sent[2].text,/aguardando|Telefone/);
  assert.match(state.sent[2].text,/4 avaliações pela frente/);
});
test("remarcação para hoje, mudança de hora e saída para outro dia atualizam só a lista", async () => {
  const {appointment} = await book("a","Ana Martins","12:00","Lipo Laser","pendente",{startTime:at("12:00","2026-12-22")});
  await run("08:30");
  assert.match(state.sent[0].text,/Nenhuma avaliação confirmada/);
  async function move(to) {
    const previousStartTime = appointment.startTime;
    appointment.startTime=to;
    appointment.updatedAt=clock();
    await pg.query('UPDATE "Agendamento" SET "startTime"=$1,"updatedAt"=$2 WHERE id=$3',[to,clock(),appointment.id]);
    const res = await api.enqueueEvaluationGroupReschedule(database(), {appointment, previousStartTime},clock());
    assert.equal(res.status,"queued");
    await recover();
  }
  await move(at("12:00"));
  assert.match(state.sent[1].text,/12h00 — Ana.*[Aa]guardando confirmação/s);
  await move(at("15:00"));
  assert.match(state.sent[2].text,/15h00 — Ana.*[Rr]eagendad/s);
  await move(at("13:30","2026-12-17"));
  assert.match(state.sent[3].text,/Nenhuma avaliação restante/);
  assert.doesNotMatch(state.sent[3].text,/Ana|13h30|15h00/);
  assert.equal(state.sent.length,4);
});
test("cancelamento da última avaliação avisa que a lista ficou vazia",async()=>{
  const {appointment}=await book("a","Ana Martins","12:00","Lipo Laser");
  await run("08:30");
  await transition(appointment,"desmarcou");
  await recover();
  assert.equal(state.sent.length,2);
  assert.match(state.sent[1].text,/[Dd]esmarcada.*Nenhuma avaliação restante/s);
  assert.doesNotMatch(state.sent[1].text,/Ana/);
});

test("semana simulada, sábado antecipado, domingo e recesso fechados, sem repetição por relógio",async()=>{
  const dates = ["2026-12-16","2026-12-17","2026-12-18","2026-12-19","2026-12-20","2026-12-21","2026-12-22","2026-12-24","2027-01-01"];
  for(const date of dates){
    const before=state.sent.length;
    const closed=["2026-12-20","2026-12-24","2027-01-01"].includes(date);
    const saturday=date==="2026-12-19";
    await run(saturday?"07:29":"08:29",{},date);
    assert.equal(state.sent.length,before);
    await run(saturday?"07:30":"08:30",{},date);
    await run("09:00",{},date);
    assert.equal(state.sent.length,before+(closed?0:1));
  }
  assert.equal(state.sent.length,6);
});
test("fora do grupo aprovado, de sua ativação ou sem comprovação de origem não aparece no resumo",async()=>{
  await morning();
  await pg.exec(`UPDATE "WhatsAppEvaluationGroupNotice" SET "groupJid"='888@g.us' WHERE "appointmentId"='a';
    DELETE FROM "WhatsAppEvaluationGroupNotice" WHERE "appointmentId"='b';
    UPDATE "WhatsAppEvaluationGroupNotice" SET "configActivatedAt"='2025-01-01' WHERE "appointmentId"='c';`);
  await run("08:30");
  assert.doesNotMatch(state.sent[0].text,/Ana|Beatriz|Carla|Daniela/);
  state.config.enabled=false;
  await saveConfig();
  await run("08:30",{},"2026-12-17");
  assert.equal(state.sent.length,1);
});
test("na véspera o registro e o primeiro aviso preservam confirmação e texto manual",async()=>{
  state.now=at("19:30");
  const startTime=at("11:00","2026-12-17");
  const status=scheduledEvaluationStatus("SBC","Avaliação",startTime,"pendente",clock());
  assert.equal(status,"confirmado");
  const {idNotice}=await book("a","Ana Martins","11:00","Botox — possível aplicação no dia",status,{ startTime });
  assert.equal((await dispatch(idNotice)).status,"submitted");
  assert.match(state.sent[0].text,/Nova avaliação.*Botox — possível aplicação no dia/s);
  await run("08:30",{},"2026-12-17");
  assert.match(state.sent[1].text,/Avaliações confirmadas.*Botox — possível aplicação no dia/s);
  for (const msg of state.sent) assert.equal(msg.text.match(/possível aplicação no dia/g)?.length,1);
});
test("edição do texto aparece só no próximo resumo motivado por uma mudança de agenda",async()=>{
  const {appointment}=await morning();
  await run("08:30");
  await pg.exec(`UPDATE "Agendamento" SET "evaluationProcedure"='Botox — observação manual' WHERE id='c'`);
  await run("08:45");
  assert.equal(state.sent.length,1);
  await transition(appointment,"confirmado");
  await recover();
  assert.match(state.sent[1].text,/Botox — observação manual/);
});
test("um pedido sem comprovante não impede uma confirmação nova, mesmo com resposta sem ID", async()=>{
  const {appointment}=await morning();
  await run("08:30",{fetcher:async(_url,options)=>{state.sent.push(JSON.parse(options.body));return Response.json({});}});
  await run("08:45");
  assert.equal(state.sent.length,1);
  await transition(appointment,"confirmado");
  await recover();
  assert.equal(state.sent.length,2);
  assert.match(state.sent[1].text,/14h00 — Daniela G\./);
});

test("o texto manual aparece uma única vez e não determina o estado da avaliação",async()=>{
  state.now=at("07:00");
  const {idNotice}=await book("a","Ana Martins","11:00","Botox — possível aplicação no dia","pendente");
  assert.equal((await dispatch(idNotice)).status,"skipped");
  await run("08:30");
  await recover();
  assert.equal(state.sent.length,1);
  assert.equal(state.sent[0].text.match(/possível aplicação no dia/g)?.length,1);
  assert.match(state.sent[0].text,/0 confirmadas · 1 aguardando confirmação/);
});
test("cancelar uma pendência ausente da lista não herda o recibo da manhã",async()=>{
  const {appointment}=await morning();
  await run("08:30");
  state.now=at("09:01");
  const id=await transition(appointment,"desmarcou");
  await recover();
  assert.equal(state.sent.length,1);
  assert.equal((await notice(id)).providerMessageId,null);
  assert.equal((await notice(id)).state,"cancelled");
});
test("perder a gravação do recibo também não reabre o envio, inclusive após reinício",async()=>{
  await morning();
  let writes=0;
  const db=database({beforeFence:async()=>{if(++writes===2)throw Error("receipt storage");}});
  const outcome=await run("08:30",{database:db});
  assert.equal(outcome.status,"uncertain");
  await run("08:45");
  assert.equal(state.sent.length,1);
});
