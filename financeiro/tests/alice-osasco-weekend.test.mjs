import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { aliceMayAttend, LEADS_OSASCO_INSTANCE_ID as osasco, OSASCO_WEEKEND_CONFIG_KEY as configKey } from "../src/lib/ai-assistant/autonomy/unit-window.ts";
import { ALICE_AUTONOMY_INSTANCE_ID as sbc } from "../src/lib/ai-assistant/autonomy/policy.ts";
import { aliceAutonomyDispatchCommand, osascoWeekendCloseCommand } from "../src/lib/ai-assistant/autonomy/scheduler.ts";
import { enqueueAliceAutonomousTurn, pauseAliceForHuman } from "../src/lib/ai-assistant/autonomy/queue.ts";
import { osascoEvaluationSlots } from "../src/lib/ai-assistant/autonomy/osasco-agenda.ts";
import { aliceAutonomySchedulingTextValid } from "../src/lib/ai-assistant/autonomy/content-policy.ts";
import { sbcRequestedEvaluationOffer } from "#lib/ai-assistant/sbc-requested-evaluation-offer";
import { selectAliceKnowledgeDocuments } from "../src/lib/ai-assistant/alice-knowledge-selection.ts";
import { database, activateFixture, insertTurn } from "./fixtures/alice-autonomy-database.mjs";

test("janela de São Paulo exclui sexta, segunda, histórico e outras instâncias", () => {
  const fri = new Date("2026-12-05T02:59:59.999Z"), sat = new Date(+fri + 1);
  const sun = new Date("2026-12-07T02:59:59.999Z"), mon = new Date(+sun + 1);
  for (const [clock, allowed] of [[fri,false],[sat,true],[sun,true],[mon,false]]) {
    assert.equal(aliceMayAttend(osasco, clock), allowed);
    assert.equal(aliceMayAttend(sbc, clock), true);
    assert.equal(aliceMayAttend("outra-caixa", clock), false);
  }
  assert.equal(aliceMayAttend(osasco, sat, fri), false);
  assert.equal(aliceMayAttend(osasco, sun, sat), true);
  assert.equal(aliceMayAttend(osasco, new Date(+sat + 7 * 86400000), sun), false);
});

test("grade de Osasco evita domingo, fechamento e avaliações sobrepostas", async () => {
  const now = new Date("2026-12-05T08:00:00Z");
  const db = { agendamento: { findMany: async ({where}) => {
    assert.equal(where.unit, "Osasco");
    return [{startTime: new Date("2026-12-05T11:40:00Z"), endTime: new Date("2026-12-05T12:20:00Z")}];
  }}};
  const slots = await osascoEvaluationSlots(db, now);
  assert.ok(slots.includes("2026-12-05T08:00"));
  assert.ok(!slots.includes("2026-12-05T08:30"));
  assert.ok(!slots.includes("2026-12-05T12:30"));
  assert.ok(!slots.some(s => s.startsWith("2026-12-06")));
  assert.ok(slots.includes("2026-12-07T19:00"));
});

test("Osasco não oferece avaliação em 25/12 nem em 01/01, inclusive por data pedida", async () => {
  const db = { agendamento: { findMany: async () => [] } };
  for (const [closed, saturday, before, after] of [
    ["2026-12-25", "2026-12-19T15:00:00Z", "2026-12-24", "2026-12-28"],
    ["2027-01-01", "2026-12-26T15:00:00Z", "2026-12-31", "2027-01-04"],
  ]) {
    const now = new Date(saturday);
    const week = await osascoEvaluationSlots(db, now);
    assert.equal(week.some(slot => slot.startsWith(closed)), false);
    assert.equal(week.some(slot => slot.startsWith(before)), true);
    assert.deepEqual(await osascoEvaluationSlots(db, now, closed), []);
    const open = await osascoEvaluationSlots(db, now, after);
    assert.ok(open.length);
    const day = closed.split("-").reverse().slice(0, 2).join("/"), next = after.split("-").reverse().join("/");
    const prompt = { UNIDADE: "Osasco", HORARIOS_OSASCO: [...week, ...open] };
    // Explicar o fechamento precisa continuar possível; ofertar o dia, não.
    assert.equal(aliceAutonomySchedulingTextValid([`No dia ${day} a unidade de Osasco não abre. Qual outro dia funciona para você?`], now, prompt), true);
    assert.equal(aliceAutonomySchedulingTextValid([`No dia ${day} a unidade de Osasco não abre. Tenho ${next} às 10h. Funciona para você?`], now, prompt), true);
    assert.equal(aliceAutonomySchedulingTextValid([`Tenho ${day} às 10h. Funciona para você?`], now, prompt), false);
    assert.equal(aliceAutonomySchedulingTextValid([`Não abrimos cedo, mas tenho ${day} às 10h.`], now, prompt), false);
  }
});

