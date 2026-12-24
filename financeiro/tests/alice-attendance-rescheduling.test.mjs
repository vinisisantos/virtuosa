import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { getEvaluationScheduleUnitConfigByUnit, LEADS_OSASCO_INSTANCE_ID, LEADS_SBC_INSTANCE_ID } from "../src/lib/whatsapp/evaluation-schedule-confirmation-message.ts";

registerHooks({ resolve(specifier, context, next) {
  if (specifier === "next/server") return { url: "data:text/javascript,export function after(){}", shortCircuit: true };
  return next(specifier, context);
} });

const now = new Date("2026-12-13T20:00:00Z");
const start = new Date("2026-12-14T18:00:00Z");
const grid = ["2026-12-17T10:00", "2026-12-17T10:30", "2026-12-17T11:00"];
const db = {};
globalThis.prisma = db;
const { prepareSbcAttendanceReply } = await import("../src/lib/ai-assistant/autonomy/attendance-reply.ts");

function conversation(unit) {
  const instanceId = unit === "SBC" ? LEADS_SBC_INSTANCE_ID : LEADS_OSASCO_INSTANCE_ID;
  const phone = "5511999990000";
  const duration = (unit === "SBC" ? 60 : 40) * 60_000;
  const appointment = { id: "evaluation", unit, procedimento: "Avaliação", status: "pendente", startTime: start,
    endTime: new Date(+start + duration), createdAt: new Date(+now - 2 * 86400000),
    clientPhone: phone, clientName: "Teste", evaluationProcedure: "Teste" };
  const history = [{ fromMe: true, messageId: "reminder", respondedByName: "Automação de agenda",
    timestamp: new Date(+now - 60_000), body: "Confirma sua presença?" }];
  const state = { appointment, notices: [], audits: [], triggerData: { appointmentId: appointment.id,
    instanceId, conversationId: "chat", startTime: start.toISOString(), confirmationMessageId: "reminder" } };
  const activatedAt = "2026-11-01T10:00:00Z";
  Object.assign(db, {
    $transaction: async operation => operation(db),
    $executeRaw: async () => 1,
    $queryRaw: async () => [{ eligible: true }],
    automationLog: {
      findMany: async () => [...(state.newerLog ? [state.newerLog] : []), { id: "log", triggerData: state.triggerData }],
      update: async ({ data }) => { state.triggerData = data.triggerData; },
    },
    whatsAppConversation: { findUnique: async () => ({ instanceId, aiMode: "agent", status: "open", commercialHolds: [] }) },
    whatsAppMessage: { findFirst: async () => history.at(-1) },
    agendamento: {
      findFirst: async ({ where }) => where.id === appointment.id && where.unit === unit
        && +where.startTime === +state.appointment.startTime && where.status.in.includes(state.appointment.status)
        ? state.appointment : null,
      findMany: async () => [{ startTime: start, endTime: appointment.endTime }],
      update: async ({ data }) => state.appointment = { ...state.appointment, ...data, updatedAt: now },
    },
    appSetting: { findUnique: async () => ({ value: JSON.stringify({ enabled: true, instanceId, approvedBy: "Teste", activatedAt,
      confirmationsActivatedAt: activatedAt, cancellationsActivatedAt: activatedAt, reschedulesActivatedAt: activatedAt,
      groupJid: "120363000000000000@g.us", groupName: unit === "Osasco" ? "Lead Osasco" : "AVALIAÇOES SBC" }) }) },
    whatsAppEvaluationGroupNotice: { findUnique: async () => null, updateMany: async () => ({ count: 0 }),
      upsert: async ({ create }) => { state.notices.push(create.eventType); return create; } },
    auditLog: { create: async ({ data }) => state.audits.push(data) },
    aliceAutonomousTurn: { updateMany: async () => ({ count: 1 }) },
  });

  async function reply(body, quotedMessageId) {
    const id = String(history.length);
    const source = { id, body, quotedMessageId, type: "text", fromMe: false, timestamp: now };
    history.push(source);
    const result = await prepareSbcAttendanceReply({
      turn: { id, origin: "inbound", sourceMessageId: id, instanceId, unit, conversationId: "chat", messagesJson: null },
      now, token: "claim", context: { source, messages: history, conversation: { instance: { unit }, contact: { phone } },
        prompt: { HORARIOS_OSASCO: grid } },
    });
    if (result?.kind === "reply") history.push({ fromMe: true, messageId: "alice-" + id,
      respondedByName: "Alice", timestamp: now, body: result.reply.body });
    return result?.reply;
  }
  /** Pergunta lateral respondida por outro caminho da Alice, sem passar pela remarcação. */
  async function aside(question, answer, author = {}) {
    assert.equal(await reply(question), undefined, question);
    history.push({ id: "side-" + history.length, fromMe: true, messageId: "side-" + history.length, type: "text", status: "sent",
      respondedByName: "Alice", timestamp: now, body: answer, ...author });
  }
  return { state, reply, aside, history };
}
const addresses = Object.fromEntries(["SBC", "Osasco"].map(unit => {
  const clinic = getEvaluationScheduleUnitConfigByUnit(unit);
  return [unit, "A " + clinic.clinicName + " fica na " + clinic.address + ".\n📍 " + clinic.locationUrl];
}));

