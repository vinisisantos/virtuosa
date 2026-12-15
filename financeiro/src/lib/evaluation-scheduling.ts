import { scheduledEvaluationStatus } from "@/lib/sbc-evaluation-eve";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { evaluationScheduleMinuteRange } from "@/lib/evaluation-schedule-conflict";
import { isConfirmedEvaluationStatus } from "@/lib/evaluation-status";
import { requireAppointmentClientName } from "@/lib/appointment-client-name";
import { getEvaluationGroupUnitConfig } from "@/lib/whatsapp/evaluation-group-notice-config";
import { isAdminRole } from "@/lib/role-access";
import { normalizeEvaluationProcedure, usesEvaluationProcedure } from "@/lib/evaluation-procedure";
import { enqueueEvaluationGroupNotice, enqueueEvaluationGroupStatusNotice } from "@/lib/whatsapp/evaluation-group-notice";

const UNIT_PERMISSION_KEY: Record<string, string> = {
  Osasco: "unitOsasco",
  SBC: "unitSBC",
  Barueri: "unitBarueri",
};

const ASSIGNEE_COLORS = ["#8b5cf6", "#06b6d4", "#10b981", "#f59e0b", "#ef4444", "#ec4899"];

type UserLike = {
  id: string;
  name: string;
  email?: string | null;
  role?: string | null;
  unit?: string | null;
  permissions?: unknown;
};

type PipelineDealLike = {
  id: string;
  clientName: string;
  unit: string;
  notes?: string | null;
};

type EvaluationSchedulingDatabase = Pick<
  Prisma.TransactionClient,
  "user" | "profissional" | "agendamento" | "appSetting" | "whatsAppEvaluationGroupNotice"
>;
type EvaluationAppointmentTransaction = EvaluationSchedulingDatabase & Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;

export class EvaluationSchedulingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvaluationSchedulingError";
  }
}

export function pipelineEvaluationMarker(dealId: string) {
  return `[pipelineDealId:${dealId}]`;
}

export function getPipelineDealIdFromEvaluationNotes(notes?: string | null) {
  return notes?.match(/\[pipelineDealId:([^\]]+)\]/)?.[1] || null;
}

export function evaluationAssignedUserMarker(userId: string) {
  return `[assignedUserId:${userId}]`;
}

export function getEvaluationAssignedUserIdFromNotes(notes?: string | null) {
  return notes?.match(/\[assignedUserId:([^\]]+)\]/)?.[1] || null;
}