test("conhecimento de Osasco inclui acolhimento e os preços de SBC e o endereço de Osasco", () => {
  const documents = ["AGENTS.md","IDENTITY.md","RULES.md","SAFETY.md","SALES.md","MEMORY.md"].map(path => ({path,content:"regras comuns"}));
  documents.push({path:"knowledge/clinic.md",content:"## São Bernardo do Campo\nendereço SBC\n## Osasco\nendereço Osasco"},
    {path:"knowledge/prices.md",content:"valor geral\n## Exceções oficiais de SBC\nvalor exclusivo"},
    {path:"knowledge/manual-atendimento-sbc.md",content:"## Voz e acolhimento\nboas-vindas\n## Informações comerciais\ncondição exclusiva\n## Avaliação, agenda e retorno\nduração e agenda de SBC"},
    {path:"knowledge/gordura-localizada.md",content:"protocolo compartilhado"});
  const selected = selectAliceKnowledgeDocuments({documents,unit:"Osasco",campaignName:"gordura localizada",messageText:"qual o valor?"});
  const all = selected.map(d => d.content).join(" ");
  for (const term of ["boas-vindas","endereço Osasco","valor geral","valor exclusivo","protocolo compartilhado"]) assert.ok(all.includes(term));
  assert.match(all,/condição exclusiva/u);
  assert.doesNotMatch(all,/duração e agenda de SBC|endereço SBC/u);
});

test("banco aceita somente Leads Osasco, enfileira uma vez e devolve o atendimento na segunda", async () => {
  const { pg, adapter } = await database({ memory: true });
  try {
    const sat = new Date("2026-12-05T14:00:00Z");
    const mon = new Date("2026-12-07T03:00:00Z");
    const migration = await readFile(new URL("../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql", import.meta.url),"utf8");
    await pg.exec(migration);
    await pg.exec(migration);
    await pg.query('INSERT INTO "AppSetting"(id,key,value) VALUES ($1,$2,$3)',["text-setting","unrelated","plain text"]);
    await activateFixture(pg, osasco, sat);
    await pg.query('UPDATE "WhatsAppInstance" SET unit=\'Osasco\' WHERE id=$1',[osasco]);
    await pg.query('UPDATE "AppSetting" SET value=$1 WHERE key=$2',[JSON.stringify({enabled:true,instanceId:osasco,activatedAt:"2026-12-05T03:00:00Z"}),configKey]);
    const input = {instanceId:osasco,conversationId:"conversation-a",sourceMessageId:"source-a",timestamp:new Date(+sat-10000),origin:"inbound"};
    assert.equal((await enqueueAliceAutonomousTurn(input,adapter,mon)).queued,false);
    assert.equal((await enqueueAliceAutonomousTurn({...input,origin:"backlog"},adapter,sat)).queued,false);
    for (let i=0;i<2;i++) assert.equal((await enqueueAliceAutonomousTurn(input,adapter,sat)).queued,true);
    await pauseAliceForHuman(input.conversationId, adapter, osasco);
    // O PATCH autenticado grava o operador antes de devolver o turno na mesma transação.
    await pg.query('UPDATE "WhatsAppConversation" SET "aiMode"=$1,"aiModeUpdatedBy"=$2 WHERE id=$3',
      ["agent","operadora",input.conversationId]);
    assert.equal((await enqueueAliceAutonomousTurn(input,adapter,sat)).reason,"skipped");
    assert.equal((await enqueueAliceAutonomousTurn({...input,resumeHumanPauseBy:"outra"},adapter,sat)).queued,false);
    await pg.exec('UPDATE "AliceAutonomousTurn" SET attempts=1');
    assert.equal((await enqueueAliceAutonomousTurn({...input,resumeHumanPauseBy:"operadora"},adapter,sat)).queued,false);
    await pg.exec('UPDATE "AliceAutonomousTurn" SET attempts=0');
    const resumed = await enqueueAliceAutonomousTurn({...input,resumeHumanPauseBy:"operadora"},adapter,sat);
    assert.equal(resumed.queued,true);
    assert.equal((await enqueueAliceAutonomousTurn(input,adapter,sat)).turnId,resumed.turnId);
    await assert.rejects(insertTurn(pg,{id:"wrong",unit:"Osasco",instanceId:sbc,sourceMessageId:"wrong"}),/check constraint/i);
    const clock = (sql, now) => sql.replaceAll("now()", "TIMESTAMPTZ '" + now.toISOString() + "'");
    const predicate = aliceAutonomyDispatchCommand("synthetic").split("  WHERE EXISTS")[1];
    const shouldDispatch = async now => (await pg.query(clock("SELECT true WHERE EXISTS"+predicate,now))).rows.length > 0;
    await pg.exec('UPDATE "AliceAutonomousTurn" SET "availableAt"=\'2026-12-05T10:00:00\'');
    assert.equal(await shouldDispatch(sat),true);
    assert.equal(await shouldDispatch(mon),false);
    await pg.exec(clock(osascoWeekendCloseCommand(),mon));
    assert.deepEqual((await pg.query('SELECT unit,status FROM "AliceAutonomousTurn"')).rows,[{unit:"Osasco",status:"skipped"}]);
    assert.equal((await pg.query('SELECT "aiMode" FROM "WhatsAppConversation" WHERE id=\'conversation-a\'')).rows[0].aiMode,"manual");
  } finally { await pg.close(); }
});

