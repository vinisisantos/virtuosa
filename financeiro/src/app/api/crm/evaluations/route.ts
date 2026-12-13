import { CrmFinancialSaleError, crmFinancialSalesEnabled, saveCrmFinancialSale, voidCrmFinancialSale } from "@/lib/crm-financial-sale";
import { scheduledEvaluationStatus } from "@/lib/sbc-evaluation-eve";
import { after, NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";

import {
  ensureProfessionalForEvaluationUser,
  getEvaluationAssignedUserIdFromNotes,
  getPipelineDealIdFromEvaluationNotes,
  replaceEvaluationAssignedUserMarker,
  resolveEvaluationAssignee,
  EvaluationSchedulingError,
} from "@/lib/evaluation-scheduling";
import {
  isClosedPackageEvaluationStatus,
  isConfirmedEvaluationStatus,
  isEvaluationStatus,
  isNoShowEvaluationStatus,
  type EvaluationStatus,
} from "@/lib/evaluation-status";
import { AppointmentClientNameError, requireAppointmentClientName } from "@/lib/appointment-client-name";
import { syncEvaluationClientName } from "@/lib/evaluation-client-name-sync";
import { prisma } from "@/lib/db";
import { canManageAllEvaluations, canViewAllEvaluations, isOwnEvaluation } from "@/lib/evaluation-access";
import { saoPauloDayRange } from "@/lib/date-filter";
import {
  getPipelineProcedureSelections,
  recordPipelineProcedureAudit,
} from "@/lib/pipeline/procedure-audit";
import { formatProcedureNames, normalizeProcedureNames } from "@/lib/pipeline/procedure-names";
import {
  getPipelineSaleItems,
  normalizeSubmittedSaleItems,
  replacePipelineSaleItems,
  SaleItemValidationError,
} from "@/lib/pipeline/sale-items";
import type { SaleItemDraft } from "@/lib/pipeline/sale-item-types";
import {
  classifySaleItemsForCampaign,
  resolveCampaignOfferForClient,
} from "@/lib/campaign-offer";
import { pipelineStageKeyFromName, pipelineToClientStage } from "@/lib/pipeline/stages";
import { canonicalLeadSource } from "@/lib/lead-attribution";
import { requireUnitGuard, UnitAccessDeniedError, unitAccessDeniedResponse } from "@/lib/unit-guard";
import { suppressWhatsAppCallbacksForClosedPackage } from "@/lib/whatsapp/callback-suppression";
import { sendEvaluationNoShowNotification } from "@/lib/whatsapp/evaluation-no-show-notification";
import { sendEvaluationRescheduleNotification } from "@/lib/whatsapp/evaluation-reschedule-notification";
import { dispatchEvaluationGroupNotice, enqueueEvaluationGroupStatusNotice } from "@/lib/whatsapp/evaluation-group-notice";
import { normalizeEvaluationProcedure } from "@/lib/evaluation-procedure";

class EvaluationProcedureRequiredError extends Error {}

function monthRange(date = new Date()) {
  const start = new Date(date.getFullYear(), date.getMonth(), 1);
  const end = new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999);
  return { start, end };
}