export function normalizeEvaluationText(value?: string | null): string {
  return (value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

function permissionsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function userCanUseEvaluationUnit(user: UserLike, unit: string) {
  const permissions = permissionsRecord(user.permissions);
  const key = UNIT_PERMISSION_KEY[unit];
  return (
    user.unit === unit ||
    permissions.admin === true ||
    permissions.multiUnit === true ||
    (!!key && permissions[key] === true)
  );
}

export function userCanReceiveEvaluation(user: UserLike, unit: string) {
  const permissions = permissionsRecord(user.permissions);
  const canAccessCrm =
    isAdminRole(user.role) ||
    permissions.admin === true ||
    permissions.crm === true;

  return canAccessCrm && userCanUseEvaluationUnit(user, unit);
}

function userMatchesName(user: UserLike, token: string) {
  const normalizedToken = normalizeEvaluationText(token);
  return (
    normalizeEvaluationText(user.name).includes(normalizedToken) ||
    normalizeEvaluationText(user.email).includes(normalizedToken)
  );
}

export async function getEvaluationAssigneeUsers(
  unit: string,
  database: EvaluationSchedulingDatabase = prisma,
) {
  const users = await database.user.findMany({
    where: { isActive: true },
    select: { id: true, name: true, email: true, role: true, unit: true, permissions: true },
    orderBy: { name: "asc" },
  });

  return users.filter((user) => userCanReceiveEvaluation(user, unit));
}

export async function resolveEvaluationAssignee(
  unit: string,
  assigneeUserId?: string | null,
  database: EvaluationSchedulingDatabase = prisma,
) {
  if (assigneeUserId) {
    const user = await database.user.findFirst({
      where: { id: assigneeUserId, isActive: true },
      select: { id: true, name: true, email: true, role: true, unit: true, permissions: true },
    });
    if (!user || !userCanReceiveEvaluation(user, unit)) {
      throw new EvaluationSchedulingError("Responsável inválido para esta unidade");
    }
    return user;
  }

  if (unit === "Osasco") {
    const assignees = await getEvaluationAssigneeUsers(unit, database);
    const larissa = assignees.find((user) => userMatchesName(user, "larissa"));
    if (larissa) return larissa;
  }

  throw new EvaluationSchedulingError("Selecione a responsável pela avaliação");
}

export function replaceEvaluationAssignedUserMarker(notes: string | null | undefined, userId: string) {
  const notesWithoutAssignment = (notes || "")
    .replace(/\n?\[assignedUserId:[^\]]+\]/g, "")
    .trim();

  return [notesWithoutAssignment, evaluationAssignedUserMarker(userId)]
    .filter(Boolean)
    .join("\n");
}

export async function ensureProfessionalForEvaluationUser(
  user: UserLike,
  unit: string,
  database: EvaluationSchedulingDatabase = prisma,
) {
  const existing = await database.profissional.findFirst({
    where: { unit, isActive: true, name: { equals: user.name, mode: "insensitive" } },
  });
  if (existing) return existing;

  return database.profissional.create({
    data: {
      name: user.name,
      unit,
      color: ASSIGNEE_COLORS[Math.floor(Math.random() * ASSIGNEE_COLORS.length)],
    },
  });
}

export async function upsertPipelineEvaluationAppointment(params: {
  deal: PipelineDealLike;
  clientPhone?: string | null;
  startTime: string | Date;
  assigneeUserId?: string | null;
  durationMinutes?: number | null;
  evaluationProcedure?: unknown;
  sourceInstanceId?: string | null;
  rejectExistingAppointment?: boolean;
  previousNoShowId?: string;
}, database: EvaluationAppointmentTransaction) {
  const startTime = new Date(params.startTime);
  if (Number.isNaN(startTime.getTime())) {
    throw new EvaluationSchedulingError("Data da avaliação inválida");
  }

  const assignee = await resolveEvaluationAssignee(
    params.deal.unit,
    params.assigneeUserId,
    database,
  );
  const profissional = await ensureProfessionalForEvaluationUser(
    assignee,
    params.deal.unit,
    database,
  );
  const requestedDuration = Number(params.durationMinutes || 60);
  const durationMinutes = Number.isFinite(requestedDuration)
    ? Math.max(15, requestedDuration)
    : 60;
  const endTime = new Date(startTime.getTime() + durationMinutes * 60 * 1000);
  const marker = pipelineEvaluationMarker(params.deal.id);
  const assignedMarker = evaluationAssignedUserMarker(assignee.id);

  if (usesEvaluationProcedure(params.deal.unit, params.sourceInstanceId)) {
    // A transação mantém o bloqueio até o commit: dois cliques não criam duas avaliações/avisos.
    await database.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'evaluation-group:' + params.deal.id}))`;
  }
  let existing = await database.agendamento.findFirst({
    where: {
      unit: params.deal.unit,
      procedimento: { contains: "avalia", mode: "insensitive" },
      notes: { contains: marker },
      ...(params.deal.unit === "SBC" && params.rejectExistingAppointment && params.previousNoShowId
        ? { NOT: { id: params.previousNoShowId, status: "nao_compareceu", endTime: { lt: startTime } } }
        : {}),
    },
    orderBy: { updatedAt: "desc" },
  });
  if (existing && params.rejectExistingAppointment) {
    throw new EvaluationSchedulingError("Já existe uma avaliação vinculada a esta oportunidade. Confira a agenda.");
  }

  const scheduleChanged = !existing || existing.startTime.getTime() !== startTime.getTime();
  const nameChanged = existing && params.deal.clientName !== existing.clientName;
  const clientName = scheduleChanged || nameChanged
    ? requireAppointmentClientName(params.deal.clientName)
    : params.deal.clientName;
  const evaluationProcedure = normalizeEvaluationProcedure(params.evaluationProcedure);
  if (!existing && usesEvaluationProcedure(params.deal.unit, params.sourceInstanceId) && !evaluationProcedure) {
    throw new EvaluationSchedulingError("Informe o procedimento de interesse da nova avaliação");
  }

  const notes = [
    "Origem: Pipeline CRM",
    marker,
    assignedMarker,
    params.deal.notes ? `Observações do negócio: ${params.deal.notes}` : null,
  ].filter(Boolean).join("\n");

  const data = {
    clientName,
    clientPhone: params.clientPhone || null,
    procedimento: "Avaliação",
    ...(evaluationProcedure ? { evaluationProcedure } : {}),
    profissionalId: profissional.id,
    unit: params.deal.unit,
    startTime,
    endTime,
    notes,
  };

  if (existing) {
    if (getEvaluationGroupUnitConfig(params.deal.unit)) {
      // O lock por negócio não cobre edições concorrentes feitas diretamente na Agenda.
      const rows = await database.$queryRaw<Pick<typeof existing, "id" | "unit" | "clientName" | "startTime" | "status" | "updatedAt">[]>`
        SELECT id, unit, "clientName", "startTime", status, "updatedAt" FROM "Agendamento" WHERE id = ${existing.id} FOR UPDATE`;
      if (!rows[0] || rows[0].unit !== params.deal.unit) throw new EvaluationSchedulingError("Avaliação alterada; atualize a agenda antes de tentar novamente");
      existing = { ...existing, ...rows[0] };
    }
    const scheduleChanged = existing.startTime.getTime() !== startTime.getTime();
    if (scheduleChanged || params.deal.clientName !== existing.clientName) {
      data.clientName = requireAppointmentClientName(params.deal.clientName);
    }
    const appointment = await database.agendamento.update({
      where: { id: existing.id },
      data: {
        ...data,
        ...(scheduleChanged && (data.unit === "SBC" || isConfirmedEvaluationStatus(existing.status))
          ? { status: scheduledEvaluationStatus(data.unit, data.procedimento, startTime, isConfirmedEvaluationStatus(existing.status) ? "pendente" : existing.status) }
          : {}),
      },
      include: { profissional: true },
    });
    const groupNotice = scheduleChanged ? await enqueueEvaluationGroupStatusNotice(database, {
      appointment, previousStatus: existing.status, previousStartTime: existing.startTime,
    }) : null;
    return { ...appointment, rescheduledFrom: scheduleChanged ? existing.startTime : null,
      evaluationGroupNoticeId: groupNotice?.status === "queued" ? groupNotice.noticeId : null };
  }

  const appointment = await database.agendamento.create({
    data: {
      ...data,
      status: scheduledEvaluationStatus(data.unit, data.procedimento, startTime),
    },
    include: { profissional: true },
  });
  const evaluationGroupNoticeId = await enqueueEvaluationGroupNotice(database, {
    appointment,
    isNew: true,
    sourceInstanceId: params.sourceInstanceId,
  });
  if (evaluationGroupNoticeId && appointment.status === "confirmado") {
    await enqueueEvaluationGroupStatusNotice(database, { appointment, previousStatus: "pendente" });
  }
  return { ...appointment, rescheduledFrom: null, evaluationGroupNoticeId };
}

export async function findEvaluationScheduleConflict(params: {
  unit: string;
  startTime: string | Date;
  excludePipelineDealId?: string | null;
}) {
  const minute = evaluationScheduleMinuteRange(params.startTime);
  const excludedMarker = params.excludePipelineDealId
    ? pipelineEvaluationMarker(params.excludePipelineDealId)
    : null;

  return prisma.agendamento.findFirst({
    where: {
      unit: params.unit,
      procedimento: { contains: "Avalia" },
      status: { notIn: ["cancelado", "falta"] },
      startTime: { gte: minute.start, lt: minute.end },
      ...(excludedMarker ? { NOT: { notes: { contains: excludedMarker } } } : {}),
    },
    select: {
      id: true,
      clientName: true,
      startTime: true,
      endTime: true,
      unit: true,
      profissional: { select: { name: true } },
    },
    orderBy: { startTime: "asc" },
  });
}

export async function getPipelineEvaluationAppointments(dealIds: string[]) {
  const appointments = dealIds.length
    ? await prisma.agendamento.findMany({
        where: {
          OR: dealIds.map((dealId) => ({ notes: { contains: pipelineEvaluationMarker(dealId) } })),
        },
        include: { profissional: true },
        orderBy: { startTime: "desc" },
      })
    : [];

  const byDealId = new Map<string, (typeof appointments)[number]>();
  for (const appointment of appointments) {
    for (const dealId of dealIds) {
      if (!appointment.notes?.includes(pipelineEvaluationMarker(dealId))) continue;
      if (!byDealId.has(dealId)) byDealId.set(dealId, appointment);
      break;
    }
  }
  return byDealId;
}
