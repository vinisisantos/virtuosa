import assert from "node:assert/strict";
import puppeteer from "puppeteer";

const origin = process.env.TEST_ORIGIN || "http://127.0.0.1:3217";
const user = { id: "operator", name: "Operadora de teste", role: "VENDEDOR", unit: "SBC", permissions: { crm: true, unitSBC: true } };
const instance = { id: "instance", name: "Leads de teste", unit: "SBC", status: "connected", userId: user.id, ownerId: user.id, canReply: true };
const now = new Date().toISOString();
const campaigns = [
  { id: "ultraformer", campaignName: "ULTRAFORMER DE NATAL", campaignTag: "Ultraformer MPT" },
  { id: "pacotao", campaignName: "PACOTÃO DE NATAL", campaignTag: "Pacotão de Natal" },
  { id: "other", campaignName: "Outra campanha com um nome comprido para verificar que a etiqueta não amplia o cartão" },
];
const conversations = campaigns.map((campaign, i) => ({
  ...campaign, instanceId: instance.id, instance, status: "open", unreadCount: 0, lastMessageAt: now,
  contact: { id: campaign.id, name: `Lead de teste ${i + 1}`, unit: "SBC", phone: `551199999999${i}` },
}));
const buttonWithText = (page, text) => page.waitForFunction(
  text => [...document.querySelectorAll("button")].find(button => button.textContent.trim() === text && button.checkVisibility()),
  { polling: 100 }, text,
);
const browser = await puppeteer.launch({ headless: true, args: ["--disable-gpu"], protocolTimeout: 20000 });

try {
  for (const width of [390, 430, 1440]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    const writes = [];
    const apiPaths = [];
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const mobile = width < 640;
    await page.setViewport({ width, height: 880, isMobile: mobile, hasTouch: mobile });
    await page.evaluateOnNewDocument((user) => {
      localStorage.setItem("virtuosa_user", JSON.stringify(user));
      localStorage.setItem("virtuosa_global_unit", "SBC");
    }, user);
    await page.setRequestInterception(true);
    page.on("request", async request => {
      const url = new URL(request.url());
      if (url.origin !== origin && !["data:", "blob:"].includes(url.protocol)) return request.abort();
      if (!url.pathname.startsWith("/api/")) return request.continue();
      apiPaths.push(url.pathname);
      if (request.method() !== "GET") writes.push(url.pathname);
      let data = {};
      if (url.pathname === "/api/auth/me") data = { authenticated: true, user };
      else if (url.pathname.endsWith("/instances")) data = { instances: [instance], users: [user] };
      else if (url.pathname === "/api/whatsapp/status") data = { connected: true, status: "connected", instance };
      else if (url.pathname === "/api/whatsapp/conversations") data = {
        conversations, hasMore: false, serverTime: now, queueCounts: { open: 3, unread: 0 },
      };
      return request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
    });
    try {
      await page.goto(`${origin}/crm/inbox`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[title="Campanha: Ultraformer MPT"]', { visible: true });
      await page.waitForSelector('[title="Campanha: Pacotão de Natal"]', { visible: true });
      const filters = await buttonWithText(page, "Campanhas");
      await filters.evaluate(button => button.click());
      for (const { id, campaignTag } of campaigns.filter(item => item.campaignTag)) {
        const option = await buttonWithText(page, campaignTag);
        await option.evaluate(button => button.click());
        await page.waitForFunction(id => {
          const cards = [...document.querySelectorAll("[data-conversation-id]")];
          return cards.length === 1 && cards[0].getAttribute("data-conversation-id") === id;
        }, { polling: 100 }, id);
        assert.equal(await option.evaluate(button => button.getAttribute("aria-pressed")), "true");
        await option.evaluate(button => button.click());
      }
      await page.waitForSelector('[data-conversation-id="other"]', { visible: true });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(writes, []);
      console.log(`PASS ${width}px: as duas etiquetas aparecem e filtram pelo anúncio correto.`);
    } catch (error) {
      console.error({ width, apiPaths: [...new Set(apiPaths)], writes, errors, visibleText: (await page.evaluate(() => document.body.innerText)).slice(0, 500) });
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
