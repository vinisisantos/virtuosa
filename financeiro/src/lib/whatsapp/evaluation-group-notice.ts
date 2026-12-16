import { groupNoticeAvailableAt, digestForNotice } from "@/lib/whatsapp/evaluation-group-digest-window";
import { randomUUID } from "node:crypto";
import { processSbcEvaluationDigest } from "@/lib/whatsapp/evaluation-group-digest";
import { prepareGroupDelivery } from "@/lib/whatsapp/evaluation-group-delivery";
import { Prisma, type WhatsAppEvaluationGroupNotice } from "@prisma/client";
import { prisma } from "@/lib/db";
import { evaluationGroupConfirmationSourcePredicate, evaluationGroupRescheduleSourcePredicate } from "@/lib/whatsapp/evaluation-group-confirmation-source";
import {
  EVALUATION_GROUP_UNIT_CONFIGS,
  getEvaluationGroupUnitConfig,
  getEvaluationGroupUnitConfigByInstance,
  parseEvaluationGroupConfig,
} from "@/lib/whatsapp/evaluation-group-notice-config";

import { evaluationGroupSnapshot as snapshotOf, isActiveGroupEvaluation as isNewEvaluation,
  isFutureGroupEvaluation, isGroupEvaluationCancelled, type EvaluationGroupAppointment,
} from "@/lib/whatsapp/evaluation-group-snapshot";

const LEASE_MS = 2 * 60_000;
const MAX_PRE_SEND_ATTEMPTS = 3;
const INSTANCE_IDS = EVALUATION_GROUP_UNIT_CONFIGS.map(scope => scope.instanceId);

type EnqueueDatabase = Pick<Prisma.TransactionClient, "appSetting" | "whatsAppEvaluationGroupNotice">;
type DispatchDatabase = Pick<Prisma.TransactionClient,
  "appSetting" | "whatsAppEvaluationGroupNotice" | "agendamento" | "whatsAppInstance" | "$queryRaw" | "$executeRaw">;

export type { EvaluationGroupAppointment } from "@/lib/whatsapp/evaluation-group-snapshot";
export { enqueueEvaluationGroupConfirmation, enqueueEvaluationGroupCancellation, enqueueEvaluationGroupStatusNotice } from "@/lib/whatsapp/evaluation-group-status-notice";
export { enqueueEvaluationGroupReschedule } from "@/lib/whatsapp/evaluation-group-reschedule";
export type { EvaluationGroupConfirmationResult, EvaluationGroupConfirmationSkipReason } from "@/lib/whatsapp/evaluation-group-status-notice";

export async function enqueueEvaluationGroupNotice(
  database: EnqueueDatabase,
  params: { appointment: EvaluationGroupAppointment; isNew: boolean; sourceInstanceId?: string | null },
  now = new Date(),
): Promise<string | null> {
  const { appointment } = params;
  const scope = getEvaluationGroupUnitConfig(appointment.unit);
  if (!scope || !params.isNew || (params.sourceInstanceId && params.sourceInstanceId !== scope.instanceId)
    || !isNewEvaluation(appointment, now)) return null;
  const snapshot = snapshotOf(appointment);
  if (!snapshot) return null;

  const setting = await database.appSetting.findUnique({
    where: { key: scope.settingKey }, select: { value: true },
  });
  const config = parseEvaluationGroupConfig(setting?.value, scope.unit);
  if (!config?.enabled || appointment.createdAt < new Date(config.activatedAt)) return null;

  const notice = await database.whatsAppEvaluationGroupNotice.upsert({
    where: { appointmentId_eventKey: { appointmentId: appointment.id, eventKey: "scheduled" } },
    create: {
      appointmentId: appointment.id,
      instanceId: config.instanceId,
      groupJid: config.groupJid,
      groupName: config.groupName,
      configActivatedAt: new Date(config.activatedAt),
      ...snapshot,
      startTime: appointment.startTime,
      appointmentCreatedAt: appointment.createdAt,
      availableAt: groupNoticeAvailableAt(appointment, now),
    },
    // Repetir a transação não reabre nem substitui o primeiro aviso.
    update: {},
    select: { id: true },
  });
  return notice.id;
}

