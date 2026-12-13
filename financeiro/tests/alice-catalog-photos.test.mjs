import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { registerHooks } from "node:module";
import { readAliceCatalogPhotos, requestedAliceCatalog } from "../src/lib/ai-assistant/autonomy/catalog-photos.ts";
import { claimAliceAutonomousTurn, enqueueAliceAutonomousTurn } from "../src/lib/ai-assistant/autonomy/queue.ts";
import { runnerFixture } from "./fixtures/alice-autonomy-runner.mjs";

registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    const source = new URL(specifier + ".ts", context.parentURL);
    if (existsSync(source)) return next(source.href, context);
  }
  return next(["next/server", "next/headers"].includes(specifier) ? specifier + ".js" : specifier, context);
} });
globalThis.fetch = async () => { throw new Error("Rede externa proibida neste teste isolado"); };
const { processAliceAutonomousTurn } = await import("../src/lib/ai-assistant/autonomy/runner.ts");

const message = (id, body, overrides = {}) => ({
  id, messageId: id, type: "text", fromMe: false, body, status: "delivered", ...overrides,
});
const requestContext = (messages, campaign = "") => ({ messages, source: messages.at(-1), prompt: { CAMPANHA: campaign } });
const batch = (catalog, hasOtherQuestions = false) => ({
  kind: "catalog_photos", version: 1, catalog, hasOtherQuestions,
  photos: Array.from({ length: catalog === "gluteos" ? 5 : 4 }, (_, index) => ({
    pathname: "alice/acervo/" + catalog + "/0" + (index + 1) + "-" + String(index).repeat(16) + ".png",
    sizeBytes: 12_000,
  })),
});

test("Endolaser, Lipolaser e Lipo Laser selecionam o mesmo acervo", () => {
  for (const name of ["Endolaser", "Endo Laser", "Lipolaser", "Lipo Laser", "Lipo-Laser"]) {
    assert.deepEqual(requestedAliceCatalog(requestContext([message("source", "Tem antes e depois de " + name + "?")])),
      { catalog: "lipo-laser", hasOtherQuestions: false });
  }
});

test("pedido pelo volume usa o procedimento da mensagem citada ou da conversa", () => {
  const gluteos = message("price", "Glúteos Perfeitos tem opções de 60 ml e 120 ml.", { fromMe: true });
  const laser = message("laser", "O Endolaser é avaliado por região.", { fromMe: true });
  const source = message("source", "Esse de 60ml vc tem foto?", { quotedMessageId: "price" });
  assert.equal(requestedAliceCatalog(requestContext([gluteos, laser, source])).catalog, "gluteos");
  assert.equal(requestedAliceCatalog(requestContext([gluteos, message("source", "Tem foto do de 60 ml?")])).catalog, "gluteos");
  assert.equal(requestedAliceCatalog(requestContext([message("source", "Tem fotos de antes e depois?")], "ENDOLASER PINK FRIDAY")).catalog, "lipo-laser");
  assert.equal(requestedAliceCatalog(requestContext([laser, message("source", "Quero antes e depois de glúteos perfeitos")] )).catalog, "gluteos");
});

test("envio de exemplos não é disparado por confirmação, outro procedimento ou foto da própria pessoa", () => {
  for (const text of [
    "Não quero fotos de Endolaser.", "Preciso comprar o Endolaser?", "Essa foto do anúncio é de quantas sessões?",
    "Quanto custa Botox? Tem antes e depois?", "Tem antes e depois de Endolaser e Glúteos Perfeitos?",
    "Posso te mandar foto do meu abdômen?", "Consegue mandar uma foto da clínica?", "Pode mandar o endereço?",
    "Gostaria de saber os cuidados antes e depois do Endolaser.",
  ]) {
    assert.equal(requestedAliceCatalog(requestContext([message("source", text)], "ENDOLASER PINK FRIDAY")), null, text);
  }
  const before = message("before", "Tem foto de antes e depois de Endolaser?");
  const sent = message("sent", "", { fromMe: true, type: "image", respondedByName: "Alice" });
  const thanks = message("source", "Obrigada!");
  assert.equal(requestedAliceCatalog(requestContext([before, sent, thanks], "ENDOLASER PINK FRIDAY")), null);
});

test("pedido agrupado preserva perguntas sobre resultado e disponibilidade", () => {
  const messages = [
    message("first", "Teria foto do antes e depois?"),
    message("second", "Em apenas 1 sessão já dá resultados?"),
    message("source", "As duas regiões são feitas em um único dia?"),
  ];
  assert.deepEqual(requestedAliceCatalog(requestContext(messages, "ENDOLASER PINK FRIDAY")),
    { catalog: "lipo-laser", hasOtherQuestions: true });
});

