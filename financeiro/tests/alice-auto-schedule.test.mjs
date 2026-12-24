import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as weekend from "../src/lib/ai-assistant/autonomy/unit-window.ts";
import * as localAgenda from "../src/lib/ai-assistant/autonomy/osasco-agenda.ts";
import * as autonomyPolicy from "../src/lib/ai-assistant/autonomy/policy.ts";
import * as assistantPolicy from "../src/lib/ai-assistant/policy.ts";
import { buildSbcEvaluationOptions } from "#lib/ai-assistant/sbc-scheduling-policy";
import * as schedulingExchange from "#lib/ai-assistant/sbc-scheduling-exchange";
import { SBC_PROCEDURE_QUESTION, EVALUATION_PROCEDURE_CLARIFICATION, EVALUATION_PROCEDURE_CONFIRMATION, selectSbcSchedulingExchange }
  from "#lib/ai-assistant/sbc-scheduling-exchange";
import { projectAliceAudioHistory } from "../src/lib/alice/audio/history.ts";
import { campaignFromPrefilledMetaLeadMessage } from "../src/lib/campaign-track-mapping.ts";
import { aliceCampaignOpening } from "../src/lib/pink-friday-sbc.ts";

import * as quotedMessage from "../src/lib/ai-assistant/quoted-message.ts";
import * as acceptedCampaign from "../src/lib/ai-assistant/accepted-campaign.ts";
import * as nameReply from "#lib/ai-assistant/evaluation-name-reply";
import { normalizeAppointmentClientName } from "#lib/appointment-client-name";
import { shouldUpdateContactName } from "../src/lib/whatsapp/contact-name.ts";

function fixture(options = {}) {
  const now = options.now ? Date.parse(options.now) : Date.now();
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const unit = options.unit || "SBC";
  const phone = options.phone || "5511999999999";
  const instanceId = options.instanceId || (unit === "Osasco" ? weekend.LEADS_OSASCO_INSTANCE_ID : autonomyPolicy.ALICE_AUTONOMY_INSTANCE_ID);
  const configKey = autonomyPolicy.aliceAutonomyConfigKey(instanceId);
  const slot = options.slot || buildSbcEvaluationOptions(new Date(now))[0];
  const [date, time] = slot.split("T");
  const [year, month, day] = date.split("-");
  const [hour, minute] = time.split(":");
  const activation = JSON.stringify({ enabled: true, activatedAt: new Date(now - 60_000).toISOString() });
  const offer = { id: "offer", body: options.offerBody || `Podemos agendar em ${day}/${month}/${year} às ${hour}h${minute}?`, fromMe: true, status: "delivered", respondedByName: 'Alice', respondedBy: null, timestamp: new Date(now - 30_000), createdAt: new Date(now - 30_000) };
  const reply = { id: options.replyId || "reply", type: "text", body: options.replyBody || "Pode ser", fromMe: false, status: "read", timestamp: new Date(now - 10_000), createdAt: new Date(now - 10_000),
    ...(options.replyQuotes ? { quotedMessageId: options.replyQuotes } : {}) };
  const extraReplies = (options.beforeReply || []).map((body, index) => ({ ...reply, id: `part-${index}`, body, timestamp: new Date(now - 20_000 + index) }));
  const continuation = (options.afterOffer || []).map((message, index) => ({ ...reply, quotedMessageId: null, ...message, id: `continuation-${index}`,
    timestamp: new Date(now - 25_000 + index), ...(message.fromMe ? { respondedByName: 'Alice' } : {}) }));
  const sourceMessage = { ...reply, quotedMessageId: null, id: "source", body: options.sourceBody || "Olá, vim pelo Botox Terço Superior", timestamp: new Date(now - (options.adAgeMs ?? 40_000)) };
  const prior = [...(options.noShowInvitation ? [{ ...offer, id: "missed", respondedByName: "Automação de agenda",
    timestamp: new Date(now - 60_000), body: "Você não conseguiu comparecer. Vamos reagendar?" }] : []),
    sourceMessage, ...(options.beforeOffer || []).map((body, i) => ({ ...sourceMessage, id: `prior-${i}`, body })),
    ...(options.priorMessages || []).map((message, i) => ({ ...offer, timestamp: new Date(now - 35_000 + i), id: `prior-message-${i}`, ...message }))];
  const state = { ledger: null, appointment: null, sent: 0, updates: 0, locks: [], after: [], groupNotices: [], appointmentInput: null, confirmationInput: null,
    turnPatch: null, confirmationSawIntent: false };
  const deal = { id: "deal", clientId: "client", clientName: "Cliente Teste", unit, stage: options.stage || "novo_lead", commercialStatus: null,
    pipelineId: options.legacyDeal ? null : "pipeline", stageId: options.legacyDeal ? null : "old-stage",
    updatedAt: new Date(now - 100_000), notes: null };
  const tx = {
    $queryRaw: async (strings) => {
      const query = strings.join("?"); state.locks.push(query);
      if (query.includes('"AliceAutoSchedule"') && query.includes('"Agendamento"')) {
        assert.match(query, /nao_compareceu/);
        assert.match(query, /FOR UPDATE OF a/);
        assert.match(query, /NOT EXISTS/);
        return options.validMissedBooking ? [{ id: "previous", evaluationProcedure: options.missedProcedure, updatedAt: new Date(now - 61_000) }] : [];
      }
      if (query.includes('"WhatsAppConversation"')) return [{ instanceId: options.autonomy ? instanceId : "sbc-instance", contactId: "contact", aiMode: options.humanTakeover ? "manual" : options.autonomy ? "agent" : "suggestions", blockedAt: null, archivedAt: null, status: "open" }];
      if (query.includes('"AliceAutonomousTurn"')) {
        assert.match(query, /"claimedAt">=NOW\(\)/);
        return options.expiredLease ? [] : [{ id: "turn" }];
      }
      if (query.includes('"WhatsAppInstance"')) return [{ unit }];
      if (query.includes('"WhatsAppContact"')) return [{ phone, unit, name: options.lockedContactName ?? options.contactName }];
      if (query.includes('"Client"')) return [{ name: options.clientName ?? "Cliente Teste", phone, unit, isActive: true, campaignName: options.changedCampaign ? "Outra campanha" : options.campaignName || null }];
      if (query.includes('"AppSetting"') && query.includes('"key", "value"')) return [
        { key: configKey, value: JSON.stringify({ enabled: !options.pausedAutonomy, instanceId, activatedAt: new Date(now - 60_000).toISOString() }) },
        { key: assistantPolicy.AI_ASSISTANT_CONFIG_KEY, value: JSON.stringify({ enabled: !options.pausedAssistant }) },
      ];
      if (query.includes('"AppSetting"')) return [{ value: options.changedActivation ? "{}" : activation }];
      throw new Error(`unexpected SQL ${query}`);
    },
    whatsAppMessage: { findFirst: async (query) => query.where.id ? (options.changedCampaignMessage ? null : { id: query.where.id }) : ({ id: options.newMedia ? "new-audio" : reply.id }), findMany: async () => [
      ...(options.changedPrior ? prior.slice(0, -1) : prior),
      options.changedMessage ? { ...offer, id: "different" } : offer,
      ...continuation.map((message) => options.changedContinuation && message.fromMe ? { ...message, respondedByName: 'Operadora' } : message),
      ...extraReplies.map((message) => options.changedPart ? { ...message, body: 'Não quero mais' } : message), reply,
    ].reverse() },
    aliceAutoSchedule: {
      findUnique: async () => state.ledger,
      create: async ({ data }) => { state.ledger = data; return data; },
    },
    aliceAutonomousTurn: { updateMany: async ({ data }) => { state.turnPatch = data; return { count: options.changedClaimAtBooking ? 0 : 1 }; } },
    $executeRaw: async () => {},
    agendamento: { findMany: async ({where}) => { assert.equal(where.unit, "Osasco", "SBC não consulta ocupação de terceiros"); return options.occupied || []; }, findFirst: async ({ where }) => {
      assert.equal(where.notes.contains, '[pipelineDealId:deal]', 'consulta não bloqueia o horário ocupado por outra cliente');
      return options.existingAppointment || state.appointment;
    } },
    salesPipeline: { updateMany: async ({ data }) => { state.updates++; state.dealUpdate = data; return { count: 1 }; } },
    client: { updateMany: async ({data}) => { state.clientPatch = data; return { count: 1 }; } },
    whatsAppContact: { updateMany: async ({data}) => { state.contactPatch = data; return {count:1}; } },
  };
  let transactionTail = Promise.resolve();
  const prisma = {
    whatsAppInstance: { findUnique: async () => ({ defaultAssigneeId: "osasco-owner" }) },
    serviceCatalog: { findFirst: async ({where}) => where.name.equals.toLowerCase() === "botox" && where.name.mode === "insensitive" ? { name: "Botox" } : null },
    appSetting: { findUnique: async () => ({ value: options.disabled ? JSON.stringify({ enabled: false }) : activation }) },
    client: { findMany: async () => options.noClient ? [] : [{ id: "client", name: options.clientName ?? "Cliente Teste", phone, campaignName: options.campaignName || null }] },
    salesPipeline: { findMany: async () => [deal] },
    pipeline: {
      findUnique: async ({ where }) => {
        const unit = options.pipelineUnit || deal.unit;
        const name = options.pipelineName || "Funil de Vendas";
        const allowed = (where.OR || [where]).some(rule => rule.unit === unit && (!rule.name || rule.name === name));
        return allowed ? { id: "pipeline", unit, stages: [{ id: "stage", name: "Agendado" }] } : null;
      },
      findMany: async ({ where, take }) => {
        if (where.unit === "Barueri") return Array.from({ length: options.sharedCount || 0 }, () => ({ id: "shared", stages: [{ id: "shared-stage", name: "Agendado" }] }));
        assert.equal(where.unit, unit);
        assert.equal(take, 2);
        return Array.from({ length: options.pipelineCount ?? 1 }, (_, index) => ({
          id: `pipeline-${index}`, stages: [{ id: `stage-${index}`, name: "Agendado" }],
        }));
      },
    },
    aliceAutoSchedule: { updateMany: async ({ data }) => { state.ledger.state = data.state; return { count: 1 }; } },
    $transaction: async (fn) => {
      const previous = transactionTail; let release;
      transactionTail = new Promise((resolve) => { release = resolve; });
      await previous;
      const snapshot = { ledger: state.ledger, appointment: state.appointment, updates: state.updates, turnPatch: state.turnPatch };
      try { return await fn(tx); } catch (error) { Object.assign(state, snapshot); throw error; } finally { release(); }
    },
  };
  class NextResponse {}
  const modules = {
    "#lib/ai-assistant/evaluation-name-reply": nameReply,
    "@/lib/ai-assistant/quoted-message": quotedMessage,
    "@/lib/ai-assistant/accepted-campaign": acceptedCampaign,
    "@/lib/campaign-track-mapping": { campaignFromPrefilledMetaLeadMessage },
    "@/lib/pink-friday-sbc": { aliceCampaignOpening },
    "@/lib/alice/audio/history": { projectAliceAudioHistory },
    "@/lib/ai-assistant/autonomy/unit-window": weekend,
    "@/lib/ai-assistant/autonomy/osasco-agenda": localAgenda,
    "@/lib/ai-assistant/autonomy/policy": autonomyPolicy,
    "@/lib/ai-assistant/policy": assistantPolicy,
    "@/lib/ai-assistant/autonomy/booking-authorization": { validateAliceBookingClaim: async () => options.claimValid !== false },
    "next/server": { NextResponse, after: (fn) => state.after.push(fn) },
    "@/lib/db": { prisma },
    "@/lib/unit-guard": { requireUnitGuard: () => ({ userName: "Operadora", enforceUnit: () => {} }) },
    "@/lib/phone": { phoneLookupKey: (phone) => phone?.replace(/\D/g, "").slice(-11) || null },
    "@/lib/appointment-client-name": { normalizeAppointmentClientName },
    "@/lib/whatsapp/contact-name": { shouldUpdateContactName },
    "@/lib/evaluation-scheduling": {
      getEvaluationAssigneeUsers: async () => [{ id: "gabriela", name: "Gabriela Anselmo", unit: "SBC" }, { id: "osasco-owner", unit: "Osasco", name: "Responsável Osasco" }],
      pipelineEvaluationMarker: (id) => `[pipelineDealId:${id}]`,
      upsertPipelineEvaluationAppointment: async (input) => {
        state.appointmentInput = input;
        state.appointment = { id: "appointment", startTime: input.startTime, evaluationGroupNoticeId: options.groupNoticeId || null };
        return state.appointment;
      },
    },
    "@/lib/pipeline-owner-scope": { canAccessPipelineDeal: async () => !options.noPermission, resolvePipelineOwnerScope: async () => ({}) },
    "@/lib/pipeline/procedure-audit": { getPipelineProcedureSelections: async () => new Map([["deal", options.noProcedure ? [] : ["Botox"]]]) },
    "@/lib/pipeline/procedure-names": { formatProcedureNames: (names) => names.join(", ") },
    "@/lib/evaluation-procedure-draft": { evaluationProcedureDraft: ({ campaignName }) => campaignName === "Campanha Desconhecida" ? "" : campaignName || "" },
    "@/lib/pipeline/stages": { pipelineStageKeyFromName: (name) => name.toLowerCase(), isDiscardPipelineStage: (stage) => stage === "perdido" },
    "@/lib/pipeline/commercial-status": { pausesCommercialCallbacks: () => false },
    "@/lib/pipeline/scheduled-stage-events": { recordPipelineScheduledStageEvent: async () => {} },
    "@/lib/whatsapp/evaluation-schedule-confirmation": { sendEvaluationScheduleConfirmation: async (input) => { state.confirmationInput = input; state.sent++;
      state.confirmationSawIntent = state.turnPatch?.messagesJson?.kind === 'booking_followup';
      return { status: options.sendFails ? "failed" : "sent", receipt: { messageId: 'confirmation-provider', messageRowId: 'confirmation-row', sentAt: new Date(now) } }; } },
    "@/lib/whatsapp/evaluation-group-notice": { dispatchEvaluationGroupNotice: async (id) => { state.groupNotices.push(id); } },
    "@/lib/ai-assistant/sbc-scheduling-exchange": { ...schedulingExchange,
      selectSbcSchedulingExchange: (messages, _clock, policy) => selectSbcSchedulingExchange(messages, new Date(now), policy) },
    "@/lib/ai-assistant/scheduling-state-repository": {
      clearAliceSchedulingState: async (conversationId) => { state.clearedSchedulingState = conversationId; } },
  };
  const source = readFileSync(new URL("../src/lib/ai-assistant/auto-schedule.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, Date: Clock, console, require: (id) => { assert.ok(modules[id], `dependência não simulada: ${id}`); return modules[id]; } });
  const params = { req: {}, unit, contactName: options.contactName, availableSlots: [slot], instanceId: options.autonomy ? instanceId : "sbc-instance", instanceUnit: unit, contactUnit: unit, conversationId: "conversation", phone, targetMessageId: null, messages: [...prior, offer, ...continuation, ...extraReplies, reply], safetyHold: false,
    ...(options.autonomy ? { autonomyClaim: { turnId: "turn", claimToken: "claim", sourceMessageId: reply.id } } : {}) };
  return { run: (changes = {}) => exports.tryAliceAutoSchedule({ ...params, ...changes }), state, offer, reply };
}

test("registra uma vez e confirma uma vez mesmo com solicitações concorrentes", async () => {
  const f = fixture();
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter((result) => result.status === "booked").length, 1);
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.updates, 1);
  assert.ok(f.state.locks.some((query) => query.includes("FOR UPDATE")));
  assert.ok(f.state.locks.some((query) => query.includes("FOR SHARE")));
});

