import assert from "node:assert/strict";
import test from "node:test";
import { readSchedulingIntent, mergeSchedulingIntent, resolveSchedulingSlot, missingSchedulingField }
  from "#lib/ai-assistant/scheduling-state";
import { buildSbcEvaluationOptions } from "#lib/ai-assistant/sbc-scheduling-policy";

// Segunda-feira, para que a grade de sete dias cubra segunda a domingo.
const now = new Date("2026-12-14T09:00:00-03:00");
const grid = buildSbcEvaluationOptions(now);
const vazio = { dayKey: null, period: null, time: null };
const oferta = (slots, extra = {}) => ({ ...vazio, offerMessageId: "offer", offeredSlots: slots,
  offerExpiresAt: new Date("2026-12-15T09:00:00-03:00"), ...extra });

test("junta dia e horário que vieram em mensagens separadas", () => {
  // Conversa da Edilaine: a Alice ofertou só segunda; ela pediu terça e, duas
  // mensagens depois, 10h. Antes disso a ligação entre as duas se perdia.
  const segunda = grid.filter((slot) => slot.startsWith("2026-12-14T"));
  assert.ok(segunda.length, "a grade precisa ter segunda-feira");

  let intent = vazio;
  for (const texto of ["Teria na terça", "Poderia ser na terça de manhã ?", "As 10:00hs"]) {
    intent = mergeSchedulingIntent(intent, readSchedulingIntent(texto, grid));
  }
  assert.equal(intent.dayKey, "2026-12-15");
  assert.equal(intent.period, "morning");
  assert.equal(intent.time, "10:00");
  assert.equal(missingSchedulingField(intent), null);

  const slot = resolveSchedulingSlot({ ...oferta(segunda), ...intent }, grid, now);
  assert.equal(slot, "2026-12-15T10:00");
});

test("pergunta só o campo que falta", () => {
  assert.equal(missingSchedulingField(readSchedulingIntent("Teria na terça", grid)), "time");
  assert.equal(missingSchedulingField(readSchedulingIntent("As 10:00hs", grid)), "day");
  assert.equal(missingSchedulingField(readSchedulingIntent("de manhã", grid)), "day");
});

test("pergunta de horário mantém dia e período já escolhidos", async () => {
  globalThis.prisma = {};
  const { recordAliceSchedulingPrompt } = await import("#lib/ai-assistant/scheduling-state-repository");
  const now = new Date("2026-12-11T20:35:00-03:00");
  const rows = new Map([["conversation", { conversationId: "conversation", instanceId: "instance",
    offerMessageId: "period-prompt", offeredSlots: ["2026-12-18T10:00", "2026-12-18T16:00"],
    offerExpiresAt: new Date(now.getTime() + 60_000), dayKey: "2026-12-18", period: "afternoon",
    time: null, filledFromMessageId: "afternoon" }]]);
  const database = { aliceSchedulingState: {
    findUnique: async ({ where }) => rows.get(where.conversationId) || null,
    upsert: async ({ where, create, update }) => {
      const row = { ...(rows.get(where.conversationId) || create), ...update };
      rows.set(where.conversationId, row);
      return row;
    },
  } };
  const slots = buildSbcEvaluationOptions(now, 8);
  await recordAliceSchedulingPrompt({ conversationId: "conversation", instanceId: "instance",
    messageId: "time-prompt", slots, now }, database);
  const row = rows.get("conversation");
  assert.equal(row.dayKey, "2026-12-18");
  assert.equal(row.period, "afternoon");
  assert.equal(row.time, null);
  assert.equal(row.offerMessageId, "time-prompt");
});

test("não reserva com informação incompleta ou ambígua", () => {
  const segunda = grid.filter((slot) => slot.startsWith("2026-12-14T"));
  // Só o dia.
  assert.equal(resolveSchedulingSlot({ ...oferta(segunda), dayKey: "2026-12-15" }, grid, now), null);
  // Só o período.
  assert.equal(resolveSchedulingSlot({ ...oferta(segunda), period: "morning" }, grid, now), null);
  // Horário fora da grade da unidade.
  assert.equal(resolveSchedulingSlot({ ...oferta(segunda), dayKey: "2026-12-15", time: "03:00" }, grid, now), null);
  // Sem oferta viva não há negociação em curso.
  assert.equal(resolveSchedulingSlot({ ...oferta([]), dayKey: "2026-12-15", time: "10:00" }, grid, now), null);
  // Oferta vencida.
  assert.equal(resolveSchedulingSlot({ ...oferta(segunda, { offerExpiresAt: new Date("2026-12-14T08:00:00-03:00") }),
    dayKey: "2026-12-15", time: "10:00" }, grid, now), null);
});