test("referência salva exige fotos distintas do catálogo autorizado", () => {
  const expected = batch("gluteos");
  assert.deepEqual(readAliceCatalogPhotos(expected), expected);
  assert.equal(readAliceCatalogPhotos({ ...expected, photos: batch("lipo-laser").photos }), null);
  assert.equal(readAliceCatalogPhotos({ ...expected, photos: [expected.photos[0], expected.photos[0]] }), null);
  assert.equal(readAliceCatalogPhotos({ ...expected, photos: [{ pathname: "alice/acervo/gluteos/../catalogo-v1.json", sizeBytes: 12 }] }), null);
});

function useCatalogFixture(f, messages, campaign = "") {
  const sentImages = [];
  const requests = [];
  const load = f.deps.loadContext;
  f.deps.loadContext = async (...args) => ({ ...await load(...args), ...requestContext(messages, campaign) });
  f.deps.loadCatalogPhotos = async ({catalog, hasOtherQuestions}) => {
    requests.push(catalog);
    return batch(catalog, hasOtherQuestions);
  };
  f.deps.prepareCatalogImage = async ({ pathname, sizeBytes }) => {
    const url = "https://fixture.private.blob.vercel-storage.com/" + pathname;
    return { url, sizeBytes, fileName: pathname.split("/").at(-1), mimeType: "image/png", providerReference: url + "?test=temporary" };
  };
  f.deps.sendImage = async (params) => {
    const sent = await f.deps.send(params);
    sentImages.push({ asset: params.image.url, caption: params.message });
    await f.pg.query("UPDATE \"WhatsAppMessage\" SET type='image' WHERE id=$1", [sent.messageRowId]);
    return sent;
  };
  return { requests, sentImages };
}

async function nextPhotoClaim(f) {
  await f.pg.query("UPDATE \"AliceAutonomousTurn\" SET \"availableAt\"=CURRENT_TIMESTAMP-interval '1 second' WHERE status='queued'");
  return claimAliceAutonomousTurn(f.adapter, { id: f.claim.turn.id, from: "continuation" });
}

for (const catalog of ["gluteos", "lipo-laser"]) {
  test("Alice entrega o catálogo de " + catalog + " com recibo por foto e sem duplicar na continuação", async () => {
    const f = await runnerFixture(claimAliceAutonomousTurn, { memory: true });
    try {
      const mixed = catalog === "lipo-laser";
      const scope = { conversationId: f.claim.turn.conversationId, instanceId: f.claim.turn.instanceId, unidade: "SBC" };
      const messages = mixed
        ? [message("photo", "Tem foto de Endolaser?"), message("source-a", "As duas regiões são feitas em um único dia?")]
        : [message("source-a", "Manda o antes e depois do Glúteos Perfeitos de 60 ml?")];
      const {requests, sentImages} = useCatalogFixture(f, messages);
      const loadContext = f.deps.loadContext;
      f.deps.loadContext = async (...args) => ({ ...await loadContext(...args), memoryRuntime: { scope, guard: { scope } } });
      let claim = f.claim;
      const photos = batch(catalog).photos;
      for (let index = 0; index < photos.length; index++) {
        assert.ok(claim);
        const result = await processAliceAutonomousTurn(claim, {}, f.deps);
        const final = index === photos.length - 1;
        assert.equal(result, final ? mixed ? "needs_human" : "sent" : "queued", (await f.readTurn()).error);
        assert.equal((await f.readTurn()).nextMessageIndex, index + 1);
        assert.equal((await f.readChat()).unreadCount, final && !mixed ? 0 : 1);
        claim = await nextPhotoClaim(f);
      }
      assert.equal(claim, null);
      assert.deepEqual(requests, [catalog]);
      assert.equal(f.state.generations, 0);
      assert.deepEqual(sentImages.map(p => p.asset.split(".com/").at(-1)), photos.map(p => p.pathname));
      assert.match(sentImages[0].caption, mixed ? /Endolaser \(Lipo Laser\)/u : /não identifica quantos ml.*volume diferente/u);
      assert.ok(sentImages.slice(1).every(p => p.caption === ""));
      assert.equal(f.state.handoffs.length, mixed ? 1 : 0);
      assert.equal((await f.readTurn()).providerMessageIds.length, photos.length);
    } finally { await f.pg.close(); }
  });
}

test("foto cancelada após intervenção humana não chega ao WhatsApp", async () => {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  try {
    const { sentImages } = useCatalogFixture(f, [message("source-a", "Tem antes e depois de Lipolaser?")]);
    f.state.onBeforeSend = () => f.pg.query("UPDATE \"WhatsAppConversation\" SET \"aiMode\"='manual' WHERE id='conversation-a'");
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "skipped");
    assert.deepEqual(sentImages, []);
    assert.deepEqual((await f.readTurn()).providerMessageIds, []);
  } finally { await f.pg.close(); }
});

