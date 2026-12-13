import { prisma } from "@/lib/db";
import { isManualOnlyPhone } from "@/lib/manual-only-contact";
import { aliceMayAttend, autonomousUnit } from "@/lib/ai-assistant/autonomy/unit-window";
import { whatsAppConversationPreview } from "@/lib/whatsapp/message-content";
import { ALICE_ATTENDANT_NAME } from "@/lib/whatsapp/inbox-attendant";
import {
  extractWahaMessageId,
  getInstanceProvider,
  sendWahaMedia,
  sendWahaText,
  toWahaChatId,
} from "@/lib/whatsapp/provider";

type AutomationTextParams = {
  dbInstance: { name: string; provider?: string | null; id?: string; unit?: string | null };
  conversationId: string;
  contactPhone: string;
  lastKnownJid?: string | null;
  message: string;
  respondedByName?: string;
  beforeSend?: () => Promise<void>;
  providerTimeoutMs?: number;
  requireProviderMessageId?: boolean;
  aliceAutonomous?: boolean;
};

type AutomationImage = {
  url: string;
  providerReference: string;
  fileName: string;
  mimeType: "image/png";
  sizeBytes: number;
};

export function sendAutomationText(params: AutomationTextParams) {
  return sendAutomation(params);
}

export function sendAliceAutomationImage(params: AutomationTextParams & { image: AutomationImage }) {
  return sendAutomation({ ...params, aliceAutonomous: true }, params.image);
}

async function sendAutomation(params: AutomationTextParams, image?: AutomationImage) {
  if (params.aliceAutonomous && (!params.dbInstance.id || !aliceMayAttend(params.dbInstance.id) || params.dbInstance.unit !== autonomousUnit(params.dbInstance.id))) {
    throw new Error("Instância fora do piloto de envio autônomo.");
  }
  const conversation = await prisma.whatsAppConversation.findUnique({
    where: { id: params.conversationId, ...(params.aliceAutonomous ? { instanceId: params.dbInstance.id } : {}) },
    select: { blockedAt: true },
  });
  if (params.aliceAutonomous && !conversation) throw new Error("Conversa fora da instância do piloto.");
  if (conversation?.blockedAt) {
    throw new Error("Contato bloqueado no WhatsApp. A automação não foi enviada.");
  }
  if (await isManualOnlyPhone(params.contactPhone)) {
    throw new Error("Contato configurado para atendimento manual. A automação não foi enviada.");
  }

  await params.beforeSend?.();

  const provider = getInstanceProvider(params.dbInstance);
  let providerMessageId: unknown;

  if (provider === "waha") {
    const signal = params.providerTimeoutMs ? AbortSignal.timeout(params.providerTimeoutMs) : undefined;
    const send = image ? await sendWahaMedia({
      sessionName: params.dbInstance.name,
      chatId: toWahaChatId(params.lastKnownJid || params.contactPhone),
      type: "image", file: image.providerReference, caption: params.message,
      fileName: image.fileName, mimeType: image.mimeType, signal,
    }) : await sendWahaText({
      sessionName: params.dbInstance.name,
      chatId: toWahaChatId(params.contactPhone),
      text: params.message,
      signal,
    });
    const sendData = send.data;
    providerMessageId = extractWahaMessageId(sendData);
    if (!send.res.ok) {
      if (image) throw new Error(`Envio de imagem pela WAHA retornou HTTP ${send.res.status}.`);
      throw new Error(`Erro ao enviar automação pela WAHA: ${JSON.stringify(sendData).slice(0, 300)}`);
    }
  } else {
    const lastKnownJid = (params.lastKnownJid || "").trim();
    const sendTarget = /@(hosted\.)?lid$/i.test(lastKnownJid)
      ? lastKnownJid
      : params.contactPhone;
    const url = (process.env.EVOLUTION_API_URL || "http://localhost:8080").replace(/\/+$/, "");
    const apiKey = process.env.EVOLUTION_API_KEY || "";
    const endpoint = image ? "sendMedia" : "sendText";
    const body = image
      ? { number: sendTarget, mediatype: "image", media: image.providerReference, caption: params.message,
        fileName: image.fileName, mimetype: image.mimeType }
      : { number: sendTarget, text: params.message };
    const sendRes = await fetch(`${url}/message/${endpoint}/${params.dbInstance.name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const sendData: { key?: { id?: unknown }; id?: unknown } | null = await sendRes.json().catch(() => ({}));
    providerMessageId = sendData?.key?.id || sendData?.id;
    if (!sendRes.ok) {
      if (image) throw new Error(`Envio de imagem pela Evolution retornou HTTP ${sendRes.status}.`);
      throw new Error(`Erro ao enviar automação: ${JSON.stringify(sendData).slice(0, 300)}`);
    }
  }

  const receiptId = typeof providerMessageId === "string" && providerMessageId.trim() ? providerMessageId : null;
  if ((params.requireProviderMessageId || params.aliceAutonomous) && !receiptId) {
    throw new Error("Provedor não confirmou o identificador da mensagem. Não repetir automaticamente.");
  }
  const messageId = receiptId || (provider === "waha"
    ? `auto_waha_${params.conversationId}_${Date.now()}` : `auto_${params.conversationId}_${Date.now()}`);
  const sentAt = new Date();

  const imageData = image ? {
    type: "image", mediaUrl: image.url, mediaMimeType: image.mimeType, mediaFileName: image.fileName, mediaSizeBytes: image.sizeBytes,
  } : null;
  const savedMessage = await prisma.whatsAppMessage.create({
    data: {
      conversationId: params.conversationId,
      messageId,
      body: params.message,
      type: "text",
      ...imageData,
      fromMe: true,
      status: "sent",
      timestamp: sentAt,
      respondedByName: params.aliceAutonomous ? ALICE_ATTENDANT_NAME : params.respondedByName || "Automação",
    },
    select: { id: true, status: true },
  }).catch((error: unknown) => {
    if (!params.aliceAutonomous || !error || typeof error !== "object" || !("code" in error) || error.code !== "P2002") throw error;
    // O provedor confirmou exatamente esta saída. Se o webhook chegou antes,
    // anexe somente a autoria ao eco, preservando seu ACK e seu ID interno.
    return prisma.whatsAppMessage.update({
      where: {
        conversationId_messageId: { conversationId: params.conversationId, messageId },
        fromMe: true, respondedBy: null, OR: [{ respondedByName: null }, { respondedByName: ALICE_ATTENDANT_NAME }],
      },
      data: { respondedByName: ALICE_ATTENDANT_NAME, ...imageData },
      select: { id: true, status: true },
    });
  });
  if (params.aliceAutonomous && ["error", "deleted"].includes(savedMessage.status)) {
    throw new Error("O eco da mensagem confirmou falha ou exclusão; não repetir automaticamente.");
  }

  await prisma.whatsAppConversation.update({
    where: { id: params.conversationId },
    data: { lastMessage: image ? whatsAppConversationPreview(params.message, "image") : params.message, lastMessageAt: sentAt },
  }).catch((error: unknown) => {
    // Uma prévia atrasada não invalida o recibo do provedor nem a mensagem já gravada na conversa.
    if (!(params.aliceAutonomous || params.requireProviderMessageId) || !savedMessage.id || !receiptId) throw error;
    console.error("[Automação] Mensagem gravada, mas a prévia do Inbox não foi atualizada.", { messageRowId: savedMessage.id });
  });

  return { messageId, messageRowId: savedMessage.id, sentAt };
}