test("agenda oportunidade legada no único funil SBC e recusa vínculos ausentes ou ambíguos", async () => {
  for (const pipelineCount of [1, 0, 2]) {
    const f = fixture({
      legacyDeal: true, pipelineCount, autonomy: true, now: "2026-12-01T14:18:09Z",
      offerBody: "No sábado 05/12 pela manhã tenho 08h, 09h ou 10h. Qual fica melhor?",
      replyBody: "10 horas",
    });
    const result = await f.run();
    if (pipelineCount === 1) {
      assert.equal(result.status, "booked", result.reason);
      assert.equal(result.startTime, "2026-12-05T13:00:00.000Z");
      assert.equal(f.state.dealUpdate.pipelineId, "pipeline-0");
      assert.equal(f.state.dealUpdate.stageId, "stage-0");
      assert.equal(f.state.sent, 1);
    } else {
      assert.equal(result.status, "review");
      assert.equal(f.state.sent, 0);
    }
  }
});

test("reserva o procedimento do novo anúncio confirmado sem usar uma campanha antiga", async () => {
  const params = {
    noProcedure: true, campaignName: "GLÚTEOS PERFEITOS PINK FRIDAY",
    sourceBody: "Olá! Vim pelo ENDOLASER PINK FRIDAY, posso ter mais informações sobre isso?",
  };
  const f = fixture({ ...params, autonomy: true });
  assert.equal((await f.run()).status, "booked");
  assert.equal(f.state.appointmentInput.evaluationProcedure, "ENDOLASER PINK FRIDAY");
  const changedInterest = fixture({ ...params, autonomy: true, beforeOffer: ["Mudei de ideia"] });
  assert.equal((await changedInterest.run()).status, "review");
  assert.equal(changedInterest.state.sent, 0);
});

