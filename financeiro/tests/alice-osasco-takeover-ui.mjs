import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer";
import { LEADS_OSASCO_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/unit-window.ts";

// A tela é real. Todas as requisições de CRM e WhatsApp recebem dados de teste.
const origin = "http://127.0.0.1:3210";
const browser = await puppeteer.launch({ headless: true });
const output = await mkdtemp(join(tmpdir(), "alice-osasco-inbox-"));
const openThread = async (page) => {
  await page.goto(origin + "/crm/inbox?unit=Osasco", { waitUntil: "domcontentloaded" });
  const row = await page.waitForSelector('[data-conversation-id="conversa"]', { visible: true });
  await row.click();
};
const button = (name) => '::-p-aria(' + name + '[role="button"])';
try {
  for (const width of [390, 430, 1440]) {
    const page = await browser.newPage();
    await page.setViewport({ width, height: width < 600 ? 844 : 900, isMobile: width < 600, hasTouch: width < 600 });
    const user = { id: "operadora", name: "Operadora", role: "ADMINISTRADOR", unit: "Osasco", permissions: { crm: true }, canUseAliceSuggestions: true };
    const instance = { id: LEADS_OSASCO_INSTANCE_ID, unit: "Osasco", name: "Leads Osasco", instanceName: "Leads Osasco", status: "connected", userId: user.id, ownerId: user.id, canReply: true };
    const saturday = "2026-12-05T15:00:00Z";
    const conversation = { id: "conversa", instanceId: instance.id, instance, contact: { id: "lead", name: "Cliente de demonstração com nome longo para conferir o atendimento em Osasco", phone: "5511000000000", tags: [], unit: "Osasco" },
      status: "waiting_response", unreadCount: 1, aiMode: "manual", lastMessage: "Qual é o valor?", lastMessageAt: saturday };
    let reject = true;
    const modes = [];
    const errors = [];
    await page.evaluateOnNewDocument((user, saturday) => {
      Date.now = () => Date.parse(saturday);
      localStorage.setItem("virtuosa_user", JSON.stringify(user));
      localStorage.setItem("virtuosa_unit", "Osasco");
      localStorage.setItem("selectedUnit", "Osasco");
    }, user, saturday);
    page.on("pageerror", (err) => errors.push(err.message));
    await page.setRequestInterception(true);
    page.on("request", async (req) => {
      const url = new URL(req.url());
      if (url.origin !== origin && !["data:", "blob:"].includes(url.protocol)) return req.abort();
      if (!url.pathname.startsWith("/api/")) return req.continue();
      let data = { success: true };
      let status = 200;
      if (url.pathname === "/api/auth/me") data = { authenticated: true, user };
      else if (url.pathname.includes("/instances")) data = { instances: [instance], users: [user] };
      else if (url.pathname === "/api/whatsapp/status") data = { connected: true, instance, status: "connected" };
      else if (url.pathname === "/api/whatsapp/conversations") data = { conversations: [conversation], appointmentSnapshot: {}, hasMore: false, serverTime: saturday, queueCounts: { open: 1 } };
      else if (url.pathname === "/api/whatsapp/messages") data = { messages: [{ id: "ultima", messageId: "wa", fromMe: false, type: "text", body: conversation.lastMessage, status: "read", timestamp: saturday }], hasMore: false };
      else if (url.pathname === "/api/crm/ai-assistant/suggestions") {
        const input = JSON.parse(req.postData());
        assert.equal(req.method(), "PATCH");
        assert.equal(input.conversationId, conversation.id);
        modes.push(input.mode);
        await new Promise((resolve) => setTimeout(resolve, 350));
        if (reject) { status = 409; data = { error: "A operação está pausada." }; }
        else { conversation.aiMode = input.mode; data = { mode: input.mode }; }
      } else if (url.pathname.endsWith("/reopen")) Object.assign(conversation, { status: "open", assignedTo: user.id, aiMode: "manual" });
      else if (url.pathname === "/api/whatsapp/send") throw new Error("O botão tentou enviar uma mensagem diretamente.");
      else if (url.pathname === "/api/users") data = [];
      else if (url.pathname.includes("internal-notes")) data = { notes: [], mentionableUsers: [] };
      else if (url.pathname.includes("saved-replies")) data = { replies: [], categories: [] };
      await req.respond({ status, contentType: "application/json", body: JSON.stringify(data) });
    });
    await openThread(page);
    const action = button("Passar para a Alice");
    const activate = await page.waitForSelector(action, { visible: true });
    assert.ok((await activate.boundingBox()).height >= 44);
    await activate.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector(button("Ativando Alice…"));
    await page.waitForFunction(() => document.body.innerText.includes("A operação está pausada."));
    assert.equal(conversation.aiMode, "manual");
    reject = false;
    await page.click(action);
    await page.waitForSelector(button("Alice ativada"));
    await page.screenshot({ path: join(output, "fila-" + width + ".png") });
    await page.click(button("Assumir atendimento"));
    await page.waitForSelector('button[aria-label="Resposta manual"][aria-pressed="true"]');
    await page.click(action);
    await page.waitForSelector(button("Alice ativada"));
    await openThread(page);
    await page.waitForSelector(button("Alice ativada"));
    await page.click('button[aria-label="Resposta manual"]');
    await page.waitForSelector('button[aria-label="Resposta manual"][aria-pressed="true"]');
    assert.deepEqual(modes, ["agent", "agent", "agent", "manual"]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: join(output, "aberta-" + width + ".png") });
    await page.evaluate(() => { Date.now = () => Date.parse("2026-12-07T13:00:00Z"); document.dispatchEvent(new Event("visibilitychange")); });
    await page.waitForFunction(() => ![...document.querySelectorAll("button")].some(el => el.textContent.includes("Passar para a Alice")));
    assert.deepEqual(errors, []);
    console.log(width + "px: fila, erro, ativação, retomada manual, persistência e limite do fim de semana.");
    await page.close();
  }
  console.log(output);
} finally { await browser.close(); }
