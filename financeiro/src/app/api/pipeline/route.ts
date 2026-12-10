import { randomUUID } from 'node:crypto';
import { CrmFinancialSaleError, crmFinancialSalesEnabled, saveCrmFinancialSale, voidCrmFinancialSale } from '@/lib/crm-financial-sale';
import { after, NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { AppointmentClientNameError, requireAppointmentClientName } from '@/lib/appointment-client-name';
import { prisma } from '@/lib/db';
import { requireUnitGuard, UnitAccessDeniedError, unitAccessDeniedResponse } from '@/lib/unit-guard';
import { parseDateTimeRange, saoPauloDateKey } from '@/lib/date-filter';
import { phoneLookupKey } from '@/lib/phone';
import {
  EvaluationSchedulingError,
  findEvaluationScheduleConflict,
  getPipelineEvaluationAppointments,
  upsertPipelineEvaluationAppointment,
} from '@/lib/evaluation-scheduling';
import {
  canAccessPipelineDeal,
  filterDealsByPipelineOwnerScope,
  isDealVisibleViaPipelineHandoff,
  resolvePipelineOwnerScope,
} from '@/lib/pipeline-owner-scope';
import {
  isDiscardPipelineStage as isDiscardStage,
  isScheduledPipelineStage as isScheduledStage,
  pipelineStageKeyFromName as stageKeyFromName,
  pipelineToClientStage,
} from '@/lib/pipeline/stages';
import {
  didPipelineMoveToScheduled,
  recordPipelineScheduledStageEvent,
} from '@/lib/pipeline/scheduled-stage-events';
import {
  getPipelineProcedureSelections,
  recordPipelineProcedureAudit,
} from '@/lib/pipeline/procedure-audit';
import { formatProcedureNames, normalizeProcedureNames } from '@/lib/pipeline/procedure-names';
import {
  getPipelineSaleItems,
  normalizeSubmittedSaleItems,
  replacePipelineSaleItems,
  SaleItemValidationError,
} from '@/lib/pipeline/sale-items';
import { canonicalPipelineSource, NOT_LEAD_SOURCE } from '@/lib/lead-source';
import { cancelManualOnlyAutomationQueues, manualOnlyPhoneKey } from '@/lib/manual-only-contact';
import { normalizedPhoneKeySql } from '@/lib/whatsapp/phone-sql';
import {
  classifySaleItemsForCampaign,
  resolveCampaignOfferForClient,
} from '@/lib/campaign-offer';
import { sendEvaluationScheduleConfirmation } from '@/lib/whatsapp/evaluation-schedule-confirmation';
import { sendEvaluationRescheduleNotification } from '@/lib/whatsapp/evaluation-reschedule-notification';
import { suppressWhatsAppCallbacksForClosedPackage } from '@/lib/whatsapp/callback-suppression';
import { CommercialError, refreshCommercialPauses, saveCommercialClassification } from '@/lib/pipeline/commercial-service';
import { pausesCommercialCallbacks } from '@/lib/pipeline/commercial-status';
import { dispatchEvaluationGroupNotice } from '@/lib/whatsapp/evaluation-group-notice';
import { getEvaluationGroupUnitConfig } from '@/lib/whatsapp/evaluation-group-notice-config';
import { getInstancesForRequest } from '@/lib/whatsapp/instance-resolver';

async function resolveEvaluationGroupSource(params: {
  request: NextRequest;
  unit: string;
  instanceId?: unknown;
  conversationId?: unknown;
  clientPhone?: string | null;
}) {
  const instanceId = typeof params.instanceId === 'string' ? params.instanceId : null;
  const scope = getEvaluationGroupUnitConfig(params.unit);
  if (!scope) return instanceId;
  if (instanceId !== scope.instanceId) {
    if (params.conversationId && !instanceId) {
      throw new EvaluationSchedulingError('Informe a caixa de origem do agendamento');
    }
    return instanceId;
  }
  const { instances } = await getInstancesForRequest(params.request);
  if (!instances.some((instance) => instance.id === instanceId && instance.canReply === true)) {
    throw new EvaluationSchedulingError('Sem permissão para agendar por esta caixa');
  }
  const conversation = typeof params.conversationId === 'string'
    ? await prisma.whatsAppConversation.findFirst({
        where: { id: params.conversationId, instanceId },
        select: { contact: { select: { phone: true } } },
      })
    : null;
  const phone = phoneLookupKey(params.clientPhone);
  if (!conversation || !phone || phoneLookupKey(conversation.contact.phone) !== phone) {
    throw new EvaluationSchedulingError('A conversa não corresponde ao contato desta avaliação');
  }
  return instanceId;
}

function dispatchGroupNoticeAfterCommit(noticeId?: string | null) {
  if (noticeId) after(async () => { await dispatchEvaluationGroupNotice(noticeId); });
}

type EvaluationScheduleConflict = NonNullable<Awaited<ReturnType<typeof findEvaluationScheduleConflict>>>;

type ReferralAttribution = {
  referrerClientId: string | null;
  referrerName: string;
  idempotencyKey: string;
  note: string | null;
};
type ReferralDraft = {
  referrerClientId: string | null;
  externalReferrerName: string | null;
  idempotencyKey: string;
  note: string | null;
};

class ReferralConflictError extends Error {}
class ReferralValidationError extends Error {}

function parseReferralAttribution(value: unknown): ReferralDraft | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ReferralValidationError('Dados do indicador inválidos');
  const input = value as Record<string, unknown>;
  const referrerClientId = typeof input.referrerClientId === 'string' ? input.referrerClientId.trim() : '';
  const referrerName = typeof input.referrerName === 'string' ? input.referrerName.trim() : '';
  if (Boolean(referrerClientId) === Boolean(referrerName)) {
    throw new ReferralValidationError('Selecione um cliente indicador ou informe um nome externo');
  }
  const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (idempotencyKey.length < 8 || idempotencyKey.length > 120) {
    throw new ReferralValidationError('Atualize o formulário e tente registrar a indicação novamente');
  }
  if (referrerName.length > 160) throw new ReferralValidationError('O nome do indicador deve ter até 160 caracteres');
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > 500) throw new ReferralValidationError('A observação deve ter até 500 caracteres');
  return {
    referrerClientId: referrerClientId || null,
    externalReferrerName: referrerName || null,
    idempotencyKey,
    note: note || null,
  };
}

async function resolveReferralAttribution(value: unknown, unit: string): Promise<ReferralAttribution | null> {
  const draft = parseReferralAttribution(value);
  if (!draft) return null;
  if (draft.referrerClientId) {
    const referrer = await prisma.client.findFirst({
      where: { id: draft.referrerClientId, unit, isActive: true },
      select: { id: true, name: true },
    });
    if (!referrer) throw new ReferralValidationError('O cliente indicador não está disponível nesta unidade');
    return {
      referrerClientId: draft.referrerClientId,
      referrerName: referrer.name,
      idempotencyKey: draft.idempotencyKey,
      note: draft.note,
    };
  }
  return {
    referrerClientId: null,
    referrerName: draft.externalReferrerName!,
    idempotencyKey: draft.idempotencyKey,
    note: draft.note,
  };
}

function isIndicationSource(source: string) {
  return source.trim().toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '') === 'indicacao';
}