const mixedSaturdayOffer = 'Ótimo! No sábado 14/11 temos horários disponíveis das 8h às 13h.\n\nAlgum desses te encaixa melhor?\n\n08h00, 09h00 ou 10h30';

test('agenda o horário alternativo quando a cliente explica o deslocamento ou recusa outra opção', async () => {
  const offerBody = 'Quarta-feira, 02/12/2026: 10h, 14h ou 19h para a avaliação. Qual fica melhor?';
  const clarification = { fromMe: true, status: 'delivered', body: 'Para concluir sua avaliação, me confirme o dia e um único horário das opções que te enviei 😊' };
  for (const [parts, afterOffer, expected] of [
    [['Saiu do trabalho as 14;15', 'Iria direto', 'No caso as 15:30'], [], '18:30'],
    [['Dia 02 12 26\nAs 15;30', 'As 14', 'Nao consigo chegar'], [clarification], '18:30'],
    [['Às 15'], [clarification], '18:00'],
    [['Saio do trabalho às 14h e vou direto. Posso ir em 02/12/26 às 15h30?'], [], '18:30'],
  ]) {
    const f = fixture({ now: '2026-11-27T21:35:00Z', autonomy: true, offerBody, afterOffer,
      beforeReply: parts.slice(0, -1), replyBody: parts.at(-1) });
    const result = await f.run();
    assert.equal(result.status, 'booked', parts.join(' / '));
    assert.equal(result.startTime, `2026-12-02T${expected}:00.000Z`);
    assert.equal(f.state.sent, 1);
  }
});

test('pedido alternativo exige horário da grade sem ambiguidade ou recusa do próprio horário', async () => {
  for (const parts of [['Às 21h'], ['Às 15;15'], ['Às 15h30', 'Às 15h30', 'Não consigo chegar'],
    ['Às 15h30 ou 16h'], ['Às 15h30 ou 22h'], ['Às 15h30 se der'], ['Às 15h30', 'Estou grávida']]) {
    const f = fixture({ now: '2026-11-27T21:35:00Z', autonomy: true,
      offerBody: 'Quarta-feira, 02/12/2026: 10h, 14h ou 19h para a avaliação. Qual fica melhor?',
      beforeReply: parts.slice(0, -1), replyBody: parts.at(-1) });
    assert.notEqual((await f.run()).status, 'booked', parts.join(' / '));
    assert.equal(f.state.sent, 0);
  }
});

test('aceite coloquial da lista após faixa já enviada registra avaliação, confirmação e aviso uma única vez', async () => {
  const f = fixture({ now: '2026-11-11T19:19:20Z', autonomy: true, groupNoticeId: 'notice',
    campaignName: 'Glúteo Perfeito', noProcedure: true,
    sourceBody: 'Olá! Eu vim pelo GLÚTEOS PERFEITOS, gostaria de saber mais sobre isso.',
    offerBody: mixedSaturdayOffer, replyBody: 'As 10:30 pra mim tá bom' });
  const result = await f.run();
  assert.equal(result.status, 'booked');
  assert.equal(result.startTime, '2026-11-14T13:30:00.000Z');
  assert.equal(f.state.appointmentInput.evaluationProcedure, 'Glúteo Perfeito');
  assert.equal(f.state.sent, 1);
  await f.state.after[0]();
  assert.deepEqual(f.state.groupNotices, ['notice']);
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.sent, 1);
});

test('confirmação coloquial mantém o horário explícito na mesma mensagem ou em rajada', async () => {
  for (const parts of [['As 10:30 pra mim tá bom'], ['As 10h30 para mim está bom'],
    ['10h30', 'Pra mim tá bom'], ['10:30 pra mim funciona']]) {
    const f = fixture({ now: '2026-11-11T19:19:20Z', autonomy: true,
      offerBody: 'No sábado 14/11 temos 08h00, 09h00 ou 10h30. Qual prefere?',
      beforeReply: parts.slice(0, -1), replyBody: parts.at(-1) });
    assert.equal((await f.run()).status, 'booked', parts.join(' / '));
    assert.equal(f.state.sent, 1);
  }
});

test('lista dentro da faixa permite pedir outro horário da grade no modo autônomo', async () => {
  const f = fixture({ now: '2026-11-11T19:19:20Z', autonomy: true, offerBody: mixedSaturdayOffer,
    replyBody: '9h30 pra mim tá bom' });
  assert.equal((await f.run()).startTime, '2026-11-14T12:30:00.000Z');
  assert.equal(f.state.sent, 1);
});

test('faixa com lista não autoriza fora da grade nem aceite coloquial condicionado', async () => {
  for (const text of ['As 13h30 pra mim tá bom', '10h30 pra mim tá bom se eu conseguir',
    '10h30 pra mim tá bom, mas ainda não confirma', '10h30 pra mim tá bom?', '10h30 pra mim tá bom, estou grávida']) {
    const f = fixture({ now: '2026-11-11T19:19:20Z', autonomy: true, offerBody: mixedSaturdayOffer, replyBody: text });
    assert.notEqual((await f.run()).status, 'booked', text);
    assert.equal(f.state.appointment, null);
    assert.equal(f.state.sent, 0);
  }
});

test('a escolha depois do esclarecimento encerra a tentativa ambígua e mantém a oferta original', async () => {
  const f = fixture({ now: '2026-11-11T19:19:20Z', autonomy: true,
    offerBody: 'No sábado 14/11 temos 08h00, 09h00 ou 10h30. Qual prefere?',
    afterOffer: [{ fromMe: false, body: 'Pode ser no horário que tiver?' },
      { fromMe: true, body: 'Para concluir sua avaliação, me confirme o dia e um único horário das opções que te enviei 😊' }],
    replyBody: '14/11 às 10h30 pra mim tá bom' });
  assert.equal((await f.run()).status, 'booked');
  assert.equal(f.state.sent, 1);
});

test('nova oferta da tarde com posso te oferecer continua apta ao agendamento automático', async () => {
  const f = fixture({ now: '2026-11-11T21:22:20Z', autonomy: true,
    offerBody: 'No sábado, 14/11/2026, posso te oferecer 12h, 12h30 ou 13h. Qual fica melhor?',
    replyBody: '12h30 pra mim tá bom' });
  const result = await f.run();
  assert.equal(result.status, 'booked');
  assert.equal(result.startTime, '2026-11-14T15:30:00.000Z');
  assert.equal(f.state.sent, 1);
});

const carol = { now: '2026-11-10T19:05:55Z', autonomy: true,
  offerBody: 'Ótimo, Carol! Para o sábado, 14/11/2026, tenho esses horários disponíveis: 8h, 8h30, 9h, 9h30, 10h, 10h30, 11h, 11h30, 12h ou 12h30. Qual funciona melhor pra você?',
  afterOffer: [{ body: 'Tem mais fotos pra ver?', fromMe: false },
    { body: 'Fotos de antes e depois a equipe consegue te enviar com mais detalhes. Qual horário do sábado funciona melhor para você?', fromMe: true }],
  beforeReply: ['10h', 'Manda o endereço pra mim por favor', 'Dói muito?'], replyBody: 'Morro de medo de agulha' };

test('perder a claim ao vincular a dúvida aborta a transação antes da confirmação', async () => {
  const f = fixture({ ...carol, changedClaimAtBooking: true });
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.appointment, null);
  assert.equal(f.state.ledger, null);
  assert.equal(f.state.updates, 0);
  assert.equal(f.state.sent, 0);
});

test('diálogo completo da Carol cria uma única avaliação e confirmação, preservando dúvidas reais para complemento', async () => {
  const f = fixture(carol);
  const result = await f.run();
  assert.equal(result.status, 'booked');
  assert.equal(result.startTime, '2026-11-14T13:00:00.000Z');
  assert.deepEqual(result.pendingQuestions, ['Dói muito?', 'Morro de medo de agulha']);
  assert.equal(result.confirmationMessage.messageId, 'confirmation-provider');
  assert.equal(f.state.ledger.appointmentId, f.state.appointment.id);
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.confirmationSawIntent, true, 'a pendência foi gravada na mesma transação antes da confirmação externa');
  assert.equal(f.state.updates, 1);
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.sent, 1);
});

test('autoria humana surgida na continuação antes da transação impede a reserva da oferta antiga', async () => {
  const f = fixture({ ...carol, changedContinuation: true });
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.appointment, null);
  assert.equal(f.state.sent, 0);
});

test('oferta coerente da Neia com escolha e Ok cria só uma avaliação e confirmação', async () => {
  const f = fixture({ now: '2026-11-10T22:52:47Z', autonomy: true,
    offerBody: 'Na quinta (12/11) à noite temos 19h ou 19h30. Qual fica melhor para você?',
    beforeReply: ['19h30'], replyBody: 'Ok' });
  const result = await f.run();
  assert.equal(result.status, 'booked');
  assert.equal(result.startTime, '2026-11-12T22:30:00.000Z');
  assert.deepEqual(result.pendingQuestions, []);
  assert.equal(f.state.sent, 1);
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.sent, 1);
});