function dateFromParam(value: string | null, fallback: Date) {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

type EvaluationAuditDetails = {
  requestedStatus?: string;
  reason?: string;
  saleValue?: number;
  procedureName?: string;
  procedureNames?: string[];
};

function parseEvaluationAuditDetails(details: string): EvaluationAuditDetails | null {
  try {
    const parsed = JSON.parse(details);
    return parsed && typeof parsed === "object" ? parsed as EvaluationAuditDetails : null;
  } catch {
    return null;
  }
}

async function enrichEvaluationsWithPipelineData<
  T extends { id: string; status: string; notes?: string | null },
>(evaluations: T[]) {
  const evaluationIds = evaluations.map((evaluation) => evaluation.id);
  const dealIds = [
    ...new Set(
      evaluations
        .map((evaluation) => getPipelineDealIdFromEvaluationNotes(evaluation.notes))
        .filter((dealId): dealId is string => Boolean(dealId)),
    ),
  ];

  const [deals, evaluationAuditLogs, procedureSelections, saleItemsByDealId] = await Promise.all([
    dealIds.length
      ? prisma.salesPipeline.findMany({
          where: { id: { in: dealIds } },
          select: {
            id: true,
            clientId: true,
            source: true,
            value: true,
            stage: true,
            closedAt: true,
            campaignNameSnapshot: true,
            pipelineStage: { select: { name: true } },
          },
        })
      : [],
    evaluationIds.length
      ? prisma.auditLog.findMany({
          where: {
            action: "update",
            entity: "evaluation",
            entityId: { in: evaluationIds },
          },
          select: { entityId: true, details: true },
          orderBy: { createdAt: "desc" },
        })
      : [],
    getPipelineProcedureSelections(prisma, dealIds),
    getPipelineSaleItems(prisma, dealIds),
  ]);
  const dealById = new Map(deals.map((deal) => [deal.id, deal]));
  const clientIds = [...new Set(deals.map((deal) => deal.clientId).filter(Boolean))];
  const clients = clientIds.length
    ? await prisma.client.findMany({
        where: { id: { in: clientIds } },
        select: { id: true, campaignName: true, source: true, utmSource: true },
      })
    : [];
  const clientById = new Map(clients.map((client) => [client.id, client]));
  const latestOutcomeByEvaluation = new Map<string, EvaluationAuditDetails>();

  for (const log of evaluationAuditLogs) {
    if (latestOutcomeByEvaluation.has(log.entityId)) continue;
    const details = parseEvaluationAuditDetails(log.details);
    if (details?.requestedStatus) latestOutcomeByEvaluation.set(log.entityId, details);
  }

  return evaluations.map((evaluation) => {
    const pipelineDealId = getPipelineDealIdFromEvaluationNotes(evaluation.notes);
    const pipelineDeal = pipelineDealId ? dealById.get(pipelineDealId) : null;
    const client = pipelineDeal?.clientId ? clientById.get(pipelineDeal.clientId) : null;
    const pipelineSaleItems = pipelineDealId ? saleItemsByDealId.get(pipelineDealId) || [] : [];
    const outcomeAudit = latestOutcomeByEvaluation.get(evaluation.id);
    const outcomeReason = evaluation.status === "nao_fechou" || evaluation.status === "nao_compareceu"
      ? outcomeAudit?.reason || null
      : null;
    const procedureNames = pipelineSaleItems.length > 0
      ? pipelineSaleItems.map((item) => item.procedureName)
      : normalizeProcedureNames(
          outcomeAudit?.procedureNames ??
            outcomeAudit?.procedureName ??
            (pipelineDealId ? procedureSelections.get(pipelineDealId) : []),
        );
    return {
      ...evaluation,
      assignedUserId: getEvaluationAssignedUserIdFromNotes(evaluation.notes),
      outcomeReason,
      pipelineDealId,
      pipelineValue: pipelineDeal?.value || outcomeAudit?.saleValue || 0,
      pipelineProcedureNames: procedureNames,
      pipelineProcedureName: formatProcedureNames(procedureNames) || null,
      campaignProcedureName:
        client?.campaignName ||
        pipelineDeal?.campaignNameSnapshot ||
        null,
      isInstagramSource:
        canonicalLeadSource(pipelineDeal?.source) === "instagram" ||
        canonicalLeadSource(client?.source) === "instagram" ||
        canonicalLeadSource(client?.utmSource) === "instagram",
      pipelineSaleItems,
      pipelineStage: pipelineDeal?.pipelineStage?.name || pipelineDeal?.stage || null,
      pipelineClosedAt: pipelineDeal?.closedAt || null,
    };
  });
}

async function findPipelineStageByKey(params: {
  db: Prisma.TransactionClient;
  unit: string;
  pipelineId?: string | null;
  stageKey: string;
}) {
  const preferredPipeline = params.pipelineId
    ? await params.db.pipeline.findUnique({
        where: { id: params.pipelineId },
        include: { stages: { orderBy: { position: "asc" } } },
      })
    : null;

  const candidatePipelines = [
    ...(preferredPipeline ? [preferredPipeline] : []),
    ...(await params.db.pipeline.findMany({
      where: {
        unit: params.unit,
        ...(preferredPipeline ? { id: { not: preferredPipeline.id } } : {}),
      },
      include: { stages: { orderBy: { position: "asc" } } },
      orderBy: { createdAt: "asc" },
    })),
  ];

  for (const pipeline of candidatePipelines) {
    const stage = pipeline.stages.find((item) => pipelineStageKeyFromName(item.name) === params.stageKey) || null;
    if (stage) return { pipeline, stage };
  }

  return null;
}

async function syncPipelineFromEvaluationStatus(params: {
  db: Prisma.TransactionClient;
  evaluation: {
    id: string;
    notes?: string | null;
    unit: string;
    clientName: string;
    startTime: Date;
    profissional?: { name: string } | null;
  };
  status: EvaluationStatus;
  reason?: string | null;
  saleValue?: number | null;
  procedureName?: string | null;
  procedureNames?: string[];
  saleItems?: SaleItemDraft[];
  editingClosedPackage?: boolean;
  userId: string;
  userName: string;
  userUnit: string;
}) {
  if (params.status !== "fechou_pacote" && params.status !== "nao_fechou") return null;

  const pipelineDealId = getPipelineDealIdFromEvaluationNotes(params.evaluation.notes);
  const requiresFinancialLink = params.status === "fechou_pacote" && crmFinancialSalesEnabled(params.evaluation.unit);
  if (requiresFinancialLink && pipelineDealId) {
    await params.db.$queryRaw`SELECT id FROM "SalesPipeline" WHERE id = ${pipelineDealId} FOR UPDATE`;
  }
  const invalidLink = () => {
    if (requiresFinancialLink) throw new CrmFinancialSaleError("Vincule a avaliação a uma oportunidade de São Bernardo antes de fechar o pacote.");
    return null;
  };
  if (!pipelineDealId) return invalidLink();

  const deal = await params.db.salesPipeline.findUnique({
    where: { id: pipelineDealId },
    select: {
      id: true,
      clientId: true,
      clientName: true,
      stage: true,
      stageId: true,
      pipelineId: true,
      unit: true,
      assignedTo: true,
      assignedName: true,
      value: true,
      source: true,
    },
  });
  if (!deal || deal.unit !== params.evaluation.unit) return invalidLink();

  const assignedUserId = getEvaluationAssignedUserIdFromNotes(params.evaluation.notes);
  const assignedUser = assignedUserId
    ? await params.db.user.findFirst({
        where: { id: assignedUserId, isActive: true },
        select: { id: true, name: true },
      })
    : params.evaluation.profissional?.name
      ? await params.db.user.findFirst({
          where: {
            isActive: true,
            name: { equals: params.evaluation.profissional.name, mode: "insensitive" },
          },
          select: { id: true, name: true },
        })
      : null;
  const targetAssignedTo = assignedUser?.id || params.userId;
  const targetAssignedName = assignedUser?.name || params.evaluation.profissional?.name || params.userName;

  const targetStage = params.status === "fechou_pacote" ? "fechado" : "perdido";
  const placement = await findPipelineStageByKey({
    db: params.db,
    unit: deal.unit,
    pipelineId: deal.pipelineId,
    stageKey: targetStage,
  });
  const campaignOffer = params.status === "fechou_pacote" && params.saleItems
    ? await resolveCampaignOfferForClient({
        database: params.db,
        clientId: deal.clientId,
        unit: deal.unit,
        source: deal.source,
      })
    : null;
  const classifiedSaleItems = params.saleItems
    ? classifySaleItemsForCampaign(params.saleItems, campaignOffer)
    : undefined;

  const updatedDeal = await params.db.salesPipeline.update({
    where: { id: deal.id },
    data: {
      stage: targetStage,
      stageId: placement?.stage.id ?? null,
      ...(placement?.stage ? { pipelineId: placement.pipeline.id } : {}),
      closedAt: params.evaluation.startTime,
      lostReason: params.status === "nao_fechou" ? params.reason || "Não informado" : null,
      ...(params.status === "fechou_pacote" && params.saleValue != null
        ? {
            value: params.saleValue,
            campaignIdSnapshot: campaignOffer?.campaignId || null,
            campaignNameSnapshot: campaignOffer?.campaignName || null,
            campaignAttributionSnapshot: campaignOffer?.attribution || null,
          }
        : {}),
      ...(targetAssignedTo
        ? {
            assignedTo: targetAssignedTo,
            assignedName: targetAssignedName,
          }
        : {}),
    },
  });

  if (params.status === "fechou_pacote") {
    await suppressWhatsAppCallbacksForClosedPackage({
      db: params.db,
      clientId: updatedDeal.clientId,
      unit: updatedDeal.unit,
    });
  }

  if (params.status === "fechou_pacote" && classifiedSaleItems) {
    await replacePipelineSaleItems(params.db, updatedDeal.id, classifiedSaleItems);
  }

  if (params.status === "fechou_pacote") {
    await saveCrmFinancialSale(params.db, updatedDeal, {
      procedures: params.procedureNames ?? [],
      alreadyClosed: deal.stage === "fechado",
      actor: params.userName,
    });
  } else {
    await voidCrmFinancialSale(params.db, updatedDeal, params.userName);
  }

  if (params.status === "fechou_pacote" && params.procedureNames?.length) {
    await recordPipelineProcedureAudit(params.db, {
      dealId: updatedDeal.id,
      procedureNames: params.procedureNames,
      userName: params.userName,
      unit: updatedDeal.unit,
      saleValue: params.saleValue,
      stage: targetStage,
      clientName: updatedDeal.clientName,
      source: "evaluation",
    });
  }

  const clientStage = pipelineToClientStage[targetStage];
  if (deal.clientId && clientStage) {
    await params.db.client.updateMany({
      where: { id: deal.clientId },
      data: { stage: clientStage },
    });
  }

  await params.db.auditLog.create({
    data: {
      userName: params.userName || "Sistema",
      action: "update",
      entity: "pipeline",
      entityId: updatedDeal.id,
      unit: params.userUnit || updatedDeal.unit,
      details: params.editingClosedPackage
        ? `Orçamento fechado de "${updatedDeal.clientName}" editado pela avaliação ${params.evaluation.id}`
        : `Oportunidade "${updatedDeal.clientName}" movida automaticamente para ${targetStage === "fechado" ? "Fechado" : "Perdido"} pela avaliação ${params.evaluation.id}`,
    },
  });

  return updatedDeal;
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const requestedUnit = searchParams.get("unit");
  const guard = requireUnitGuard(req, { requestedUnit });
  if (guard instanceof NextResponse) return guard;

  const unit = guard.unitFilter || requestedUnit || guard.userUnit;
  if (!unit) {
    return NextResponse.json({ unit: null, evaluations: [], professionals: [], newEvaluationsToday: 0 });
  }

  try {
    guard.enforceUnit(unit);
  } catch (error) {
    if (error instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
    throw error;
  }

  const defaults = monthRange();
  const start = dateFromParam(searchParams.get("start"), defaults.start);
  const end = dateFromParam(searchParams.get("end"), defaults.end);
  const profissionalId = searchParams.get("profissionalId");
  const canManageAll = canManageAllEvaluations(guard, unit);
  const canViewAll = canViewAllEvaluations(guard, unit);

  const professionals = await prisma.profissional.findMany({
    where: { unit, isActive: true },
    orderBy: { name: "asc" },
  });

  if (profissionalId) {
    const professional = professionals.find((item) => item.id === profissionalId);
    if (!professional) return unitAccessDeniedResponse();
  }

  const today = saoPauloDayRange();
  const [evaluations, evaluationsCreatedToday] = await Promise.all([
    prisma.agendamento.findMany({
      where: {
        unit,
        procedimento: { contains: "Avalia" },
        startTime: { gte: start, lte: end },
        ...(profissionalId ? { profissionalId } : {}),
      },
      include: { profissional: true },
      orderBy: { startTime: "asc" },
    }),
    prisma.agendamento.findMany({
      where: {
        unit,
        procedimento: { contains: "Avalia" },
        createdAt: { gte: today.start, lt: today.end },
        ...(profissionalId ? { profissionalId } : {}),
      },
      select: {
        notes: true,
        profissional: { select: { name: true } },
      },
    }),
  ]);

  const visibleEvaluations = canViewAll
    ? evaluations
    : evaluations.filter((evaluation) => isOwnEvaluation(evaluation, { id: guard.userId, name: guard.userName }));
  const visibleEvaluationsCreatedToday = canViewAll
    ? evaluationsCreatedToday
    : evaluationsCreatedToday.filter((evaluation) =>
        isOwnEvaluation(evaluation, { id: guard.userId, name: guard.userName }),
      );

  const visibleProfessionalIds = new Set(visibleEvaluations.map((evaluation) => evaluation.profissionalId));
  const visibleProfessionals = canViewAll
    ? professionals
    : professionals.filter(
        (professional) =>
          visibleProfessionalIds.has(professional.id) ||
          isOwnEvaluation({ profissional: professional }, { id: guard.userId, name: guard.userName }),
      );

  const enrichedEvaluations = await enrichEvaluationsWithPipelineData(visibleEvaluations);

  return NextResponse.json({
    unit,
    canViewAll,
    canManageAll,
    professionals: visibleProfessionals,
    evaluations: enrichedEvaluations.map((evaluation) => ({
      ...evaluation,
      canEdit: canManageAll || isOwnEvaluation(evaluation, { id: guard.userId, name: guard.userName }),
    })),
    newEvaluationsToday: visibleEvaluationsCreatedToday.length,
  });
}

export async function PATCH(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  try {
    const body = await req.json();
    const id = typeof body.id === "string" ? body.id : "";
    const hasStatus = typeof body.status === "string";
    const status = hasStatus ? body.status : "";
    const hasStartTime = typeof body.startTime === "string";
    const requestedStartTime = hasStartTime ? new Date(body.startTime) : null;
    const hasAssigneeUserId = typeof body.assigneeUserId === "string";
    const assigneeUserId = hasAssigneeUserId ? body.assigneeUserId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    let saleValue = typeof body.saleValue === "number" ? body.saleValue : null;
    let procedureNames = normalizeProcedureNames(body.procedureNames ?? body.procedureName);
    let procedureName = formatProcedureNames(procedureNames);
    const submittedSaleItems = body.saleItems;
    const editingClosedPackage = body.editClosedPackage === true;
    const rescheduled = body.rescheduled === true;
    const hasEvaluationClientName = Object.hasOwn(body, "evaluationClientName");
    const evaluationClientName = hasEvaluationClientName ? requireAppointmentClientName(body.evaluationClientName) : null;
    const hasEvaluationProcedure = Object.hasOwn(body, "evaluationProcedure");
    const evaluationProcedure = normalizeEvaluationProcedure(body.evaluationProcedure);

    if (!id) {
      return NextResponse.json({ error: "Informe a avaliação." }, { status: 400 });
    }

    if (!hasStatus && !hasStartTime && !hasAssigneeUserId && !hasEvaluationClientName && !hasEvaluationProcedure) {
      return NextResponse.json(
        { error: "Informe o status, a nova data ou a responsável pela avaliação." },
        { status: 400 },
      );
    }

    if (hasAssigneeUserId && !assigneeUserId) {
      return NextResponse.json({ error: "Selecione a responsável pela avaliação." }, { status: 400 });
    }

    if (hasStatus && !isEvaluationStatus(status)) {
      return NextResponse.json({ error: "Status de avaliação inválido." }, { status: 400 });
    }

    if (hasEvaluationProcedure && !evaluationProcedure) {
      return NextResponse.json(
        { error: "Informe o tratamento de interesse da avaliação (até 160 caracteres)." },
        { status: 400 },
      );
    }

    if (hasStartTime && (!requestedStartTime || Number.isNaN(requestedStartTime.getTime()))) {
      return NextResponse.json({ error: "Data da avaliação inválida." }, { status: 400 });
    }

    if (rescheduled && status !== "nao_compareceu") {
      return NextResponse.json({ error: "Reagendamento só pode ser informado para uma ausência." }, { status: 400 });
    }

    if (status === "nao_fechou" && !reason) {
      return NextResponse.json({ error: "Informe o motivo do não fechamento." }, { status: 400 });
    }

    if (status === "nao_compareceu" && rescheduled && !requestedStartTime) {
      return NextResponse.json({ error: "Informe a nova data e o novo horário." }, { status: 400 });
    }

    if (status === "nao_compareceu" && !rescheduled && !reason) {
      return NextResponse.json({ error: "Informe o motivo da ausência." }, { status: 400 });
    }

    const persistedStatus = rescheduled ? "pendente" : status;

    const transactionResult = await prisma.$transaction(async (tx) => {
      // Serialize status transitions so concurrent confirmations share the committed previous status.
      await tx.$queryRaw`SELECT "id" FROM "Agendamento" WHERE "id" = ${id} FOR UPDATE`;
      const latest = await tx.agendamento.findUnique({ where: { id }, include: { profissional: true } });
      if (!latest) return NextResponse.json({ error: "Avaliação não encontrada." }, { status: 404 });
      guard.enforceUnit(latest.unit);
      const canManageAll = canManageAllEvaluations(guard, latest.unit);
      if (hasAssigneeUserId && !canManageAll) {
        return NextResponse.json({ error: "Você não tem permissão para alterar a responsável desta avaliação." }, { status: 403 });
      }
      if (!canManageAll && !isOwnEvaluation(latest, { id: guard.userId, name: guard.userName })) {
        return NextResponse.json({ error: "Você só pode atualizar avaliações atribuídas a você." }, { status: 403 });
      }
      if (editingClosedPackage && (status !== "fechou_pacote" || !isClosedPackageEvaluationStatus(latest.status))) {
        return NextResponse.json({ error: "Somente um orçamento já fechado pode ser editado por esta ação." }, { status: 400 });
      }

      const normalizedSale = status === "fechou_pacote" && submittedSaleItems !== undefined
        ? await normalizeSubmittedSaleItems({ database: tx, unit: latest.unit, submittedItems: submittedSaleItems })
        : null;
      if (normalizedSale) {
        saleValue = normalizedSale.totalValue;
        procedureNames = normalizedSale.procedureNames;
        procedureName = formatProcedureNames(procedureNames);
      }
      if (status === "fechou_pacote" && !procedureName) {
        return NextResponse.json({ error: "Informe o procedimento fechado." }, { status: 400 });
      }
      if (status === "fechou_pacote" && (!saleValue || !Number.isFinite(saleValue) || saleValue <= 0)) {
        return NextResponse.json({ error: "Informe o valor fechado do pacote." }, { status: 400 });
      }

      if (hasStatus && crmFinancialSalesEnabled(latest.unit) && isClosedPackageEvaluationStatus(latest.status)
        && status !== "fechou_pacote" && status !== "nao_fechou") {
        const linkedDeal = getPipelineDealIdFromEvaluationNotes(latest.notes);
        if (linkedDeal && await tx.crmFinancialSale.findUnique({ where: { pipelineDealId: linkedDeal }, select: { pipelineDealId: true } })) {
          throw new CrmFinancialSaleError("Ajuste ou cancele a venda antes de mudar o status da avaliação.");
        }
      }

      const scheduleChanged = Boolean(requestedStartTime && requestedStartTime.getTime() !== latest.startTime.getTime());
      if (scheduleChanged) requireAppointmentClientName(evaluationClientName ?? latest.clientName);
      const shouldResetConfirmation = scheduleChanged && !hasStatus && isConfirmedEvaluationStatus(latest.status);
      const updateData: Prisma.AgendamentoUpdateInput = {};
      if (evaluationClientName) updateData.clientName = evaluationClientName;

      let assignedUserName: string | null = null;
      if (hasAssigneeUserId) {
        const assignee = await resolveEvaluationAssignee(latest.unit, assigneeUserId, tx);
        const professional = await ensureProfessionalForEvaluationUser(assignee, latest.unit, tx);
        updateData.profissional = { connect: { id: professional.id } };
        updateData.notes = replaceEvaluationAssignedUserMarker(latest.notes, assignee.id);
        assignedUserName = assignee.name;
      }

      if (hasStatus) {
        updateData.status = persistedStatus;
      } else if (shouldResetConfirmation) {
        updateData.status = "pendente";
      }
      if (scheduleChanged && requestedStartTime && latest.unit === "SBC") {
        const nextStatus = typeof updateData.status === "string" ? updateData.status : latest.status;
        updateData.status = scheduledEvaluationStatus(latest.unit, latest.procedimento, requestedStartTime, nextStatus);
      }
      if (hasEvaluationProcedure && evaluationProcedure) {
        updateData.evaluationProcedure = evaluationProcedure;
      }
      if (requestedStartTime) {
        const currentDurationMs = latest.endTime.getTime() - latest.startTime.getTime();
        const durationMs = currentDurationMs > 0 ? currentDurationMs : 60 * 60 * 1000;
        updateData.startTime = requestedStartTime;
        updateData.endTime = new Date(requestedStartTime.getTime() + durationMs);
      }

      const savedEvaluation = await tx.agendamento.update({
        where: { id },
        data: updateData,
        include: { profissional: true },
      });
      if (evaluationClientName && evaluationClientName !== latest.clientName) {
        await syncEvaluationClientName(tx, { dealId: getPipelineDealIdFromEvaluationNotes(latest.notes),
          unit: latest.unit, clientName: evaluationClientName });
      }
      const groupNotice = await enqueueEvaluationGroupStatusNotice(tx, {
        appointment: savedEvaluation,
        previousStatus: latest.status,
        previousStartTime: latest.startTime,
      });
      if (hasStatus && status === "confirmado" && savedEvaluation.status === "confirmado" && groupNotice.status === "skipped" && groupNotice.reason === "missing_procedure") {
        // Throw instead of returning a response so the attempted status update is rolled back.
        throw new EvaluationProcedureRequiredError("Confirme o procedimento de interesse antes de salvar a confirmação e gerar o aviso ao grupo.");
      }

      if (hasStatus && isEvaluationStatus(status) && !rescheduled) {
        await syncPipelineFromEvaluationStatus({
          db: tx,
          evaluation: savedEvaluation,
          status,
          reason,
          saleValue,
          procedureName,
          procedureNames,
          saleItems: normalizedSale?.items,
          editingClosedPackage,
          userId: guard.userId,
          userName: guard.userName,
          userUnit: guard.userUnit,
        });
      }

      const eventType = !hasStatus && !hasStartTime && !hasAssigneeUserId
        ? "details_changed"
        : hasAssigneeUserId && !hasStatus && !hasStartTime
        ? "assignee_changed"
        : rescheduled
        ? "no_show_rescheduled"
        : status === "fechou_pacote"
          ? (editingClosedPackage ? "closed_package_edited" : "closed_package")
          : status === "nao_fechou"
            ? "not_closed"
            : status === "nao_compareceu"
              ? "no_show"
              : status === "desmarcou"
                ? "cancelled"
                : status === "nao_confirmou"
                  ? "not_confirmed"
                  : status === "nao_respondeu"
                    ? "no_response"
                    : hasStatus
                      ? "status_changed"
                      : "rescheduled";

      await tx.auditLog.create({
        data: {
          userName: guard.userName,
          action: "update",
          entity: "evaluation",
          entityId: savedEvaluation.id,
          unit: savedEvaluation.unit,
          details: JSON.stringify({
            eventType,
            ...(hasStatus ? { from: latest.status, to: savedEvaluation.status, requestedStatus: status } : {}),
            ...(hasEvaluationClientName ? { clientNameFrom: latest.clientName, clientNameTo: savedEvaluation.clientName } : {}),
            ...(hasEvaluationProcedure ? {
              evaluationProcedureFrom: latest.evaluationProcedure || null,
              evaluationProcedureTo: savedEvaluation.evaluationProcedure,
            } : {}),
            ...(reason ? { reason } : {}),
            ...(saleValue != null ? { saleValue } : {}),
            ...(procedureName ? { procedureName, procedureNames } : {}),
            ...(normalizedSale ? { saleItems: normalizedSale.items } : {}),
            ...(rescheduled ? { rescheduled: true } : {}),
            ...(shouldResetConfirmation ? {
              confirmationReset: true,
              statusFrom: latest.status,
              statusTo: "pendente",
            } : {}),
            ...(requestedStartTime
              ? {
                  startTimeFrom: latest.startTime.toISOString(),
                  startTimeTo: savedEvaluation.startTime.toISOString(),
                  endTimeFrom: latest.endTime.toISOString(),
                  endTimeTo: savedEvaluation.endTime.toISOString(),
                }
              : {}),
            ...(hasAssigneeUserId
              ? {
                  assigneeUserIdFrom: getEvaluationAssignedUserIdFromNotes(latest.notes),
                  assigneeUserIdTo: assigneeUserId,
                  profissionalFrom: latest.profissional?.name || null,
                  profissionalTo: assignedUserName,
                }
              : {}),
            clientName: savedEvaluation.clientName,
            profissional: savedEvaluation.profissional?.name,
            updatedBy: guard.userId,
          }),
        },
      });

      return { updated: savedEvaluation, previous: latest, groupNotice, scheduleChanged };
    });
    if (transactionResult instanceof NextResponse) return transactionResult;
    const { updated, previous, groupNotice, scheduleChanged } = transactionResult;
    if (groupNotice.status === "queued" && groupNotice.noticeId) {
      const noticeId = groupNotice.noticeId;
      after(async () => { await dispatchEvaluationGroupNotice(noticeId); });
    }

    const noShowNotification = (
      hasStatus
      && status === "nao_compareceu"
      && !rescheduled
      && !isNoShowEvaluationStatus(previous.status)
    )
      ? await sendEvaluationNoShowNotification({
          unit: updated.unit,
          appointmentId: updated.id,
          clientName: updated.clientName,
          clientPhone: updated.clientPhone,
          startTime: updated.startTime,
          createdBy: guard.userName,
        })
      : null;

    const rescheduleNotification = scheduleChanged
      ? await sendEvaluationRescheduleNotification({
          unit: updated.unit,
          appointmentId: updated.id,
          clientName: updated.clientName,
          clientPhone: updated.clientPhone,
          previousStartTime: previous.startTime,
          startTime: updated.startTime,
          updatedAt: updated.updatedAt,
          createdBy: guard.userName,
        })
      : null;

    const [enriched] = await enrichEvaluationsWithPipelineData([updated]);
    return NextResponse.json({ evaluation: enriched, noShowNotification, rescheduleNotification, groupNotice });
  } catch (error) {
    if (error instanceof AppointmentClientNameError) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    if (error instanceof EvaluationProcedureRequiredError) {
      return NextResponse.json(
        { error: error.message, code: "EVALUATION_PROCEDURE_REQUIRED" },
        { status: 422 },
      );
    }
    if (error instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
    if (error instanceof EvaluationSchedulingError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof CrmFinancialSaleError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof SaleItemValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("[Evaluations] Falha ao atualizar avaliação:", error);
    return NextResponse.json({ error: "Erro ao atualizar avaliação." }, { status: 500 });
  }
}