for (const unit of ["SBC", "Osasco"]) {
  // Só SBC libera a vaga assim que a cliente avisa que não vem.
  const releases = unit === "SBC";
  const released = releases ? ["cancelled"] : [];
  test(unit + " conserva a reserva em dúvidas, hipóteses e negativas de troca", async () => {
    for (const text of ["Existe taxa para remarcar?", "Quanto custa reagendar?", "Posso remarcar caso precise?",
      "Se eu tiver imprevisto posso reagendar?", "Não vou remarcar, pode manter.", "Não precisa reagendar",
      "Não é pra remarcar", "Remarcar não", "Quero saber se posso mudar o horário", "Já remarcaram minha avaliação?",
      "Pode cancelar, qual é a taxa?", "Pode cancelar e quanto custa?"]) {
      const { state, reply } = conversation(unit);
      await reply(text);
      assert.equal(state.appointment.status, "pendente", text);
      assert.equal(+state.appointment.startTime, +start, text);
      assert.deepEqual(state.notices, [], text);
      assert.equal(state.audits.length, 0, text);
    }
  });

  test(unit + " consulta de alternativas mantém a hora até a escolha explícita", async () => {
    const { state, reply } = conversation(unit);
    const options = await reply("Teria como remarcar para quinta às 11h?");
    assert.match(options.body, /11:00/);
    assert.equal(state.appointment.status, "pendente");
    assert.deepEqual(state.notices, []);
    await reply("Pode ser às 11h");
    assert.equal(state.appointment.startTime.toISOString(), "2026-12-17T14:00:00.000Z");
    assert.deepEqual(state.notices, ["rescheduled"]);
  });

  test(unit + " acolhe o imprevisto e pede uma nova data sem sugerir cancelamento", async () => {
    const { state, reply } = conversation(unit);
    const invitation = await reply("NÃO VOU CONSEGUIR IR");
    assert.match(invitation.body, /imprevistos.*(dia|data).*reagend/iu);
    assert.doesNotMatch(invitation.body, /desmarc|cancel/iu);
    const clarification = await reply("sim");
    assert.match(clarification.body, /dia|data/iu);
    assert.doesNotMatch(clarification.body, /desmarc|cancel|confirmad/iu);
    assert.equal(state.appointment.status, releases ? "desmarcou" : "pendente");
    assert.equal(+state.appointment.startTime, +start);
    assert.deepEqual(state.notices, released);
    assert.equal(state.audits.length, released.length);
    const moved = await reply("Quinta às 11h");
    assert.match(moved.body, /remarcada.*17\/12.*11:00/u);
    assert.equal(state.appointment.status, "pendente");
    assert.deepEqual(state.notices, [...released, "rescheduled"]);
  });

  test(unit + " aviso de ausência depois do agendamento desmarca, avisa o grupo e convida para nova data", async () => {
    const c = conversation(unit);
    Object.assign(c.history[0], { respondedByName: "Automação de agendamento", body: "Sua presença já está confirmada." });
    c.state.triggerData.bookingMessageId = "reminder";
    delete c.state.triggerData.confirmationMessageId;
    c.state.appointment.status = "confirmado";
    const answer = await c.reply("Bom dia! Tudo bem ? Não consigo ir amanhã , vou juntar um dinheiro para eu fazer avaliação e já começar o procedimento");
    assert.match(answer.body, /reagendarmos sua avaliação\?$/u);
    assert.equal(answer.status, releases ? "desmarcou" : "confirmado");
    assert.equal(c.state.appointment.status, releases ? "desmarcou" : "confirmado");
    assert.deepEqual(c.state.notices, released);
    await c.reply("Quinta às 11h");
    assert.equal(c.state.appointment.status, "pendente");
    assert.deepEqual(c.state.notices, [...released, "rescheduled"]);
  });

  if (releases) test(unit + " avaliação desmarcada pela equipe durante o convite volta à agenda com a nova data", async () => {
    const c = conversation(unit);
    await c.reply("Tive um imprevisto");
    c.state.appointment.status = "desmarcou";
    await c.reply("Quinta às 11h");
    assert.equal(c.state.appointment.status, "pendente");
    assert.equal(c.state.appointment.startTime.toISOString(), "2026-12-17T14:00:00.000Z");
    assert.deepEqual(c.state.notices, ["rescheduled"]);
  });

  test(unit + " atraso, horário recusado, outro dia ou imprevisto sem ausência clara não desmarcam", async () => {
    for (const text of ["Acho que não vou conseguir chegar no horário, estou muito atrasada", "Não consigo às 12h30",
      "Sábado não consigo", "De manhã não consigo", "Tive um imprevisto", "Não consigo ir nesse horário", "Hoje não consigo ir, só amanhã"]) {
      const { state, reply } = conversation(unit);
      await reply(text);
      assert.equal(state.appointment.status, "pendente", text);
      assert.deepEqual(state.notices, [], text);
    }
    if (releases) {
      const c = conversation(unit);
      const first = await c.reply("Tive um imprevisto");
      const second = await c.reply("Não vou conseguir ir");
      assert.ok(second && second.body !== first.body, "não repete a mesma frase");
      assert.equal(c.state.appointment.status, "desmarcou");
    }
    const refused = conversation(unit);
    await refused.reply("Teria como remarcar para quinta às 11h?");
    await refused.reply("Não consigo");
    assert.equal(refused.state.appointment.status, "pendente", "recusou a oferta, não a visita");
  });

  test(unit + " aproveita a alternativa na própria mensagem sem oferecer o dia recusado", async () => {
    const { state, reply } = conversation(unit);
    const answer = await reply("Não vou conseguir ir amanhã. Pode ser quinta às 11h?");
    assert.match(answer.body, /17\/12.*11:00/u);
    assert.doesNotMatch(answer.body, /14\/12|cancel|desmarc|remarcada/iu);
    assert.equal(+state.appointment.startTime, +start);
    assert.deepEqual(state.notices, released);
    const result = await reply("Sim");
    assert.match(result.body, /remarcada.*17\/12.*11:00/u);
    assert.deepEqual(state.notices, [...released, "rescheduled"]);
  });

  test(unit + " nova opção após lembrete manual continua válida depois de uma dúvida sobre endereço", async () => {
    const c = conversation(unit);
    Object.assign(c.history[0], { respondedByName: "Equipe", body: "Podemos contar com sua presença?" });
    c.state.triggerData.action = "evaluation_confirmation_no_response";
    c.state.triggerData.messageId = "reminder";
    delete c.state.triggerData.confirmationMessageId;
    const offer = await c.reply("Amanhã não consigo. Pode ser quinta às 11h?");
    assert.match(offer?.body ?? "", /17\/12.*11:00/u);
    await c.aside("Qual o endereço?", addresses[unit]);
    await c.reply("Sim");
    assert.deepEqual(c.state.notices, released, "o sim pode ser sobre o endereço");
    const done = await c.reply("Quinta às 11h");
    assert.match(done?.body ?? "", /remarcada.*17\/12.*11:00/u);
    assert.deepEqual(c.state.notices, [...released, "rescheduled"]);
  });

  test(unit + " pedido de cancelamento explícito prevalece e não há insistência após recusa", async () => {
    for (const message of ["Não vou conseguir ir, pode cancelar", "Não posso comparecer, cancele minha avaliação por favor"]) {
      const { state, reply } = conversation(unit);
      const response = await reply(message);
      assert.equal(state.appointment.status, "desmarcou", message);
      assert.deepEqual(state.notices, ["cancelled"]);
      assert.doesNotMatch(response.body, /\?/u);
    }
    const { state, reply } = conversation(unit);
    assert.match((await reply("Não vai dar pra eu ir amanhã"))?.body ?? "", /reagend/iu);
    await reply("Pode cancelar");
    assert.deepEqual(state.notices, ["cancelled"]);
    for (const text of ["Não vou conseguir ir e não quero reagendar", "Não vou conseguir ir, eu aviso depois"]) {
      const c = conversation(unit);
      const answer = await c.reply(text);
      if (!releases) {
        assert.doesNotMatch(answer?.body ?? "", /reagend|remarc|desmarc|cancel/iu, text);
        assert.deepEqual(c.state.notices, [], text);
        continue;
      }
      assert.match(answer.body, /foi desmarcada/u, text);
      assert.doesNotMatch(answer.body, /\?/u, text);
      assert.equal(c.state.appointment.status, "desmarcou", text);
      assert.deepEqual(c.state.notices, ["cancelled"], text);
    }
    for (const text of ["Não vou conseguir ir, mas não quero cancelar", "Não consigo pagar no cartão", "Tive um imprevisto, mas vou comparecer", "Se eu não conseguir ir amanhã?"]) {
      const c = conversation(unit);
      const answer = await c.reply(text);
      assert.doesNotMatch(answer?.body ?? "", /reagend|remarc|desmarc|cancel/iu, text);
      assert.deepEqual(c.state.notices, [], text);
    }
  });

  test(unit + " a vaga liberada só volta à agenda com uma nova escolha", async () => {
    for (const text of ["Ok", "Sim", "Combinado", "Confirmo minha presença", "Qual o horário da minha avaliação?"]) {
      const { state, reply } = conversation(unit);
      const offer = await reply("Quero remarcar para quinta");
      assert.match(offer.body, /liberado/);
      assert.equal(state.appointment.status, "desmarcou");
      const pending = await reply(text);
      assert.equal(state.appointment.status, "desmarcou", text);
      assert.match(pending.body, /liberado/, text);
      assert.equal(state.triggerData.attendance.unmarked, true);
      assert.equal(state.triggerData.attendance.awaitingSlot, true);
      assert.deepEqual(state.notices, ["cancelled"]);
      await reply("11h");
      assert.equal(state.appointment.startTime.toISOString(), "2026-12-17T14:00:00.000Z");
      assert.equal(state.appointment.status, "pendente");
      assert.deepEqual(state.notices, ["cancelled", "rescheduled"]);
      assert.equal(state.audits.length, 2);
    }
  });

  test(unit + " sim escolhe a única opção apresentada sem reativar o horário anterior", async () => {
    const { state, reply } = conversation(unit);
    await reply("Tem como remarcar para quinta às 11h?");
    assert.deepEqual(state.triggerData.attendance.slots, ["2026-12-17T11:00"]);
    await reply("sim");
    assert.equal(state.appointment.startTime.toISOString(), "2026-12-17T14:00:00.000Z");
    assert.deepEqual(state.notices, ["rescheduled"]);
  });

  test(unit + " citar o pedido antigo de confirmação não reabre o horário liberado", async () => {
    const { state, reply } = conversation(unit);
    await reply("Quero remarcar para quinta");
    await reply("sim", "reminder");
    assert.equal(state.appointment.status, "desmarcou");
    assert.deepEqual(state.notices, ["cancelled"]);
  });

  test(unit + " data incompatível não herda a quinta-feira da remarcação", async () => {
    for (const text of ["25/12 às 10h", "31/02 às 10h", "quarta 17/12 às 10h", "dia 25 às 10h",
      "25.12 às 10h", "17/12/27 às 11h", "31 de dezembro às 10h", "Tenho reunião às 11h"]) {
      const { state, reply } = conversation(unit);
      await reply("Quero remarcar para quinta");
      const retry = await reply(text);
      assert.equal(state.appointment.status, "desmarcou", text);
      assert.equal(+state.appointment.startTime, +start, text);
      assert.doesNotMatch(retry.body, /foi remarcada/);
      assert.deepEqual(state.notices, ["cancelled"]);
      await reply("Quinta às 11h");
      assert.deepEqual(state.notices, ["cancelled", "rescheduled"]);
    }
  });

  test(unit + " aceita confirmação, cancelamento e remarcação inequívocos", async () => {
    for (const [text, event] of [["Ok", "confirmed"], ["Pode cancelar", "cancelled"],
      ["Precisamos reagendar", "cancelled"], ["Não posso ir, quero remarcar", "cancelled"],
      ["Vou precisar remarcar", "cancelled"], ["Pode remarcar para quinta às 11h", "rescheduled"],
      ["Pode reagendar para dia 17 às 11h", "rescheduled"], ["Pode trocar o horário para 17/12 às 10.30h", "rescheduled"]]) {
      const { state, reply } = conversation(unit);
      await reply(text);
      assert.deepEqual(state.notices, [event], text);
    }
  });

  test(unit + " conserva a remarcação depois de uma pergunta neutra", async () => {
    for (const asides of [[["Qual o endereço?", addresses[unit]]],
      [["Qual o endereço?", addresses[unit]], ["Tem estacionamento?", "Temos vagas em frente à clínica."]]]) {
      const { state, reply, aside } = conversation(unit);
      await reply("Quero remarcar para quinta");
      for (const [question, answer] of asides) await aside(question, answer);
      const done = await reply("11h");
      assert.match(done?.body || "", /foi remarcada/);
      assert.equal(state.appointment.startTime.toISOString(), "2026-12-17T14:00:00.000Z");
      assert.deepEqual(state.notices, ["cancelled", "rescheduled"]);
    }
  });

  test(unit + " não retoma a remarcação após retirada, equipe, prazo, outra ocorrência ou citação de outro assunto", async () => {
    const asked = ["Qual o endereço?", addresses[unit]];
    for (const [name, change] of [
      ["retirada", async c => { await c.aside(...asked); c.history.splice(-1, 0, { id: "x", fromMe: false, type: "text", body: "Deixa, não quero mais", timestamp: now }); }],
      ["equipe", c => c.aside(...asked, { respondedBy: "operator", respondedByName: "Equipe" })],
      ["nova oferta", c => c.aside("Qual o endereço?", "Ficamos na avenida. Na sexta, 18/12, tenho 10h. Pode ser?")],
      ["prazo", async c => { await c.aside(...asked); c.history.find(m => m.body.includes("liberado")).timestamp = new Date(+now - 25 * 3600000); }],
      ["envio sem prova", c => c.aside(...asked, { status: "failed" })],
      ["outra ocorrência", async c => { await c.aside(...asked); c.state.newerLog = { id: "new", executedAt: new Date(+now + 1000),
        triggerData: { ...c.state.triggerData, attendance: undefined, appointmentId: "another", startTime: "2026-12-20T14:00:00.000Z" } }; }],
    ]) {
      const c = conversation(unit);
      await c.reply("Quero remarcar para quinta");
      await change(c);
      await c.reply("11h");
      assert.equal(c.state.appointment.status, "desmarcou", name);
      assert.equal(+c.state.appointment.startTime, +start, name);
      assert.deepEqual(c.state.notices, ["cancelled"], name);
    }
    const quoted = conversation(unit);
    await quoted.reply("Quero remarcar para quinta");
    await quoted.aside(...asked);
    await quoted.reply("11h", quoted.history.at(-1).messageId);
    assert.deepEqual(quoted.state.notices, ["cancelled"], "citou o endereço");
    const offer = quoted.history.find(message => message.body.includes("liberado"));
    quoted.history.pop();
    await quoted.reply("11h", offer.messageId);
    assert.deepEqual(quoted.state.notices, ["cancelled", "rescheduled"], "citou a própria oferta");
  });
}