const schedulingCases = [
  { name: 'primeiro horário após faixa e complemento de trabalho, sem perder campanha comprovada',
    offerBody: 'O próximo sábado disponível é 14/11/2026. Temos horários a partir das 8h até as 13h. Algum horário de preferência?',
    noProcedure: true, campaignName: 'Botox Terço Superior', beforeOffer: ['Gostaria sim de fazer uma avaliação', 'Para mim é melhor de sábado'],
    beforeReply: ['Pode ser no  primeiro horário saio do trabalho e vou direto'], replyBody: 'Trabalho a noite', expected: '2026-11-14T11:00:00.000Z', cost: false },
  { name: 'dia escolhido entre três datas e dúvida complementar',
    offerBody: 'Aqui vão algumas opções à tarde\n09/11 (segunda) às 14h\n10/11 (terça) às 14h\n11/11 (quarta) às 14h\nQual delas fica melhor?',
    beforeReply: ['quarta às 14h'], replyBody: 'Tem algum custo a avaliação?', expected: '2026-11-11T17:00:00.000Z', cost: true },
  { name: 'bom dia separado da escolha entre três horários',
    offerBody: 'Na quarta-feira (11/11) temos horários disponíveis a partir das 13h. Você prefere 13h, 13h30 ou 14h?',
    beforeReply: ['Bom dia'], replyBody: 'As 14 horas', expected: '2026-11-11T17:00:00.000Z', cost: false },
  { name: 'horário no limite da faixa de sábado',
    offerBody: 'No sábado 14/11/2026 temos horários disponíveis das 8h às 13h. Qual horário fica melhor para você?',
    replyBody: 'As 13h', expected: '2026-11-14T16:00:00.000Z', cost: false },
];

for (const sample of schedulingCases) test(`conclui ${sample.name} uma vez, com confirmação e aviso ao grupo`, async () => {
  const f = fixture({ ...sample, now: '2026-11-09T15:00Z', autonomy: true, groupNoticeId: 'notice' });
  const result = await f.run();
  assert.equal(result.status, 'booked');
  assert.equal(result.startTime, sample.expected);
  assert.equal(f.state.ledger.replyMessageId, 'reply', 'origem continua sendo a última entrada real');
  assert.equal(f.state.confirmationInput.evaluationCostQuestion, sample.cost);
  if (sample.campaignName) assert.equal(f.state.appointmentInput.evaluationProcedure, sample.campaignName);
  assert.equal(f.state.sent, 1);
  await f.state.after[0]();
  assert.deepEqual(f.state.groupNotices, ['notice']);
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.sent, 1);
});

test('relê todas as partes do aceite e recusa edição, mídia ou retomada antes de salvar', async () => {
  for (const changed of [{ changedPart: true }, { newMedia: true }, { humanTakeover: true }]) {
    const f = fixture({ ...schedulingCases[0], now: '2026-11-09T15:00Z', autonomy: true, ...changed });
    assert.equal((await f.run()).status, 'review');
    assert.equal(f.state.sent, 0);
    assert.equal(f.state.appointment, null);
  }
});

test("usa campanha registrada apenas quando a cliente a mencionou e os dados não mudaram", async () => {
  const options = { noProcedure: true, campaignName: "Botox Terço Superior" };
  const valid = fixture(options);
  assert.equal((await valid.run()).status, "booked");
  for (const changes of [{ sourceBody: "Quero saber sobre lipo laser" }, { campaignName: "Campanha Desconhecida" }, { changedCampaign: true }, { changedCampaignMessage: true },
    { beforeOffer: ["Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?", "Prefiro sábado"] },
    { beforeOffer: ["Na verdade não quero mais Botox", "Prefiro sábado"] }]) {
    const f = fixture({ ...options, ...changes });
    assert.equal((await f.run()).status, "review");
    assert.equal(f.state.sent, 0);
  }
});

test('abertura explícita de Lipo Laser com preço comprova procedimento mesmo após a negociação', async () => {
  const options = { now: '2026-11-11T22:38:39Z', autonomy: true, groupNoticeId: 'notice', noProcedure: true,
    campaignName: 'LIPO LASER', sourceBody: 'Olá! Vim pelo LIPO LASER 699,00, posso ter mais informações sobre isso?',
    beforeOffer: ['Durante a semana', 'Qual o endereço?', 'Segunda às 8:30', 'Ah sim', 'Segunda às 10 horas então'],
    offerBody: 'Segunda-feira, 16/11/2026, às 10h. Posso registrar sua avaliação gratuita para esse horário?', replyBody: 'Pode sim' };
  const f = fixture(options);
  const result = await f.run();
  assert.equal(result.status, 'booked', result.reason);
  assert.equal(f.state.appointmentInput.evaluationProcedure, 'LIPO LASER');
  assert.equal(f.state.sent, 1);
  await f.state.after[0]();
  assert.deepEqual(f.state.groupNotices, ['notice']);
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.sent, 1);
  for (const change of [
    { campaignName: 'Botox Terço Superior' }, { sourceBody: 'Vim pelo Lipo Laser 2, posso ter mais informações sobre isso?' },
    { beforeOffer: [], sourceBody: 'Vim pelo Lipo Laser 2, posso ter mais informações sobre isso?' },
    { sourceBody: 'Vim pelo Lipo Laser, mas quero Botox' }, { sourceBody: 'Vi uma propaganda de Lipo Laser 699,00' },
    { beforeOffer: ['Não quero mais esse procedimento', 'Segunda às 10h'] },
    { changedCampaign: true }, { changedCampaignMessage: true },
  ]) {
    const blocked = fixture({ ...options, ...change });
    assert.equal((await blocked.run()).status, 'review');
    assert.equal(blocked.state.sent, 0);
  }
});

test("falha no envio mantém avaliação e não repete a confirmação", async () => {
  const f = fixture({ sendFails: true });
  const first = await f.run();
  assert.equal(first.status, "booked");
  assert.equal(first.confirmation, "uncertain");
  assert.equal((await f.run()).status, "review");
  assert.equal(f.state.sent, 1);
});

test("SBC permite nova avaliação após falta comprovada da mesma conversa e impede duplicação", async () => {
  const sample = { autonomy: true, stage: "agendado", existingAppointment: { id: "previous" }, validMissedBooking: true };
  const f = fixture(sample);
  const booked = await f.run();
  assert.equal(booked.status, "booked", booked.reason);
  assert.equal(f.state.appointmentInput.previousNoShowId, "previous");
  assert.equal((await f.run()).status, "review");
  assert.equal(f.state.sent, 1);
  for (const change of [{validMissedBooking:false},{autonomy:false},{stage:"fechado"},{humanTakeover:true}]) {
    const blocked = fixture({...sample, ...change});
    assert.equal((await blocked.run()).status,"review");
    assert.equal(blocked.state.sent,0);
  }
});

test("SBC recupera procedimento após falta somente com convite e registros concordantes", async () => {
  const sample = { autonomy: true, stage: "agendado", validMissedBooking: true, noProcedure: true, noShowInvitation: true,
    campaignName: "ENDOLASER PINK FRIDAY", missedProcedure: "ENDOLASER PINK FRIDAY", sourceBody: "na segunda semana de janeiro" };
  const f = fixture(sample);
  assert.equal((await f.run()).status, "booked");
  assert.equal(f.state.appointmentInput.evaluationProcedure, sample.missedProcedure);
  for (const change of [{noShowInvitation:false},{missedProcedure:"Botox"},{sourceBody:"Mudei de ideia"}]) {
    const blocked = fixture({...sample, ...change});
    assert.equal((await blocked.run()).procedureQuestion, SBC_PROCEDURE_QUESTION);
    assert.equal(blocked.state.sent,0);
  }
});

test("não agenda com conversa alterada, avaliação existente ou procedimento ausente", async () => {
  for (const options of [{ changedMessage: true }, { newMedia: true }, { stage: "agendado" }, { stage: "fechado" }, { stage: "perdido" }, { existingAppointment: { id: "previous" } }, { noProcedure: true }, { noClient: true }, { noPermission: true }, { changedActivation: true }]) {
    const f = fixture(options);
    assert.equal((await f.run()).status, "review");
    assert.equal(f.state.sent, 0);
    assert.equal(f.state.appointment, null);
  }
});

test("escopo, desativação e alerta clínico impedem agendamento", async () => {
  for (const changes of [{ unit: "Osasco" }, { instanceUnit: "Osasco" }, { instanceUnit: "Todas", contactUnit: "Osasco" }, { safetyHold: true }]) {
    const f = fixture(); assert.equal((await f.run(changes)).status, "not_applicable"); assert.equal(f.state.sent, 0);
  }
  const f = fixture({ disabled: true }); assert.equal((await f.run()).status, "not_applicable"); assert.equal(f.state.sent, 0);
  const old = fixture();
  old.offer.createdAt = new Date(Date.now() - 120_000);
  assert.equal((await old.run()).status, "not_applicable");
  assert.equal(old.state.sent, 0);
});