async function attachReferralToSale(tx: Prisma.TransactionClient, params: {
  saleId: string;
  referredClientId: string;
  unit: string;
  attribution: ReferralAttribution;
  registeredByUserId: string;
  registeredByName: string;
}) {
  const referredClient = await tx.client.findFirst({
    where: { id: params.referredClientId, unit: params.unit },
    select: { id: true, name: true, phone: true },
  });
  if (!referredClient) throw new ReferralConflictError('O cliente indicado não pertence à unidade desta venda');
  if (params.attribution.referrerClientId === referredClient.id) {
    throw new ReferralConflictError('O cliente não pode indicar a si mesmo');
  }
  if (params.attribution.referrerClientId) {
    const referrer = await tx.client.findFirst({
      where: { id: params.attribution.referrerClientId, unit: params.unit, isActive: true },
      select: { id: true, name: true },
    });
    if (!referrer) throw new ReferralConflictError('O cliente indicador não está disponível nesta unidade');
    params.attribution.referrerName = referrer.name;
  }

  const [existingForSale, existingForKey] = await Promise.all([
    tx.clientReferral.findUnique({ where: { salesPipelineId: params.saleId } }),
    tx.clientReferral.findUnique({ where: { idempotencyKey: params.attribution.idempotencyKey } }),
  ]);
  const isSameReferral = (existing: typeof existingForSale) => Boolean(existing
    && existing.salesPipelineId === params.saleId
    && existing.referredClientId === referredClient.id
    && existing.referrerClientId === params.attribution.referrerClientId
    && existing.referrerName === params.attribution.referrerName);
  if (existingForSale || existingForKey) {
    if (isSameReferral(existingForSale) && existingForSale?.idempotencyKey === params.attribution.idempotencyKey) return;
    throw new ReferralConflictError('Esta venda já possui um indicador registrado');
  }

  await tx.clientReferral.create({
    data: {
      salesPipelineId: params.saleId,
      referredClientId: referredClient.id,
      referrerClientId: params.attribution.referrerClientId,
      referrerName: params.attribution.referrerName,
      unit: params.unit,
      registeredByUserId: params.registeredByUserId,
      registeredByName: params.registeredByName,
      idempotencyKey: params.attribution.idempotencyKey,
      note: params.attribution.note,
    },
  });
  const policyKey = manualOnlyPhoneKey(referredClient.phone);
  await tx.client.update({
    where: { id: referredClient.id },
    data: { manualOnly: true, manualOnlyPhoneKey: policyKey },
  });
  if (policyKey) await cancelManualOnlyAutomationQueues(policyKey, tx);
}

function scheduleConflictResponse(conflict: EvaluationScheduleConflict) {
  return NextResponse.json({
    scheduleConflict: true,
    message: 'Já existe uma avaliação agendada neste horário e nesta unidade.',
    conflict: {
      clientName: conflict.clientName,
      startTime: conflict.startTime,
      endTime: conflict.endTime,
      unit: conflict.unit,
      professionalName: conflict.profissional.name,
    },
  }, { status: 409 });
}