test("vários horários na mesma mensagem não viram escolha", () => {
  assert.equal(readSchedulingIntent("pode ser 10h ou 14h", grid).time, null);
  assert.equal(readSchedulingIntent("terça ou quarta", grid).dayKey, null);
});

test("trocar o dia descarta o horário escolhido para o dia anterior", () => {
  let intent = mergeSchedulingIntent(vazio, readSchedulingIntent("terça às 10h", grid));
  assert.equal(intent.time, "10:00");
  intent = mergeSchedulingIntent(intent, readSchedulingIntent("na verdade, quarta", grid));
  assert.equal(intent.dayKey, "2026-12-16");
  assert.equal(intent.time, null);
  assert.equal(missingSchedulingField(intent), "time");
});

test("horário explícito corrige o período pedido antes", () => {
  let intent = mergeSchedulingIntent(vazio, readSchedulingIntent("prefiro de tarde", grid));
  assert.equal(intent.period, "afternoon");
  intent = mergeSchedulingIntent(intent, readSchedulingIntent("terça às 10h", grid));
  assert.equal(intent.period, "morning");
  assert.equal(intent.time, "10:00");
});

test("lê data escrita por extenso numérico", () => {
  assert.equal(readSchedulingIntent("dia 16/12 às 14h", grid).dayKey, "2026-12-16");
  assert.equal(readSchedulingIntent("dia 16/12 às 14h", grid).time, "14:00");
});

test("pergunta operacional cobra só o campo que falta", async () => {
  const { sbcBookingChoiceQuestion, isSbcBookingChoiceClarification, SBC_BOOKING_CHOICE_CLARIFICATION,
    SBC_BOOKING_DAY_QUESTION, SBC_BOOKING_TIME_QUESTION } = await import("#lib/ai-assistant/sbc-scheduling-exchange");
  const segunda = grid.filter((slot) => slot.startsWith("2026-12-14T"));
  // Oferta espalhada por dias: o dia continua sendo uma escolha da cliente.
  const doisDias = [...segunda.slice(0, 2), ...grid.filter((slot) => slot.startsWith("2026-12-15T")).slice(0, 2)];

  // Já sabe o dia: pergunta o horário, não o pedido inteiro.
  assert.equal(sbcBookingChoiceQuestion({ ...oferta(doisDias), dayKey: "2026-12-15" }), SBC_BOOKING_TIME_QUESTION);
  // Já sabe o horário: pergunta o dia.
  assert.equal(sbcBookingChoiceQuestion({ ...oferta(doisDias), time: "10:00" }), SBC_BOOKING_DAY_QUESTION);
  // Sem nada preenchido, ou sem oferta viva, segue o texto genérico.
  assert.equal(sbcBookingChoiceQuestion(oferta(doisDias)), SBC_BOOKING_CHOICE_CLARIFICATION);
  assert.equal(sbcBookingChoiceQuestion(null), SBC_BOOKING_CHOICE_CLARIFICATION);
  // Oferta de um dia só já carrega o dia: só o horário fica em aberto.
  assert.equal(sbcBookingChoiceQuestion(oferta(segunda)), SBC_BOOKING_TIME_QUESTION);

  // As três contam como repetição, para a segunda seguida ir para a equipe.
  for (const texto of [SBC_BOOKING_CHOICE_CLARIFICATION, SBC_BOOKING_DAY_QUESTION, SBC_BOOKING_TIME_QUESTION]) {
    assert.equal(isSbcBookingChoiceClarification(texto), true, texto);
  }
  assert.equal(isSbcBookingChoiceClarification("Qual procedimento você quer fazer?"), false);
  assert.equal(isSbcBookingChoiceClarification(null), false);
});

