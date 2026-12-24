import { aliceMayAttend, aliceOnlyInChosenConversations } from "@/lib/ai-assistant/autonomy/unit-window";
import { after, NextResponse } from "next/server";
import { FACIAL_FILLER_CAMPAIGN_NAME, OSASCO_FACIAL_ID, osascoFacialOpening } from "@/lib/facial-osasco";
import { sbcChristmasOffer } from "@/lib/natal-sbc";
import { pinkFridaySbcOffer } from "@/lib/pink-friday-sbc";
import { createHash, timingSafeEqual } from "node:crypto";
import { isFreshWelcomeEvent } from "@/lib/whatsapp/campaign-welcome-policy";
import { enqueueWelcome, findWelcomeReception } from "@/lib/whatsapp/campaign-welcome";
import { ensureLegacyReceptionAvailable, handleAliceInboundReception, isFreshAliceInboundEvent } from "@/lib/whatsapp/campaign-welcome-autonomy";
import { ALICE_AUTONOMY_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/policy";
import { unreadCountForNewWhatsAppMessage } from "@/lib/ai-assistant/autonomy/echo-unread";
import { prepareIndependentAliceAudio } from "@/lib/alice/audio/independent";
import { requireAliceAudioBudget } from "@/lib/alice/audio/budget";

import { prisma } from "@/lib/db";
import { addClientTag } from "@/lib/client-tags";
import { pickLeadClientForUnit } from "@/lib/whatsapp/lead-client-selection";
import { resolveDefaultPipelineForUnit } from "@/lib/pipeline/default-pipeline";
import {
  extractLeadName,
  isInsideLeadNameReplyWindow,
} from "@/lib/whatsapp/lead-name";
import { syncLeadNameAcrossCrm } from "@/lib/whatsapp/lead-name-sync";
import { captureSbcEvaluationContactName } from "@/lib/whatsapp/evaluation-contact-name";
import {
  resolveContactNameFromMessage,
  shouldUpdateContactName,
} from "@/lib/whatsapp/contact-name";
import { extractAdIdFromSourceUrl, resolveCampaignFromAdId } from "@/lib/lead-processor";
import { inferCampaignByKeywords, inferManagedCampaignName } from "@/lib/campaign-attribution";
import { lipoLaserCampaignFromAdId, lipoLaserCampaignFromSourceUrl } from "@/lib/lipo-laser-campaigns";
import { campaignNameFromAccountTrackId } from "@/lib/campaign-account-origin";
import {
  BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME,
  campaignFromPrefilledMetaLeadMessage,
  campaignNameFromExactMetaAdId,
  campaignNameFromExactMetaSourceUrl,
  campaignNameFromMetaAdAndTrackSignals,
} from "@/lib/campaign-track-mapping";
import {
  isGenericCampaignName,
  isViaLinkCampaignName,
  normalizeCampaignNameForWrite,
  VIA_LINK_CAMPAIGN_LABEL,
} from "@/lib/campaign-labels";
import { ensureCallRejectApplied } from "@/lib/whatsapp-call-block-sync";
import {
  extractWahaMessageId,
  getInstanceProvider,
  normalizeWahaAckStatus,
  normalizeWahaStatus,
  sendWahaText,
  toWahaChatId,
} from "@/lib/whatsapp/provider";
import {
  extractWhatsAppMessageBody,
  isEmptySecretEncryptedEnvelope,
  whatsAppConversationPreview,
} from "@/lib/whatsapp/message-content";
import { setStoredMessageReaction } from "@/lib/whatsapp/message-reactions";
import {
  extractEvolutionStatusUpdate,
  mergeWhatsAppMessageStatus,
  normalizeWhatsAppMessageStatus,
  normalizeWahaMessageAck,
  whatsAppStatusUpdateFilter,
} from "@/lib/whatsapp/message-status";
import { sendAutomationText } from "@/lib/whatsapp/automation-sender";
import { isManualOnlyPhone } from "@/lib/manual-only-contact";
import {
  extractDirectFormLeadName,
  formLeadWelcomeMessage,
  type FormLeadUnit,
} from "@/lib/whatsapp/form-lead-welcome";
import {
  recordInboundForCallbackTracking,
  recordOutboundForCallbackTracking,
} from "@/lib/whatsapp/callbacks";
import {
  claimInboundPostProcessJob,
  compactInboundPostProcessPayload,
  completeInboundPostProcessJob,
  enqueueInboundPostProcessJob,
  INBOUND_POSTPROCESS_EVENT,
  recoverStaleInboundPostProcessJobs,
  retryInboundPostProcessJob,
  type InboundPostProcessPayload,
} from "@/lib/whatsapp/inbound-postprocess-queue";
import { broadcastInboxRealtimeChange } from "@/lib/whatsapp/inbox-realtime";
import { recoverEvaluationGroupNotices } from "@/lib/whatsapp/evaluation-group-notice";
import {
  claimStatusReceipt,
  deferStatusReceiptClaims,
  recoverStaleStatusReceipts,
  retainStatusReceipts,
} from "@/lib/whatsapp/status-receipt-queue";
import {
  applyObservedMessageStatus,
  isStatusReceiptPilot,
  normalizeReceiptJid,
  processStatusReceipt,
} from "@/lib/whatsapp/status-receipt-processing";
import { INBOUND_TRANSACTION_OPTIONS, isTransientDatabaseError, persistWithRetry } from "@/lib/whatsapp/inbound-persistence";
import { downloadEvolutionMediaDataUrl } from "@/lib/whatsapp/inbound-media";
import { needsEvolutionMediaDownload } from "@/lib/whatsapp/inbound-media-policy";
import {
  isPrivateBlobUrl,
  shouldDiscardTemporaryEvolutionMediaUrl,
  storePrivateInboundMedia,
} from "@/lib/whatsapp/media-storage";

const getEvolutionConfig = () => ({
  url: process.env.EVOLUTION_API_URL || 'http://localhost:8080',
  apiKey: process.env.EVOLUTION_API_KEY || '',
});

export const maxDuration = 60;

const CTWA_WELCOME_TRIGGER = "ctwa_welcome";
const COMMERCIAL_LEAD_UNITS = ["Osasco", "SBC"] as const;
const CALL_BLOCK_SETTINGS_KEY = "whatsapp_call_block_settings";
const DEFAULT_CALL_BLOCK_MESSAGE =
  "Este número não recebe ligações. Por favor, envie sua mensagem por aqui para darmos continuidade ao atendimento.";
const CALL_BLOCK_UNITS = ["Osasco", "SBC", "Todas"];
const LEGACY_CALL_BLOCK_UNITS = ["Osasco", "SBC"];
const TECHNICAL_LID_ARCHIVE_ACTOR = "Sistema — identificador técnico LID";
const MISSING_ACK_MESSAGE_RETRY_DELAYS_MS = [100, 250, 500] as const;

type CallBlockSettings = {
  enabled: boolean;
  message: string;
  cooldownMinutes: number;
  units: string[];
};

function commercialLeadUnit(unit?: string | null): FormLeadUnit | null {
  return unit && COMMERCIAL_LEAD_UNITS.includes(unit as typeof COMMERCIAL_LEAD_UNITS[number])
    ? unit as FormLeadUnit
    : null;
}

type WebhookInstance = {
  id: string;
  token?: string | null;
  name: string;
  provider?: string | null;
  status?: string | null;
  userId?: string | null;
  defaultAssigneeId?: string | null;
  unit?: string | null;
  capturesLeads?: boolean | null;
  assignmentMode?: string | null;
  user?: { name?: string | null } | null;
  defaultAssignee?: { name?: string | null } | null;
};

function defaultLeadAssignee(dbInstance: WebhookInstance) {
  if (dbInstance.assignmentMode === "TEAM_QUEUE") {
    return { userId: null, userName: null };
  }
  if (dbInstance.assignmentMode === "DEFAULT_ASSIGNEE" && dbInstance.defaultAssigneeId) {
    return {
      userId: dbInstance.defaultAssigneeId,
      userName: dbInstance.defaultAssignee?.name || null,
    };
  }
  return {
    userId: dbInstance.userId || null,
    userName: dbInstance.user?.name || null,
  };
}

function normalizeEvolutionWebhookEvent(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

function isPrismaUniqueConstraintError(error: unknown) {
  return !!error && typeof error === "object" && (error as any).code === "P2002";
}

async function updateOutgoingMessageStatus(id: string, value: unknown) {
  const status = normalizeWhatsAppMessageStatus(value);
  if (!status) return 0;
  const result = await prisma.whatsAppMessage.updateMany({
    where: { id, fromMe: true, status: whatsAppStatusUpdateFilter(status) },
    data: { status },
  });
  return result.count;
}

async function retryMissingAckLookup<T>(lookup: () => Promise<T>, isMissing: (result: T) => boolean) {
  let result = await lookup();
  // A Evolution pode entregar o ACK antes de a rota de envio gravar a mensagem.
  for (const delayMs of MISSING_ACK_MESSAGE_RETRY_DELAYS_MS) {
    if (!isMissing(result)) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    result = await lookup();
  }
  return result;
}

function cleanMediaFileName(value: unknown) {
  const clean = typeof value === "string" ? value.trim() : "";
  return clean ? clean.slice(0, 255) : null;
}

function cleanMediaMimeType(value: unknown) {
  const clean = typeof value === "string" ? value.trim() : "";
  return clean ? clean.slice(0, 120) : null;
}

function parseMediaSizeBytes(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
  }
  if (typeof value === "object") {
    const candidate = (value as any).low ?? (value as any).value ?? (value as any).toNumber?.();
    return parseMediaSizeBytes(candidate);
  }
  return null;
}

const MEDIA_MESSAGE_TYPES = new Set([
  "image", "video", "audio", "document", "ptt", "sticker",
  "imageMessage", "videoMessage", "audioMessage", "documentMessage",
  "stickerMessage", "pttMessage", "media", "videoplay",
]);

function mediaMessageFromPayload(msg: any) {
  return msg.message?.imageMessage || msg.message?.videoMessage ||
    msg.message?.audioMessage || msg.message?.documentMessage ||
    msg.message?.stickerMessage || null;
}

function normalizedMediaMessageType(messageType: string) {
  if (messageType === "media" || messageType === "imageMessage") return "image";
  if (messageType === "videoMessage" || messageType === "videoplay") return "video";
  if (["audioMessage", "ptt", "pttMessage"].includes(messageType)) return "audio";
  if (messageType === "documentMessage") return "document";
  if (messageType === "stickerMessage") return "sticker";
  return messageType;
}

function extractMediaMetadata(msg: any, messageType: string) {
  const mediaMessage = mediaMessageFromPayload(msg);
  if (!MEDIA_MESSAGE_TYPES.has(messageType)) {
    return {
      isMedia: false,
      type: messageType,
      mediaUrl: null as string | null,
      mediaFileName: null as string | null,
      mediaMimeType: null as string | null,
      mediaSizeBytes: null as number | null,
    };
  }

  const mediaMimeType = cleanMediaMimeType(
    mediaMessage?.mimetype || mediaMessage?.mimeType || msg.mimetype,
  );
  const directUrl = typeof mediaMessage?.url === "string" ? mediaMessage.url : null;
  const directBase64 = typeof mediaMessage?.base64 === "string" ? mediaMessage.base64 : null;
  return {
    isMedia: true,
    type: normalizedMediaMessageType(messageType),
    mediaUrl: directUrl || (directBase64
      ? directBase64.startsWith("data:") ? directBase64 :
        `data:${mediaMimeType || "application/octet-stream"};base64,${directBase64}`
      : null),
    mediaFileName: cleanMediaFileName(
      mediaMessage?.fileName || mediaMessage?.filename || mediaMessage?.title ||
      msg.fileName || msg.filename,
    ),
    mediaMimeType,
    mediaSizeBytes: parseMediaSizeBytes(
      mediaMessage?.fileLength || mediaMessage?.fileSize || mediaMessage?.size ||
      msg.fileLength || msg.fileSize,
    ),
  };
}

function isAuthorizedInternalWorker(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  const authorization = req.headers.get("authorization") || "";
  if (!secret || !authorization.startsWith("Bearer ")) return false;
  const expected = createHash("sha256").update(secret).digest();
  const received = createHash("sha256").update(authorization.slice(7)).digest();
  return timingSafeEqual(expected, received);
}

async function logWebhookStatusChange(params: {
  source: string;
  eventType: string;
  dbInstance: WebhookInstance;
  previousStatus?: string | null;
  nextStatus: string;
  rawEvent?: unknown;
  payload?: unknown;
}) {
  await prisma.webhookLog.create({
    data: {
      source: params.source,
      eventType: params.eventType,
      status: params.nextStatus === "disconnected" ? "warning" : "received",
      payload: JSON.stringify({
        instanceId: params.dbInstance.id,
        instanceName: params.dbInstance.name,
        provider: params.dbInstance.provider || null,
        userId: params.dbInstance.userId || null,
        unit: params.dbInstance.unit || null,
        previousStatus: params.previousStatus || null,
        nextStatus: params.nextStatus,
        rawEvent: params.rawEvent || null,
        payload: params.payload || null,
      }).slice(0, 3000),
      errorMessage: params.nextStatus === "disconnected"
        ? "Webhook informou desconexão da instância"
        : null,
    },
  }).catch(() => {});
}

function privateConversationAssignment(dbInstance: WebhookInstance) {
  if (dbInstance.assignmentMode === "DEFAULT_ASSIGNEE" && dbInstance.defaultAssigneeId) {
    return {
      assignedTo: dbInstance.defaultAssigneeId,
      assignedToName: dbInstance.defaultAssignee?.name || "Responsável da instância",
    };
  }
  if (!dbInstance.userId) return null;
  if (dbInstance.capturesLeads !== false && dbInstance.unit !== "Todas") return null;

  return {
    assignedTo: dbInstance.userId,
    assignedToName: dbInstance.user?.name || "Titular da instancia",
  };
}

function phoneDigits(value?: string | null) {
  return (value || "").replace(/\D/g, "");
}

function compactAdReply(adReply?: Record<string, unknown> | null) {
  if (!adReply) return null;
  const trim = (value: unknown) =>
    typeof value === "string" && value.length > 240 ? `${value.slice(0, 240)}...[trunc]` : value || null;
  return {
    title: trim(adReply.title),
    body: trim(adReply.body),
    description: trim(adReply.description),
    sourceId: trim(adReply.sourceId || adReply.source_id),
    sourceUrl: trim(adReply.sourceUrl || adReply.source_url),
    mediaType: adReply.mediaType || null,
  };
}

function ctwaUnresolvedReason(params: {
  hasCampaignSignal: boolean;
  hasAdReply: boolean;
  adId: string | null;
  adSourceUrl: string | null;
  graphStatus: string;
  managedCampaignName: string | null;
  keywordCampaignName: string | null;
  fallbackCampaignName: string | null;
}) {
  if (!params.hasCampaignSignal) return "no_campaign_signal";
  if (!params.hasAdReply && !params.adId && !params.adSourceUrl) return "no_ad_metadata";
  if (params.adId && params.graphStatus === "no_token") return "graph_no_token";
  if (params.adId && params.graphStatus === "graph_error") return "graph_error";
  if (params.hasAdReply && !params.adId) return "ad_reply_without_source_id";
  if (!params.managedCampaignName && !params.keywordCampaignName && !params.fallbackCampaignName) return "no_matching_campaign_signal";
  return "generic_or_unresolved_label";
}

function getStepMessage(steps: any, index: number, fallback: string) {
  if (!Array.isArray(steps)) return fallback;
  const step = steps.filter((item) => item?.type === "send_message")[index];
  return typeof step?.config?.message === "string" && step.config.message.trim()
    ? step.config.message
    : fallback;
}

function normalizeMessagePhoneCandidate(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  if (!raw || raw.includes("@g.us")) return null;
  // LID é um identificador interno do WhatsApp, não um telefone. Removê-lo
  // antes de validar os dígitos fazia o LID virar, por engano, um novo lead.
  if (/@(?:hosted\.)?lid\b/i.test(raw)) return null;
  const digits = raw
    .replace(/@s\.whatsapp\.net|@c\.us|@broadcast|@call/gi, "")
    .replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function normalizeLidContactIdentifier(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  if (!/@(?:hosted\.)?lid\b/i.test(raw)) return null;
  const digits = raw.replace(/@(?:hosted\.)?lid\b/gi, "").replace(/\D/g, "");
  return digits ? `lid:${digits.slice(-18)}` : null;
}

function resolveInboundContactIdentifier(msg: any, remoteJid: string) {
  const candidates = [
    // Em eventos LID, a Evolution/Baileys expõe o telefone normalizado aqui.
    // Ele precisa vir antes do remoteJid para não criar contato pelo LID.
    msg.key?.remoteJidAlt,
    msg.remoteJidAlt,
    msg.key?.participantAlt,
    msg.participantAlt,
    // Evolution pode fornecer o telefone real nestes campos mesmo quando o
    // remoteJid usa LID; eles devem prevalecer para preservar envio e CRM.
    msg.senderPn,
    msg.participantPn,
    msg.contact?.phone,
    msg.contact?.number,
    remoteJid,
    msg.key?.participant,
    msg.participant,
    msg.sender,
    msg.userJid,
    msg.chatid,
    msg.from,
    msg.number,
    msg.owner,
  ];

  for (const candidate of candidates) {
    const phone = normalizeMessagePhoneCandidate(candidate);
    if (phone) return { contactPhone: phone, isSendablePhone: true };
  }

  const lid = candidates.map(normalizeLidContactIdentifier).find(Boolean);
  return lid ? { contactPhone: lid, isSendablePhone: false } : null;
}

function legacyLidPhoneCandidates(msg: any, remoteJid: string) {
  const lids = [
    remoteJid,
    msg.key?.remoteJid,
    msg.remoteJid,
  ]
    .map(normalizeLidContactIdentifier)
    .filter((value): value is string => !!value);

  return [...new Set(lids.flatMap((lid) => [lid, lid.slice(4)]))];
}

function isTechnicalLidContact(phone: string, name?: string | null) {
  const normalizedPhone = String(phone || "").trim();
  if (normalizedPhone.startsWith("lid:")) return true;

  return /^\d{14,18}$/.test(normalizedPhone) && (!name || name === normalizedPhone);
}

async function quarantineTechnicalConversations(conversationIds: string[]) {
  const uniqueIds = [...new Set(conversationIds.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  await prisma.whatsAppConversation.updateMany({
    where: {
      id: { in: uniqueIds },
      OR: [
        { archivedAt: null },
        { unreadCount: { gt: 0 } },
        { archivedByName: { not: TECHNICAL_LID_ARCHIVE_ACTOR } },
      ],
    },
    data: {
      archivedAt: new Date(),
      archivedBy: null,
      archivedByName: TECHNICAL_LID_ARCHIVE_ACTOR,
      unreadCount: 0,
    },
  });
}

async function quarantineKnownTechnicalMessageReplay(params: {
  instanceId: string;
  messageId: string;
}) {
  const matches = await prisma.whatsAppMessage.findMany({
    where: {
      messageId: params.messageId,
      conversation: { instanceId: params.instanceId },
    },
    select: {
      conversation: {
        select: {
          id: true,
          contact: { select: { phone: true, name: true } },
        },
      },
    },
    take: 8,
  });

  const hasCanonicalConversation = matches.some(({ conversation }) =>
    !isTechnicalLidContact(conversation.contact.phone, conversation.contact.name)
  );

  if (!hasCanonicalConversation) return false;

  await quarantineTechnicalConversations(
    matches
      .filter(({ conversation }) =>
        isTechnicalLidContact(conversation.contact.phone, conversation.contact.name)
      )
      .map(({ conversation }) => conversation.id)
  );

  return true;
}

async function findCtwaWelcomeAutomation(unit?: string | null) {
  return prisma.automation.findFirst({
    where: {
      triggerType: CTWA_WELCOME_TRIGGER,
      isActive: true,
      OR: [{ unit: null }, ...(unit ? [{ unit }] : [])],
    },
    orderBy: { updatedAt: "desc" },
  });
}

async function cancelWaitingLeadNameLog(params: {
  logId: string;
  triggerData: unknown;
  reason: "conversation_assigned" | "human_reply" | "reply_not_name";
}) {
  const triggerData = params.triggerData && typeof params.triggerData === "object"
    ? params.triggerData as Record<string, unknown>
    : {};

  await prisma.automationLog.update({
    where: { id: params.logId },
    data: {
      result: "cancelled",
      triggerData: {
        ...triggerData,
        nameCaptureCancelledAt: new Date().toISOString(),
        nameCaptureCancellationReason: params.reason,
      },
    },
  });
}

function normalizeCallBlockSettings(value?: string | null): CallBlockSettings {
  if (!value) {
    return {
      enabled: false,
      message: DEFAULT_CALL_BLOCK_MESSAGE,
      cooldownMinutes: 30,
      units: CALL_BLOCK_UNITS,
    };
  }

  try {
    const parsed = JSON.parse(value);
    let units = Array.isArray(parsed?.units)
      ? parsed.units.filter((unit: string) => CALL_BLOCK_UNITS.includes(unit))
      : CALL_BLOCK_UNITS;
    const wasLegacyDefault =
      units.length === LEGACY_CALL_BLOCK_UNITS.length &&
      LEGACY_CALL_BLOCK_UNITS.every((unit) => units.includes(unit));
    if (wasLegacyDefault) units = CALL_BLOCK_UNITS;

    return {
      enabled: parsed?.enabled === true,
      message:
        typeof parsed?.message === "string" && parsed.message.trim()
          ? parsed.message.trim()
          : DEFAULT_CALL_BLOCK_MESSAGE,
      cooldownMinutes:
        typeof parsed?.cooldownMinutes === "number" && Number.isFinite(parsed.cooldownMinutes)
          ? Math.min(Math.max(Math.round(parsed.cooldownMinutes), 1), 1440)
          : 30,
      units: units.length ? units : CALL_BLOCK_UNITS,
    };
  } catch {
    return {
      enabled: false,
      message: DEFAULT_CALL_BLOCK_MESSAGE,
      cooldownMinutes: 30,
      units: CALL_BLOCK_UNITS,
    };
  }
}

async function getCallBlockSettings() {
  const setting = await prisma.appSetting.findUnique({
    where: { key: CALL_BLOCK_SETTINGS_KEY },
    select: { value: true },
  });
  return normalizeCallBlockSettings(setting?.value);
}

function isCallWebhookEvent(event?: string | null, payload?: any) {
  const normalized = (event || "").toLowerCase().replace(/[_\s-]+/g, ".");
  if (normalized.includes("call")) return true;
  return !!(payload?.call || payload?.data?.call || payload?.data?.calls);
}

function firstCallData(payload: any) {
  const data = payload?.data?.call || payload?.data?.calls || payload?.data || payload?.call || payload;
  return Array.isArray(data) ? data[0] : data;
}

function normalizeCallPhoneCandidate(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value);
  if (!raw) return null;

  const digits = raw
    .replace(/@s\.whatsapp\.net|@c\.us|@lid|@broadcast|@call/gi, "")
    .replace(/\D/g, "");

  // IDs de chamadas/LID costumam vir muito longos. Para envio de aviso, só
  // aceitamos formatos plausíveis de telefone.
  if (digits.length < 10 || digits.length > 14) return null;
  return digits;
}

function collectCallPhoneCandidates(value: any, candidates: string[] = [], depth = 0) {
  if (!value || depth > 4) return candidates;

  if (typeof value === "string" || typeof value === "number") {
    const phone = normalizeCallPhoneCandidate(value);
    if (phone) candidates.push(phone);
    return candidates;
  }

  if (Array.isArray(value)) {
    for (const item of value) collectCallPhoneCandidates(item, candidates, depth + 1);
    return candidates;
  }

  if (typeof value !== "object") return candidates;

  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey.includes("jid") ||
      normalizedKey.includes("phone") ||
      normalizedKey.includes("number") ||
      normalizedKey.includes("sender") ||
      normalizedKey.includes("participant") ||
      normalizedKey.includes("from") ||
      normalizedKey.includes("remote")
    ) {
      collectCallPhoneCandidates(item, candidates, depth + 1);
    }
  }

  return candidates;
}

function chooseCallPhone(payload: any, call: any) {
  const priorityCandidates = [
    call.remoteJid,
    call.key?.remoteJid,
    call.chatId,
    call.peerJid,
    call.participant,
    call.sender,
    call.senderId,
    call.fromNumber,
    call.fromMe ? null : call.from,
    payload?.remoteJid,
    payload?.sender,
    payload?.fromNumber,
  ];

  const candidates = [
    ...priorityCandidates.map(normalizeCallPhoneCandidate).filter(Boolean),
    ...collectCallPhoneCandidates(call),
    ...collectCallPhoneCandidates(payload?.data),
  ] as string[];

  const unique = Array.from(new Set(candidates));
  return (
    unique.find((candidate) => candidate.startsWith("55") && candidate.length >= 12) ||
    unique.find((candidate) => candidate.length === 11 || candidate.length === 10) ||
    unique[0] ||
    ""
  );
}

function extractCallInfo(payload: any) {
  const call = firstCallData(payload) || {};
  const remoteJid =
    call.remoteJid ||
    call.key?.remoteJid ||
    call.chatId ||
    call.peerJid ||
    call.participant ||
    call.sender ||
    call.from ||
    payload?.from ||
    payload?.sender ||
    payload?.remoteJid ||
    "";
  const phone = chooseCallPhone(payload, call);
  const callId = call.id || call.callId || call.call_id || call.key?.id || payload?.id || payload?.callId || null;
  const status = String(call.status || call.state || call.type || payload?.status || payload?.state || "").toLowerCase();
  const fromMe = call.fromMe === true || call.key?.fromMe === true || payload?.fromMe === true;
  const isGroup = String(remoteJid).includes("@g.us");
  const finished = /(reject|declin|accept|answer|timeout|terminate|end|close|miss)/i.test(status);

  return {
    callId: callId ? String(callId) : null,
    phone,
    remoteJid: String(remoteJid),
    fromMe,
    isGroup,
    finished,
    candidateCount: collectCallPhoneCandidates(payload).length,
  };
}

async function callEvolutionCandidates(candidates: Array<{ method: string; path: string; body: unknown }>) {
  const { url, apiKey } = getEvolutionConfig();
  let lastError: unknown = null;

  for (const candidate of candidates) {
    try {
      const res = await fetch(`${url}${candidate.path}`, {
        method: candidate.method,
        headers: { "Content-Type": "application/json", apikey: apiKey },
        body: JSON.stringify(candidate.body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, data, path: candidate.path };
      lastError = { status: res.status, data, path: candidate.path };
    } catch (error) {
      lastError = error;
    }
  }

  console.warn("[WhatsApp Call Block] Evolution não confirmou recusa da chamada:", lastError);
  return { ok: false, error: lastError };
}

async function rejectIncomingCall(instanceName: string, callId: string | null, phone: string) {
  const remoteJid = `${phone}@s.whatsapp.net`;
  const body = { callId, id: callId, from: phone, number: phone, remoteJid, jid: remoteJid };
  return callEvolutionCandidates([
    { method: "POST", path: `/call/reject/${instanceName}`, body },
    { method: "POST", path: `/call/rejectCall/${instanceName}`, body },
    { method: "POST", path: `/call/decline/${instanceName}`, body },
    { method: "POST", path: `/call/end/${instanceName}`, body },
  ]);
}

async function sendCallBlockNotice(params: {
  dbInstance: WebhookInstance;
  phone: string;
  remoteJid?: string | null;
  message: string;
}) {
  if (await isManualOnlyPhone(params.phone)) return;

  const provider = getInstanceProvider(params.dbInstance);

  if (provider === "waha") {
    const recipients = [
      ...(params.remoteJid ? [params.remoteJid] : []),
      params.phone,
    ];
    let sendData: any = {};
    let sent = false;
    let lastError = "";
    for (const chatId of recipients) {
      const send = await sendWahaText({
        sessionName: params.dbInstance.name,
        chatId: toWahaChatId(chatId),
        text: params.message,
      });
      sendData = send.data;
      if (send.res.ok) {
        sent = true;
        break;
      }
      lastError = JSON.stringify(sendData).slice(0, 300);
    }
    if (!sent) {
      throw new Error(`Erro ao enviar aviso de ligação pela WAHA: ${lastError}`);
    }

    const contact = await prisma.whatsAppContact.upsert({
      where: { phone: params.phone },
      update: {},
      create: {
        phone: params.phone,
        name: params.phone,
        unit: params.dbInstance.unit || null,
      },
    });

    const privateAssignment = privateConversationAssignment(params.dbInstance);
    const conversation = await prisma.whatsAppConversation.upsert({
      where: {
        contactId_instanceId: {
          contactId: contact.id,
          instanceId: params.dbInstance.id,
        },
      },
      update: {
        status: "open",
        archivedAt: null,
        archivedBy: null,
        archivedByName: null,
        lastMessage: params.message,
        lastMessageAt: new Date(),
        ...(privateAssignment || {}),
      },
      create: {
        contactId: contact.id,
        instanceId: params.dbInstance.id,
        status: "open",
        lastMessage: params.message,
        lastMessageAt: new Date(),
        ...(privateAssignment || {}),
      },
    });

    await prisma.whatsAppMessage.create({
      data: {
        conversationId: conversation.id,
        messageId: extractWahaMessageId(sendData) || `call_block_waha_${conversation.id}_${Date.now()}`,
        body: params.message,
        type: "text",
        fromMe: true,
        status: "sent",
        timestamp: new Date(),
        respondedByName: "Automação",
      },
    });
    return;
  }

  const { url, apiKey } = getEvolutionConfig();

  // Contatos conhecidos só por LID (id de privacidade) não recebem quando o
  // envio é endereçado pelo telefone — tenta primeiro o JID exato da chamada.
  const jid = (params.remoteJid || "").trim();
  const recipients = [
    ...(jid && jid.includes("@") && !jid.includes("@g.us") ? [jid] : []),
    params.phone,
  ];

  let sendData: any = {};
  let sent = false;
  let lastError = "";
  for (const number of recipients) {
    const sendRes = await fetch(`${url}/message/sendText/${params.dbInstance.name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: apiKey },
      body: JSON.stringify({ number, text: params.message }),
    });
    sendData = await sendRes.json().catch(() => ({}));
    if (sendRes.ok) {
      sent = true;
      break;
    }
    lastError = JSON.stringify(sendData).slice(0, 300);
  }
  if (!sent) {
    throw new Error(`Erro ao enviar aviso de ligação: ${lastError}`);
  }

  const contact = await prisma.whatsAppContact.upsert({
    where: { phone: params.phone },
    update: {},
    create: {
      phone: params.phone,
      name: params.phone,
      unit: params.dbInstance.unit || null,
    },
  });

  const privateAssignment = privateConversationAssignment(params.dbInstance);
  const conversation = await prisma.whatsAppConversation.upsert({
    where: {
      contactId_instanceId: {
        contactId: contact.id,
        instanceId: params.dbInstance.id,
      },
    },
    update: {
      status: "open",
      archivedAt: null,
      archivedBy: null,
      archivedByName: null,
      lastMessage: params.message,
      lastMessageAt: new Date(),
      ...(privateAssignment || {}),
    },
    create: {
      contactId: contact.id,
      instanceId: params.dbInstance.id,
      status: "open",
      lastMessage: params.message,
      lastMessageAt: new Date(),
      ...(privateAssignment || {}),
    },
  });

  await prisma.whatsAppMessage.create({
    data: {
      conversationId: conversation.id,
      messageId: sendData?.key?.id || sendData?.id || `call_block_${conversation.id}_${Date.now()}`,
      body: params.message,
      type: "text",
      fromMe: true,
      status: "sent",
      timestamp: new Date(),
      respondedByName: "Automação",
    },
  });
}

async function handleCallWebhook(
  payload: any,
  event: string | undefined,
  dbInstance: { id: string; name: string; unit?: string | null },
) {
  if (!isCallWebhookEvent(event, payload)) return false;

  const callInfo = extractCallInfo(payload);
  if (!callInfo.phone || callInfo.fromMe || callInfo.isGroup || callInfo.finished) {
    try {
      await prisma.webhookLog.create({
        data: {
          source: "whatsapp_call_block",
          eventType: event || "call",
          payload: JSON.stringify({
            instance: dbInstance.name,
            unit: dbInstance.unit,
            ignored: true,
            reason: !callInfo.phone
              ? "phone_not_found"
              : callInfo.fromMe
              ? "from_me"
              : callInfo.isGroup
              ? "group"
              : "finished",
            remoteJid: callInfo.remoteJid,
            callId: callInfo.callId,
            candidateCount: callInfo.candidateCount,
            dataKeys: payload?.data && typeof payload.data === "object" ? Object.keys(payload.data) : [],
          }).slice(0, 9000),
          status: "ignored",
        },
      });
    } catch {}
    return true;
  }

  const settings = await getCallBlockSettings();
  const unit = dbInstance.unit || "Todas";
  if (!settings.enabled || !settings.units.includes(unit)) return true;

  const rejection = await rejectIncomingCall(dbInstance.name, callInfo.callId, callInfo.phone);

  try {
    await prisma.webhookLog.create({
      data: {
        source: "whatsapp_call_block",
        eventType: event || "call",
        payload: JSON.stringify({
          instance: dbInstance.name,
          unit,
          phone: callInfo.phone,
          callId: callInfo.callId,
          rejectedByWebhook: rejection.ok,
          rejectPath: rejection.ok ? rejection.path : null,
        }).slice(0, 9000),
        status: rejection.ok ? "processed" : "received",
      },
    });
  } catch {
    // Diagnóstico não pode interromper a automação.
  }

  try {
    await sendCallBlockNotice({
      dbInstance,
      phone: callInfo.phone,
      remoteJid: callInfo.remoteJid,
      message: settings.message,
    });
  } catch (error) {
    await prisma.webhookLog.create({
      data: {
        source: "whatsapp_call_block",
        eventType: event || "call",
        payload: JSON.stringify({
          instance: dbInstance.name,
          unit,
          phone: callInfo.phone,
          callId: callInfo.callId,
          noticeFailed: true,
        }).slice(0, 9000),
        status: "error",
        errorMessage: error instanceof Error ? error.message.slice(0, 800) : String(error).slice(0, 800),
      },
    });
  }

  return true;
}

function normalizeWahaTimestamp(value: unknown) {
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) {
    return number > 9999999999 ? new Date(number).toISOString() : number;
  }
  return new Date().toISOString();
}

function wahaMediaMessageKey(payload: any) {
  const mimetype = String(payload?.media?.mimetype || payload?.mimetype || "").toLowerCase();
  const type = String(payload?.type || payload?.media?.type || "").toLowerCase();
  if (mimetype.startsWith("image/") || type === "image") return "imageMessage";
  if (mimetype.startsWith("video/") || type === "video") return "videoMessage";
  if (mimetype.startsWith("audio/") || type === "audio" || type === "ptt" || type === "voice") return "audioMessage";
  if (type === "sticker") return "stickerMessage";
  return "documentMessage";
}

function normalizeWahaMessage(payload: any) {
  const body = payload?.body || payload?.text || payload?.caption || payload?.message || "";
  const fromMe = payload?.fromMe === true;
  const remoteJid = String(
    (fromMe ? payload?.to || payload?.chatId || payload?.from : payload?.from || payload?.chatId || payload?.to) || ""
  );
  const messageId = payload?.id || payload?._data?.id?._serialized || payload?.messageId;
  const media = payload?.media || {};
  const message: Record<string, any> = {};

  if (media?.url || media?.data || payload?.hasMedia || payload?.type === "image" || payload?.type === "video" || payload?.type === "audio") {
    const key = wahaMediaMessageKey(payload);
    message[key] = {
      url: media.url || payload?.mediaUrl || undefined,
      base64: media.data || media.base64 || undefined,
      mimetype: media.mimetype || payload?.mimetype || undefined,
      caption: body || undefined,
      fileName: media.filename || media.fileName || payload?.filename || undefined,
      fileLength: media.filesize || media.fileSize || media.size || payload?.filesize || payload?.fileSize || undefined,
      ptt: payload?.type === "ptt" || payload?.type === "voice" || undefined,
    };
  } else {
    message.conversation = body;
  }

  return {
    key: {
      remoteJid,
      fromMe,
      id: messageId,
    },
    pushName: payload?.pushName || payload?.notifyName || payload?._data?.notifyName || undefined,
    message,
    messageTimestamp: normalizeWahaTimestamp(payload?.timestamp || payload?.t),
    messageType: Object.keys(message)[0] || "conversation",
    status: payload?.ackName || payload?.ack !== undefined
      ? normalizeWahaAckStatus(payload?.ackName, typeof payload?.ack === "number" ? payload.ack : null)
      : undefined,
    fromMe,
    chatid: remoteJid,
    sender: remoteJid,
  };
}

async function handleWahaAck(payload: any, dbInstance: WebhookInstance) {
  const ack = payload?.payload || payload?.data || payload;
  const messageId = ack?.id || ack?._data?.id?._serialized || ack?.messageId;
  if (!messageId) return true;

  if (ack?.fromMe === false) return true;
  const reportedStatus = normalizeWahaMessageAck(ack?.ackName, ack?.ack);
  if (!reportedStatus) return true;
  const existing = await prisma.whatsAppMessage.findFirst({
    where: {
      messageId,
      fromMe: true,
      conversation: { instanceId: dbInstance.id },
    },
    select: { id: true, status: true, conversationId: true },
  });
  if (!existing || existing.status === "deleted") return true;
  const nextStatus = mergeWhatsAppMessageStatus(existing.status, reportedStatus);
  if (nextStatus === existing.status) return true;
  if (!await updateOutgoingMessageStatus(existing.id, reportedStatus)) return true;

  await prisma.webhookLog.create({
    data: {
      source: "whatsapp_waha",
      eventType: "message_status_update",
      status: "received",
      payload: JSON.stringify({
        instanceId: dbInstance.id,
        instanceName: dbInstance.name,
        conversationId: existing.conversationId,
        messageDbId: existing.id,
        messageId,
        previousStatus: existing.status,
        nextStatus,
        ack: ack?.ack ?? null,
        ackName: ack?.ackName || null,
      }).slice(0, 3000),
    },
  }).catch(() => {});

  await broadcastInboxRealtimeChange({
    instanceId: dbInstance.id,
    conversationId: existing.conversationId,
    messageId: existing.id,
    kind: "status",
  });

  return true;
}

type ProcessMessageOptions = {
  audioDeadlineMs?: number;
  phase?: "ingest" | "postprocess";
  conversationWasCreated?: boolean;
  receivedAt?: Date;
};

async function persistIncomingMessageFast(params: {
  msg: any;
  payload: any;
  dbInstance: WebhookInstance;
  conversation: any;
  contact: any;
  messageId: string;
  messageBody: string;
  messageType: string;
  timestamp: Date;
  isFromMe: boolean;
  isSendablePhone: boolean;
  quotedMessageData: Record<string, unknown> | null;
  conversationWasCreated: boolean;
  receivedAt: Date;
}) {
  const media = extractMediaMetadata(params.msg, params.messageType);
  const initialMediaUrl = shouldDiscardTemporaryEvolutionMediaUrl(
    getInstanceProvider(params.dbInstance), media.mediaUrl,
  ) ? null : media.mediaUrl;
  const isFirstInboundMessage = !params.isFromMe &&
    !params.conversation.lastInboundAt && !params.conversation.lastOutboundAt;
  const previousMessageAt = params.conversation.lastMessageAt
    ? new Date(params.conversation.lastMessageAt).getTime() : null;
  // No reenvio de uma falha, a conversa já existe com o horário desta mensagem, mas a chegada do lead ainda não foi tratada.
  const conversationWasCreated = params.conversationWasCreated
    || isFirstInboundMessage && previousMessageAt === params.timestamp.getTime();
  // Uma mensagem reenviada com atraso não pode substituir a prévia de outra mais nova (o WhatsApp trunca em segundos).
  const isLatestMessage = previousMessageAt === null || params.timestamp.getTime() >= previousMessageAt - 1_000;
  const jobPayload = compactInboundPostProcessPayload({
    message: params.msg,
    webhook: params.payload || {},
    conversationWasCreated,
    receivedAt: params.receivedAt,
  });

  return persistWithRetry(() => prisma.$transaction(async (tx) => {
    const inserted = await tx.whatsAppMessage.createMany({
      data: [{
        conversationId: params.conversation.id,
        messageId: params.messageId,
        body: params.messageBody,
        type: media.type,
        mediaUrl: initialMediaUrl,
        mediaFileName: media.mediaFileName,
        mediaMimeType: media.mediaMimeType,
        mediaSizeBytes: media.mediaSizeBytes,
        ...(params.quotedMessageData || {}),
        fromMe: params.isFromMe,
        status: params.isFromMe
          ? normalizeWhatsAppMessageStatus(params.msg.status) || "sent"
          : "delivered",
        timestamp: params.timestamp,
      }],
      skipDuplicates: true,
    });

    let persisted = await tx.whatsAppMessage.findUnique({
      where: {
        conversationId_messageId: {
          conversationId: params.conversation.id,
          messageId: params.messageId,
        },
      },
    });
    if (!persisted) throw new Error("Mensagem não encontrada após persistência idempotente.");

    if (inserted.count === 0) {
      const dataToUpdate: Record<string, unknown> = {};
      if (params.quotedMessageData && !persisted.quotedMessageId) {
        Object.assign(dataToUpdate, params.quotedMessageData);
      }
      if (params.messageBody && !persisted.body.trim()) {
        dataToUpdate.body = params.messageBody;
        dataToUpdate.type = media.type;
      }
      const nextStatus = mergeWhatsAppMessageStatus(persisted.status, params.msg.status);
      if (persisted.fromMe && nextStatus !== persisted.status) {
        if (isStatusReceiptPilot(params.dbInstance)) {
          const status = normalizeWhatsAppMessageStatus(nextStatus)!;
          // A late message echo must not overwrite a receipt committed after the read above.
          const updated = await applyObservedMessageStatus({
            id: persisted.id,
            conversationId: params.conversation.id,
            messageId: params.messageId,
            instanceId: params.dbInstance.id,
            status,
          }, tx);
          if (updated.count) persisted = { ...persisted, status };
          else persisted = await tx.whatsAppMessage.findUniqueOrThrow({
            where: { conversationId_messageId: {
              conversationId: params.conversation.id,
              messageId: params.messageId,
            } },
          });
        } else {
          dataToUpdate.status = nextStatus;
        }
      }
      if (Object.keys(dataToUpdate).length > 0) {
        persisted = await tx.whatsAppMessage.update({
          where: { id: persisted.id },
          data: dataToUpdate,
        });
      }
      return { message: persisted, isNew: false, queued: false };
    }

    if (params.isSendablePhone) {
      if (params.isFromMe) {
        await recordOutboundForCallbackTracking(tx, params.conversation.id, params.timestamp, {
          messageId: persisted.id,
          unit: params.dbInstance.unit === "Todas"
            ? params.contact.unit
            : params.dbInstance.unit || params.contact.unit,
        });
      } else {
        await recordInboundForCallbackTracking(tx, params.conversation.id, params.timestamp, {
          messageId: persisted.id,
        });
      }
    }

    await tx.whatsAppConversation.update({
      where: { id: params.conversation.id },
      data: {
        ...(isLatestMessage ? {
          lastMessage: whatsAppConversationPreview(params.messageBody, persisted.type),
          lastMessageAt: params.timestamp,
        } : {}),
        unreadCount: await unreadCountForNewWhatsAppMessage(params, tx),
        ...(isFirstInboundMessage ? { status: "waiting_response" } : {}),
        ...(params.isSendablePhone
          ? { archivedAt: null, archivedBy: null, archivedByName: null }
          : {
              archivedAt: params.conversation.archivedAt || new Date(),
              archivedBy: null,
              archivedByName: TECHNICAL_LID_ARCHIVE_ACTOR,
            }),
      },
    });

    const shouldQueue = media.isMedia || (!params.isFromMe && params.isSendablePhone);
    if (shouldQueue) {
      await enqueueInboundPostProcessJob({
        instanceId: params.dbInstance.id,
        conversationId: params.conversation.id,
        messageId: params.messageId,
        payload: jobPayload,
      }, tx);
    }

    return { message: persisted, isNew: true, queued: shouldQueue };
  }, INBOUND_TRANSACTION_OPTIONS), params.receivedAt);
}

async function hydratePersistedMedia(params: {
  msg: any;
  dbInstance: WebhookInstance;
  conversationId: string;
  messageId: string;
  messageType: string;
}) {
  const metadata = extractMediaMetadata(params.msg, params.messageType);
  if (!metadata.isMedia) return false;

  const existing = await prisma.whatsAppMessage.findUnique({
    where: {
      conversationId_messageId: {
        conversationId: params.conversationId,
        messageId: params.messageId,
      },
    },
    select: {
      id: true,
      mediaUrl: true,
      mediaFileName: true,
      mediaMimeType: true,
      mediaSizeBytes: true,
    },
  });
  if (!existing) return false;

  let mediaUrl = metadata.mediaUrl;
  const storedIsPrivate = isPrivateBlobUrl(existing.mediaUrl);
  let storedNow = false;
  if (storedIsPrivate) mediaUrl = null;
  if (existing.mediaUrl?.startsWith("data:")) mediaUrl = existing.mediaUrl;

  if (needsEvolutionMediaDownload(
    getInstanceProvider(params.dbInstance), existing.mediaUrl, mediaUrl,
  )) {
    mediaUrl = await downloadEvolutionMediaDataUrl({
      instanceName: params.dbInstance.name,
      message: params.msg,
      fallbackMimeType: metadata.mediaMimeType,
    });
  }

  if (mediaUrl?.startsWith("data:")) {
    const stored = await storePrivateInboundMedia({
      conversationId: params.conversationId,
      messageDbId: existing.id,
      dataUrl: mediaUrl,
      fallbackMimeType: metadata.mediaMimeType,
    });
    mediaUrl = stored.url;
    metadata.mediaMimeType = stored.mimeType;
    metadata.mediaSizeBytes = stored.sizeBytes;
    storedNow = true;
  }

  const update = {
    ...(!storedIsPrivate && mediaUrl && mediaUrl !== existing.mediaUrl ? { mediaUrl } : {}),
    ...(!existing.mediaFileName && metadata.mediaFileName
      ? { mediaFileName: metadata.mediaFileName }
      : {}),
    ...(metadata.mediaMimeType && (storedNow || !existing.mediaMimeType) && metadata.mediaMimeType !== existing.mediaMimeType
      ? { mediaMimeType: metadata.mediaMimeType }
      : {}),
    ...(metadata.mediaSizeBytes !== null && (storedNow || !existing.mediaSizeBytes) && metadata.mediaSizeBytes !== existing.mediaSizeBytes
      ? { mediaSizeBytes: metadata.mediaSizeBytes }
      : {}),
  };
  if (Object.keys(update).length > 0) {
    await prisma.whatsAppMessage.update({ where: { id: existing.id }, data: update });
    return true;
  }
  return false;
}

async function processInboundPostProcessJobs(withEvaluationGroupNotices = false) {
  const startedAt = Date.now();
  let completed = 0;
  let failed = 0;
  let processed = 0;
  let receiptsProcessed = 0;
  let preferReceipt = true;
  let receiptsEmpty = false;
  let inboundEmpty = false;
  await recoverStaleInboundPostProcessJobs();
  await recoverStaleStatusReceipts();

  // Both queues share the original execution budget; neither can starve the other.
  while (processed < 20 && Date.now() - startedAt < 45_000) {
    if (!receiptsEmpty && (preferReceipt || inboundEmpty)) {
      const receiptClaim = await claimStatusReceipt();
      if (receiptClaim) {
        await processStatusReceipt(receiptClaim);
        processed += 1;
        receiptsProcessed += 1;
        preferReceipt = false;
        continue;
      }
      receiptsEmpty = true;
    }
    const claim = inboundEmpty ? null : await claimInboundPostProcessJob();
    if (!claim) {
      inboundEmpty = true;
      if (receiptsEmpty) break;
      preferReceipt = true;
      continue;
    }
    processed += 1;
    preferReceipt = true;
    const payload = claim.job.payload as unknown as InboundPostProcessPayload;
    try {
      if (payload.audioTranscriptOnly === true) {
        requireAliceAudioBudget(startedAt + 55_000);
        await prepareIndependentAliceAudio({ conversationId: claim.job.conversationId,
          instanceId: claim.job.instanceId, providerMessageId: claim.job.messageId });
        await completeInboundPostProcessJob(claim.job.id, claim.token);
        await broadcastInboxRealtimeChange({ instanceId: claim.job.instanceId,
          conversationId: claim.job.conversationId, messageId: claim.job.messageId, kind: "message" });
        completed += 1;
        break;
      }
      if (!payload?.message || !payload?.webhook) throw new Error("Payload de pós-processamento inválido.");
      const dbInstance = await prisma.whatsAppInstance.findUnique({
        where: { id: claim.job.instanceId },
        include: {
          user: { select: { name: true } },
          defaultAssignee: { select: { name: true } },
        },
      });
      if (!dbInstance) {
        await completeInboundPostProcessJob(claim.job.id, claim.token);
        completed += 1;
        continue;
      }

      const processStartedAt = Date.now();
      await processMessage(
        payload.message,
        dbInstance,
        {
          event: payload.webhook.event,
          type: payload.webhook.type,
          data: { type: payload.webhook.dataType },
        },
        {
          phase: "postprocess",
          audioDeadlineMs: startedAt + 55_000,
          conversationWasCreated: payload.conversationWasCreated,
          receivedAt: new Date(payload.receivedAt),
        },
      );
      await completeInboundPostProcessJob(claim.job.id, claim.token);
      console.info("[WhatsApp Postprocess] completed", {
        jobId: claim.job.id,
        instanceId: claim.job.instanceId,
        conversationId: claim.job.conversationId,
        queueWaitMs: processStartedAt - claim.job.createdAt.getTime(),
        processMs: Date.now() - processStartedAt,
      });
      completed += 1;
      // Um áudio por invocação conserva o orçamento compartilhado do pós-processamento.
      if (claim.job.instanceId === ALICE_AUTONOMY_INSTANCE_ID && ["audio", "ptt"].includes(extractMessageType(payload.message))) break;
    } catch (error) {
      await retryInboundPostProcessJob(claim.job, claim.token, error);
      console.error("[WhatsApp Postprocess] failed", {
        jobId: claim.job.id,
        instanceId: claim.job.instanceId,
        attempt: claim.job.attempts,
        error: error instanceof Error ? error.message : "Falha desconhecida",
      });
      failed += 1;
    }
  }

  // O banco sinaliza trabalho vencido: não consultar a fila de grupos em todo ACK.
  // Atendimento e recibos mantêm prioridade e os avisos usam só o orçamento restante.
  if (withEvaluationGroupNotices && Date.now() < startedAt + 48_000) {
    try {
      await recoverEvaluationGroupNotices({ limit: 1, timeBudgetMs: 8_000, deadlineMs: startedAt + 50_000 });
    } catch {
      console.error("[WhatsApp Group Notice] Falha na recuperação limitada; nenhum reenvio forçado.");
    }
  }
  return { completed, failed, receiptsProcessed, elapsedMs: Date.now() - startedAt };
}

async function handleWahaWebhook(payload: any, event: string | undefined, dbInstance: WebhookInstance) {
  if (event === "session.status") {
    const status = normalizeWahaStatus(payload?.payload?.status || payload?.status || payload?.data?.status);
    await prisma.whatsAppInstance.update({
      where: { id: dbInstance.id },
      data: {
        status,
        qrcode: status === "connected" ? null : undefined,
        phoneNumber: payload?.payload?.me?.id?.split("@")?.[0] || undefined,
      },
    });
    if (status !== dbInstance.status) {
      await logWebhookStatusChange({
        source: "whatsapp_waha",
        eventType: "session_status_changed",
        dbInstance,
        previousStatus: dbInstance.status,
        nextStatus: status,
        rawEvent: event,
        payload: {
          status: payload?.payload?.status || payload?.status || payload?.data?.status || null,
          me: payload?.payload?.me?.id || null,
        },
      });
    }
    return true;
  }

  if (event === "message.ack") {
    return handleWahaAck(payload, dbInstance);
  }

  if (event === "message.reaction") {
    const data = payload?.payload || payload?.data || payload;
    const reaction = data?.reaction;
    const targetMessageId = typeof reaction?.messageId === "string"
      ? reaction.messageId
      : extractWahaMessageId(reaction?.messageId);
    const reactionText = reaction && typeof reaction.text === "string" ? reaction.text : null;
    const actorFromMe = data?.fromMe === true;
    const remoteJid = String(
      (actorFromMe ? data?.to || data?.chatId || data?.from : data?.from || data?.chatId || data?.to) || "",
    );
    const resolvedContact = remoteJid ? resolveInboundContactIdentifier(data, remoteJid) : null;

    if (targetMessageId && reactionText !== null && resolvedContact?.isSendablePhone) {
      await processMessageReactionUpdate({
        dbInstance,
        contactPhone: resolvedContact.contactPhone,
        targetMessageId,
        actorFromMe,
        reaction: reactionText,
      });
    }
    return true;
  }

  if (event === "message" || event === "message.any" || event === "message.waiting") {
    const msgPayload = payload?.payload || payload?.data || payload?.message || payload;
    if (!msgPayload) return true;
    await processMessage(normalizeWahaMessage(msgPayload), dbInstance, payload);
    return true;
  }

  return false;
}

/**
 * Webhook handler compatível com Evolution API v2.
 * 
 * Eventos tratados:
 * - messages.upsert    → Nova mensagem recebida/enviada
 * - messages.update    → Atualização de status da mensagem
 * - connection.update  → Mudança no status da conexão
 * - qrcode.updated     → Novo QR code gerado
 */
export async function POST(req: Request) {
  let statusEvent = false;
  let messageEvent = false;
  try {
    const receivedAt = new Date();
    const payload = await req.json();

    // Evolution API v2 envia: { event, instance, data, ... }
    // WAHA envia: { event, session, payload, ... }
    const rawEvent = payload.event || payload.EventType || payload.action;
    const event = normalizeEvolutionWebhookEvent(rawEvent);
    statusEvent = event === "messages.update" || event === "messages_update";
    messageEvent = event === "messages.upsert" || event === "messages_upsert" || event === "messages";
    const instanceName = payload.instance || payload.instanceName || payload.session;

    if (event === INBOUND_POSTPROCESS_EVENT) {
      if (!isAuthorizedInternalWorker(req)) {
        return NextResponse.json({ success: false }, { status: 401 });
      }
      return NextResponse.json({ success: true, ...(await processInboundPostProcessJobs(payload.evaluationGroupNotices === true)) });
    }

    if (!instanceName && !payload.token) {
      return NextResponse.json({ success: true });
    }

    // Buscar instância no banco — Evolution identifica por nome, não por token
    const instanceWhere = payload.token
      ? { token: payload.token }
      : { name: instanceName };
    const dbInstance: WebhookInstance | null = statusEvent
      ? await prisma.whatsAppInstance.findFirst({
        where: instanceWhere,
        select: { id: true, name: true, unit: true, provider: true },
      })
      : await prisma.whatsAppInstance.findFirst({
        where: instanceWhere,
        include: {
          user: { select: { name: true } },
          defaultAssignee: { select: { name: true } },
        },
      });

    if (!dbInstance) {
      return NextResponse.json({ success: true });
    }

    const provider = getInstanceProvider(dbInstance);
    if (provider === "waha") {
      if (await handleWahaWebhook(payload, event, dbInstance)) {
        return NextResponse.json({ success: true });
      }
      return NextResponse.json({ success: true });
    }

    if (statusEvent && isStatusReceiptPilot(dbInstance)) {
      const data = payload.data || payload.message;
      const updates = Array.isArray(data) ? data : [data];
      if (updates.length > 200) {
        return NextResponse.json({ success: false, error: "Lote de confirmações excede o limite." }, { status: 413 });
      }
      const receipts = updates.flatMap((value) => {
        const update = extractEvolutionStatusUpdate(value);
        if (!update || update.messageId.length > 160) return [];
        const remoteJid = normalizeReceiptJid(update.remoteJid);
        return remoteJid ? [{ ...update, messageId: update.messageId.trim(), remoteJid }] : [];
      });
      // Only acknowledge after durable retention. No replay can execute inbound automations.
      const claims = await retainStatusReceipts({ instanceId: dbInstance.id, receipts, receivedAt });
      after(async () => {
        for (let index = 0; index < claims.length; index += 1) {
          if (Date.now() - receivedAt.getTime() > 40_000) {
            await deferStatusReceiptClaims(claims.slice(index), "inline_budget_exhausted").catch(() => {});
            break;
          }
          await processStatusReceipt(claims[index]);
        }
        await ensureCallRejectApplied(dbInstance).catch(() => {});
      });
      return NextResponse.json({ success: true });
    }

    // Auto-aplica rejeição de chamadas na Evolution (throttled, não bloqueia)
    ensureCallRejectApplied(dbInstance).catch(() => {});

    // ─── CHAMADAS ─────────────────────────────────────────────
    if (await handleCallWebhook(payload, event, dbInstance)) {
      return NextResponse.json({ success: true });
    }

    // ─── MENSAGENS ────────────────────────────────────────────
    if (
      event === "messages.upsert" ||
      event === "messages_upsert" ||
      event === "messages" ||
      event === "messages_update" ||
      event === "messages.update"
    ) {
      // Evolution: dados em payload.data; Uazapi fallback: payload.message
      const msgData = payload.data || payload.message;
      if (!msgData) return NextResponse.json({ success: true });

      // Evolution pode enviar array ou objeto único
      const messages = Array.isArray(msgData) ? msgData : [msgData];

      for (const msg of messages) {
        try {
          await processMessage(msg, dbInstance, payload, { receivedAt });
        } catch (messageError: any) {
          console.error("[WhatsApp Webhook Message Error]:", messageError);
          const logFailure = () => prisma.webhookLog.create({
            data: {
              source: "whatsapp",
              eventType: "message_error",
              payload: JSON.stringify({
                instance: dbInstance.name,
                event,
                rawEvent,
                messageId: msg?.keyId || msg?.key?.id || msg?.messageid || msg?.id || null,
                remoteJid: msg?.remoteJid || msg?.key?.remoteJid || msg?.chatid || msg?.sender || null,
                fromMe: msg?.key?.fromMe ?? msg?.fromMe ?? null,
                status: msg?.status ?? null,
              }).slice(0, 2000),
              status: "error",
              errorMessage: messageError?.message || "Erro ao processar mensagem",
            },
          }).catch(() => {});
          // Responder sucesso descartaria a mensagem. O provedor reenvia o evento e a gravação ignora o que já existe.
          // Erro permanente não melhora com reenvio e segue só registrado.
          if (messageEvent && isTransientDatabaseError(messageError)) {
            // O registro também depende da conexão ocupada: não pode atrasar a resposta.
            after(logFailure);
            return NextResponse.json({ success: false, error: "Mensagem não persistida; tente novamente." }, { status: 503 });
          }
          await logFailure();
        }
      }
    }

    // ─── CONEXÃO ──────────────────────────────────────────────
    if (event === "connection.update" || event === "connection_update" || event === "connection") {
      const state = payload.data?.state || payload.data?.status || payload.status;
      if (state) {
        const newStatus = state === "open" ? "connected"
          : state === "close" ? "disconnected"
          : state === "connecting" ? "connecting"
          : state;
        const qrcode = newStatus === "connected" || newStatus === "disconnected" ? null : undefined;

        await prisma.whatsAppInstance.update({
          where: { id: dbInstance.id },
          data: { status: newStatus, qrcode },
        });
        if (newStatus !== dbInstance.status) {
          await logWebhookStatusChange({
            source: "whatsapp_evolution",
            eventType: "connection_update_status_changed",
            dbInstance,
            previousStatus: dbInstance.status,
            nextStatus: newStatus,
            rawEvent,
            payload: {
              state,
              status: payload.status || null,
              instance: payload.instance || payload.instanceName || null,
              data: payload.data || null,
            },
          });
        }
      }
    }

    // ─── QR CODE ──────────────────────────────────────────────
    if (event === "qrcode.updated" || event === "qrcode_updated" || event === "qrcode") {
      const qrBase64 = payload.data?.qrcode?.base64 || payload.data?.base64 || payload.qrcode;
      if (qrBase64) {
        await prisma.whatsAppInstance.update({
          where: { id: dbInstance.id },
          data: { qrcode: qrBase64, status: "connecting" },
        });
      }
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error("[WhatsApp Webhook Error]:", error);
    if (statusEvent) {
      return NextResponse.json({ success: false, error: "Confirmação não persistida; tente novamente." }, { status: 503 });
    }
    if (messageEvent && isTransientDatabaseError(error)) {
      return NextResponse.json({ success: false, error: "Mensagem não persistida; tente novamente." }, { status: 503 });
    }
    return NextResponse.json({ success: false, error: error.message });
  }
}

/**
 * Processa uma mensagem individual do webhook
 */
async function processMessage(
  msg: any,
  dbInstance: WebhookInstance,
  payload: any,
  options: ProcessMessageOptions = {},
) {
  const phase = options.phase || "ingest";
  const receivedAt = options.receivedAt || new Date();
  // Evolution emits flat keyId/remoteJid ACKs; they are not message upserts.
  if (isMessageStatusUpdateEvent(payload)) {
    const update = extractEvolutionStatusUpdate(msg);
    if (update) {
      await processMessageStatusUpdate({
        msg: { ...msg, status: update.status },
        dbInstance,
        remoteJid: update.remoteJid,
        messageId: update.messageId,
      });
    }
    return;
  }
  // ─── Extrair dados da mensagem ────────────────────────────
  // Evolution API v2 format:
  //   msg.key.remoteJid, msg.key.fromMe, msg.key.id
  //   msg.pushName
  //   msg.message.conversation | msg.message.extendedTextMessage.text
  //   msg.messageTimestamp (unix seconds number)
  //   msg.messageType ("conversation", "extendedTextMessage", "imageMessage", etc.)
  //
  // Uazapi fallback format:
  //   msg.chatid, msg.fromMe, msg.messageid
  //   msg.senderName | msg.pushName
  //   msg.text
  //   msg.messageTimestamp (ISO string)

  const remoteJid = msg.key?.remoteJid || msg.chatid || msg.sender;
  if (!remoteJid) return;

  // Ignora grupos
  if (remoteJid.includes("@g.us")) return;

  const resolvedContact = resolveInboundContactIdentifier(msg, String(remoteJid));
  if (!resolvedContact) {
    await prisma.webhookLog.create({
      data: {
        source: "whatsapp",
        eventType: "message_ignored",
        payload: JSON.stringify({
          reason: "no_contact_identifier",
          instance: dbInstance.name,
          messageId: msg.key?.id || msg.messageid || msg.id || null,
          remoteJid,
        }).slice(0, 2000),
        status: "ignored",
      },
    }).catch(() => {});
    return;
  }

  const { contactPhone, isSendablePhone } = resolvedContact;
  if (!isSendablePhone) {
    // Contatos LID (@lid) sem telefone real preservam o histórico técnico,
    // mas nunca podem aparecer como uma conversa comercial no Inbox.
    const lidMessageId = msg.key?.id || msg.messageid || msg.id;
    const newStatus = normalizeWhatsAppMessageStatus(msg.status);
    if (lidMessageId && newStatus && (msg.key?.fromMe ?? msg.fromMe) !== false) {
      await prisma.whatsAppMessage.updateMany({
        where: {
          messageId: lidMessageId,
          fromMe: true,
          status: whatsAppStatusUpdateFilter(newStatus),
          conversation: { instanceId: dbInstance.id },
        },
        data: { status: newStatus },
      });
    }
  }

  const isFromMe = msg.key?.fromMe ?? msg.fromMe ?? false;
  const messageId = msg.key?.id || msg.messageid || msg.id;
  if (!messageId) return;

  const reactionMessage = msg.message?.reactionMessage;
  if (
    reactionMessage &&
    typeof reactionMessage === "object" &&
    typeof reactionMessage.key?.id === "string" &&
    typeof reactionMessage.text === "string"
  ) {
    if (isSendablePhone) {
      await processMessageReactionUpdate({
        dbInstance,
        contactPhone,
        targetMessageId: reactionMessage.key.id,
        actorFromMe: Boolean(isFromMe),
        reaction: reactionMessage.text,
      });
    }
    return;
  }

  // A sincronização de histórico pode reenviar uma mensagem já persistida,
  // mas apenas com o @lid. Nessa situação, criar contato/conversa novamente
  // esconde os chats reais atrás de duplicatas técnicas na lista do Inbox.
  if (
    !isSendablePhone &&
    await quarantineKnownTechnicalMessageReplay({ instanceId: dbInstance.id, messageId })
  ) {
    return;
  }

  // ─── Extrair texto do corpo da mensagem ─────────────────────
  const messageBody = extractMessageBody(msg);

  // ─── Extrair tipo da mensagem ───────────────────────────────
  const msgType = extractMessageType(msg);
  // A Evolution pode emitir um placeholder criptografado sem texto nem mídia
  // acessível. Não persista esse evento como se fosse uma nova mensagem do lead.
  if (dbInstance.id === ALICE_AUTONOMY_INSTANCE_ID && isEmptySecretEncryptedEnvelope(msgType, messageBody)) return;

  // Evolution usa unix seconds (number), enquanto Uazapi usa ISO string.
  // O resumo inicial da conversa precisa desse horário antes das etapas de
  // campanha e mídia, que podem falhar sem invalidar a chegada da mensagem.
  const timestamp =
    typeof msg.messageTimestamp === "number"
      ? new Date(msg.messageTimestamp * 1000)
      : msg.messageTimestamp
        ? new Date(msg.messageTimestamp)
        : new Date();

  // ─── Extrair nome do contato ────────────────────────────────
  const contactName = resolveContactNameFromMessage(msg, contactPhone, isFromMe);

  // ─── Extrair foto de perfil (se disponível) ──────────────────
  const profilePicFromPayload: string | null =
    msg.profilePicUrl ||
    msg.senderProfilePicUrl ||
    msg.contact?.profilePicUrl ||
    msg.chat?.profilePicUrl ||
    null;

  // ═══ 1. Encontrar ou criar contato ════════════════════════
  let recoveredTechnicalContact = false;
  let contact = await prisma.whatsAppContact.findUnique({
    where: { phone: contactPhone },
  });

  // Uma versão anterior tratou dígitos de @lid como telefone. Quando a
  // Evolution volta a fornecer remoteJidAlt, reaproveitamos esse contato e
  // seu histórico em vez de abrir uma segunda conversa para a mesma pessoa.
  if (!contact && isSendablePhone) {
    const legacyPhones = legacyLidPhoneCandidates(msg, String(remoteJid));
    if (legacyPhones.length > 0) {
      const legacyContact = await prisma.whatsAppContact.findFirst({
        where: {
          phone: { in: legacyPhones },
          conversations: { some: { instanceId: dbInstance.id } },
        },
      });

      if (legacyContact) {
        contact = await prisma.whatsAppContact.update({
          where: { id: legacyContact.id },
          data: {
            phone: contactPhone,
            ...(shouldUpdateContactName(legacyContact.name, contactName, legacyContact.phone)
              ? { name: contactName }
              : {}),
          },
        });
        recoveredTechnicalContact = true;
      }
    }
  }

  if (!contact) {
    try {
      contact = await prisma.whatsAppContact.create({
        data: {
          phone: contactPhone,
          name: contactName,
          profilePic: profilePicFromPayload,
          unit: dbInstance.unit || null,
        },
      });
    } catch (error) {
      if (!isPrismaUniqueConstraintError(error)) throw error;
      contact = await prisma.whatsAppContact.findUnique({
        where: { phone: contactPhone },
      });
      if (!contact) throw error;
    }
  } else {
    const updates: any = {};
    if (shouldUpdateContactName(contact.name, contactName, contactPhone)) updates.name = contactName;
    if (profilePicFromPayload && !contact.profilePic) updates.profilePic = profilePicFromPayload;
    if (Object.keys(updates).length > 0) {
      contact = await prisma.whatsAppContact.update({
        where: { id: contact.id },
        data: updates,
      });
    }
  }

  // ═══ 2. Encontrar ou criar conversa (upsert para evitar duplicatas) ═══
  // Primeiro tentar encontrar
  const existingConv = await prisma.whatsAppConversation.findUnique({
    where: {
      contactId_instanceId: {
        contactId: contact.id,
        instanceId: dbInstance.id,
      },
    },
  });

  const privateAssignment = privateConversationAssignment(dbInstance);

  let conversation = existingConv;
  let createdConversation = options.conversationWasCreated || false;
  if (!conversation) {
    try {
      conversation = await prisma.whatsAppConversation.create({
        data: {
          instanceId: dbInstance.id,
          contactId: contact.id,
          status: "open",
          lastMessage: whatsAppConversationPreview(messageBody, msgType),
          lastMessageAt: timestamp,
          ...(privateAssignment || {}),
        },
      });
      createdConversation = true;
    } catch (error) {
      if (!isPrismaUniqueConstraintError(error)) throw error;
      conversation = await prisma.whatsAppConversation.findUnique({
        where: {
          contactId_instanceId: {
            contactId: contact.id,
            instanceId: dbInstance.id,
          },
        },
      });
      if (!conversation) throw error;
    }
  }

  // Esta atualização acontece imediatamente após o upsert: assim, mesmo que
  // mídia, campanha ou qualquer etapa posterior falhe, o LID não fica visível.
  if (!isSendablePhone) {
    if (
      !conversation.archivedAt ||
      conversation.unreadCount > 0 ||
      conversation.archivedByName !== TECHNICAL_LID_ARCHIVE_ACTOR
    ) {
      conversation = await prisma.whatsAppConversation.update({
        where: { id: conversation.id },
        data: {
          archivedAt: conversation.archivedAt || new Date(),
          archivedBy: null,
          archivedByName: TECHNICAL_LID_ARCHIVE_ACTOR,
          unreadCount: 0,
        },
      });
    }
  } else if (
    recoveredTechnicalContact &&
    conversation.archivedByName === TECHNICAL_LID_ARCHIVE_ACTOR
  ) {
    // Quando a Evolution finalmente entrega o telefone real, a conversa que
    // estava em quarentena volta a ser comercial sem perder seu histórico.
    conversation = await prisma.whatsAppConversation.update({
      where: { id: conversation.id },
      data: {
        archivedAt: null,
        archivedBy: null,
        archivedByName: null,
      },
    });
  }

  // Auto-reopen: se conversa está resolved/closed e cliente envia nova mensagem, reabrir
  if (
    isSendablePhone &&
    conversation &&
    !isFromMe &&
    (conversation.status === 'resolved' || conversation.status === 'closed')
  ) {
    conversation = await prisma.whatsAppConversation.update({
      where: { id: conversation.id },
      data: {
        status: 'open',
        reopenedAt: new Date(),
        reopenCount: { increment: 1 },
      },
    });
  }

  if (
    privateAssignment &&
    (conversation.assignedTo !== privateAssignment.assignedTo ||
      conversation.assignedToName !== privateAssignment.assignedToName)
  ) {
    conversation = await prisma.whatsAppConversation.update({
      where: { id: conversation.id },
      data: privateAssignment,
    });
  }

  // Guarda o JID exato usado pela sessão para este contato — mensagens
  // enviadas pelo telefone falham silenciosamente quando o WhatsApp só
  // reconhece o contato pelo LID (ver AGENTS.md).
  if (!isFromMe && remoteJid && remoteJid.includes("@") && conversation.lastKnownJid !== remoteJid) {
    conversation = await prisma.whatsAppConversation.update({
      where: { id: conversation.id },
      data: { lastKnownJid: remoteJid },
    });
  }

  // ─── Extrair metadados de anúncio (Click to WhatsApp) ────────
  const leadUnit = commercialLeadUnit(dbInstance.unit);
  const capturesLeads = dbInstance.capturesLeads !== false;
  const canCaptureLead = capturesLeads && !!leadUnit;
  const directFormLeadName = canCaptureLead && !isFromMe && isSendablePhone
    ? extractDirectFormLeadName(messageBody, contactPhone)
    : null;
  if (phase === "postprocess" && !canCaptureLead && !isFromMe && isSendablePhone) {
    await prisma.webhookLog.create({
      data: {
        source: "whatsapp",
        eventType: "lead_capture_skipped",
        payload: JSON.stringify({
          reason: capturesLeads ? "lead_unit_not_determined" : "captures_leads_disabled",
          instanceId: dbInstance.id,
          instanceName: dbInstance.name,
          instanceUnit: dbInstance.unit || null,
          contactPhone,
          messageId,
        }).slice(0, 2000),
        status: capturesLeads ? "error" : "ignored",
        errorMessage: capturesLeads
          ? "Instancia configurada para gerar leads sem unidade comercial valida"
          : null,
      },
    }).catch(() => {});
  }
  let adTitle: string | null = null;
  let adSourceUrl: string | null = null;
  let adId: string | null = null;
  let adBody: string | null = null;
  let adDescription: string | null = null;

  const ctxInfo = msg.contextInfo ||
                  msg.message?.contextInfo ||
                  msg.message?.extendedTextMessage?.contextInfo ||
                  msg.message?.imageMessage?.contextInfo ||
                  msg.message?.videoMessage?.contextInfo ||
                  msg.message?.documentMessage?.contextInfo;

  // Baileys/Evolution entregam o anúncio em `externalAdReply`.
  // Algumas versões/integrações expõem como `adReply` — aceitamos os dois.
  const adReply = ctxInfo?.externalAdReply || ctxInfo?.adReply;
  const quotedMessageId =
    typeof ctxInfo?.stanzaId === "string" ? ctxInfo.stanzaId :
    typeof ctxInfo?.quotedMessageId === "string" ? ctxInfo.quotedMessageId :
    typeof ctxInfo?.quotedStanzaId === "string" ? ctxInfo.quotedStanzaId :
    null;
  const quotedMessageFromDb = quotedMessageId
    ? await prisma.whatsAppMessage.findFirst({
        where: {
          conversationId: conversation.id,
          messageId: quotedMessageId,
        },
        select: {
          messageId: true,
          body: true,
          type: true,
          mediaFileName: true,
          fromMe: true,
        },
      })
    : null;
  const quotedMessageFromPayload = extractQuotedMessageMetadata(ctxInfo);
  const quotedMessageData = quotedMessageId
    ? {
        quotedMessageId,
        quotedMessageBody: quotedMessagePreview(quotedMessageFromDb || quotedMessageFromPayload),
        quotedMessageType: quotedMessageFromDb?.type || quotedMessageFromPayload?.type || "text",
        quotedMessageFromMe: quotedMessageFromDb?.fromMe ?? null,
      }
    : null;

  if (phase === "ingest") {
    const persisted = await persistIncomingMessageFast({
      msg,
      payload,
      dbInstance,
      conversation,
      contact,
      messageId,
      messageBody,
      messageType: msgType,
      timestamp,
      isFromMe: Boolean(isFromMe),
      isSendablePhone,
      quotedMessageData,
      conversationWasCreated: createdConversation,
      receivedAt,
    });
    if (persisted.isNew) {
      const providerTimestamp = timestamp.getTime();
      console.info("[WhatsApp Ingest] persisted", {
        instanceId: dbInstance.id,
        conversationId: conversation.id,
        messageId,
        providerToReceiveMs: Number.isFinite(providerTimestamp)
          ? Math.max(0, receivedAt.getTime() - providerTimestamp)
          : null,
        receivedToPersistMs: Date.now() - receivedAt.getTime(),
        queued: persisted.queued,
      });
      await broadcastInboxRealtimeChange({
        instanceId: dbInstance.id,
        conversationId: conversation.id,
        messageId: persisted.message.id,
        kind: "message",
        isNewInboundMessage: !isFromMe,
      });
    }
    return;
  }

  // A fila mantém o payload original criptografado para novas tentativas.
  // Falha de download/Blob não pode concluir o job nem deixar mídia quebrada.
  const mediaUpdated = await hydratePersistedMedia({
    msg,
    dbInstance,
    conversationId: conversation.id,
    messageId,
    messageType: msgType,
  });
  if (mediaUpdated) {
    await broadcastInboxRealtimeChange({
      instanceId: dbInstance.id,
      conversationId: conversation.id,
      messageId,
      kind: "message",
    });
  }

  if (dbInstance.id === ALICE_AUTONOMY_INSTANCE_ID && ["audio", "ptt"].includes(msgType)) {
    requireAliceAudioBudget(options.audioDeadlineMs);
    const transcription = await prepareIndependentAliceAudio({ conversationId: conversation.id,
      instanceId: dbInstance.id, providerMessageId: messageId });
    if (transcription === "prepared" || transcription === "review") await broadcastInboxRealtimeChange({
      instanceId: dbInstance.id, conversationId: conversation.id, messageId, kind: "message",
    });
  }

  if (adReply) {
    adTitle = adReply.title || adReply.body || adReply.description || "Campanha Desconhecida";
    adBody = adReply.body || null;
    adDescription = adReply.description || null;
    adSourceUrl = adReply.sourceUrl || adReply.source_url || null;
    adId = adReply.sourceId || adReply.source_id || null;
  }
  if (!adId && adSourceUrl) {
    adId = extractAdIdFromSourceUrl(adSourceUrl);
  }

  // Fallback para mensagens via wa.me com texto pré-definido (sem adReply nativo)
  const textBody = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || "").toLowerCase();
  if (!adTitle && textBody) {
    if (
      textBody.includes('tenho interesse e queria mais informações') ||
      textBody.includes('oi! como podemos ajudar') ||
      textBody.includes('vi no facebook') ||
      textBody.includes('vi no instagram') ||
      textBody.includes('anúncio') ||
      textBody.includes('gostaria de saber mais sobre o anúncio') ||
      textBody.includes('posso saber mais informações sobre isto') ||
      textBody.includes('posso saber mais informações sobre isso')
    ) {
      adTitle = VIA_LINK_CAMPAIGN_LABEL;
    }
  }

  // Resolver o NOME REAL da campanha via Graph API a partir do ID do anúncio.
  // O `sourceId` é o id do *anúncio*; o Graph mapeia anúncio → campanha.
  let resolvedCampaignName: string | null = null;
  let resolvedCampaignId: string | null = null;
  let resolvedAdName: string | null = null;
  let graphResolutionStatus = adId ? "not_attempted" : "no_ad_id";
  let graphResolutionError: string | null = null;
  if (canCaptureLead && adId) {
    const resolved = await resolveCampaignFromAdId(adId, leadUnit);
    graphResolutionStatus = resolved?.status || "not_attempted";
    graphResolutionError = resolved?.errorMessage || resolved?.errorType || null;
    if (resolved?.campaignName) {
      resolvedCampaignName = resolved.campaignName;
      resolvedCampaignId = resolved.campaignId || null;
      resolvedAdName = resolved.adName || null;
    }
  }

  const adSignal = [
    resolvedAdName,
    adTitle,
    adBody,
    adDescription,
    adSourceUrl,
  ].filter(Boolean).join(" ");
  // O formulário direto da Meta pode chegar sem externalAdReply. Nome e
  // telefone estruturados, conferidos contra o remetente, ainda comprovam a
  // origem Meta. Mensagens CTWA predefinidas e estritamente reconhecidas também
  // recuperam a campanha quando o provedor omite o externalAdReply, inclusive
  // em um novo clique de anúncio de um contato que já tinha conversa aberta.
  const prefilledMetaCampaign = canCaptureLead && !isFromMe
    ? campaignFromPrefilledMetaLeadMessage(messageBody, leadUnit)
    : null;
  const hasCampaignSignal = !!adTitle
    || !!adId
    || !!adSourceUrl
    || !!adReply
    || !!directFormLeadName
    || !!prefilledMetaCampaign;
  const keywordCampaignName = canCaptureLead && hasCampaignSignal ? inferCampaignByKeywords(adSignal, leadUnit) : null;
  const messageKeywordCampaignName = canCaptureLead
    ? inferCampaignByKeywords([messageBody, textBody].filter(Boolean).join(" "), leadUnit)
    : null;

  const exactSourceCampaignName = campaignNameFromExactMetaSourceUrl(adSourceUrl, leadUnit);
  const exactAdCampaignName = campaignNameFromExactMetaAdId(adId, leadUnit);
  const confirmedLipoLaserCampaign = lipoLaserCampaignFromAdId(adId, leadUnit)
    || lipoLaserCampaignFromSourceUrl(adSourceUrl, leadUnit);
  // id da campanha real, senão o id do anúncio (preserva rastreio p/ backfill)
  const campaignTrackId: string | null = canCaptureLead
    ? (resolvedCampaignId || adId || prefilledMetaCampaign?.campaignTrackId || null)
    : null;
  const trackedCampaignName = campaignNameFromMetaAdAndTrackSignals(
    adId,
    campaignTrackId,
    adSourceUrl,
    leadUnit,
  );
  const confirmedPinkFridayCampaign = pinkFridaySbcOffer(leadUnit, trackedCampaignName)?.name;
  const confirmedChristmasCampaign = sbcChristmasOffer(leadUnit, trackedCampaignName)?.name;
  const canonicalAdCampaignName = confirmedChristmasCampaign || confirmedPinkFridayCampaign || confirmedLipoLaserCampaign || exactSourceCampaignName || exactAdCampaignName;
  // O marcador secundário de Osasco é dedicado à Barriga Trincada. A regra é
  // intencionalmente separada da origem da conta: SBC usa conta secundária para
  // mais de uma campanha e não pode herdar este nome.
  const accountCampaignName = campaignNameFromAccountTrackId(campaignTrackId, leadUnit);
  // Texto explícito e criativo identificado dispensam a busca aproximada.
  // O nome da campanha pai não deve contaminar a descrição do anúncio filho.
  const explicitCampaignName = confirmedChristmasCampaign || confirmedPinkFridayCampaign || confirmedLipoLaserCampaign || prefilledMetaCampaign?.campaignName
    || exactSourceCampaignName || exactAdCampaignName || accountCampaignName
    || trackedCampaignName || keywordCampaignName || messageKeywordCampaignName;
  const managedCampaignName = canCaptureLead && hasCampaignSignal && !explicitCampaignName
    ? await inferManagedCampaignName(adSignal, leadUnit) : null;
  // O marcador da conta secundária é uma regra operacional confirmada e deve
  // prevalecer sobre inferências textuais que podem classificar o anúncio errado.
  const fallbackCampaignName = normalizeCampaignNameForWrite(adTitle);
  const campaignName: string | null = canCaptureLead && hasCampaignSignal
    ? explicitCampaignName
      || managedCampaignName
      || inferCampaignByKeywords(resolvedCampaignName || "", leadUnit)
      || resolvedCampaignName
      || fallbackCampaignName
    : null;

  const facialTag = leadUnit === "Osasco" && campaignName === FACIAL_FILLER_CAMPAIGN_NAME
    && (adId === OSASCO_FACIAL_ID || osascoFacialOpening(leadUnit, messageBody)) ? FACIAL_FILLER_CAMPAIGN_NAME : null;
  const campaignTag = facialTag || sbcChristmasOffer(leadUnit, campaignName)?.tag
    || (campaignName === BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME ? campaignName : null);

  // ─── Diagnóstico: registrar estrutura de mensagens de anúncio ────────────────
  // Guarda um resumo leve apenas quando o CTWA nao foi classificado. Formulários
  // diretos sem campanha sempre são diagnosticados: é a única forma de separar,
  // nos próximos casos, omissão da Meta de perda de contexto no provedor.
  const resolvedRealCampaign = !!campaignName && !isGenericCampaignName(campaignName);
  const shouldLogCtwaDiagnostic = process.env.WHATSAPP_CTWA_DIAG_LOGS === "1" && !!(adTitle || ctxInfo);
  const shouldLogDirectFormDiagnostic = !!directFormLeadName;
  if (canCaptureLead && !isFromMe && !resolvedRealCampaign && (shouldLogCtwaDiagnostic || shouldLogDirectFormDiagnostic)) {
    try {
      const snapshot = {
        messageId,
        conversationId: conversation.id,
        instanceId: dbInstance.id,
        phone: contactPhone,
        unit: leadUnit,
        directFormLead: shouldLogDirectFormDiagnostic,
        detectedCampaign: campaignName,
        unresolvedReason: ctwaUnresolvedReason({
          hasCampaignSignal,
          hasAdReply: !!adReply,
          adId,
          adSourceUrl,
          graphStatus: graphResolutionStatus,
          managedCampaignName,
          keywordCampaignName,
          fallbackCampaignName,
        }),
        managedCampaignName,
        keywordCampaignName,
        trackedCampaignName,
        adId,
        adSourceUrl,
        graphStatus: graphResolutionStatus,
        graphError: graphResolutionError,
        hasExternalAdReply: !!ctxInfo?.externalAdReply,
        hasAdReply: !!ctxInfo?.adReply,
        messageType: msg.messageType,
        contextInfoKeys: ctxInfo ? Object.keys(ctxInfo) : [],
        contextSummary: {
          conversionSource: ctxInfo?.conversionSource || null,
          entryPointConversionSource: ctxInfo?.entryPointConversionSource || null,
          entryPointConversionApp: ctxInfo?.entryPointConversionApp || null,
          entryPointConversionExternalSource: ctxInfo?.entryPointConversionExternalSource || null,
          entryPointConversionExternalMedium: ctxInfo?.entryPointConversionExternalMedium || null,
          hasCtwaSignals: ctxInfo?.ctwaSignals != null,
          hasCtwaPayload: ctxInfo?.ctwaPayload != null,
        },
        adReplyRaw: compactAdReply(ctxInfo?.externalAdReply ?? ctxInfo?.adReply),
      };
      await prisma.webhookLog.create({
        data: {
          source: "whatsapp_ad",
          eventType: "ctwa_diag",
          payload: JSON.stringify(snapshot).slice(0, 3500),
          status: "received",
        },
      });
    } catch { /* diagnóstico não pode quebrar o fluxo */ }
  }

  // ═══ 3. Auto-criar pessoa (Client) + negócio no Pipeline ═══
  // GARANTIA: qualquer mensagem RECEBIDA assegura a existência da pessoa e do
  // negócio. Antes só rodava em contato/conversa novos — então um lead que o
  // negócio contatou primeiro (broadcast/saudação) e depois respondeu ficava
  // sem pessoa. O bloco é idempotente (só cria o que ainda não existe).
  let leadClient: { id: string; name: string; phone: string | null; source: string | null; fbclid: string | null } | null = null;
  if (canCaptureLead && !isFromMe && isSendablePhone) {
    try {
      const leadAssignee = defaultLeadAssignee(dbInstance);
      const contactDigits = phoneDigits(contactPhone);
      const suffix = contactDigits.slice(-8);
      const phoneConditions: Array<{ phone: string | { contains: string } }> = [
        { phone: contactPhone },
        ...(contactDigits ? [{ phone: { contains: contactDigits } }] : []),
        ...(suffix.length >= 8 ? [{ phone: { contains: suffix } }] : []),
      ];
      const clientCandidates = await prisma.client.findMany({
        where: { isActive: true, unit: leadUnit, OR: phoneConditions },
        orderBy: { updatedAt: "desc" },
        take: 10,
        select: {
          id: true,
          name: true,
          phone: true,
          source: true,
          fbclid: true,
          campaignName: true,
          tags: true,
          campaignId: true,
          campaignAttribution: true,
          unit: true,
          userId: true,
          arrivedAt: true,
          updatedAt: true,
        },
      });
      let client = pickLeadClientForUnit(clientCandidates, { contactPhone, leadUnit, hasCampaignSignal });
      let campaignWasUpdated = false;

      if (!client) {
        client = await prisma.client.create({
          data: {
            name: contactName !== contactPhone ? contactName : `Lead WhatsApp ${contactPhone}`,
            phone: contactPhone,
            source: hasCampaignSignal ? "facebook_ad" : "whatsapp",
            campaignName: campaignName || messageKeywordCampaignName || undefined,
            campaignId: campaignTrackId || undefined,
            campaignAttribution: hasCampaignSignal ? "automatic_meta" : undefined,
            ...(campaignTag ? { tags: campaignTag } : {}),
            fbclid: adSourceUrl || undefined,
            stage: "entrada",
            arrivedAt: timestamp,
            unit: leadUnit,
            originUnit: leadUnit,
            userId: leadAssignee.userId,
          },
        });
      } else if (campaignName || hasCampaignSignal || leadAssignee.userId || messageKeywordCampaignName) {
        // Só grava campanha se: ainda não há campanha, OU estamos fazendo
        // upgrade de um rótulo genérico para o nome real (evita regressão).
        // Correção controlada: versões antigas podiam marcar como HyperSlim
        // anúncios de Barriga/Gordura por palavras genéricas como "definição".
        // Quando chega um novo sinal explícito do anúncio, permitimos reparar
        // apenas esse par conhecido, sem recriar lead nem alterar chegada.
        // Uma menção explícita posterior também pode preencher a etiqueta,
        // mas sem promover a origem ou a atribuição para Meta.
        const campaignNameForUpdate =
          campaignName ||
          (isGenericCampaignName(client.campaignName)
            ? messageKeywordCampaignName
            : null);
        const shouldRepairHyperSlim =
          !!campaignNameForUpdate &&
          client.campaignName === "HyperSlim" &&
          ["Barriga Trincada", "Gordura Localizada"].includes(campaignNameForUpdate);
        const shouldApplyCanonicalAdCampaign =
          !!canonicalAdCampaignName && canonicalAdCampaignName !== client.campaignName;
        const shouldApplyPrefilledMetaCampaign =
          !!prefilledMetaCampaign && prefilledMetaCampaign.campaignName !== client.campaignName;
        const shouldSetCampaign =
          !!campaignNameForUpdate &&
          (!client.campaignName ||
            (isViaLinkCampaignName(campaignNameForUpdate) && isGenericCampaignName(client.campaignName)) ||
            (!isGenericCampaignName(campaignNameForUpdate) && isGenericCampaignName(client.campaignName)) ||
            shouldRepairHyperSlim ||
            shouldApplyCanonicalAdCampaign ||
            shouldApplyPrefilledMetaCampaign);
        campaignWasUpdated = shouldSetCampaign;
        const tagToAdd = campaignTag
          || (campaignNameForUpdate === BOTOX_TERCO_SUPERIOR_CAMPAIGN_NAME ? campaignNameForUpdate : null);
        const tags = tagToAdd ? addClientTag(client.tags, tagToAdd) : client.tags;
        client = await prisma.client.update({
          where: { id: client.id },
          data: {
            ...(shouldSetCampaign
              ? {
                  ...(hasCampaignSignal && !client.source ? { source: "facebook_ad" } : {}),
                  campaignName: campaignNameForUpdate,
                  campaignId: campaignTrackId || undefined,
                  ...(hasCampaignSignal ? { campaignAttribution: "automatic_meta" } : {}),
                  fbclid: adSourceUrl || undefined,
                }
              : hasCampaignSignal
                ? {
                    ...(!client.source || directFormLeadName ? { source: "facebook_ad" } : {}),
                    campaignId: campaignTrackId || undefined,
                    campaignAttribution: "automatic_meta",
                    ...(adSourceUrl && !client.fbclid ? { fbclid: adSourceUrl } : {}),
                  }
                : {}),
            ...(tags !== client.tags ? { tags } : {}),
            // só corrige a unidade se a atual for inválida/oculta — não bagunça
            // um cliente que já está numa unidade visível correta.
            ...(!client.unit || !commercialLeadUnit(client.unit) ? { unit: leadUnit } : {}),
            ...(leadAssignee.userId && !client.userId ? { userId: leadAssignee.userId } : {}),
            ...(!client.arrivedAt ? { arrivedAt: timestamp } : {}),
          }
        });
      }
      leadClient = client
        ? { id: client.id, name: client.name, phone: client.phone, source: client.source, fbclid: client.fbclid }
        : null;

      const existingDeal = await prisma.salesPipeline.findFirst({
        where: {
          clientId: client.id,
          unit: leadUnit,
          lostReason: null,
          closedAt: null,
        },
      });

      if (existingDeal && (campaignWasUpdated || canonicalAdCampaignName || prefilledMetaCampaign) && (
        existingDeal.campaignIdSnapshot !== client.campaignId
        || existingDeal.campaignNameSnapshot !== client.campaignName
        || existingDeal.campaignAttributionSnapshot !== client.campaignAttribution
      )) {
        await prisma.salesPipeline.update({
          where: { id: existingDeal.id },
          data: {
            campaignIdSnapshot: client.campaignId || null,
            campaignNameSnapshot: client.campaignName || null,
            campaignAttributionSnapshot: client.campaignAttribution || null,
          },
        });
      } else if (!existingDeal) {
        const defaultPipeline = await resolveDefaultPipelineForUnit(prisma, leadUnit);
        const defPipelineId = defaultPipeline?.id || null;
        const defStageId = defaultPipeline?.stages[0]?.id || null;

        await prisma.salesPipeline.create({
          data: {
            clientId: client.id,
            clientName: client.name,
            stage: "novo_lead",
            pipelineId: defPipelineId,
            stageId: defStageId,
            source: "whatsapp",
            unit: leadUnit,
            notes: `Lead via WhatsApp (${contactPhone})`,
            assignedTo: leadAssignee.userId,
            assignedName: leadAssignee.userName,
            campaignIdSnapshot: client.campaignId || null,
            campaignNameSnapshot: client.campaignName || null,
            campaignAttributionSnapshot: client.campaignAttribution || null,
          },
        });
      }
    } catch (e) {
      console.error("[Webhook] Erro ao criar negócio automático:", e);
    }
  }

  const aliceSource = !isFromMe && isSendablePhone && aliceMayAttend(dbInstance.id, receivedAt, timestamp)
    ? await prisma.whatsAppMessage.findUnique({
        where: { conversationId_messageId: { conversationId: conversation.id, messageId } },
        select: { id: true },
      }) : null;
  const aliceInbound = aliceSource ? {
    conversationId: conversation.id, instanceId: dbInstance.id, sourceMessageId: aliceSource.id,
    timestamp, receivedAt, fromMe: Boolean(isFromMe), sendable: isSendablePhone, payload,
  } : null;
  if (aliceInbound && msgType === "text"
    && (!aliceOnlyInChosenConversations(dbInstance.id) || conversation.aiMode === "agent")
    && isFreshAliceInboundEvent(aliceInbound) && await captureSbcEvaluationContactName({
      ...aliceInbound, contact, text: messageBody,
    })) {
    await broadcastInboxRealtimeChange({
      instanceId: dbInstance.id, conversationId: conversation.id, messageId: aliceInbound.sourceMessageId, kind: "message",
    });
  }
  const aliceOwnsReception = aliceInbound ? await handleAliceInboundReception(aliceInbound) : false;

  const welcomeInput = !aliceOwnsReception && leadClient && leadUnit && isFreshWelcomeEvent({
    fromMe: Boolean(isFromMe), sendable: isSendablePhone, capturesLeads: canCaptureLead,
    unit: leadUnit, instanceId: dbInstance.id, conversationCreatedAt: conversation.createdAt, timestamp, payload,
  }) ? { conversationId: conversation.id, clientId: leadClient.id, instanceId: dbInstance.id,
    unit: leadUnit, messageId, timestamp, contactPhone } : null;
  const welcomeReception = welcomeInput ? await findWelcomeReception(welcomeInput).catch(() => {
    // Falha da recepção não pode impedir a persistência da entrada nem disparar o legado por engano.
    console.error("[campaign-welcome] Falha ao verificar recepção; mensagem recebida será preservada.");
    return { id: "", isActive: false };
  }) : null;

  // Alguns formulários Meta chegam como a primeira mensagem do próprio lead,
  // com telefone e nome estruturados no texto, sem passar pelo endpoint Zapier.
  // O telefone embutido precisa coincidir com o remetente e a conversa precisa
  // ter sido criada neste evento para preservar a proteção contra duplicidade.
  if (canCaptureLead && !isFromMe && isSendablePhone && createdConversation) {
    if (directFormLeadName) {
      try {
        await syncLeadNameAcrossCrm({
          contactId: contact.id,
          name: directFormLeadName,
          clientIds: leadClient?.id ? [leadClient.id] : [],
          phone: contactPhone,
          unit: leadUnit,
        });

        if (!aliceOwnsReception && !welcomeReception) await sendAutomationText({
          dbInstance,
          conversationId: conversation.id,
          contactPhone,
          message: formLeadWelcomeMessage(leadUnit, directFormLeadName),
          respondedByName: "Automação Meta",
          beforeSend: () => ensureLegacyReceptionAvailable({ conversationId: conversation.id, instanceId: dbInstance.id }),
        });
      } catch (e) {
        console.error("[Webhook] Erro na recepção de formulário direto:", e);
      }
    }
  }

  // ═══ 3.5 Automação nativa: saudação CTWA + captura de nome ═══
  if (canCaptureLead && !isFromMe && isSendablePhone && !aliceOwnsReception && !welcomeReception) {
    try {
      const automation = await findCtwaWelcomeAutomation(leadUnit);
      const previousWaitingLog = automation ? await prisma.automationLog.findFirst({
        where: {
          automationId: automation.id,
          contactPhone,
          result: "waiting_name",
          triggerData: { path: ["conversationId"], equals: conversation.id },
        },
        orderBy: { executedAt: "desc" },
      }) : null;

      if (automation && previousWaitingLog) {
        const humanReplyAfterGreeting = conversation.assignedTo
          ? null
          : await prisma.whatsAppMessage.findFirst({
              where: {
                conversationId: conversation.id,
                fromMe: true,
                timestamp: {
                  gte: previousWaitingLog.executedAt,
                  lt: timestamp,
                },
                OR: [
                  { respondedByName: null },
                  { respondedByName: { not: "Automação" } },
                ],
              },
              select: { id: true },
            });

        const previousInboundReplies = await prisma.whatsAppMessage.count({
          where: {
            conversationId: conversation.id,
            messageId: { not: messageId },
            fromMe: false,
            timestamp: { gte: previousWaitingLog.executedAt },
          },
        });
        const allowBareName =
          previousInboundReplies === 0 &&
          isInsideLeadNameReplyWindow({
            waitingSince: previousWaitingLog.executedAt,
            replyAt: timestamp,
          });
        const capturedName = extractLeadName(messageBody, { allowBareName });

        if (capturedName) {
          const waitingData = (previousWaitingLog.triggerData as Record<string, unknown>) || {};
          const waitingClientId = typeof waitingData.clientId === "string" ? waitingData.clientId : null;
          const clientIdsForNameUpdate = Array.from(new Set(
            [waitingClientId, leadClient?.id].filter((id): id is string => !!id)
          ));
          const syncedName = await syncLeadNameAcrossCrm({
            contactId: contact.id,
            name: capturedName,
            clientIds: clientIdsForNameUpdate,
            phone: contactPhone,
            unit: leadUnit,
          });

          const followUpSkippedReason = conversation.assignedTo
            ? "conversation_assigned"
            : humanReplyAfterGreeting
              ? "human_reply"
              : null;

          if (!followUpSkippedReason) {
            const secondMessage = getStepMessage(
              automation.steps,
              1,
              "Prazer em conhecer você, {{nome}}! 💗\n\nEm breve, nossa atendente dará continuidade ao seu atendimento."
            ).replace(/\{\{\s*nome\s*\}\}/gi, capturedName);

            await sendAutomationText({
              dbInstance,
              conversationId: conversation.id,
              contactPhone,
              message: secondMessage,
              beforeSend: () => ensureLegacyReceptionAvailable({ conversationId: conversation.id, instanceId: dbInstance.id }),
            });
          }

          await prisma.automationLog.update({
            where: { id: previousWaitingLog.id },
            data: {
              result: "completed",
              contactName: capturedName,
              triggerData: {
                ...((previousWaitingLog.triggerData as Record<string, unknown>) || {}),
                capturedName,
                nameCapturedAt: new Date().toISOString(),
                nameCaptureFollowUpSkippedReason: followUpSkippedReason,
                updatedClients: syncedName.updatedClients,
                updatedDeals: syncedName.updatedDeals,
                updatedEvaluations: syncedName.updatedEvaluations,
              },
            },
          });

          await prisma.automation.update({
            where: { id: automation.id },
            data: { lastExecutedAt: new Date() },
          });
        } else {
          await cancelWaitingLeadNameLog({
            logId: previousWaitingLog.id,
            triggerData: previousWaitingLog.triggerData,
            reason: conversation.assignedTo
              ? "conversation_assigned"
              : humanReplyAfterGreeting
                ? "human_reply"
                : "reply_not_name",
          });
        }
      }

      const hasRealCtwaSignal = !!adReply || !!adSourceUrl || !!adId;
      const isCtwaLead = hasRealCtwaSignal && leadClient?.source === "facebook_ad";
      const triggerConfig = (automation?.triggerConfig as any) || {};
      const units = Array.isArray(triggerConfig.units) ? triggerConfig.units as string[] : [];
      const appliesToUnit = !automation || units.length === 0 || units.includes(leadUnit);
      const existingAutomationLog = automation ? await prisma.automationLog.findFirst({
        where: {
          automationId: automation.id,
          contactPhone,
          triggerData: { path: ["conversationId"], equals: conversation.id },
        },
        orderBy: { executedAt: "desc" },
      }) : null;
      const messageCountBeforeCurrent = await prisma.whatsAppMessage.count({
        where: { conversationId: conversation.id, messageId: { not: messageId } },
      });

      if (
        automation &&
        appliesToUnit &&
        isCtwaLead &&
        !existingAutomationLog &&
        !conversation.assignedTo &&
        messageCountBeforeCurrent === 0
      ) {
        const firstMessage = getStepMessage(
          automation.steps,
          0,
          "Olá! Seja muito bem-vinda(o) à Clínica Virtuosa. ✨\n\nEstamos felizes com o seu interesse em nossos tratamentos. Pode me informar o seu nome ?"
        );

        await sendAutomationText({
          dbInstance,
          conversationId: conversation.id,
          contactPhone,
          message: firstMessage,
          beforeSend: () => ensureLegacyReceptionAvailable({ conversationId: conversation.id, instanceId: dbInstance.id }),
        });

        await prisma.automationLog.create({
          data: {
            automationId: automation.id,
            contactPhone,
            contactName: contact.name || leadClient?.name || null,
            result: "waiting_name",
            triggerData: {
              conversationId: conversation.id,
              clientId: leadClient?.id || null,
              unit: leadUnit,
              campaignName,
              campaignId: campaignTrackId,
              adSourceUrl,
              firstInboundMessageId: messageId,
              greetingSentAt: new Date().toISOString(),
            },
          },
        });

        await prisma.automation.update({
          where: { id: automation.id },
          data: {
            executionCount: { increment: 1 },
            lastExecutedAt: new Date(),
          },
        });
      }
    } catch (e) {
      console.error("[Webhook] Erro na automação CTWA:", e);
    }
  }

  // Checar se é resposta de pesquisa CSAT (1, 2, ou 3)
  if (!isFromMe && conversation && ['1', '2', '3'].includes(messageBody.trim())) {
    const csatMap: Record<string, number> = { '1': 5, '2': 3, '3': 1 };
    const score = csatMap[messageBody.trim()];
    if (score && !conversation.satisfactionScore) {
      await prisma.whatsAppConversation.update({
        where: { id: conversation.id },
        data: { satisfactionScore: score },
      }).catch((error) => {
        console.error("[WhatsApp Postprocess] Falha ao registrar CSAT:", error);
      });
    }
  }

  if (welcomeInput && welcomeReception?.isActive) {
    await enqueueWelcome(welcomeInput).catch((error) => {
      console.error("[WhatsApp Postprocess] Falha ao enfileirar recepção:", error);
    });
  }
}

function isMessageStatusUpdateEvent(payload: any) {
  const event = normalizeEvolutionWebhookEvent(payload?.event || payload?.EventType || payload?.action);
  return event === "messages.update" || event === "messages_update";
}

async function processMessageStatusUpdate(params: {
  msg: any;
  dbInstance: WebhookInstance;
  remoteJid: string;
  messageId: string;
}) {
  const { msg, dbInstance, remoteJid, messageId } = params;
  const resolvedContact = resolveInboundContactIdentifier(msg, remoteJid);
  if (!resolvedContact) return;

  // LIDs não têm telefone estável para localizar a conversa. Mantemos o
  // escopo por instância já usado no fluxo anterior para não perder status.
  if (!resolvedContact.isSendablePhone) {
    const status = normalizeWhatsAppMessageStatus(msg.status);
    if (!status) return;
    const scopedMessageWhere = {
      messageId,
      fromMe: true,
      conversation: { instanceId: dbInstance.id },
    };
    const matches = await retryMissingAckLookup(
      () => prisma.whatsAppMessage.findMany({
        where: scopedMessageWhere,
        select: { id: true, conversationId: true, status: true },
        take: 2,
      }),
      (messages) => messages.length === 0,
    );
    // messageId não é único na instância; com mais de uma conversa não há
    // destino seguro para o ACK nem para o aviso em tempo real.
    if (matches.length !== 1) return;
    const [existingMessage] = matches;
    if (mergeWhatsAppMessageStatus(existingMessage.status, status) === existingMessage.status) return;
    const updated = await prisma.whatsAppMessage.updateMany({
      where: {
        id: existingMessage.id,
        messageId,
        fromMe: true,
        status: whatsAppStatusUpdateFilter(status),
        conversation: { instanceId: dbInstance.id },
      },
      data: { status },
    });
    if (!updated.count) return;
    await broadcastInboxRealtimeChange({
      instanceId: dbInstance.id,
      conversationId: existingMessage.conversationId,
      messageId: existingMessage.id,
      kind: "status",
    });
    return;
  }

  const contact = await prisma.whatsAppContact.findUnique({
    where: { phone: resolvedContact.contactPhone },
    select: { id: true },
  });
  if (!contact) return;

  const conversation = await prisma.whatsAppConversation.findUnique({
    where: {
      contactId_instanceId: {
        contactId: contact.id,
        instanceId: dbInstance.id,
      },
    },
    select: { id: true },
  });
  if (!conversation) return;

  // messageId só é único dentro da conversa; nunca atualizar por messageId global.
  const messageLookup = {
    where: {
      conversationId_messageId: {
        conversationId: conversation.id,
        messageId,
      },
    },
    select: { id: true, fromMe: true, status: true },
  };
  const existingMessage = await retryMissingAckLookup(
    () => prisma.whatsAppMessage.findUnique(messageLookup),
    (message) => !message,
  );
  if (!existingMessage?.fromMe || existingMessage.status === "deleted" || msg.status === undefined) return;

  const nextStatus = mergeWhatsAppMessageStatus(existingMessage.status, msg.status);
  if (nextStatus === existingMessage.status) return;
  if (!await updateOutgoingMessageStatus(existingMessage.id, msg.status)) return;

  if (existingMessage.fromMe) {
    await prisma.webhookLog.create({
      data: {
        source: "whatsapp_evolution",
        eventType: "message_status_update",
        status: "received",
        payload: JSON.stringify({
          instanceId: dbInstance.id,
          instanceName: dbInstance.name,
          conversationId: conversation.id,
          messageDbId: existingMessage.id,
          messageId,
          remoteJid,
          webhookStatus: msg.status,
          previousStatus: existingMessage.status,
          nextStatus,
          event: msg?.event || null,
        }).slice(0, 3000),
      },
    }).catch(() => {});
  }

  await broadcastInboxRealtimeChange({
    instanceId: dbInstance.id,
    conversationId: conversation.id,
    messageId: existingMessage.id,
    kind: "status",
  });
}

async function processMessageReactionUpdate(params: {
  dbInstance: WebhookInstance;
  contactPhone: string;
  targetMessageId: string;
  actorFromMe: boolean;
  reaction: string;
}) {
  const contact = await prisma.whatsAppContact.findUnique({
    where: { phone: params.contactPhone },
    select: { id: true },
  });
  if (!contact) return;

  const conversation = await prisma.whatsAppConversation.findUnique({
    where: {
      contactId_instanceId: {
        contactId: contact.id,
        instanceId: params.dbInstance.id,
      },
    },
    select: { id: true },
  });
  if (!conversation) return;

  // O ID do provedor só é único dentro da conversa.
  const message = await prisma.whatsAppMessage.findUnique({
    where: {
      conversationId_messageId: {
        conversationId: conversation.id,
        messageId: params.targetMessageId,
      },
    },
    select: {
      id: true,
      status: true,
    },
  });
  if (!message || message.status === "deleted") return;

  const reaction = params.reaction.trim() || null;
  await setStoredMessageReaction({
    conversationId: conversation.id,
    targetMessageId: params.targetMessageId,
    actor: params.actorFromMe ? "own" : "contact",
    reaction,
  });
  await broadcastInboxRealtimeChange({
    instanceId: params.dbInstance.id,
    conversationId: conversation.id,
    messageId: message.id,
    kind: "reaction",
  });
}

// ─── Helpers ────────────────────────────────────────────────────

function extractMessageBody(msg: any): string {
  return extractWhatsAppMessageBody(msg);
}

function quotedMessagePreview(message?: {
  body?: string | null;
  type?: string | null;
  mediaFileName?: string | null;
} | null) {
  const body = (message?.body || "").trim();
  if (body) return body.slice(0, 500);
  if (message?.type === "image") return "Imagem";
  if (message?.type === "audio" || message?.type === "ptt") return "Áudio";
  if (message?.type === "video") return "Vídeo";
  if (message?.type === "document") return message.mediaFileName || "Documento";
  return "Mensagem";
}

function extractQuotedMessageMetadata(ctxInfo: any) {
  const quotedMessage = ctxInfo?.quotedMessage;
  if (!quotedMessage || typeof quotedMessage !== "object") return null;

  const messageType = Object.keys(quotedMessage)[0] || "conversation";
  return {
    body: extractMessageBody({ message: quotedMessage }),
    type: extractMessageType({ messageType }),
    mediaFileName:
      quotedMessage.documentMessage?.fileName ||
      quotedMessage.documentMessage?.filename ||
      quotedMessage.documentMessage?.title ||
      null,
  };
}

function extractMessageType(msg: any): string {
  // Evolution API v2: msg.messageType contém o tipo
  if (msg.messageType) {
    const typeMap: Record<string, string> = {
      conversation: "text",
      extendedTextMessage: "text",
      imageMessage: "image",
      videoMessage: "video",
      audioMessage: "audio",
      documentMessage: "document",
      stickerMessage: "sticker",
      pttMessage: "ptt",
      contactMessage: "text",
      locationMessage: "text",
      reactionMessage: "text",
      templateMessage: "text",
      buttonsMessage: "text",
      listMessage: "text",
      interactiveMessage: "text",
    };
    return typeMap[msg.messageType] || msg.messageType;
  }
  // Uazapi fallback
  return msg.type || msg.messageType || "text";
}