test("agendamento autônomo é idempotente e relê lease, pausa global e modo humano na escrita", async () => {
  const enabled = fixture({ autonomy: true });
  const results = await Promise.all([enabled.run(), enabled.run()]);
  assert.equal(results.filter((result) => result.status === "booked").length, 1);
  assert.equal(enabled.state.sent, 1);
  for (const changed of [{ claimValid: false }, { expiredLease: true }, { pausedAutonomy: true }, { pausedAssistant: true }, { humanTakeover: true }]) {
    const f = fixture({ autonomy: true, ...changed });
    assert.equal((await f.run()).status, "review", JSON.stringify(changed));
    assert.equal(f.state.sent, 0);
    assert.equal(f.state.appointment, null);
  }
});

test("agendamento da Alice preserva a caixa de origem e dispara um único aviso de grupo após o commit", async () => {
  const f = fixture({ autonomy: true, groupNoticeId: "notice-sbc" });
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter((result) => result.status === "booked").length, 1);
  assert.equal(f.state.appointmentInput.sourceInstanceId, autonomyPolicy.ALICE_AUTONOMY_INSTANCE_ID);
  assert.equal(f.state.appointmentInput.assigneeUserId, "gabriela");
  assert.equal(f.state.appointmentInput.evaluationProcedure, "Botox");
  assert.equal(f.state.after.length, 1);
  assert.deepEqual(f.state.groupNotices, [], "nenhum HTTP antes do pós-commit");
  await f.state.after[0]();
  assert.deepEqual(f.state.groupNotices, ["notice-sbc"]);
  assert.equal(f.state.sent, 1, "confirmação individual não se duplica");
});

test("agendamento pela Comercial usa a própria configuração e respeita a pausa da caixa", async () => {
  const instanceId = weekend.COMERCIAL_SBC_INSTANCE_ID;
  const f = fixture({ autonomy: true, instanceId });
  assert.equal((await f.run()).status, "booked");
  assert.equal(f.state.appointmentInput.sourceInstanceId, instanceId);
  assert.equal(f.state.sent, 1);
  const paused = fixture({ autonomy: true, instanceId, pausedAutonomy: true });
  assert.notEqual((await paused.run()).status, "booked");
  assert.equal(paused.state.sent, 0);
});

test('pedido direto da cliente agenda no modo autônomo e não nas sugestões', async () => {
  const options = { now: '2026-11-26T11:31:00Z', offerBody: 'Você prefere vir durante a semana ou no sábado?', replyBody: 'Teria para sabado agora as 9h' };
  const autonomous = fixture({ ...options, autonomy: true });
  const result = await autonomous.run();
  assert.equal(result.status, 'booked', JSON.stringify(result));
  assert.equal(autonomous.state.appointmentInput.startTime.toISOString(), '2026-11-28T12:00:00.000Z');
  assert.equal(autonomous.state.sent, 1);
  const suggestions = fixture(options);
  assert.equal((await suggestions.run()).status, 'not_applicable');
  assert.equal(suggestions.state.sent, 0);
});

test('oportunidade SBC pode usar o Funil de Vendas legado sem abrir outros funis', async () => {
  for (const [options, status] of [
    [{ pipelineUnit: 'Barueri' }, 'booked'],
    [{ pipelineUnit: 'Barueri', pipelineName: 'Outro' }, 'review'],
    [{ pipelineUnit: 'Osasco' }, 'review'],
    [{ legacyDeal: true, pipelineCount: 0, sharedCount: 1 }, 'booked'],
    [{ legacyDeal: true, pipelineCount: 0, sharedCount: 2 }, 'review'],
  ]) {
    const f = fixture({ autonomy: true, ...options });
    assert.equal((await f.run()).status, status);
    assert.equal(f.state.sent, Number(status === 'booked'));
  }
});

test('recupera anúncio de Botox após 42 horas apenas em negociação contínua e concordante', async () => {
  const base = { autonomy: true, noProcedure: true, campaignName: 'BOTOX PINK FRIDAY', adAgeMs: 42 * 3600000,
    sourceBody: 'Olá! Vim pelo BOTOX PINK FRIDAY, posso ter mais informações sobre isso?' };
  const prior = ['Eu já fiz uma vez', 'Durante a semana', 'Oi bom dia', 'Terça e quinta antes das 17h', 'Na parte da tarde', 'Quinta feira na parte da tarde'];
  const f = fixture({ ...base, beforeOffer: prior });
  assert.equal((await f.run()).status, 'booked');
  assert.equal(f.state.appointmentInput.evaluationProcedure, base.campaignName);
  for (const changed of [{ campaignName: 'ENDOLASER PINK FRIDAY' }, { beforeOffer: ['Agora quero ver Endolaser'] }, { beforeOffer: ['Não quero mais'] }, { beforeOffer: [] }]) {
    const f = fixture({ ...base, ...changed });
    assert.equal((await f.run()).procedureQuestion, SBC_PROCEDURE_QUESTION);
    assert.equal(f.state.sent, 0);
  }
});

test('reforço após aceite inequívoco não elimina a escolha e sozinho não reserva', async () => {
  const base = { autonomy:true, now:'2026-12-02T13:56:40Z', offerBody:'Posso reservar sua avaliação para 03/12/2026 às 15h?', replyBody:'Estarei lá!!' };
  const f = fixture({ ...base, beforeReply:['Sim pode!!!'] });
  assert.equal((await f.run()).status,'booked');
  assert.equal(f.state.sent,1);
  for (const options of [{}, {beforeReply:['Sim pode!!!'],replyBody:'Estarei lá se conseguir sair cedo'}]) {
    const stopped = fixture({ ...base,...options });
    assert.notEqual((await stopped.run()).status,'booked');
    assert.equal(stopped.state.sent,0);
  }
});

test('objetivo sem procedimento recebe um esclarecimento, preserva a escolha e nunca cria por suposição', async () => {
  const base = { autonomy: true, noProcedure: true, now: '2026-12-02T13:56:40Z',
    offerBody: 'Na quinta, 03/12, tenho 14h, 15h ou 16h. Qual horário fica melhor?',
    afterOffer: [{body:'Pode ser às 15h',fromMe:false},{body:SBC_PROCEDURE_QUESTION,fromMe:true}] };
  const goal = 'Preenchimento lateral e volume.';
  const first = fixture({ ...base, replyBody: goal });
  assert.equal((await first.run()).procedureQuestion, EVALUATION_PROCEDURE_CLARIFICATION);
  assert.equal(first.state.sent, 0);
  const afterOffer = [...base.afterOffer, {body:goal,fromMe:false},{body:EVALUATION_PROCEDURE_CLARIFICATION,fromMe:true}];
  const again = fixture({ ...base, afterOffer, replyBody: goal });
  const review = await again.run();
  assert.equal(review.status, 'review');
  assert.equal(review.procedureQuestion, undefined);
  assert.equal(again.state.sent, 0);
  const final = fixture({ ...base, afterOffer, replyBody: 'Botox' });
  assert.equal((await final.run()).status, 'booked');
  assert.equal(final.state.appointmentInput.evaluationProcedure, 'Botox');
  assert.equal(final.state.appointmentInput.startTime.toISOString(),'2026-12-03T18:00:00.000Z');
  assert.equal(final.state.sent,1);
});

for (const unit of ['SBC', 'Osasco']) test(`${unit}: cortesia no nome do procedimento não interrompe a reserva`, async () => {
  const base = { unit, autonomy: true, noProcedure: true, now: '2026-12-12T17:00:00Z', slot: '2026-12-14T14:00',
    offerBody: 'Na segunda, 14/12, tenho 10h ou 14h. Qual horário fica melhor?',
    afterOffer: [{body:'Pode ser às 14h',fromMe:false},{body:SBC_PROCEDURE_QUESTION,fromMe:true}] };
  for (const replyBody of ['Botox', 'Quero Botox', 'Botox por favor', 'É o Botox', 'é pra botox', 'Oi, eu queria fazer o Botox, por favor 😊',
    'Seria avaliação de Botox', 'Só o botox mesmo, obrigada!']) {
    const f = fixture({ ...base, replyBody });
    assert.equal((await f.run()).status, 'booked', replyBody);
    assert.equal(f.state.appointmentInput.evaluationProcedure, 'Botox', 'grava o nome do catálogo');
    assert.equal(f.state.sent, 1);
  }
  for (const replyBody of ['Aquele do anúncio', 'Botox ou preenchimento']) {
    const unclear = fixture({ ...base, replyBody });
    assert.equal((await unclear.run()).procedureQuestion, EVALUATION_PROCEDURE_CONFIRMATION, replyBody);
    assert.equal(unclear.state.sent, 0);
    const afterOffer = [...base.afterOffer, {body:replyBody,fromMe:false},{body:EVALUATION_PROCEDURE_CONFIRMATION,fromMe:true}];
    const solved = fixture({ ...base, afterOffer, replyBody: 'É o Botox' });
    assert.equal((await solved.run()).status, 'booked', replyBody);
    assert.equal(solved.state.appointmentInput.startTime.toISOString(), '2026-12-14T17:00:00.000Z');
    const stuck = await fixture({ ...base, afterOffer, replyBody }).run();
    assert.deepEqual([stuck.status, stuck.procedureQuestion], ['review', undefined], 'só uma confirmação antes da equipe');
  }
  for (const replyBody of ['Não quero Botox', 'Cancela', 'Quero saber o valor', 'Botox?', 'Tenho diabetes', 'Melhor terça']) {
    const f = fixture({ ...base, replyBody });
    const result = await f.run();
    assert.notEqual(result.status, 'booked', replyBody);
    assert.equal(result.procedureQuestion, undefined, replyBody);
    assert.equal(f.state.appointment, null);
  }
});