test("preço avulso reconhece a pergunta e o serviço sem enviar alternativas incompatíveis", async () => {
  const { asksAboutPrice, osascoCatalogMatches } = await import("../src/lib/ai-assistant/osasco-pricing.ts");
  const catalog = [{ name: "Massagem", price: 40 }, { name: "Massagem Modeladora", price: 80 }, { name: "Botox Axilas", price: 2400 }];
  assert.equal(asksAboutPrice("quanto está?"), true);
  assert.equal(asksAboutPrice("Pode marcar segunda?"), false);
  assert.deepEqual(osascoCatalogMatches(catalog, "E o valor?", "Queria massagem modeladora", "Botox"), [catalog[1]]);
  assert.deepEqual(osascoCatalogMatches(catalog, "qual o preço de massagem modeladora?", "Botox Axilas"), [catalog[1]]);
  assert.deepEqual(osascoCatalogMatches([...catalog, { name: "Massagem Modeladora", price: 95 }], "Massagem modeladora"), []);
  assert.deepEqual(osascoCatalogMatches(catalog, "massagens modeladoras para casa"), []);
});

test("um pedido de terça a quinta às 10h retorna apenas o dia livre na agenda de Osasco", () => {
  const now = new Date("2026-12-06T14:00:00Z");
  const messages = [
    { id: "1", fromMe: true, respondedByName: "Alice", status: "sent", body: "Qual dia da semana que vem fica melhor para você? E tem preferência de horário, manhã, tarde ou noite?" },
    { id: "2", fromMe: false, status: "read", body: "Pode ser umas 10? Terça a quinta" },
  ].map(message => ({ ...message, type: "text", timestamp: now }));
  const grid = ["2026-12-08T15:00", "2026-12-09T10:00", "2026-12-10T14:00"];
  const offer = sbcRequestedEvaluationOffer(messages, now, grid);
  assert.deepEqual(offer?.slots, ["2026-12-09T10:00"]);
});

test("uma nova campanha ou pergunta administrativa retoma o bloqueio comercial, nunca o atendimento humano ou clínico", async () => {
  const { pg, adapter } = await database({ memory: true });
  const now = new Date("2026-12-12T14:00:00Z");
  try {
    await pg.exec(await readFile(new URL("../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql", import.meta.url), "utf8"));
    await activateFixture(pg, osasco, now);
    await pg.query('UPDATE "WhatsAppInstance" SET unit=$1 WHERE id=$2', ["Osasco", osasco]);
    await pg.query('UPDATE "AppSetting" SET value=$1 WHERE key=$2',
      [JSON.stringify({ enabled: true, instanceId: osasco, activatedAt: "2026-12-12T03:00:00Z" }), configKey]);
    await insertTurn(pg, { instanceId: osasco, unit: "Osasco", status: "needs_human" });
    const input = { instanceId: osasco, conversationId: "conversation-a", sourceMessageId: "new", timestamp: now, origin: "inbound" };
    await pg.query(`INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body)
      VALUES ('new','conversation-a','new',$1,$1,'Quero mais informações sobre os GLÚTEOS PERFEITOS!')`, [now]);
    for (const [owner, reason, expected] of [
      ["human-takeover", "unsupported_procedure", false],
      ["alice-handoff", "clinical_safety", false],
      ["alice-handoff", "unsupported_procedure", true],
    ]) {
      await pg.query(`UPDATE "WhatsAppConversation" SET "aiMode"='manual', "aiModeUpdatedBy"=$1, "aiModeUpdatedAt"=$2`, [owner, now]);
      await pg.query('UPDATE "AliceAutonomousTurn" SET error=$1', [reason]);
      assert.equal((await enqueueAliceAutonomousTurn(input, adapter, now)).queued, expected, owner + reason);
    }
    await pg.query('DELETE FROM "AliceAutonomousTurn" WHERE "sourceMessageId"=$1', ["new"]);
    await pg.query('UPDATE "WhatsAppConversation" SET "aiMode"=$1, "aiModeUpdatedBy"=$2', ["manual","alice-handoff"]);
    await pg.query('UPDATE "WhatsAppMessage" SET body=$1 WHERE id=$2', ["Onde fica","new"]);
    assert.equal((await enqueueAliceAutonomousTurn(input, adapter, now)).queued, true);
    await pg.query('UPDATE "AliceAutonomousTurn" SET status=$1,error=$2,attempts=1 WHERE "sourceMessageId"=$3', ["needs_human","unsupported_procedure","new"]);
    const explicit = { ...input, resumeHumanPauseBy: "alice-autonomy" };
    assert.equal((await enqueueAliceAutonomousTurn(input, adapter, now)).queued, false);
    await pg.query('UPDATE "AliceAutonomousTurn" SET "providerMessageIds"=$1 WHERE "sourceMessageId"=$2', ['["sent"]',"new"]);
    assert.equal((await enqueueAliceAutonomousTurn(explicit, adapter, now)).queued, false);
    await pg.query('UPDATE "AliceAutonomousTurn" SET "providerMessageIds"=$1 WHERE "sourceMessageId"=$2', ['[]',"new"]);
    assert.equal((await enqueueAliceAutonomousTurn(explicit, adapter, now)).queued, true);
  } finally { await pg.close(); }
});