export function buildEvaluationGroupNoticeMessage(notice: {
  clientName: string; clientPhone: string; evaluationProcedure: string; startTime: Date; eventType?: string; previousStartTime?: Date | null; instanceId?: string;
}) {
  const unit = getEvaluationGroupUnitConfigByInstance(notice.instanceId)?.unit ?? "SBC";
  const date = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(notice.startTime);
  const time = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(notice.startTime);
  return [
    notice.eventType === "rescheduled" ? `🔄 *Avaliação reagendada — ${unit}*` : notice.eventType === "cancelled" ? `❌ *Avaliação desmarcada — ${unit}*`
      : notice.eventType === "confirmed" ? `✅ *Avaliação confirmada — ${unit}*` : `📅 *Nova avaliação — ${unit}*`, "",
    `Nome: ${notice.clientName}`,
    `Telefone: ${notice.clientPhone}`,
    `Procedimento: ${notice.evaluationProcedure}`,
    ...(notice.eventType === "rescheduled" && notice.previousStartTime ? [
      `Anterior: ${new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" }).format(notice.previousStartTime)}`,
    ] : []),
    `${notice.eventType === "rescheduled" ? "Nova data" : "Data"}: ${date}`,
    `Horário: ${time}`,
  ].join("\n");
}

export function evaluationGroupNoticeMatchesAppointment(
  notice: WhatsAppEvaluationGroupNotice,
  appointment: EvaluationGroupAppointment | null,
  now: Date,
) {
  if (!appointment) return false;
  const scope = getEvaluationGroupUnitConfigByInstance(notice.instanceId);
  if (!scope || scope.unit !== appointment.unit) return false;
  if (notice.eventType === "cancelled") {
    if (!isFutureGroupEvaluation(appointment, now) || !isGroupEvaluationCancelled(appointment.status)
      || notice.eventKey !== `cancelled:${appointment.startTime.toISOString()}`) return false;
  } else if (!isNewEvaluation(appointment, now)) return false;
  if (notice.eventType === "rescheduled") {
    if (!notice.previousStartTime || !Number.isFinite(notice.previousStartTime.getTime())
      || notice.previousStartTime.getTime() === notice.startTime.getTime() || !notice.eventKey.startsWith("rescheduled:")) return false;
  } else if (notice.eventType === "confirmed") {
    if (appointment.status !== "confirmado" || notice.eventKey !== `confirmed:${appointment.startTime.toISOString()}`) return false;
  } else if (notice.eventType !== "cancelled" && (notice.eventType !== "scheduled" || notice.eventKey !== "scheduled")) return false;
  const snapshot = snapshotOf(appointment);
  return snapshot !== null
    && snapshot.clientName === notice.clientName
    && snapshot.clientPhone === notice.clientPhone
    && snapshot.evaluationProcedure === notice.evaluationProcedure
    && appointment.createdAt.getTime() === notice.appointmentCreatedAt.getTime()
    && appointment.startTime.getTime() === notice.startTime.getTime();
}

type DispatchOptions = {
  database?: DispatchDatabase;
  fetcher?: typeof fetch;
  now?: () => Date;
  deadlineMs?: number;
};

export type EvaluationGroupNoticeDispatchResult = {
  status: "skipped" | "submitted" | "uncertain" | "cancelled" | "queued";
};