test("envio incerto de uma foto preserva os recibos anteriores e impede repetição", async () => {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  try {
    const { sentImages } = useCatalogFixture(f, [message("source-a", "Tem antes e depois de Lipolaser?")]);
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "queued");
    const claim = await nextPhotoClaim(f);
    f.state.failSend = true;
    assert.equal(await processAliceAutonomousTurn(claim, {}, f.deps), "uncertain");
    const turn = await f.readTurn();
    assert.equal(turn.nextMessageIndex, 1);
    assert.equal(turn.providerMessageIds.length, 1);
    assert.equal(sentImages.length, 1);
    assert.equal(await nextPhotoClaim(f), null);
    assert.equal((await f.readChat()).unreadCount, 1);
  } finally { await f.pg.close(); }
});

for (const [reply, reason] of [
  ["Não quero receber mais mensagens.", "customer_contact_refused"],
  ["Prefiro falar com uma atendente.", "customer_requested_human"],
]) {
  test("antes da venda resolve toda a sequência quando a cliente diz " + reply, async () => {
    const f = await runnerFixture(claimAliceAutonomousTurn);
    try {
      const { requests } = useCatalogFixture(f, [message("photo", "Quero fotos de glúteos."), message("source-a", reply)]);
      assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "needs_human");
      assert.equal((await f.readTurn()).error, reason);
      assert.equal((await f.readChat()).aiMode, "manual");
      assert.deepEqual(requests, []);
      assert.deepEqual(f.state.sends, []);
      assert.equal(f.state.generations, 0);
      assert.equal(f.state.handoffs.length, 1);
    } finally { await f.pg.close(); }
  });
}

test("preserva a segunda pergunta ao entregar uma foto", () => {
  for (const ending of ["e o valor?", "por favor. Qual o preço?", "Tem vaga para segunda?", "Como funciona?", "Posso levar acompanhante?", "Como posso pagar?"]) {
    const body = "Quero fotos de glúteos " + ending;
    assert.equal(requestedAliceCatalog(requestContext([message("source", body)]))?.hasOtherQuestions, true, body);
  }
  assert.equal(requestedAliceCatalog(requestContext([message("source", "Tem fotos de antes e depois do glúteo de 60 ml?")]))?.hasOtherQuestions, false);
});

test("declaração de menoridade em Osasco impede a oferta no turno seguinte", async () => {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  try {
    const { requests } = useCatalogFixture(f, [message("age", "Tenho 17 anos."), message("team", "Posso ajudar?", {fromMe: true}),
      message("source-a", "Quero fotos de glúteos.")]);
    f.claim.turn.unit = "Osasco";
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "needs_human");
    assert.equal((await f.readTurn()).error, "minor_requires_review");
    assert.deepEqual(requests, []);
    assert.equal(f.state.handoffs[0].reason, "clinical_safety");
  } finally { await f.pg.close(); }
});

test("AL-02: uma recusa recebida após a primeira imagem cancela as fotos restantes", async () => {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  try {
    const {sentImages} = useCatalogFixture(f, [message("source-a", "Quero fotos de glúteos.")]);
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "queued");
    const at = new Date(+f.state.clock + 1000);
    const {conversationId,instanceId} = f.claim.turn;
    await f.pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body)
      VALUES ('refusal',$1,'refusal',$2,$2,'Não quero receber mais mensagens.')`, [conversationId,at]);
    await enqueueAliceAutonomousTurn({conversationId,instanceId,sourceMessageId:"refusal",timestamp:at,origin:"inbound"}, f.adapter, at);
    assert.equal(await nextPhotoClaim(f), null);
    assert.equal(sentImages.length, 1);
    assert.equal((await f.readTurn()).providerMessageIds.length, 1);
  } finally { await f.pg.close(); }
});

test("AL-03: a triagem atual interrompe o catálogo já iniciado e preserva o recibo da primeira imagem", async () => {
  const f = await runnerFixture(claimAliceAutonomousTurn);
  try {
    const {sentImages} = useCatalogFixture(f, [message("source-a", "Quero fotos de glúteos.")]);
    assert.equal(await processAliceAutonomousTurn(f.claim, {}, f.deps), "queued");
    const claim = await nextPhotoClaim(f);
    f.state.handoffReason = "clinical_safety";
    assert.equal(await processAliceAutonomousTurn(claim, {}, f.deps), "needs_human");
    assert.equal((await f.readTurn()).error, "clinical_safety");
    assert.equal(sentImages.length, 1);
    assert.equal((await f.readTurn()).providerMessageIds.length, 1);
    assert.equal(f.state.handoffs.length, 1);
    assert.equal(await nextPhotoClaim(f), null);
  } finally { await f.pg.close(); }
});