for (const unit of ['SBC', 'Osasco']) test(`${unit}: sim para duas horas reapresenta só as opções e a hora seguinte reserva uma vez`, async () => {
  const offeredSlots = ['2026-12-14T10:00', '2026-12-14T14:00'];
  const base = { unit, autonomy: true, now: '2026-12-12T17:00:00Z', slot: offeredSlots[1],
    offerBody: 'Na segunda-feira, 14/12/2026, tenho 10h ou 14h. Qual horário fica melhor?' };
  const schedulingState = { offerMessageId: 'offer', offeredSlots, offerExpiresAt: new Date('2026-12-13T17:00:00Z'),
    dayKey: null, period: null, time: null, filledFromMessageId: null };
  const first = fixture({ ...base, replyBody: 'Sim' });
  const { status, choiceQuestion } = await first.run({ availableSlots: offeredSlots, schedulingState });
  assert.equal(status, 'choice_required');
  assert.equal(choiceQuestion, 'Para segunda-feira, 14/12/2026, você prefere 10h ou 14h?');
  assert.equal(autonomyPolicy.aliceAutonomyResponseClaimsBooking([choiceQuestion]), false);
  const last = fixture({ ...base, afterOffer: [{body:'Sim',fromMe:false},{body:choiceQuestion,fromMe:true}], replyBody: '14h' });
  assert.equal((await last.run({ availableSlots: offeredSlots, schedulingState })).status, 'booked');
  assert.equal(last.state.appointmentInput.startTime.toISOString(), '2026-12-14T17:00:00.000Z');
  assert.equal(last.state.sent, 1);
});

test('pergunta só o procedimento e recupera o aceite das 15h na resposta seguinte', async () => {
  const base = { autonomy: true, noProcedure: true, now: '2026-12-02T13:56:40Z',
    offerBody: 'Na quinta, 03/12, tenho 14h, 15h ou 16h. Qual horário fica melhor?',
    replyBody: 'Pode ser às 15h' };
  const missing = fixture(base);
  assert.equal((await missing.run()).procedureQuestion, SBC_PROCEDURE_QUESTION);
  const f = fixture({ ...base, afterOffer: [{body:base.replyBody, fromMe:false}, {body:SBC_PROCEDURE_QUESTION, fromMe:true}], replyBody:'Botox' });
  assert.equal((await f.run()).status, 'booked');
  assert.equal(f.state.appointmentInput.evaluationProcedure,'Botox');
  assert.equal(f.state.appointmentInput.startTime.toISOString(),'2026-12-03T18:00:00.000Z');
  assert.equal((await f.run()).status,'review');
  assert.equal(f.state.sent,1);
});

test('amanhã e 18h em mensagens sucessivas registram a avaliação SBC através do funil compartilhado', async () => {
  const f = fixture({ now: '2026-12-02T13:52:30Z', autonomy: true, pipelineUnit: 'Barueri',
    offerBody: 'Você prefere vir durante a semana ou no sábado?',
    beforeReply: ['Qual horário você teria amanhã'], replyBody: '18h para mim seria bom' });
  assert.equal((await f.run()).status, 'booked');
  assert.equal(f.state.appointmentInput.startTime.toISOString(), '2026-12-03T21:00:00.000Z');
  assert.equal(f.state.sent, 1);
});

test('a resposta sobre procedimento após meia-noite mantém o amanhã do aceite original', () => {
  const at = (id, body, fromMe, timestamp) => ({ id, body, fromMe, status: fromMe ? 'delivered' : 'read',
    respondedByName: fromMe ? 'Alice' : null, timestamp: new Date(timestamp) });
  const context = [
    at('1', 'Qual dia e horário fica melhor para você?', true, '2026-12-03T02:45:00Z'),
    at('2', 'Amanhã às 18h', false, '2026-12-03T02:55:00Z'),
    at('3', SBC_PROCEDURE_QUESTION, true, '2026-12-03T02:56:00Z'),
    at('4', 'Botox', false, '2026-12-03T03:10:00Z'),
  ];
  assert.equal(selectSbcSchedulingExchange(context, new Date('2026-12-03T03:12:00Z'), {allowDirectRequest:true})?.slot, '2026-12-03T18:00');
  assert.equal(selectSbcSchedulingExchange(context, new Date('2026-12-03T21:10:00Z'), {allowDirectRequest:true}), null);
});

test('grava e confirma uma única avaliação após o limite autorizado em uma nova escolha de dia', async () => {
  const f = fixture({ now: '2026-12-03T01:19:40Z', autonomy: true,
    offerBody: 'Para sua avaliação: 03/12 (quinta) às 14h ou 17h e 04/12 (sexta) às 11h ou 16h. Qual funciona?',
    afterOffer: [{body:'Sexta não teria pra depois das 18hs.',fromMe:false},
      {body:'Para concluir sua avaliação, me confirme o dia e um único horário que funcione para você 😊',fromMe:true}],
    replyBody:'Pode ser segunda depois das 18 hs.' });
  assert.equal((await f.run()).status, 'booked');
  assert.equal(f.state.appointmentInput.startTime.toISOString(), '2026-12-07T21:30:00.000Z');
  assert.equal((await f.run()).status, 'review');
  assert.equal(f.state.sent, 1);
});

test('grava e confirma a avaliação com terça dentro do pedido e 15h depois da pergunta de período', async () => {
  const f = fixture({ now: '2026-12-03T01:38:00Z', autonomy: true,
    offerBody: 'Quer agendar sua avaliação? Qual dia funciona melhor para você?',
    afterOffer: [{ body: 'Sim quero marca uma avaliação, pode ser terça feira', fromMe: false },
      { body: 'Qual período fica melhor para você fazer sua avaliação nesse dia?', fromMe: true }], replyBody: 'As 15:00' });
  assert.equal((await f.run()).status, 'booked');
  assert.equal(f.state.appointmentInput.startTime.toISOString(), '2026-12-08T18:00:00.000Z');
  await f.run();
  assert.equal(f.state.sent, 1);
});

test("Osasco conclui uma única avaliação na agenda e na caixa locais durante o fim de semana", async () => {
  const opts = { unit: "Osasco", autonomy: true, now: "2026-12-06T14:00:00Z", slot: "2026-12-07T14:00", groupNoticeId: "grupo-local" };
  const f = fixture(opts);
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter(r => r.status === "booked").length, 1);
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.appointmentInput.deal.unit, "Osasco");
  assert.equal(f.state.appointmentInput.assigneeUserId, "osasco-owner");
  assert.equal(f.state.confirmationInput.instanceId, weekend.LEADS_OSASCO_INSTANCE_ID);
  assert.equal(f.state.confirmationInput.unit, "Osasco");
  assert.equal(f.state.confirmationInput.startTime.toISOString(), "2026-12-07T17:00:00.000Z");
  const busy = fixture({ ...opts, occupied: [{ startTime: new Date("2026-12-07T16:45:00Z"), endTime: new Date("2026-12-07T17:15:00Z") }] });
  assert.equal((await busy.run()).status, "review");
  assert.equal(busy.state.sent, 0);
  for (const changes of [{ instanceUnit: "SBC" }, { instanceId: autonomyPolicy.ALICE_AUTONOMY_INSTANCE_ID }, { autonomyClaim: undefined }]) {
    assert.equal((await fixture(opts).run(changes)).status, "not_applicable");
  }
  assert.equal((await fixture({ ...opts, now: "2026-12-07T03:00:00Z" }).run()).status, "not_applicable");
});