async function getPipelineForUnit(unit: string) {
  return prisma.pipeline.findFirst({
    where: { unit },
    include: { stages: { orderBy: { position: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
}

async function resolvePipelinePlacement(params: {
  unit: string;
  pipelineId?: string | null;
  stageId?: string | null;
  stage?: string | null;
}) {
  const { unit, pipelineId, stageId, stage } = params;
  const requestedPipeline = pipelineId
    ? await prisma.pipeline.findUnique({
        where: { id: pipelineId },
        include: { stages: { orderBy: { position: 'asc' } } },
      })
    : null;
  let targetPipeline = requestedPipeline;

  if (!targetPipeline || targetPipeline.unit !== unit) {
    const unitPipeline = await getPipelineForUnit(unit);
    // A instalação atual usa um único funil legado (unidade Barueri) para
    // exibir negócios de todas as unidades. Sem um funil próprio da unidade,
    // preservamos o funil solicitado pela tela e isolamos o negócio por `unit`.
    targetPipeline = unitPipeline || requestedPipeline;
  }

  if (!targetPipeline) {
    return { pipelineId: null, stageId: stageId || null, stage: stage || 'novo_lead' };
  }

  const requestedStage = stageId
    ? targetPipeline.stages.find((pipelineStage) => pipelineStage.id === stageId)
    : null;
  const stageKey = stage ? stageKeyFromName(stage) : null;
  const matchingStage = stageKey
    ? targetPipeline.stages.find((pipelineStage) => stageKeyFromName(pipelineStage.name) === stageKey)
    : null;
  const targetStage = requestedStage || matchingStage || targetPipeline.stages[0] || null;

  return {
    pipelineId: targetPipeline.id,
    stageId: targetStage?.id || null,
    stage: targetStage ? stageKeyFromName(targetStage.name) : (stage || 'novo_lead'),
  };
}

async function filterDealsByPhone<T extends { clientId: string; clientName: string }>(deals: T[], phone?: string | null) {
  const phoneKey = phoneLookupKey(phone);
  if (!deals.length) return deals;
  if (!phoneKey) return [];

  const clientIds = [...new Set(deals.map((deal) => deal.clientId).filter(Boolean))];
  const clients = clientIds.length
    ? await prisma.client.findMany({
        where: { id: { in: clientIds } },
        select: { id: true, phone: true },
      })
    : [];
  const clientPhoneById = new Map(clients.map((client) => [client.id, client.phone]));

  return deals.filter((deal) => {
    const clientPhoneKey = phoneLookupKey(clientPhoneById.get(deal.clientId));
    const dealNamePhoneKey = phoneLookupKey(deal.clientName);
    return clientPhoneKey === phoneKey || dealNamePhoneKey === phoneKey;
  });
}

async function enrichDealsWithClientData<T extends { clientId: string }>(deals: T[]) {
  if (!deals.length) return deals;

  const clientIds = [...new Set(deals.map((deal) => deal.clientId).filter(Boolean))];
  const clients = clientIds.length
    ? await prisma.client.findMany({
        where: { id: { in: clientIds } },
        select: { id: true, phone: true, unit: true, originUnit: true },
      })
    : [];
  const clientById = new Map(clients.map((client) => [client.id, client]));

  return deals.map((deal) => {
    const client = clientById.get(deal.clientId);
    return {
      ...deal,
      clientPhone: client?.phone || null,
      clientUnit: client?.unit || null,
      clientOriginUnit: client?.originUnit || null,
    };
  });
}

async function enrichDealsWithEvaluationData<T extends { id: string }>(deals: T[]) {
  if (!deals.length) return deals;

  const appointmentsByDealId = await getPipelineEvaluationAppointments(deals.map((deal) => deal.id));
  return deals.map((deal) => {
    const appointment = appointmentsByDealId.get(deal.id);
    const assignedUserId = appointment?.notes?.match(/\[assignedUserId:([^\]]+)\]/)?.[1] || null;
    return {
      ...deal,
      evaluationAppointmentId: appointment?.id || null,
      evaluationStartTime: appointment?.startTime?.toISOString() || null,
      evaluationEndTime: appointment?.endTime?.toISOString() || null,
      evaluationStatus: appointment?.status || null,
      evaluationProcedure: appointment?.evaluationProcedure || null,
      evaluationProfessionalId: appointment?.profissionalId || null,
      evaluationProfessionalName: appointment?.profissional?.name || null,
      evaluationAssigneeUserId: assignedUserId,
    };
  });
}

async function projectServiceDealsFromClientStage<T extends {
  clientId: string;
  pipelineId: string | null;
  stage: string | null;
  stageId: string | null;
  unit: string;
}>(deals: T[], params: { pipelineId?: string | null; unit?: string }) {
  const { pipelineId, unit } = params;
  if (!pipelineId || !unit || !deals.length) return deals;

  const stages = await prisma.pipelineStage.findMany({
    where: { pipelineId },
    orderBy: { position: 'asc' },
    take: 2,
  });
  const firstStage = stages[0];
  const serviceStage = stages[1];
  if (!firstStage || !serviceStage) return deals;

  const candidateDeals = deals.filter((deal) => {
    if (!deal.clientId || deal.pipelineId !== pipelineId || deal.unit !== unit) return false;
    return deal.stageId === firstStage.id || ['novo_lead', 'entrada'].includes(deal.stage || '');
  });
  if (!candidateDeals.length) return deals;

  const clientIds = [...new Set(candidateDeals.map((deal) => deal.clientId).filter(Boolean))];
  const serviceClients = await prisma.client.findMany({
    where: {
      id: { in: clientIds },
      unit,
      stage: 'em_andamento',
    },
    select: { id: true },
  });
  const serviceClientIds = new Set(serviceClients.map((client) => client.id));
  if (!serviceClientIds.size) return deals;

  const serviceStageKey = stageKeyFromName(serviceStage.name);
  return deals.map((deal) => {
    if (!serviceClientIds.has(deal.clientId)) return deal;
    if (deal.pipelineId !== pipelineId || deal.unit !== unit) return deal;
    if (deal.stageId !== firstStage.id && !['novo_lead', 'entrada'].includes(deal.stage || '')) return deal;
    return {
      ...deal,
      stageId: serviceStage.id,
      stage: serviceStageKey,
    };
  });
}

// GET — List pipeline entries
export async function GET(req: NextRequest) {
  const guard = requireUnitGuard(req, { requestedUnit: new URL(req.url).searchParams.get('unit') });
  if (guard instanceof NextResponse) return guard;

  const { searchParams } = new URL(req.url);
  const pipelineId = searchParams.get('pipelineId');
  const stageId = searchParams.get('stageId');
  const assignedTo = searchParams.get('assignedTo');
  const order = searchParams.get('order') || 'recent';
  const dateRange = parseDateTimeRange(searchParams);
  const phone = searchParams.get('phone');
  const ownerScope = await resolvePipelineOwnerScope(req, guard);

  const where: Prisma.SalesPipelineWhereInput = {};
  if (pipelineId) {
    const pipelineStages = await prisma.pipelineStage.findMany({
      where: { pipelineId },
      select: { id: true },
    });
    const pipelineStageIds = pipelineStages.map((stage) => stage.id);
    where.OR = [
      { pipelineId },
      ...(pipelineStageIds.length
        ? [{ pipelineId: null, stageId: { in: pipelineStageIds } }]
        : []),
    ];
  }
  if (stageId) where.stageId = { in: stageId.split(',').map((v) => v.trim()).filter(Boolean) };
  // Fallback for old stage string if needed
  if (searchParams.get('stage')) where.stage = { in: searchParams.get('stage')!.split(',').map((v) => v.trim()).filter(Boolean) };
  if (dateRange) where.createdAt = dateRange;

  // UNIT GUARD: Filter by JWT unit  
  if (guard.unitFilter) where.unit = guard.unitFilter;
  if (assignedTo) where.assignedTo = assignedTo;

  const entries = await prisma.salesPipeline.findMany({
    where,
    orderBy: order === 'oldest' ? { createdAt: 'asc' } : { createdAt: 'desc' },
    ...(phone ? { take: 2000 } : {}),
  });

  const projectedEntries = await projectServiceDealsFromClientStage(entries, { pipelineId, unit: guard.unitFilter });
  const ownerScopedEntries = await filterDealsByPipelineOwnerScope(projectedEntries, ownerScope);
  const filteredEntries = phone ? await filterDealsByPhone(ownerScopedEntries, phone) : ownerScopedEntries;
  const dealIds = filteredEntries.map((entry) => entry.id);
  const [procedureSelections, saleItemsByDealId] = await Promise.all([
    getPipelineProcedureSelections(prisma, dealIds),
    getPipelineSaleItems(prisma, dealIds),
  ]);
  const entriesWithProcedure = filteredEntries.map((entry) => {
    const saleItems = saleItemsByDealId.get(entry.id) || [];
    const procedureNames = saleItems.length > 0
      ? saleItems.map((item) => item.procedureName)
      : procedureSelections.get(entry.id) || [];
    return {
      ...entry,
      saleItems,
      procedureNames,
      procedureName: formatProcedureNames(procedureNames) || null,
    };
  });
  const withClientData = await enrichDealsWithClientData(entriesWithProcedure);
  const enrichedEntries = await enrichDealsWithEvaluationData(withClientData);
  return NextResponse.json(enrichedEntries);
}

// POST — Create pipeline entry manually
export async function POST(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  try {
    const body = await req.json();
    const {
      clientId,
      clientName,
      stage,
      stageId,
      pipelineId,
      value,
      procedureName,
      procedureNames: submittedProcedureNames,
      saleItems: submittedSaleItems,
      source,
      assignedTo,
      assignedName,
      notes,
      leadId,
      unit,
      contactPhone,
      socialSource,
      evaluationStartTime,
      evaluationAssigneeUserId,
      evaluationDurationMinutes,
      evaluationClientName,
      evaluationProcedure,
      whatsappConversationId,
      whatsappInstanceId,
      closedAt,
      forceDuplicateName,
      forceDuplicatePhone,
      forceScheduleConflict,
      referral: submittedReferral,
    } = body;

    const requestedEvaluationClientName = Object.hasOwn(body, 'evaluationClientName')
      ? requireAppointmentClientName(evaluationClientName) : null;
    const resolvedClientName = evaluationStartTime
      ? requireAppointmentClientName(requestedEvaluationClientName ?? clientName)
      : typeof clientName === 'string' ? clientName.trim() : '';
    if (!resolvedClientName) {
      return NextResponse.json({ error: 'Informe o nome do negócio' }, { status: 400 });
    }

    const ownerScope = await resolvePipelineOwnerScope(req, guard);
    const ownerAssignedTo = guard.isAdmin ? (assignedTo ?? ownerScope?.ownerUserId ?? null) : guard.userId;
    const ownerAssignedName = guard.isAdmin ? assignedName : guard.userName;
    const targetUnit = guard.createUnit(unit);
    const leadSource = canonicalPipelineSource(source || socialSource);
    const referralAttribution = await resolveReferralAttribution(submittedReferral, targetUnit);
    if (isIndicationSource(leadSource) && !referralAttribution) {
      return NextResponse.json({ error: 'Informe quem indicou este cliente' }, { status: 400 });
    }
    const evaluationSourceInstanceId = evaluationStartTime
      ? await resolveEvaluationGroupSource({
          request: req, unit: targetUnit, instanceId: whatsappInstanceId,
          conversationId: whatsappConversationId, clientPhone: contactPhone,
        })
      : null;
    const placement = await resolvePipelinePlacement({
      unit: targetUnit,
      pipelineId,
      stageId,
      stage: stage || 'novo_lead',
    });
    const effectiveStage = placement.stage;
    const financialClosing = effectiveStage === 'fechado' && crmFinancialSalesEnabled(targetUnit);
    const operationKey = financialClosing && typeof body.saleOperationId === 'string'
      && /^[a-zA-Z0-9_-]{8,120}$/.test(body.saleOperationId)
      ? `${guard.userId}:${body.saleOperationId}`
      : undefined;
    async function findReplay(db: Prisma.TransactionClient) {
      if (!operationKey) return null;
      const prior = await db.crmFinancialSale.findUnique({ where: { operationKey }, include: { deal: true } });
      if (!prior) return null;
      if (prior.voidedAt) throw new CrmFinancialSaleError('Esta venda foi cancelada. Abra um novo fechamento.');
      if (prior.unit !== targetUnit || !(await canAccessPipelineDeal(prior.deal, ownerScope, db))) {
        throw new CrmFinancialSaleError('Esta operação já está vinculada a outra venda.');
      }
      return prior.deal;
    }
    const replay = await findReplay(prisma);
    if (replay) return NextResponse.json(replay);
    async function lockOperation(tx: Prisma.TransactionClient) {
      if (!operationKey) return null;
      // A replay must be resolved before creating a client or modifying the deal.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${operationKey}, 0))`;
      return findReplay(tx);
    }

    const hasSaleItemSubmission = submittedSaleItems !== undefined;
    let normalizedSale = hasSaleItemSubmission
      ? await normalizeSubmittedSaleItems({ database: prisma, unit: targetUnit, submittedItems: submittedSaleItems })
      : null;
    const hasProcedureSubmission = hasSaleItemSubmission || submittedProcedureNames !== undefined || procedureName !== undefined;
    const normalizedProcedureNames = normalizedSale?.procedureNames
      || normalizeProcedureNames(submittedProcedureNames ?? procedureName);
    const normalizedProcedureName = formatProcedureNames(normalizedProcedureNames);
    const hasValue = value !== undefined && value !== null && value !== '';
    const normalizedValue = normalizedSale ? normalizedSale.totalValue : hasValue ? Number(value) : 0;
    const normalizedClosedAt = effectiveStage === 'fechado'
      ? (closedAt ? new Date(closedAt) : new Date())
      : null;
    if (normalizedClosedAt && Number.isNaN(normalizedClosedAt.getTime())) {
      return NextResponse.json({ error: 'Informe uma data de fechamento válida' }, { status: 400 });
    }
    if (effectiveStage === 'fechado') {
      if (!normalizedProcedureName) {
        return NextResponse.json({ error: 'Informe o procedimento fechado' }, { status: 400 });
      }
      if (!Number.isFinite(normalizedValue) || normalizedValue <= 0) {
        return NextResponse.json({ error: 'Informe um valor fechado válido' }, { status: 400 });
      }
    }
    if (isScheduledStage(effectiveStage) && !evaluationStartTime) {
      return NextResponse.json({ error: 'Informe a data e o horário da avaliação' }, { status: 400 });
    }
    if (isScheduledStage(effectiveStage) && evaluationStartTime && !forceScheduleConflict) {
      const conflict = await findEvaluationScheduleConflict({
        unit: targetUnit,
        startTime: evaluationStartTime,
      });
      if (conflict) {
        return scheduleConflictResponse(conflict);
      }
    }

    const hasFullName = resolvedClientName.split(/\s+/).length >= 2;
    if (!clientId && !forceDuplicateName && hasFullName) {
      const duplicateNameCandidates = await prisma.client.findMany({
        where: {
          unit: targetUnit,
          isActive: true,
          name: { equals: resolvedClientName, mode: 'insensitive' },
        },
        select: { id: true, name: true, phone: true, unit: true },
        orderBy: { updatedAt: 'desc' },
        take: 5,
      });

      if (duplicateNameCandidates.length > 0) {
        return NextResponse.json({
          duplicateName: true,
          message: 'Já existe um registro com este nome completo nesta unidade.',
          candidates: duplicateNameCandidates,
        }, { status: 409 });
      }
    }

    const normalizedPhoneKey = phoneLookupKey(contactPhone || resolvedClientName);
    let newFinancialClient: Prisma.ClientUncheckedCreateInput | undefined;
    let resolvedClientId = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : '';

    if (!resolvedClientId) {
      const candidateClients = normalizedPhoneKey && !referralAttribution && forceDuplicatePhone !== true
        ? await prisma.client.findMany({
            where: {
              unit: targetUnit,
              isActive: true,
              phone: { contains: normalizedPhoneKey.slice(-8) },
            },
            orderBy: { updatedAt: 'desc' },
            take: 10,
            select: { id: true, name: true, phone: true, unit: true },
          })
        : [];
      const matchingPhoneClients = referralAttribution && normalizedPhoneKey && forceDuplicatePhone !== true
        ? await prisma.$queryRaw<Array<{ id: string; name: string; phone: string | null; unit: string }>>(Prisma.sql`
            SELECT id, name, phone, unit
            FROM "Client"
            WHERE unit = ${targetUnit} AND "isActive" = TRUE
              AND ${normalizedPhoneKeySql(Prisma.sql`phone`)} = ${normalizedPhoneKey}
            ORDER BY id
            LIMIT 21
          `)
        : candidateClients.filter((client) => phoneLookupKey(client.phone) === normalizedPhoneKey);
      if (referralAttribution && matchingPhoneClients.length > 0 && forceDuplicatePhone !== true) {
        return NextResponse.json({
          referralPhoneCollision: true,
          message: 'Este telefone já está associado a um cadastro. Confirme se é a mesma pessoa antes de continuar.',
          candidates: matchingPhoneClients.map(({ id, name, phone, unit: clientUnit }) => ({ id, name, phone, unit: clientUnit })),
        }, { status: 409 });
      }
      const existingClient = forceDuplicatePhone === true
        ? null
        : matchingPhoneClients[0] || null;
      const clientStage = pipelineToClientStage[effectiveStage] || 'entrada';

      if (existingClient) {
        resolvedClientId = existingClient.id;
      } else {
        const clientData = {
          name: resolvedClientName,
          phone: contactPhone || null,
          unit: targetUnit,
          originUnit: targetUnit,
          stage: clientStage,
          source: referralAttribution && leadSource === NOT_LEAD_SOURCE ? 'indicacao' : leadSource,
          ...(referralAttribution ? {
            manualOnly: true,
            manualOnlyPhoneKey: manualOnlyPhoneKey(contactPhone),
          } : {}),
          notes: notes || null,
          arrivedAt: new Date(),
          userId: ownerAssignedTo || guard.userId,
        };
        if (financialClosing) {
          resolvedClientId = randomUUID();
          newFinancialClient = { ...clientData, id: resolvedClientId };
        } else {
          const createdClient = await prisma.client.create({ data: clientData });
          resolvedClientId = createdClient.id;
        }
      }
    }

    if (referralAttribution) {
      if (resolvedClientId === referralAttribution.referrerClientId) {
        return NextResponse.json({ error: 'O cliente não pode indicar a si mesmo' }, { status: 400 });
      }
      const referredClient = newFinancialClient ?? await prisma.client.findFirst({
        where: { id: resolvedClientId, unit: targetUnit, isActive: true },
        select: { id: true },
      });
      if (!referredClient) return NextResponse.json({ error: 'Cliente não encontrado nesta unidade' }, { status: 404 });

      const priorReferral = await prisma.clientReferral.findUnique({
        where: { idempotencyKey: referralAttribution.idempotencyKey },
      });
      if (priorReferral) {
        const sameAttribution = priorReferral.referredClientId === resolvedClientId
          && priorReferral.referrerClientId === referralAttribution.referrerClientId
          && (referralAttribution.referrerClientId !== null || priorReferral.referrerName === referralAttribution.referrerName);
        if (!sameAttribution || priorReferral.unit !== targetUnit || !priorReferral.salesPipelineId) {
          return NextResponse.json({ error: 'Esta chave já foi usada em outra indicação' }, { status: 409 });
        }
        const priorSale = await prisma.salesPipeline.findFirst({
          where: { id: priorReferral.salesPipelineId, unit: targetUnit },
        });
        if (priorSale && await canAccessPipelineDeal(priorSale, ownerScope)) {
          return NextResponse.json({ ...priorSale, referralReplay: true });
        }
        return unitAccessDeniedResponse();
      }
    }

    const campaignOffer = normalizedSale && !newFinancialClient
      ? await resolveCampaignOfferForClient({
          database: prisma,
          clientId: resolvedClientId,
          unit: targetUnit,
          source: leadSource,
        })
      : null;
    if (normalizedSale) {
      normalizedSale = {
        ...normalizedSale,
        items: classifySaleItemsForCampaign(normalizedSale.items, campaignOffer),
      };
    }

    const duplicateCandidates = await prisma.salesPipeline.findMany({
      where: {
        unit: targetUnit,
        ...(placement.pipelineId ? { pipelineId: placement.pipelineId } : {}),
        OR: [
          { clientId: resolvedClientId },
          ...(contactPhone ? [] : [{ clientName: resolvedClientName }]),
        ],
        closedAt: null,
        lostReason: null,
      },
      orderBy: { updatedAt: 'desc' },
      take: 20,
    });
    const phoneCandidates = contactPhone
      ? await filterDealsByPhone(
          await prisma.salesPipeline.findMany({
            where: {
              unit: targetUnit,
              ...(placement.pipelineId ? { pipelineId: placement.pipelineId } : {}),
              closedAt: null,
              lostReason: null,
            },
            orderBy: { updatedAt: 'desc' },
            take: 2000,
          }),
          contactPhone
        )
      : [];
    const ownerPhoneCandidates = await filterDealsByPipelineOwnerScope(phoneCandidates, ownerScope);
    const ownerDuplicateCandidates = await filterDealsByPipelineOwnerScope(duplicateCandidates, ownerScope);
    const existingEntry = ownerPhoneCandidates[0] || ownerDuplicateCandidates[0] || null;

    if (existingEntry) {
      if (pausesCommercialCallbacks(existingEntry.commercialStatus)) {
        return NextResponse.json({ error: 'Retome o atendimento no funil antes de mover esta oportunidade.' }, { status: 409 });
      }
      const movedToScheduled = didPipelineMoveToScheduled({
        previousStage: existingEntry.stage,
        previousStageId: existingEntry.stageId,
        nextStage: effectiveStage,
        nextStageId: placement.stageId,
      });
      const existingAppointment = evaluationStartTime
        ? (await getPipelineEvaluationAppointments([existingEntry.id])).get(existingEntry.id) || null
        : null;
      const existingProcedureSelections = !hasProcedureSubmission
        ? await getPipelineProcedureSelections(prisma, [existingEntry.id])
        : new Map<string, string[]>();
      const effectiveProcedureNames = hasProcedureSubmission
        ? normalizedProcedureNames
        : existingProcedureSelections.get(existingEntry.id) || [];
      const effectiveProcedureName = formatProcedureNames(effectiveProcedureNames);
      const updated = await prisma.$transaction(async (tx) => {
        const prior = await lockOperation(tx);
        if (prior) return { saved: prior, appointment: null, replay: true };
        if (financialClosing) {
          await tx.$queryRaw`SELECT id FROM "SalesPipeline" WHERE id = ${existingEntry.id} FOR UPDATE`;
          const current = await tx.salesPipeline.findUnique({ where: { id: existingEntry.id }, select: { updatedAt: true, unit: true } });
          if (current?.unit !== targetUnit || current.updatedAt.getTime() !== existingEntry.updatedAt.getTime()) {
            throw new CrmFinancialSaleError('A oportunidade mudou enquanto a venda era registrada. Atualize o Pipeline.');
          }
        }
        const saved = await tx.salesPipeline.update({
          where: { id: existingEntry.id },
          data: {
            clientName: evaluationStartTime ? resolvedClientName : existingEntry.clientName || resolvedClientName,
            stage: effectiveStage,
            stageId: placement.stageId,
            pipelineId: placement.pipelineId,
            value: normalizedSale || hasValue ? normalizedValue : existingEntry.value,
            source: referralAttribution ? existingEntry.source : leadSource ?? existingEntry.source,
            assignedTo: ownerAssignedTo ?? existingEntry.assignedTo,
            assignedName: ownerAssignedName ?? existingEntry.assignedName,
            unit: targetUnit,
            notes: notes ?? existingEntry.notes,
            leadId: leadId ?? existingEntry.leadId,
            ...(normalizedClosedAt ? { closedAt: normalizedClosedAt } : {}),
            ...(normalizedSale ? {
              campaignIdSnapshot: campaignOffer?.campaignId || (referralAttribution ? existingEntry.campaignIdSnapshot : null),
              campaignNameSnapshot: campaignOffer?.campaignName || (referralAttribution ? existingEntry.campaignNameSnapshot : null),
              campaignAttributionSnapshot: campaignOffer?.attribution || (referralAttribution ? existingEntry.campaignAttributionSnapshot : null),
            } : {}),
          },
        });
        if (referralAttribution) await attachReferralToSale(tx, {
          saleId: saved.id,
          referredClientId: saved.clientId,
          unit: saved.unit,
          attribution: referralAttribution,
          registeredByUserId: guard.userId,
          registeredByName: guard.userName || 'Sistema',
        });
        if (evaluationStartTime && saved.clientName !== existingEntry.clientName && saved.clientId) {
          await tx.client.updateMany({ where: { id: saved.clientId, unit: saved.unit }, data: { name: saved.clientName } });
        }
        if (normalizedSale) await replacePipelineSaleItems(tx, saved.id, normalizedSale.items);
        const appointment = evaluationStartTime
          ? await upsertPipelineEvaluationAppointment({
            deal: {
              id: saved.id,
              clientName: saved.clientName,
              unit: saved.unit,
              notes: saved.notes,
            },
            clientPhone: contactPhone || resolvedClientName,
            startTime: evaluationStartTime,
            assigneeUserId: evaluationAssigneeUserId,
            durationMinutes: evaluationDurationMinutes,
            evaluationProcedure,
            sourceInstanceId: evaluationSourceInstanceId,
          }, tx)
          : null;
        if (movedToScheduled) {
          await recordPipelineScheduledStageEvent(tx, {
            dealId: saved.id,
            clientName: saved.clientName,
            unit: saved.unit,
            userName: guard.userName || ownerAssignedName || 'Sistema',
          });
        }

        if (hasProcedureSubmission && normalizedProcedureNames.length > 0) {
          await recordPipelineProcedureAudit(tx, {
            dealId: saved.id,
            procedureNames: normalizedProcedureNames,
            userName: guard.userName || ownerAssignedName || 'Sistema',
            unit: saved.unit,
            saleValue: normalizedSale || hasValue ? normalizedValue : Number(saved.value || 0),
            stage: effectiveStage,
            clientName: saved.clientName,
            source: 'pipeline-post',
          });
        }

        if (effectiveStage === 'fechado') {
          await saveCrmFinancialSale(tx, saved, {
            procedures: effectiveProcedureNames,
            soldAt: normalizedClosedAt,
            actor: guard.userName,
            operationKey,
          });
          await suppressWhatsAppCallbacksForClosedPackage({
            db: tx,
            clientId: saved.clientId,
            unit: saved.unit,
          });
        }

        return { saved, appointment };
      });
      if (updated.replay) return NextResponse.json(updated.saved);
      dispatchGroupNoticeAfterCommit(updated.appointment?.evaluationGroupNoticeId);

      const clientStage = pipelineToClientStage[effectiveStage];
      if (clientStage && !financialClosing) {
        await prisma.client.update({
          where: { id: updated.saved.clientId },
          data: { stage: clientStage, unit: targetUnit },
        }).catch(() => { /* client may not exist */ });
      }

      const scheduleConfirmation = movedToScheduled && updated.appointment
        ? await sendEvaluationScheduleConfirmation({
            request: req,
            unit: updated.saved.unit,
            instanceId: whatsappInstanceId,
            conversationId: whatsappConversationId,
            clientName: updated.saved.clientName,
            clientPhone: contactPhone,
            appointmentId: updated.appointment.id,
            startTime: updated.appointment.startTime,
          })
        : { status: 'not_applicable' as const };
      const rescheduleNotification = (
        !movedToScheduled
        && existingAppointment
        && updated.appointment
        && existingAppointment.startTime.getTime() !== updated.appointment.startTime.getTime()
      )
        ? await sendEvaluationRescheduleNotification({
            unit: updated.saved.unit,
            appointmentId: updated.appointment.id,
            clientName: updated.saved.clientName,
            clientPhone: contactPhone || existingAppointment.clientPhone,
            previousStartTime: existingAppointment.startTime,
            startTime: updated.appointment.startTime,
            createdBy: guard.userName || ownerAssignedName || 'Sistema',
          })
        : { status: 'not_applicable' as const };

      return NextResponse.json({
        ...updated.saved,
        ...(updated.appointment ? {
          evaluationAppointmentId: updated.appointment.id,
          evaluationProcedure: updated.appointment.evaluationProcedure,
        } : {}),
        procedureNames: effectiveProcedureNames,
        procedureName: effectiveProcedureName || null,
        scheduleConfirmation,
        rescheduleNotification,
      });
    }

    const entry = await prisma.$transaction(async (tx) => {
      const prior = await lockOperation(tx);
      if (prior) return { saved: prior, appointment: null, replay: true };
      if (newFinancialClient) await tx.client.create({ data: newFinancialClient });
      const saved = await tx.salesPipeline.create({
        data: {
          clientId: resolvedClientId,
          clientName: resolvedClientName,
          stage: effectiveStage,
          stageId: placement.stageId, pipelineId: placement.pipelineId,
          value: normalizedValue,
          source: leadSource,
          assignedTo: ownerAssignedTo,
          assignedName: ownerAssignedName,
          unit: targetUnit,
          notes, leadId,
          closedAt: normalizedClosedAt,
          campaignIdSnapshot: campaignOffer?.campaignId || null,
          campaignNameSnapshot: campaignOffer?.campaignName || null,
          campaignAttributionSnapshot: campaignOffer?.attribution || null,
        },
      });
      if (referralAttribution) await attachReferralToSale(tx, {
        saleId: saved.id,
        referredClientId: saved.clientId,
        unit: saved.unit,
        attribution: referralAttribution,
        registeredByUserId: guard.userId,
        registeredByName: guard.userName || 'Sistema',
      });
      if (normalizedSale) await replacePipelineSaleItems(tx, saved.id, normalizedSale.items);
      const appointment = evaluationStartTime
        ? await upsertPipelineEvaluationAppointment({
          deal: {
            id: saved.id,
            clientName: saved.clientName,
            unit: saved.unit,
            notes: saved.notes,
          },
          clientPhone: contactPhone || resolvedClientName,
          startTime: evaluationStartTime,
          assigneeUserId: evaluationAssigneeUserId,
          durationMinutes: evaluationDurationMinutes,
          evaluationProcedure,
          sourceInstanceId: evaluationSourceInstanceId,
        }, tx)
        : null;
      if (isScheduledStage(effectiveStage)) {
        await recordPipelineScheduledStageEvent(tx, {
          dealId: saved.id,
          clientName: saved.clientName,
          unit: saved.unit,
          userName: guard.userName || ownerAssignedName || 'Sistema',
        });
      }

      if (normalizedProcedureName) {
        await recordPipelineProcedureAudit(tx, {
          dealId: saved.id,
          procedureNames: normalizedProcedureNames,
          userName: guard.userName || ownerAssignedName || 'Sistema',
          unit: saved.unit,
          saleValue: normalizedValue,
          stage: effectiveStage,
          clientName: saved.clientName,
          source: 'pipeline-post',
        });
      }

      if (effectiveStage === 'fechado') {
        await saveCrmFinancialSale(tx, saved, {
          procedures: normalizedProcedureNames,
          soldAt: normalizedClosedAt,
          actor: guard.userName,
          operationKey,
        });
        await suppressWhatsAppCallbacksForClosedPackage({
          db: tx,
          clientId: saved.clientId,
          unit: saved.unit,
        });
      }

      return { saved, appointment };
    });
    if (entry.replay) return NextResponse.json(entry.saved);
    dispatchGroupNoticeAfterCommit(entry.appointment?.evaluationGroupNoticeId);

    const clientStage = pipelineToClientStage[effectiveStage];
    if (clientStage && !financialClosing) {
      await prisma.client.update({
        where: { id: resolvedClientId },
        data: { stage: clientStage },
      }).catch(() => { /* client may not exist */ });
    }

    const scheduleConfirmation = isScheduledStage(effectiveStage) && entry.appointment
      ? await sendEvaluationScheduleConfirmation({
          request: req,
          unit: entry.saved.unit,
          instanceId: whatsappInstanceId,
          conversationId: whatsappConversationId,
          clientName: entry.saved.clientName,
          clientPhone: contactPhone,
          appointmentId: entry.appointment.id,
          startTime: entry.appointment.startTime,
        })
      : { status: 'not_applicable' as const };

    return NextResponse.json({
      ...entry.saved,
      ...(entry.appointment ? {
        evaluationAppointmentId: entry.appointment.id,
        evaluationProcedure: entry.appointment.evaluationProcedure,
      } : {}),
      procedureNames: normalizedProcedureNames,
      procedureName: normalizedProcedureName || null,
      scheduleConfirmation,
      rescheduleNotification: { status: 'not_applicable' as const },
    }, { status: 201 });
  } catch (error) {
    if (error instanceof ReferralValidationError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof ReferralConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof AppointmentClientNameError) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    if (error instanceof EvaluationSchedulingError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof CrmFinancialSaleError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof SaleItemValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('[Pipeline] Create error:', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

// PUT — Update pipeline entry
export async function PUT(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  try {
    const body = await req.json();
    const {
      id,
      stage,
      stageId,
      pipelineId,
      assignedTo,
      assignedName,
      value,
      procedureName,
      procedureNames: submittedProcedureNames,
      saleItems: submittedSaleItems,
      notes,
      lostReason,
      closedAt,
      evaluationStartTime,
      evaluationAssigneeUserId,
      evaluationDurationMinutes,
      evaluationClientName,
      evaluationProcedure,
      contactPhone,
      whatsappConversationId,
      whatsappInstanceId,
      forceScheduleConflict,
      referral: submittedReferral,
    } = body;
    if (!id) return NextResponse.json({ error: 'ID required' }, { status: 400 });

    // UNIT GUARD: Validate record belongs to user's unit
    const existing = await prisma.salesPipeline.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ error: 'Não encontrado' }, { status: 404 });
    try { guard.enforceUnit(existing.unit); } catch (e) {
      if (e instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
      throw e;
    }
    const referralAttribution = await resolveReferralAttribution(submittedReferral, existing.unit);
    const ownerScope = await resolvePipelineOwnerScope(req, guard);
    const existingClient = existing.clientId
      ? await prisma.client.findUnique({
          where: { id: existing.clientId },
          select: { phone: true },
        })
      : null;
    const existingPhoneKey = phoneLookupKey(existingClient?.phone || existing.clientName);
    const visibleViaHandoff = isDealVisibleViaPipelineHandoff(existing, ownerScope, existingPhoneKey);
    if (!(await canAccessPipelineDeal(existing, ownerScope))) {
      return unitAccessDeniedResponse();
    }
    const requestedEvaluationClientName = Object.hasOwn(body, 'evaluationClientName')
      ? requireAppointmentClientName(evaluationClientName) : null;
    if (evaluationStartTime) requireAppointmentClientName(requestedEvaluationClientName ?? existing.clientName);
    const evaluationSourceInstanceId = evaluationStartTime
      ? await resolveEvaluationGroupSource({
          request: req, unit: existing.unit, instanceId: whatsappInstanceId,
          conversationId: whatsappConversationId, clientPhone: existingClient?.phone || contactPhone,
        })
      : null;

    if (body.commercial !== undefined) {
      const updated = await saveCommercialClassification({ req, guard, existing, phone: existingClient?.phone || null,
        draft: body.commercial, expectedUpdatedAt: body.expectedUpdatedAt });
      return NextResponse.json(updated);
    }
    if (pausesCommercialCallbacks(existing.commercialStatus) && (stage !== undefined || stageId !== undefined)) {
      return NextResponse.json({ error: 'Retome o atendimento pela classificação comercial antes de mover este negócio' }, { status: 409 });
    }

    // Mantém a string `stage` em sincronia com o `stageId`: quando a UI move o
    // lead enviando só o stageId (ex.: seletor do chat), derivamos a etapa pelo
    // nome do PipelineStage. Sem isso, a string `stage` ficava congelada e
    // contagens (deals abertos), Client.stage, closedAt e log saíam errados.
    let effectiveStage: string | undefined = stage;
    let inferredPipelineId: string | null | undefined;
    if (stageId) {
      const ps = await prisma.pipelineStage.findUnique({
        where: { id: stageId },
        select: { name: true, pipelineId: true },
      });
      if (ps?.name && effectiveStage === undefined) effectiveStage = stageKeyFromName(ps.name);
      inferredPipelineId = ps?.pipelineId;
    }
    const isDiscard = isDiscardStage(effectiveStage);
    const isClosing = effectiveStage === 'fechado' || isDiscard;
    const isMovingToScheduled = didPipelineMoveToScheduled({
      previousStage: existing.stage,
      previousStageId: existing.stageId,
      nextStage: effectiveStage,
      nextStageId: stageId === undefined ? existing.stageId : stageId,
    });
    if (isMovingToScheduled && !evaluationStartTime) {
      return NextResponse.json({ error: 'Informe a data e o horário da avaliação' }, { status: 400 });
    }
    if (evaluationStartTime && !forceScheduleConflict) {
      const conflict = await findEvaluationScheduleConflict({
        unit: existing.unit,
        startTime: evaluationStartTime,
        excludePipelineDealId: existing.id,
      });
      if (conflict) {
        return scheduleConflictResponse(conflict);
      }
    }

    const hasSaleItemSubmission = submittedSaleItems !== undefined;
    let normalizedSale = hasSaleItemSubmission
      ? await normalizeSubmittedSaleItems({ database: prisma, unit: existing.unit, submittedItems: submittedSaleItems })
      : null;
    const campaignOffer = normalizedSale
      ? await resolveCampaignOfferForClient({
          database: prisma,
          clientId: existing.clientId,
          unit: existing.unit,
          source: existing.source,
        })
      : null;
    if (normalizedSale) {
      normalizedSale = {
        ...normalizedSale,
        items: classifySaleItemsForCampaign(normalizedSale.items, campaignOffer),
      };
    }
    const hasProcedureSubmission = hasSaleItemSubmission || submittedProcedureNames !== undefined || procedureName !== undefined;
    const normalizedProcedureNames = normalizedSale?.procedureNames
      || normalizeProcedureNames(submittedProcedureNames ?? procedureName);
    const targetStage = effectiveStage ?? existing.stage;
    const existingProcedureSelections = !hasProcedureSubmission
      ? await getPipelineProcedureSelections(prisma, [existing.id])
      : new Map<string, string[]>();
    const nextProcedureNames = hasProcedureSubmission
      ? normalizedProcedureNames
      : existingProcedureSelections.get(existing.id) || [];
    const nextProcedureName = formatProcedureNames(nextProcedureNames);
    const nextValue = normalizedSale
      ? normalizedSale.totalValue
      : value !== undefined ? Number(value) : Number(existing.value || 0);
    const isClosingAction =
      targetStage === 'fechado' &&
      (effectiveStage === 'fechado' || value !== undefined || hasProcedureSubmission);
    const existingReferral = referralAttribution || (isClosingAction && isIndicationSource(existing.source || ''))
      ? await prisma.clientReferral.findUnique({ where: { salesPipelineId: existing.id } })
      : null;
    if (isClosingAction && isIndicationSource(existing.source || '') && !existingReferral && !referralAttribution) {
      return NextResponse.json({ error: 'Informe quem indicou este cliente antes de fechar a venda' }, { status: 400 });
    }
    if (referralAttribution) {
      if (existing.clientId === referralAttribution.referrerClientId) {
        return NextResponse.json({ error: 'O cliente não pode indicar a si mesmo' }, { status: 400 });
      }
      const referredClient = await prisma.client.findFirst({
        where: { id: existing.clientId, unit: existing.unit },
        select: { id: true },
      });
      if (!referredClient) return NextResponse.json({ error: 'Cliente não encontrado nesta unidade' }, { status: 404 });
    }
    if (isClosingAction && !nextProcedureName) {
      return NextResponse.json({ error: 'Informe o procedimento fechado' }, { status: 400 });
    }
    if (isClosingAction && (!Number.isFinite(nextValue) || nextValue <= 0)) {
      return NextResponse.json({ error: 'Informe um valor fechado válido' }, { status: 400 });
    }

    const submittedCloseDate = closedAt ? new Date(closedAt) : null;
    if (crmFinancialSalesEnabled(existing.unit) && submittedCloseDate && !Number.isFinite(+submittedCloseDate)) {
      return NextResponse.json({ error: 'Informe uma data de fechamento válida' }, { status: 400 });
    }

    const shouldLoadExistingAppointment = Boolean(
      evaluationStartTime || requestedEvaluationClientName || (isClosing && targetStage === 'fechado' && !closedAt),
    );
    const existingAppointment = shouldLoadExistingAppointment
      ? (await getPipelineEvaluationAppointments([existing.id])).get(existing.id) || null
      : null;
    const scheduledClosingDate = isClosing && targetStage === 'fechado' && !closedAt
      ? existingAppointment?.startTime || null
      : null;

    const data: Record<string, unknown> = {};
    if (requestedEvaluationClientName) data.clientName = requestedEvaluationClientName;
    if (effectiveStage !== undefined) {
      data.stage = effectiveStage;
      if (existing.commercialStatus === 'no_response' && effectiveStage !== existing.stage && !isDiscard) {
        data.commercialStatus = 'active';
        data.commercialReason = null;
        data.nextContactAt = null;
      }
      if (isDiscard && !existing.lostReason && (typeof lostReason !== 'string' || !lostReason.trim())) {
        return NextResponse.json({ error: 'Informe o motivo do encerramento' }, { status: 400 });
      }
      if (isClosing) data.closedAt = closedAt ? new Date(closedAt) : scheduledClosingDate || new Date();
      if (isDiscard && lostReason === undefined && !existing.lostReason) {
        data.lostReason = 'Encerrado sem motivo informado';
      }
      if (effectiveStage === 'fechado' && lostReason === undefined) {
        data.lostReason = null;
      }
      if (!isClosing) {
        data.closedAt = null;
        if (lostReason === undefined) data.lostReason = null;
      }
    }
    if (stageId !== undefined) data.stageId = stageId;
    if (pipelineId !== undefined && pipelineId !== null) data.pipelineId = pipelineId;
    else if (inferredPipelineId) data.pipelineId = inferredPipelineId;
    else if (pipelineId === null) data.pipelineId = null;
    if (guard.isAdmin && assignedTo !== undefined) data.assignedTo = assignedTo;
    if (guard.isAdmin && assignedName !== undefined) data.assignedName = assignedName;
    if (!guard.isAdmin && visibleViaHandoff && effectiveStage && effectiveStage !== existing.stage) {
      data.assignedTo = ownerScope?.ownerUserId || guard.userId;
      data.assignedName = guard.userName;
    }
    if (value !== undefined || normalizedSale) data.value = nextValue;
    if (notes !== undefined) data.notes = notes;
    if (closedAt !== undefined && !isClosing) data.closedAt = closedAt ? new Date(closedAt) : null;
    if (lostReason !== undefined) data.lostReason = lostReason;
    if (normalizedSale) {
      data.campaignIdSnapshot = campaignOffer?.campaignId || null;
      data.campaignNameSnapshot = campaignOffer?.campaignName || null;
      data.campaignAttributionSnapshot = campaignOffer?.attribution || null;
    }

    const affectsFinancialSale = crmFinancialSalesEnabled(existing.unit)
      && (isClosingAction || existing.stage === 'fechado' && targetStage !== 'fechado' || existing.stage === 'fechado' && closedAt !== undefined);
    const updated = await prisma.$transaction(async (tx) => {
      if (affectsFinancialSale) {
        await tx.$queryRaw`SELECT id FROM "SalesPipeline" WHERE id = ${id} FOR UPDATE`;
        const current = await tx.salesPipeline.findUnique({ where: { id }, select: { unit: true, updatedAt: true } });
        if (current?.unit !== existing.unit || current.updatedAt.getTime() !== existing.updatedAt.getTime()) {
          throw new CrmFinancialSaleError('A oportunidade foi atualizada. Reabra o fechamento para revisar os valores.');
        }
        if (existing.stage === 'fechado' && targetStage !== 'fechado' && !isDiscard
          && await tx.crmFinancialSale.findFirst({ where: { pipelineDealId: id, voidedAt: null }, select: { pipelineDealId: true } })) {
          throw new CrmFinancialSaleError('Cancele a venda no CRM antes de reabrir a oportunidade.');
        }
      }
      const saved = await tx.salesPipeline.update({ where: { id }, data });
      if (referralAttribution) await attachReferralToSale(tx, {
        saleId: saved.id,
        referredClientId: saved.clientId,
        unit: saved.unit,
        attribution: referralAttribution,
        registeredByUserId: guard.userId,
        registeredByName: guard.userName || 'Sistema',
      });
      if (requestedEvaluationClientName && requestedEvaluationClientName !== existing.clientName && saved.clientId) {
        await tx.client.updateMany({ where: { id: saved.clientId, unit: saved.unit }, data: { name: requestedEvaluationClientName } });
      }
      if (normalizedSale) await replacePipelineSaleItems(tx, saved.id, normalizedSale.items);
      if (requestedEvaluationClientName && !evaluationStartTime && existingAppointment) {
        await tx.agendamento.updateMany({ where: { id: existingAppointment.id, unit: saved.unit },
          data: { clientName: requestedEvaluationClientName } });
      }
      const appointment = evaluationStartTime
        ? await upsertPipelineEvaluationAppointment({
          deal: {
            id: saved.id,
            clientName: saved.clientName,
            unit: saved.unit,
            notes: saved.notes,
          },
          clientPhone: existingClient?.phone || contactPhone || existing.clientName,
          startTime: evaluationStartTime,
          assigneeUserId: evaluationAssigneeUserId,
          durationMinutes: evaluationDurationMinutes,
          evaluationProcedure,
          sourceInstanceId: evaluationSourceInstanceId,
        }, tx)
        : null;
      if (isMovingToScheduled) {
        await recordPipelineScheduledStageEvent(tx, {
          dealId: saved.id,
          clientName: saved.clientName,
          unit: saved.unit,
          userName: guard.userName || assignedName || 'Sistema',
        });
      }

      if (hasProcedureSubmission && normalizedProcedureNames.length > 0) {
        await recordPipelineProcedureAudit(tx, {
          dealId: saved.id,
          procedureNames: normalizedProcedureNames,
          userName: guard.userName || assignedName || 'Sistema',
          unit: saved.unit,
          saleValue: nextValue,
          stage: targetStage,
          clientName: saved.clientName,
          source: 'pipeline-put',
        });
      }

      if (effectiveStage) {
        await tx.auditLog.create({
          data: {
            userName: guard.userName || assignedName || 'Sistema',
            action: 'update', entity: 'pipeline', entityId: id,
            details: `Oportunidade "${saved.clientName}" movida para estágio: ${effectiveStage}`,
            unit: saved.unit,
          },
        });
      }

      if (affectsFinancialSale && saved.stage === 'fechado') {
        const saleDateChanged = submittedCloseDate && (
          existing.stage !== 'fechado' || !existing.closedAt
          || saoPauloDateKey(submittedCloseDate) !== saoPauloDateKey(existing.closedAt)
        );
        await saveCrmFinancialSale(tx, saved, {
          procedures: nextProcedureNames,
          alreadyClosed: existing.stage === 'fechado',
          soldAt: saleDateChanged ? submittedCloseDate : undefined,
          actor: guard.userName,
        });
      } else if (affectsFinancialSale) {
        await voidCrmFinancialSale(tx, saved, guard.userName);
      }

      if (targetStage === 'fechado') {
        await suppressWhatsAppCallbacksForClosedPackage({
          db: tx,
          clientId: saved.clientId,
          unit: saved.unit,
        });
      }

      return { saved, appointment };
    });
    dispatchGroupNoticeAfterCommit(updated.appointment?.evaluationGroupNoticeId);

    // ── Sync Client stage when pipeline moves ──
    if (effectiveStage && existing.clientId && !(affectsFinancialSale && updated.saved.stage === 'fechado')) {
      const clientStage = pipelineToClientStage[effectiveStage];
      if (clientStage) {
        await prisma.client.update({
          where: { id: existing.clientId },
          data: { stage: clientStage },
        }).catch(() => { /* client may not exist */ });
      }
    }

    const scheduleConfirmation = isMovingToScheduled && updated.appointment
      ? await sendEvaluationScheduleConfirmation({
          request: req,
          unit: updated.saved.unit,
          instanceId: whatsappInstanceId,
          conversationId: whatsappConversationId,
          clientName: updated.saved.clientName,
          clientPhone: existingClient?.phone || contactPhone,
          appointmentId: updated.appointment.id,
          startTime: updated.appointment.startTime,
        })
      : { status: 'not_applicable' as const };
    const rescheduleNotification = (
      !isMovingToScheduled
      && existingAppointment
      && updated.appointment
      && existingAppointment.startTime.getTime() !== updated.appointment.startTime.getTime()
    )
      ? await sendEvaluationRescheduleNotification({
          unit: updated.saved.unit,
          appointmentId: updated.appointment.id,
          clientName: updated.saved.clientName,
          clientPhone: existingClient?.phone || contactPhone || existingAppointment.clientPhone,
          previousStartTime: existingAppointment.startTime,
          startTime: updated.appointment.startTime,
          createdBy: guard.userName || assignedName || 'Sistema',
        })
      : { status: 'not_applicable' as const };

    return NextResponse.json({
      ...updated.saved,
      ...(updated.appointment ? {
        evaluationAppointmentId: updated.appointment.id,
        evaluationProcedure: updated.appointment.evaluationProcedure,
      } : {}),
      procedureNames: nextProcedureNames,
      procedureName: nextProcedureName || null,
      scheduleConfirmation,
      rescheduleNotification,
    });
  } catch (error) {
    if (error instanceof AppointmentClientNameError) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    if (error instanceof ReferralValidationError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof ReferralConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof CommercialError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof EvaluationSchedulingError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof CrmFinancialSaleError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof SaleItemValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('[Pipeline] Update error:', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

// DELETE — Remove pipeline entry
export async function DELETE(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'ID required' }, { status: 400 });

  const existing = await prisma.salesPipeline.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: 'Não encontrado' }, { status: 404 });
  try { guard.enforceUnit(existing.unit); } catch (e) {
    if (e instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
    throw e;
  }
  const ownerScope = await resolvePipelineOwnerScope(req, guard);
  if (!(await canAccessPipelineDeal(existing, ownerScope))) {
    return unitAccessDeniedResponse();
  }

  const removed = await prisma.$transaction(async (tx) => {
    if (crmFinancialSalesEnabled(existing.unit)) {
      await tx.$queryRaw`SELECT id FROM "SalesPipeline" WHERE id = ${id} FOR UPDATE`;
      if (await tx.crmFinancialSale.findUnique({ where: { pipelineDealId: id }, select: { pipelineDealId: true } })) {
        return false;
      }
    }
    const holds = await tx.pipelineCommercialHold.findMany({ where: { dealId: id }, select: { conversationId: true } });
    const ids = holds.map((hold) => hold.conversationId);
    if (ids.length) await tx.$queryRaw`SELECT id FROM "WhatsAppConversation" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    // Só a pausa deste negócio é retirada; pausas de outros negócios permanecem.
    await tx.salesPipeline.delete({ where: { id } });
    await refreshCommercialPauses(tx, ids);
    return true;
  });
  if (!removed) return NextResponse.json({ error: "Esta venda está no financeiro. Ajuste ou cancele o fechamento pelo CRM." }, { status: 409 });

  // Reset client stage to 'entrada' when pipeline entry is removed
  if (existing.clientId) {
    await prisma.client.update({
      where: { id: existing.clientId },
      data: { stage: 'entrada' },
    }).catch(() => { /* client may not exist */ });
  }

  return NextResponse.json({ success: true });
}