test("o seletor reserva com a escolha acumulada que o texto sozinho não fecha", async () => {
  const { selectSbcSchedulingExchange } = await import("#lib/ai-assistant/sbc-scheduling-exchange");
  const base = new Date("2026-12-14T12:00:00Z");
  const at = (minutes) => new Date(base.getTime() + minutes * 60_000);
  const mensagem = (id, body, fromMe, minutes) => ({ id, messageId: `provider-${id}`, body, fromMe,
    status: "read", type: "text", timestamp: at(minutes), createdAt: at(minutes),
    respondedByName: fromMe ? "Alice" : null, respondedBy: null });

  // Conversa da Edilaine: a oferta trouxe só segunda, ela pediu terça, a Alice
  // respondeu no meio e o horário chegou depois — em outra rajada.
  const messages = [
    mensagem("1", "Tenho segunda-feira, 14/12/2026, às 09h00 ou às 11h00. Qual fica melhor?", true, 0),
    mensagem("2", "Teria na terça", false, 5),
    mensagem("3", "Qual periodo fica melhor para voce nesse dia?", true, 6),
    mensagem("4", "As 10:00hs", false, 7),
  ];
  const options = { allowNameReply: true, allowDirectRequest: true, allowHumanOffer: false };
  const clock = at(8);

  // Sem o estado, o horário solto na última rajada não fecha dia e horário.
  assert.equal(selectSbcSchedulingExchange(messages, clock, options)?.slot ?? null, null);

  const state = { offerMessageId: "1", offeredSlots: buildSbcEvaluationOptions(base),
    offerExpiresAt: at(60 * 24 - 1), dayKey: "2026-12-15", period: "morning", time: "10:00",
    filledFromMessageId: "4" };
  assert.equal(selectSbcSchedulingExchange(messages, clock, { ...options, state })?.slot, "2026-12-15T10:00");

  // Estado preenchido por uma mensagem que não está nesta rajada não reserva.
  assert.equal(selectSbcSchedulingExchange(messages, clock,
    { ...options, state: { ...state, filledFromMessageId: "2" } })?.slot ?? null, null);
  // Oferta vencida também não.
  assert.equal(selectSbcSchedulingExchange(messages, clock,
    { ...options, state: { ...state, offerExpiresAt: at(-1) } })?.slot ?? null, null);
  // Nem um horário fora da grade da unidade.
  assert.equal(selectSbcSchedulingExchange(messages, clock,
    { ...options, state: { ...state, time: "05:00" } })?.slot ?? null, null);
});

test("Iris: sexta, à tarde e 16 horas viram a próxima sexta disponível", async () => {
  const { selectSbcSchedulingExchange } = await import("#lib/ai-assistant/sbc-scheduling-exchange");
  const now = new Date("2026-12-11T23:35:00Z");
  const slots = buildSbcEvaluationOptions(now, 8);
  const intent = ["Sexta", "A tarde", "16 horas"].reduce((state, body) =>
    mergeSchedulingIntent(state, readSchedulingIntent(body, slots)), vazio);
  assert.deepEqual(intent, { dayKey: "2026-12-18", period: "afternoon", time: "16:00" });
  assert.ok(slots.includes("2026-12-18T16:00"));

  const at = (minutes) => new Date(now.getTime() + minutes * 60_000);
  const message = (id, body, fromMe, minutes) => ({ id, messageId: `provider-${id}`, body, fromMe,
    status: "read", type: "text", timestamp: at(minutes), createdAt: at(minutes),
    respondedByName: fromMe ? "Alice" : null, respondedBy: null });
  const messages = [
    message("weekday-prompt", "Qual dia da semana e período ficam melhores para sua avaliação?", true, -9),
    message("friday", "Sexta", false, -7),
    message("period-prompt", "Qual período fica melhor nesse dia?", true, -6),
    message("afternoon", "A tarde", false, -2),
    message("time-prompt", "Qual horário à tarde funciona para você nesse dia?", true, -1),
    message("iris-16", "16 horas", false, 0),
  ];
  const state = { ...intent, offerMessageId: "time-prompt", offeredSlots: slots,
    offerExpiresAt: new Date(now.getTime() + 24 * 60 * 60_000), filledFromMessageId: "iris-16" };
  const exchange = selectSbcSchedulingExchange(messages, now, { allowDirectRequest: true, state });
  assert.equal(exchange?.slot, "2026-12-18T16:00");
});

test("a rajada única com dia e horário fecha sem precisar do estado", async () => {
  // Mesma conversa com as três mensagens seguidas: o leitor único de hora passou
  // a aceitar "As 10:00hs" e o texto sozinho já resolve.
  const { selectSbcSchedulingExchange } = await import("#lib/ai-assistant/sbc-scheduling-exchange");
  const base = new Date("2026-12-14T12:00:00Z");
  const at = (minutes) => new Date(base.getTime() + minutes * 60_000);
  const mensagem = (id, body, fromMe, minutes) => ({ id, messageId: `provider-${id}`, body, fromMe,
    status: "read", type: "text", timestamp: at(minutes), createdAt: at(minutes),
    respondedByName: fromMe ? "Alice" : null, respondedBy: null });
  const messages = [
    mensagem("1", "Tenho segunda-feira, 14/12/2026, às 09h00 ou às 11h00. Qual fica melhor?", true, 0),
    mensagem("2", "Teria na terça", false, 5),
    mensagem("3", "Poderia ser na terça de manhã ?", false, 6),
    mensagem("4", "As 10:00hs", false, 7),
  ];
  assert.equal(selectSbcSchedulingExchange(messages, at(8),
    { allowNameReply: true, allowDirectRequest: true, allowHumanOffer: false })?.slot, "2026-12-15T10:00");
});