test("SBC pergunta o nome quando o cadastro contém o telefone e aproveita o aceite ao receber o nome", async () => {
  const options = { autonomy: true, clientName: "5511999999999", now: "2026-12-02T15:00:00Z",
    slot: "2026-12-03T15:00", offerBody: "Na quinta, 03/12, temos 15h. Pode ser?", replyBody: "Pode sim" };
  const first = fixture({ ...options, contactName: "+55 (11) 99999-9999" });
  assert.equal((await first.run()).missingClientName, true);
  assert.equal(first.state.appointment, null);
  const f = fixture({...options, afterOffer: [{fromMe:false, body:"Pode sim"},
    {fromMe:true, body:nameReply.SBC_PENDING_NAME_QUESTION}], replyBody:"Meu nome é Ana Lúcia"});
  assert.equal((await f.run()).status, "booked");
  assert.equal(f.state.clientPatch.name, "Ana Lúcia");
  assert.equal(f.state.contactPatch.name, "Ana Lúcia");
  assert.equal(f.state.appointmentInput.deal.clientName, "Ana Lúcia");
  assert.equal(f.state.sent, 1);
});


test("SBC aproveita o nome identificado no cadastro, no contato ou na apresentação da própria cliente", async () => {
  const phone = "5511999999999";
  for (const values of [
    { clientName: "Bia Lima", contactName: phone },
    { clientName: phone, contactName: "Bia Lima" },
    { clientName: phone, contactName: phone, beforeOffer: ["Meu nome é Bia Lima."] },
  ]) {
    const f = fixture({ autonomy: true, now: "2026-12-07T15:00:00Z", slot: "2026-12-08T11:00",
      offerBody: "Você prefere terça, 08/12/2026, às 11h ou às 14h?", replyBody: "Às 11h.", ...values });
    assert.equal((await f.run()).status, "booked");
    assert.equal(f.state.appointmentInput.deal.clientName, "Bia Lima");
    assert.equal(f.state.confirmationInput.clientName, "Bia Lima");
    assert.equal(f.state.contactPatch?.name, values.contactName === phone ? "Bia Lima" : undefined);
  }
});

test("SBC não registra telefone, nome de terceiro ou contato alterado durante a reserva", async () => {
  const values = { autonomy: true, clientName: "5511999999999", contactName: "5511999999999" };
  const thirdParty = fixture({ ...values, beforeOffer: ["Minha filha se chama Bia Lima."] });
  assert.equal((await thirdParty.run()).missingClientName, true);
  const changed = fixture({ ...values, contactName: "Bia Lima", lockedContactName: "Ana" });
  assert.equal((await changed.run()).status, "review");
  assert.equal(changed.state.appointment, null);
  assert.equal(changed.state.sent, 0);
});

test("SBC permite outros clientes no mesmo horário e mantém a idempotência da própria reserva", async () => {
  const sample = { now: "2026-12-07T18:45:00Z", autonomy: true,
    offerBody: "Para quarta-feira, 09/12/2026, há vaga para avaliação às 14h. Quer que eu agende?", replyBody: "Sim" };
  const bookings = [];
  for (const [index, clientName] of ["Ana", "Bia", "Clara", "Dora"].entries()) {
    const phone = "551100000000" + index;
    const f = fixture({ ...sample, clientName, phone, occupied: bookings });
    assert.equal((await f.run()).status, "booked");
    assert.equal(f.state.appointmentInput.clientPhone, phone);
    assert.equal(f.state.appointment.startTime.toISOString(), "2026-12-09T17:00:00.000Z");
    bookings.push(f.state.appointment);
    await f.run();
    assert.equal(f.state.sent, 1);
    assert.equal(f.state.updates, 1);
    const secondMessage = fixture({ ...sample, clientName, phone, replyId: "segundo-aceite", existingAppointment: f.state.appointment });
    assert.equal((await secondMessage.run()).status, "review");
    assert.equal(secondMessage.state.appointment, null);
    assert.equal(secondMessage.state.sent, 0);
  }
  assert.equal(bookings.length, 4);
});

test("SBC agenda com o nome dado depois do pedido de localização e conserva a dúvida até confirmar", async () => {
  const location = "Me passa o endereço e um ponto de referência";
  const options = {
    autonomy: true, clientName: "Apelido1234", contactName: "Apelido1234",
    now: "2026-12-10T23:39:00Z", slot: "2026-12-12T09:00",
    offerBody: "Para o sábado, temos horários disponíveis em 12/12/2026: 8h, 9h ou 11h. Qual prefere?",
    afterOffer: [{ fromMe: false, body: "9h" }, { fromMe: true, body: nameReply.SBC_PENDING_NAME_QUESTION }],
    beforeReply: [location], replyBody: "Elisa Andrade Neves",
  };
  const f = fixture(options);
  const result = await f.run();
  assert.equal(result.status, "booked");
  assert.equal(f.state.appointment.startTime.toISOString(), "2026-12-12T12:00:00.000Z");
  assert.equal(f.state.appointmentInput.deal.clientName, "Elisa Andrade Neves");
  assert.equal(f.state.clientPatch.name, "Elisa Andrade Neves");
  assert.equal(f.state.contactPatch.name, "Elisa Andrade Neves");
  assert.deepEqual(result.pendingQuestions, [location]);
  assert.equal(f.state.confirmationSawIntent, true);
  assert.equal(f.state.sent, 1);
  await f.run();
  assert.equal(f.state.sent, 1);

  const changed = fixture({ ...options, changedPart: true });
  assert.notEqual((await changed.run()).status, "booked");
  assert.equal(changed.state.sent, 0);
});

for (const unit of ["SBC", "Osasco"]) test(`reserva sem dúvida adicional em ${unit} já nasce vinculada ao turno`, async (t) => {
  // Osasco só atende no fim de semana: sábado, 12/12/2026, em São Paulo.
  if (unit === "Osasco") t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T15:00:00Z") });
  const f = fixture({ unit, autonomy: true, ...(unit === "Osasco" ? { now: "2026-12-12T15:00:00Z", slot: "2026-12-14T16:00" } : {}) });
  const result = await f.run();
  assert.equal(result.status, "booked", result.reason);
  assert.equal(f.state.turnPatch?.appointmentId, "appointment");
  assert.equal("messagesJson" in f.state.turnPatch, false);
});

test("SBC grava 14 + Horas só uma vez e revalida ambos os textos antes da confirmação", async () => {
  const slot = "2026-12-16T14:00";
  const schedulingState = { offerMessageId: "initial", offeredSlots: [slot], dayKey: "2026-12-16",
    period: null, time: "14:00", filledFromMessageId: "reply", offerExpiresAt: new Date("2026-12-15T18:00:00Z") };
  for (const changedPart of [false, true]) {
    const f = fixture({ autonomy: true, now: "2026-12-14T18:02:16Z", slot, changedPart,
      offerBody: schedulingExchange.SBC_BOOKING_TIME_QUESTION, beforeReply: ["14"], replyBody: "Horas" });
    const results = await Promise.all([f.run({ schedulingState }), f.run({ schedulingState })]);
    assert.equal(results.filter(r => r.status === "booked").length, changedPart ? 0 : 1, JSON.stringify(results));
    assert.equal(f.state.sent, changedPart ? 0 : 1);
    if (!changedPart) {
      assert.equal(f.state.appointment.startTime.toISOString(), "2026-12-16T17:00:00.000Z");
      assert.equal(f.state.ledger.replyMessageId, "reply");
    }
  }
});

test("SBC não infere uma hora de outro contexto, de uma recusa ou de mensagens distantes", () => {
  const now = new Date("2026-12-14T18:02:16Z");
  const state = { offerMessageId: "original", offeredSlots: buildSbcEvaluationOptions(now),
    dayKey: "2026-12-16", period: null, time: "14:00", filledFromMessageId: "last",
    offerExpiresAt: new Date(+now + 60_000) };
  const prompt = { id: "ask", fromMe: true, status: "read", type: "text", timestamp: new Date(+now - 300_000),
    respondedByName: "Alice", body: schedulingExchange.SBC_BOOKING_TIME_QUESTION };
  function slot(parts, ask = prompt, overrides = {}, spacing = 3000) {
    const messages = [ask, ...parts.map((body, i) => ({ id: i === parts.length - 1 ? "last" : "r" + i,
      fromMe: false, type: "text", body, status: "read", timestamp: new Date(+now - (parts.length - 1 - i) * spacing) }))];
    return selectSbcSchedulingExchange(messages, now, { state, allowDirectRequest: true, ...overrides })?.slot;
  }
  const split = ["14", "Horas"];
  assert.equal(slot(split), "2026-12-16T14:00");
  assert.equal(slot(["14"]), "2026-12-16T14:00");
  for (const parts of [["14", "horas?"], ["14", "Horas", "Não posso"], ["14", "ou 15"],
    ["14", "Horas", "Qual o preço?"], ["14", "parcelas"], ["14", "Horas", "15h"]]) {
    assert.ok(!slot(parts), parts.join("/"));
  }
  assert.ok(!slot(["14"], { ...prompt, body: "Que dia você prefere?" }));
  assert.ok(!slot(["14"], { ...prompt, body: "Quantas parcelas?" }));
  assert.ok(!slot(split, { ...prompt, respondedBy: "equipe" }));
  assert.ok(!slot(split, { ...prompt, status: "failed" }));
  assert.ok(!slot(split, prompt, { state: { ...state, offerExpiresAt: new Date(+now - 1) } }));
  assert.ok(!slot(split, prompt, {}, 180_000));
  assert.ok(!slot(split, prompt, { availableSlots: ["2026-12-16T14:00"] }));
});