test("pergunta nova após resposta humana respeita cinco minutos, Manual explícito e escalonamento", async () => {
  const { pg, adapter } = await database({ memory: true });
  const now = new Date("2026-12-12T18:49:00Z");
  try {
    await pg.exec(await readFile(new URL("../prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql", import.meta.url), "utf8"));
    await activateFixture(pg, osasco, now);
    await pg.query('UPDATE "WhatsAppInstance" SET unit=$1 WHERE id=$2', ["Osasco", osasco]);
    await pg.query('UPDATE "AppSetting" SET value=$1 WHERE key=$2',
      [JSON.stringify({ enabled: true, instanceId: osasco, activatedAt: "2026-12-12T03:00:00Z" }), configKey]);
    const input = { instanceId: osasco, conversationId: "conversation-a", sourceMessageId: "new", timestamp: now, origin: "inbound" };
    await pg.query('INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body) VALUES ($1,$2,$1,$3,$3,$4)',
      ["new",input.conversationId,now,"Onde fica"]);
    await pg.query('INSERT INTO "WhatsAppMessage" (id,"conversationId","messageId",timestamp,"createdAt",body,"fromMe","respondedBy",status) VALUES ($1,$2,$1,$3,$3,$4,true,$5,$6)',
      ["operator",input.conversationId,new Date(+now-360000),"Vamos marcar uma avaliação?","user","sent"]);
    for (const [owner, age, escalated, expected] of [
      ["user", 360, false, false], ["human-takeover", 240, false, false],
      ["human-takeover", 360, true, false], ["human-takeover", 360, false, true],
    ]) {
      const sent = new Date(+now-age*1000);
      await pg.query('UPDATE "WhatsAppConversation" SET "aiMode"=$1, "aiModeUpdatedBy"=$2, "aiModeUpdatedAt"=$3', ["manual",owner,new Date(+sent-500)]);
      await pg.query('UPDATE "WhatsAppMessage" SET timestamp=$1 WHERE id=$2',[sent,"operator"]);
      if (owner === "user") {
        await pauseAliceForHuman(input.conversationId, adapter, osasco);
        assert.equal((await pg.query('SELECT "aiModeUpdatedBy" FROM "WhatsAppConversation" WHERE id=$1', [input.conversationId])).rows[0].aiModeUpdatedBy, owner);
      }
      if (escalated) {
        await pg.exec(await readFile(new URL("../prisma/migrations/20261212163000_alice_memory_osasco/migration.sql", import.meta.url), "utf8"));
        await pg.query('INSERT INTO "LeadMemory" (id,"conversationId",unidade,"escalarHumano","updatedAt") VALUES ($1,$2,$3,true,$4)',
          ["hold",input.conversationId,"Osasco",now]);
      } else await pg.query('DELETE FROM "LeadMemory" WHERE id=$1', ["hold"]);
      assert.equal((await enqueueAliceAutonomousTurn(input, adapter, now)).queued, expected);
    }
  } finally { await pg.close(); }
});

test("troca de assunto comercial preserva restrições clínicas e pedidos atuais fora do catálogo", async () => {
  const { classifyAliceHandoff } = await import("../src/lib/ai-assistant/safety.ts");
  const opening = "Quero mais informações sobre os GLÚTEOS PERFEITOS!";
  const classify = (old, current) => classifyAliceHandoff({ unit: "Osasco", campaignName: "Glúteo Perfeito",
    incomingMessages: [old, opening, current], procedureMessages: [opening, current] });
  assert.equal(classify("Preenchimento facial", "Quero volume"), null);
  assert.equal(classify("Estou grávida", "Quero volume"), "clinical_safety");
  assert.equal(classify("Preenchimento facial", "Também fazem preenchimento facial?"), "unsupported_procedure");
});
