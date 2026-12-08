import assert from "node:assert/strict";
import test from "node:test";
import { ALICE_AUTONOMY_INSTANCE_ID } from "../src/lib/ai-assistant/autonomy/policy.ts";

const instance = { id: ALICE_AUTONOMY_INSTANCE_ID, unit: "SBC", name: "fixture", provider: "evolution" };

test("imagem autônoma usa autorização temporária no provedor e guarda só a referência privada", async () => {
  const privateUrl = "https://fixture.private.blob.vercel-storage.com/alice/acervo/gluteos/01-0123456789abcdef.png";
  const providerReference = privateUrl + "?temporary=fixture";
  const created = [];
  const requests = [];
  let existingEcho = false;
  globalThis.prisma = {
    client: { findFirst: async () => null },
    whatsAppConversation: { findUnique: async () => ({ blockedAt: null }), update: async () => {} },
    whatsAppMessage: {
      create: async ({data}) => {
        if (existingEcho) throw Object.assign(new Error("Eco já registrado"), { code: "P2002" });
        created.push(data);
        return { id: "image-row", status: "sent" };
      },
      update: async ({data}) => {
        created.push(data);
        return { id: "echo-image", status: "delivered" };
      },
    },
  };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return Response.json({ key: { id: "provider-image" } });
  };
  try {
    const { sendAliceAutomationImage } = await import("../src/lib/whatsapp/automation-sender.ts");
    const params = {
      dbInstance: instance, conversationId: "chat", contactPhone: "5511900001111", lastKnownJid: "123@lid",
      message: "Exemplo com volume variável.", image: {
        url: privateUrl, providerReference, mimeType: "image/png", sizeBytes: 1_995, fileName: "foto.png",
      },
    };
    assert.equal((await sendAliceAutomationImage(params)).messageId, "provider-image");
    assert.match(requests[0].url, /\/message\/sendMedia\/fixture$/u);
    assert.deepEqual(requests[0].body, {
      number: "123@lid", mediatype: "image", media: providerReference, caption: params.message, fileName: "foto.png", mimetype: "image/png",
    });
    assert.equal(created[0].mediaUrl, privateUrl);
    assert.equal(created[0].mediaMimeType, "image/png");
    assert.equal(created[0].type, "image");
    assert.equal(created[0].respondedByName, "Alice");
    existingEcho = true;
    assert.equal((await sendAliceAutomationImage({ ...params, message: "" })).messageRowId, "echo-image");
    assert.equal(created[1].mediaUrl, privateUrl);
    assert.equal(created[1].status, undefined);
  } finally { globalThis.fetch = previousFetch; delete globalThis.prisma; }
});