test("SBC conclui após aceite explícito de uma pergunta com data e hora únicas", async () => {
  const f = fixture({ autonomy: true, now: "2026-12-14T18:02:16Z", slot: "2026-12-16T14:00",
    offerBody: "Posso reservar sua avaliação para 16/12/2026 às 14h?", replyBody: "Sim" });
  assert.equal((await f.run()).status, "booked");
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.appointment.startTime.toISOString(), "2026-12-16T17:00:00.000Z");
});

test("SBC usa a quarta escolhida mesmo com uma oferta antiga de terça às 14h", async () => {
  const now = "2026-12-14T18:02:16Z";
  for (const [beforeReply, replyBody] of [[[], "14"], [["14"], "Horas"], [[], "14:00"]]) {
    const f = fixture({ autonomy: true, now, slot: "2026-12-16T14:00",
      offerBody: "Você prefere 10h ou 14h em 15/12/2026?",
      afterOffer: [{ body: "Quarta feira" }, { fromMe: true, body: schedulingExchange.SBC_BOOKING_TIME_QUESTION }],
      beforeReply, replyBody });
    const schedulingState = { offerMessageId: "offer", offeredSlots: ["2026-12-15T10:00", "2026-12-15T14:00"],
      dayKey: "2026-12-16", period: null, time: "14:00", filledFromMessageId: "reply",
      offerExpiresAt: new Date("2026-12-15T18:00:00Z") };
    assert.equal((await f.run({ schedulingState })).status, "booked");
    assert.equal(f.state.appointment.startTime.toISOString(), "2026-12-16T17:00:00.000Z");
  }
});

test('SBC: "esse" marcando a mensagem do tratamento responde ao procedimento e preserva dia e horário', async () => {
  const presentation = 'Ótimo! O Glúteos Perfeitos é exatamente pra isso: dar mais projeção ao glúteo.\n\nÉ injetável, com o Pump Glúteo, ácido hialurônico e vitamina C.\n\nQuer agendar sua avaliação?';
  const base = { autonomy: true, noProcedure: true, campaignName: 'Glúteo Perfeito', sourceBody: 'Harmonização', now: '2026-12-22T17:05:00Z', slot: '2026-12-23T14:00',
    offerBody: 'Sim, amanhã, 23/12, temos horários à tarde! 😊\n\n14h, 14h30 ou 15h\n\nQual fica melhor pra você?' };
  const run = async (body, quoted, extra = {}) => {
    const tagged = { fromMe: true, messageId: 'TRATAMENTO', body: quoted };
    // A mensagem marcada fica antes da oferta, como acontece na conversa.
    const f = fixture({ ...base, ...extra, priorMessages: [tagged], replyBody: body, replyQuotes: 'TRATAMENTO',
      afterOffer: extra.afterOffer || [{ body: '14', fromMe: false }, { body: SBC_PROCEDURE_QUESTION, fromMe: true }] });
    return { f, result: await f.run() };
  };
  for (const body of ['Esse', 'Esse mesmo', 'É esse', 'Quero esse 😊', 'Esse aí, por favor', 'Sim, isso mesmo']) {
    const { f, result } = await run(body, presentation);
    assert.equal(result.status, 'booked', body);
    assert.equal(f.state.appointmentInput.evaluationProcedure, 'Glúteo Perfeito');
    assert.equal(f.state.appointmentInput.startTime.toISOString(), '2026-12-23T17:00:00.000Z');
    assert.equal(f.state.sent, 1);
  }
  // Sem saber para qual tratamento a marcação aponta, pergunta uma vez e nunca supõe.
  for (const quoted of ['Temos Glúteos Perfeitos e Botox. Qual prefere?', 'Tenho 16h, 16h30 ou 17h', 'O Endolaser trata flacidez.']) {
    const { f, result } = await run('Esse', quoted);
    assert.equal(result.procedureQuestion, EVALUATION_PROCEDURE_CONFIRMATION, quoted);
    assert.equal(f.state.sent, 0);
  }
  const confirmed = await run('Esse', presentation, { afterOffer: [{ body: '14', fromMe: false }, { body: SBC_PROCEDURE_QUESTION, fromMe: true },
    { body: 'Aquele', fromMe: false }, { body: EVALUATION_PROCEDURE_CONFIRMATION, fromMe: true }] });
  assert.equal(confirmed.result.status, 'booked', 'a marcação também vale na confirmação');
  for (const body of ['Não quero esse', 'Esse não', 'Quanto custa esse?', 'Cancela']) {
    const { f, result } = await run(body, presentation);
    assert.notEqual(result.status, 'booked', body);
    assert.equal(f.state.sent, 0);
  }
  const lost = fixture({ ...base, replyBody: 'Esse', replyQuotes: 'FORA-DO-HISTORICO', afterOffer: [{ body: '14', fromMe: false }, { body: SBC_PROCEDURE_QUESTION, fromMe: true }] });
  assert.equal((await lost.run()).procedureQuestion, EVALUATION_PROCEDURE_CONFIRMATION);
  const changed = await run('Esse', presentation, { changedPrior: true });
  assert.equal(changed.result.status, 'review', 'a mensagem marcada é relida na gravação');
  assert.equal(changed.f.state.sent, 0);
});

test('conversa longa: aceite claro do tratamento do anúncio dispensa a pergunta do procedimento', async () => {
  const presentation = 'Temos o Glúteos Perfeitos, um protocolo injetável com Pump Glúteo.\n\nQuer agendar sua avaliação?';
  const us = (body, extra) => ({ fromMe: true, body, ...extra }), her = (body, extra) => ({ fromMe: false, body, ...extra });
  const base = { autonomy: true, noProcedure: true, campaignName: 'Glúteo Perfeito', sourceBody: 'Oie', now: '2026-12-22T17:02:00Z', slot: '2026-12-23T14:00',
    offerBody: 'Sim, amanhã, 23/12, temos horários à tarde! 😊\n\n14h, 14h30 ou 15h\n\nQual fica melhor pra você?', replyBody: '14' };
  const run = async (priorMessages, extra = {}) => { const f = fixture({ ...base, ...extra, priorMessages }); return { f, result: await f.run() }; };
  const later = [us('Hoje temos 16h30 ou 17h.'), her('Esse horário não dá'), us('Qual dia funciona?'),
    her('Hj por volta das 14 vc não tem?'), us('Hoje tenho 16h.'), her('Outro dia então'), her('Vcs tem amanhã?')];
  for (const accepted of ['Esse mesmo', 'Quero sim', 'Sim!', 'Quero', 'Sim, quero agendar 😊']) {
    const { f, result } = await run([us(presentation), her(accepted), ...later]);
    assert.equal(result.status, 'booked', accepted);
    assert.equal(f.state.appointmentInput.evaluationProcedure, 'Glúteo Perfeito');
    assert.equal(f.state.sent, 1);
  }
  const tagged = await run([us(presentation, { messageId: 'INFO' }), us('Ficamos em SBC.'), her('Esse', { quotedMessageId: 'INFO' }), ...later]);
  assert.equal(tagged.result.status, 'booked');
  for (const [why, history, extra] of [
    ['sem aceite', [us(presentation), her('Onde fica?'), ...later]],
    ['aceite de outra coisa', [us('Quer que eu te conte?'), her('Quero sim'), ...later]],
    ['sim a pergunta que não convida', [us('O Glúteos Perfeitos é injetável. É sua primeira vez?'), her('Sim'), ...later]],
    ['dois tratamentos', [us('Temos Glúteos Perfeitos e Botox. Quer agendar?'), her('Quero sim'), ...later]],
    ['outro tratamento depois', [us(presentation), her('Esse mesmo'), her('E o Botox, vocês fazem?'), ...later]],
    ['mudou de ideia', [us(presentation), her('Esse mesmo'), her('Pensando bem, quero outro'), ...later]],
    ['recusou', [us(presentation), her('Esse mesmo'), her('Não é esse não'), ...later]],
    ['desistiu', [us(presentation), her('Esse mesmo'), her('Não quero mais'), ...later]],
    ['campanha diferente', [us(presentation), her('Esse mesmo'), ...later], { campaignName: 'LIPO LASER' }],
    ['mensagem não entregue', [us(presentation, { status: 'error' }), her('Esse mesmo'), ...later]],
  ]) {
    const { f, result } = await run(history, extra);
    assert.equal(result.procedureQuestion, SBC_PROCEDURE_QUESTION, why);
    assert.equal(f.state.sent, 0, why);
  }
});