export async function dispatchEvaluationGroupNotice(
  id: string,
  options: DispatchOptions = {},
): Promise<EvaluationGroupNoticeDispatchResult> {
  const database = options.database ?? prisma;
  const currentTime = options.now ?? (() => new Date());
  const now = currentTime();
  const claimToken = randomUUID();
  const stale = new Date(now.getTime() - LEASE_MS);
  const rows = await database.$queryRaw<WhatsAppEvaluationGroupNotice[]>`
    UPDATE "WhatsAppEvaluationGroupNotice"
    SET "state" = 'processing', "claimToken" = ${claimToken}, "claimedAt" = ${now},
        "attempts" = "attempts" + 1, "updatedAt" = ${now}
    WHERE "id" = ${id} AND "instanceId" IN (${Prisma.join(INSTANCE_IDS)})
      AND "sendStartedAt" IS NULL AND "attempts" < ${MAX_PRE_SEND_ATTEMPTS}
      AND (("state" = 'queued' AND "availableAt" <= ${now})
        OR ("state" = 'processing' AND "claimedAt" < ${stale}))
    RETURNING *
  `;
  const notice = rows[0];
  if (!notice) return { status: "skipped" };
  let sendingStarted = false;
  const finish = async (state: "cancelled" | "uncertain", lastError: string) => {
    await database.whatsAppEvaluationGroupNotice.updateMany({
      where: { id, claimToken, state: sendingStarted ? "sending" : "processing" },
      data: { state, lastError, claimToken: null, claimedAt: null },
    });
    return { status: state } as const;
  };

  try {
    const scope = getEvaluationGroupUnitConfigByInstance(notice.instanceId);
    if (!scope) return finish("cancelled", "Instância fora do escopo aprovado.");
    const setting = await database.appSetting.findUnique({
      where: { key: scope.settingKey }, select: { value: true },
    });
    const config = parseEvaluationGroupConfig(setting?.value, scope.unit);
    if (!config?.enabled || config.instanceId !== notice.instanceId || config.groupJid !== notice.groupJid
      || config.activatedAt !== notice.configActivatedAt.toISOString()) {
      return finish("cancelled", "Configuração desativada ou destino alterado antes do envio.");
    }
    if (notice.eventType === "confirmed" && (!config.confirmationsActivatedAt
      || notice.createdAt < new Date(config.confirmationsActivatedAt))) {
      return finish("cancelled", "Aviso de confirmação fora do período habilitado.");
    }
    if (notice.eventType === "cancelled" && (!config.cancellationsActivatedAt
      || notice.createdAt < new Date(config.cancellationsActivatedAt))) {
      return finish("cancelled", "Aviso de cancelamento fora do período habilitado.");
    }
    if (notice.eventType === "rescheduled" && (!config.reschedulesActivatedAt
      || notice.createdAt < new Date(config.reschedulesActivatedAt))) {
      return finish("cancelled", "Aviso de reagendamento fora do período habilitado.");
    }
    const digest = digestForNotice(scope.unit, notice, now);
    if (digest) {
      if (now < digest.opening) {
        await database.whatsAppEvaluationGroupNotice.updateMany({
          where: { id, claimToken, state: "processing" },
          data: { state: "queued", availableAt: digest.opening, claimToken: null, claimedAt: null, attempts: 0 },
        });
        return { status: "queued" };
      }
      const result = await processSbcEvaluationDigest({ ...options, database, approvedSetting: setting!.value, notice });
      if (result.status === "retry") throw new Error("PRE_SEND_UNAVAILABLE");
      if (result.status === "skipped") return finish("cancelled", "Evento sem alteração aplicável ao resumo diário do grupo.");
      if (result.status === "uncertain" || (result.status === "unchanged" && !result.providerId)) {
        return finish("uncertain", "Resumo sem comprovante de envio. Conferir no grupo antes de qualquer reenvio.");
      }
      await database.whatsAppEvaluationGroupNotice.updateMany({
        where: { id, claimToken, state: "processing" },
        data: { state: "submitted", sendStartedAt: now, submittedAt: currentTime(), providerMessageId: result.providerId,
          claimToken: null, claimedAt: null, lastError: null },
      });
      return { status: "submitted" };
    }
    const appointment = await database.agendamento.findUnique({
      where: { id: notice.appointmentId },
      select: { id: true, clientName: true, clientPhone: true, procedimento: true, evaluationProcedure: true,
        unit: true, startTime: true, createdAt: true, status: true },
    });
    if (!evaluationGroupNoticeMatchesAppointment(notice, appointment, currentTime())) {
      return finish("cancelled", "Avaliação excluída, alterada, encerrada ou remarcada antes do envio.");
    }
    const instance = await database.whatsAppInstance.findUnique({
      where: { id: scope.instanceId },
      select: { id: true, name: true, unit: true, status: true, provider: true },
    });
    if (!instance || instance.unit !== scope.unit || instance.provider !== "evolution") {
      return finish("cancelled", "Instância fora do escopo aprovado.");
    }
    if (instance.status !== "connected") throw new Error("PRE_SEND_UNAVAILABLE");
    const send = prepareGroupDelivery(instance.name, notice.groupJid, options);
    const sendAt = currentTime();

    // O fence persiste ANTES do HTTP e revalida os dados crus da agenda e a configuração.
    // Após ele, nem timeout, crash nem resposta sem ID autorizam um segundo envio.
    const fenced = await database.$executeRaw`
      UPDATE "WhatsAppEvaluationGroupNotice" AS notice
      SET "state" = 'sending', "sendStartedAt" = ${sendAt}, "updatedAt" = ${sendAt}
      WHERE notice."id" = ${id} AND notice."state" = 'processing'
        AND notice."claimToken" = ${claimToken} AND notice."sendStartedAt" IS NULL
        AND EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = ${scope.settingKey}
          AND "value" = ${setting!.value})
        AND EXISTS (SELECT 1 FROM "Agendamento" WHERE "id" = ${notice.appointmentId}
          AND "unit" = ${scope.unit} AND "procedimento" = ${appointment!.procedimento}
          AND "clientName" = ${appointment!.clientName} AND "clientPhone" = ${appointment!.clientPhone}
          AND "evaluationProcedure" = ${appointment!.evaluationProcedure}
          AND "startTime" = ${notice.startTime} AND "createdAt" = ${notice.appointmentCreatedAt}
          AND ((notice."eventType" = 'scheduled' AND "status" IN ('pendente', 'confirmado', 'nao_confirmou'))
            OR (notice."eventType" = 'rescheduled' AND "status" IN ('pendente', 'confirmado', 'nao_confirmou'))
            OR (notice."eventType" = 'confirmed' AND "status" = 'confirmado')
            OR (notice."eventType" = 'cancelled' AND "status" = ${appointment!.status}))
          AND "startTime" > ${sendAt})
        AND EXISTS (SELECT 1 FROM "WhatsAppInstance" WHERE "id" = ${scope.instanceId}
          AND "name" = ${instance.name} AND "unit" = ${scope.unit} AND "provider" = 'evolution' AND "status" = 'connected')
        AND ${["confirmed", "cancelled", "rescheduled"].includes(notice.eventType) ? (notice.eventType === "rescheduled"
          ? evaluationGroupRescheduleSourcePredicate : evaluationGroupConfirmationSourcePredicate)({
          appointmentId: notice.appointmentId, startTime: notice.eventType === "rescheduled" ? notice.previousStartTime! : notice.startTime,
          appointmentCreatedAt: notice.appointmentCreatedAt, clientPhone: appointment!.clientPhone, config,
        }) : Prisma.sql`true`}
    `;
    if (fenced !== 1) return finish("cancelled", "Dados ou configuração alterados durante a preparação do envio.");
    sendingStarted = true;

    const delivery = await send(buildEvaluationGroupNoticeMessage(notice));
    if (delivery.status === "expired") {
      return finish("cancelled", "Prazo de processamento encerrado antes de chamar o provedor. Nenhum envio iniciado.");
    }
    if (delivery.status === "uncertain") {
      return finish("uncertain", "O provedor não confirmou o aceite com identificador. Conferir no WhatsApp; não reenviar automaticamente.");
    }
    await database.whatsAppEvaluationGroupNotice.updateMany({
      where: { id, claimToken, state: "sending" },
      data: { state: "submitted", providerMessageId: delivery.providerId, submittedAt: currentTime(),
        claimToken: null, claimedAt: null, lastError: null },
    });
    return { status: "submitted" };
  } catch {
    // Não persistir payload/erro externo: pode conter chave, texto clínico ou URL privada.
    if (sendingStarted) return finish("uncertain", "Envio iniciado sem resultado seguro. Conferir no WhatsApp; não reenviar automaticamente.");
    if (notice.attempts >= MAX_PRE_SEND_ATTEMPTS) return finish("cancelled", "Preparação indisponível após três tentativas sem envio.");
    await database.whatsAppEvaluationGroupNotice.updateMany({
      where: { id, claimToken, state: "processing", sendStartedAt: null },
      data: { state: "queued", claimToken: null, claimedAt: null,
        availableAt: new Date(currentTime().getTime() + notice.attempts * 60_000),
        lastError: "Preparação indisponível; nenhuma requisição de envio iniciada." },
    });
    return { status: "queued" };
  }
}

export async function recoverEvaluationGroupNotices(
  params: { limit?: number; timeBudgetMs?: number } & DispatchOptions = {},
) {
  const database = params.database ?? prisma;
  const now = params.now?.() ?? new Date();
  const stale = new Date(now.getTime() - LEASE_MS);
  const deadlineMs = Math.min(params.deadlineMs ?? Infinity, Date.now() + Math.max(1_000, Math.min(params.timeBudgetMs ?? 10_000, 20_000)));
  // Uma tentativa interrompida depois do fence nunca volta à fila de envio.
  await database.$executeRaw`
    WITH stale AS (
      SELECT id FROM "WhatsAppEvaluationGroupNotice"
      WHERE "instanceId" IN (${Prisma.join(INSTANCE_IDS)}) AND "state" = 'sending'
        AND "sendStartedAt" < ${stale} AND "claimedAt" < ${stale}
      ORDER BY "claimedAt" ASC FOR UPDATE SKIP LOCKED LIMIT 20
    )
    UPDATE "WhatsAppEvaluationGroupNotice" AS notice
    SET "state" = 'uncertain', "claimToken" = NULL, "claimedAt" = NULL, "updatedAt" = ${now},
      "lastError" = 'Processamento interrompido após iniciar envio. Conferir no WhatsApp; não reenviar automaticamente.'
    FROM stale WHERE notice.id = stale.id
  `;
  await database.$executeRaw`
    WITH stale AS (
      SELECT id FROM "WhatsAppEvaluationGroupNotice"
      WHERE "instanceId" IN (${Prisma.join(INSTANCE_IDS)}) AND "state" = 'processing'
        AND "claimedAt" < ${stale} AND "sendStartedAt" IS NULL AND "attempts" >= ${MAX_PRE_SEND_ATTEMPTS}
      ORDER BY "claimedAt" ASC FOR UPDATE SKIP LOCKED LIMIT 20
    )
    UPDATE "WhatsAppEvaluationGroupNotice" AS notice
    SET "state" = 'cancelled', "claimToken" = NULL, "claimedAt" = NULL, "updatedAt" = ${now},
      "lastError" = 'Limite de preparação atingido sem envio.'
    FROM stale WHERE notice.id = stale.id
  `;
  const notices = await database.whatsAppEvaluationGroupNotice.findMany({
    where: { instanceId: { in: INSTANCE_IDS }, sendStartedAt: null, attempts: { lt: MAX_PRE_SEND_ATTEMPTS },
      OR: [{ state: "queued", availableAt: { lte: now } }, { state: "processing", claimedAt: { lt: stale } }] },
    orderBy: { createdAt: "asc" }, take: Math.max(1, Math.min(params.limit ?? 2, 3)), select: { id: true },
  });
  const results: EvaluationGroupNoticeDispatchResult[] = [];
  for (const notice of notices) {
    if (Date.now() >= deadlineMs - 1_000) break;
    results.push(await dispatchEvaluationGroupNotice(notice.id, { ...params, database, deadlineMs }));
  }
  return { selected: notices.length, processed: results.length, results };
}
