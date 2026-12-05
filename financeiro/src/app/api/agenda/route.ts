import { scheduledEvaluationStatus } from "@/lib/sbc-evaluation-eve";
import { after, NextRequest, NextResponse } from 'next/server';
import { AppointmentClientNameError, requireAppointmentClientName } from '@/lib/appointment-client-name';
import { getPipelineDealIdFromEvaluationNotes } from '@/lib/evaluation-scheduling';
import { syncEvaluationClientName } from '@/lib/evaluation-client-name-sync';
import { prisma } from '@/lib/db';
import { enforceSharedEvaluationWriteAccess, EvaluationReadOnlyError, hasSharedEvaluationReadOnlyAccess } from '@/lib/evaluation-access';
import { requireUnitGuard, UnitAccessDeniedError, unitAccessDeniedResponse } from '@/lib/unit-guard';
import { incrementPackageSession, withSerializableRetry } from '@/lib/agenda/finalization';
import { isEvaluationAppointment, normalizeEvaluationProcedure, usesEvaluationProcedure } from '@/lib/evaluation-procedure';
import { enqueueEvaluationGroupNotice, enqueueEvaluationGroupStatusNotice, dispatchEvaluationGroupNotice } from '@/lib/whatsapp/evaluation-group-notice';

export async function GET(req: NextRequest) {
  const guard = requireUnitGuard(req, { requestedUnit: new URL(req.url).searchParams.get('unit') });
  if (guard instanceof NextResponse) return guard;

  const { searchParams } = new URL(req.url);
  const start = searchParams.get('start');
  const end = searchParams.get('end');
  const profissionalId = searchParams.get('profissionalId');
  const status = searchParams.get('status');
  const procedimento = searchParams.get('procedimento');
  const search = searchParams.get('search');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const where: any = {};
  // UNIT GUARD: Always filter by user's unit (admin can override)
  if (guard.unitFilter) where.unit = guard.unitFilter;
  if (profissionalId) where.profissionalId = profissionalId;
  if (status) where.status = status;
  if (procedimento) where.procedimento = { contains: procedimento };
  if (search) {
    where.OR = [
      { clientName: { contains: search } },
      { procedimento: { contains: search } },
    ];
  }
  if (start && end) {
    where.startTime = { gte: new Date(start), lte: new Date(end) };
  }

  const agendamentos = await prisma.agendamento.findMany({
    where,
    include: { profissional: true },
    orderBy: { startTime: 'asc' },
  });

  return NextResponse.json(agendamentos);
}

export async function POST(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  try {
    const body = await req.json();
    const unit = guard.createUnit(body.unit);
    const clientName = requireAppointmentClientName(body.clientName);
    const evaluationProcedure = normalizeEvaluationProcedure(body.evaluationProcedure);
    if (usesEvaluationProcedure(unit) && isEvaluationAppointment(body.procedimento) && !evaluationProcedure) {
      return NextResponse.json({ error: 'Informe o procedimento de interesse da nova avaliação' }, { status: 400 });
    }

    // Auto-create profissional if selecting a system user (id starts with "user-")
    let profId = body.profissionalId;
    if (typeof profId === 'string' && profId.startsWith('user-')) {
      const userName = profId.replace('user-', '');
      let existing = await prisma.profissional.findFirst({ where: { name: userName } });
      if (!existing) {
        const colors = ['#e600a0', '#6366f1', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899'];
        existing = await prisma.profissional.create({
          data: { name: userName, color: colors[Math.floor(Math.random() * colors.length)], unit: guard.createUnit() },
        });
      }
      profId = existing.id;
    }

    const { agendamento, noticeId } = await prisma.$transaction(async (tx) => {
      const agendamento = await tx.agendamento.create({
        data: {
          clientName,
          clientPhone: body.clientPhone || null,
          procedimento: body.procedimento,
          evaluationProcedure,
          profissionalId: profId,
          unit,
          startTime: new Date(body.startTime),
          endTime: new Date(body.endTime),
          status: scheduledEvaluationStatus(unit, body.procedimento || '', new Date(body.startTime), body.status || 'pendente'),
          sala: body.sala || null,
          sessionNumber: body.sessionNumber || null,
          totalSessions: body.totalSessions || null,
          notes: body.notes || null,
        },
        include: { profissional: true },
      });
      const noticeId = await enqueueEvaluationGroupNotice(tx, { appointment: agendamento, isNew: true });
      if (noticeId && agendamento.status === "confirmado" && agendamento.unit === "SBC" && (!body.status || body.status === "pendente")) {
        await enqueueEvaluationGroupStatusNotice(tx, { appointment: agendamento, previousStatus: "pendente" });
      }
      return { agendamento, noticeId };
    });
    if (noticeId) after(async () => { await dispatchEvaluationGroupNotice(noticeId); });
    return NextResponse.json(agendamento);
  } catch (err) {
    if (err instanceof AppointmentClientNameError) return NextResponse.json({ error: err.message, code: err.code }, { status: 400 });
    console.error('Agenda POST error:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Erro ao criar agendamento' }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  try {
    const body = await req.json();

    // UNIT GUARD: Check record belongs to user's unit
    const accessInclude = hasSharedEvaluationReadOnlyAccess(guard) ? { profissional: { select: { name: true } } } : undefined;
    const currentAg = await prisma.agendamento.findUnique({ where: { id: body.id }, include: accessInclude });
    if (!currentAg) return NextResponse.json({ error: 'Agendamento não encontrado' }, { status: 404 });
    try { guard.enforceUnit(currentAg.unit); } catch (e) {
      if (e instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
      throw e;
    }
    enforceSharedEvaluationWriteAccess(guard, currentAg);

    const data: Record<string, unknown> = {};
    if (body.clientName !== undefined) data.clientName = body.clientName === currentAg.clientName
      ? body.clientName : requireAppointmentClientName(body.clientName);
    if (body.startTime !== undefined && new Date(body.startTime).getTime() !== currentAg.startTime.getTime()) {
      data.clientName = requireAppointmentClientName(data.clientName ?? currentAg.clientName);
    }
    if (body.clientPhone !== undefined) data.clientPhone = body.clientPhone;
    if (body.procedimento !== undefined) data.procedimento = body.procedimento;
    if (body.evaluationProcedure !== undefined) {
      const evaluationProcedure = normalizeEvaluationProcedure(body.evaluationProcedure);
      if (evaluationProcedure) data.evaluationProcedure = evaluationProcedure;
    }
    if (body.profissionalId !== undefined) {
      let profId = body.profissionalId;
      if (typeof profId === 'string' && profId.startsWith('user-')) {
        const userName = profId.replace('user-', '');
        let existing = await prisma.profissional.findFirst({ where: { name: userName } });
        if (!existing) {
          const colors = ['#e600a0', '#6366f1', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899'];
          existing = await prisma.profissional.create({
            data: { name: userName, color: colors[Math.floor(Math.random() * colors.length)], unit: guard.createUnit() },
          });
        }
        profId = existing.id;
      }
      data.profissionalId = profId;
    }
    // UNIT GUARD: Don't allow changing unit for non-admins
    if (body.unit !== undefined && guard.isAdmin) data.unit = body.unit;
    if (body.startTime !== undefined) data.startTime = new Date(body.startTime);
    if (body.endTime !== undefined) data.endTime = new Date(body.endTime);
    if (body.status !== undefined) data.status = body.status;
    if (body.sala !== undefined) data.sala = body.sala;
    if (body.sessionNumber !== undefined) data.sessionNumber = body.sessionNumber;
    if (body.totalSessions !== undefined) data.totalSessions = body.totalSessions;
    if (body.notes !== undefined) data.notes = body.notes;

    const { updated, groupNotice } = await withSerializableRetry(async (tx) => {
      const latest = await tx.agendamento.findUnique({ where: { id: body.id }, include: accessInclude });
      if (!latest) throw new Error('Agendamento não encontrado');
      guard.enforceUnit(latest.unit);
      enforceSharedEvaluationWriteAccess(guard, latest);
      const scheduleChanged = data.startTime instanceof Date && data.startTime.getTime() !== latest.startTime.getTime();
      if (scheduleChanged || (data.clientName !== undefined && data.clientName !== latest.clientName)) {
        data.clientName = requireAppointmentClientName(data.clientName ?? latest.clientName);
      }

      const effectiveUnit = String(data.unit ?? latest.unit);
      const procedure = String(data.procedimento ?? latest.procedimento);
      const update = { ...data };
      if (effectiveUnit === "SBC" && /avalia/i.test(procedure) && scheduleChanged && data.startTime instanceof Date
        && (!body.status || body.status === latest.status || body.status === "pendente")) {
        const status = body.status === "pendente" || latest.status === "confirmado" ? "pendente" : latest.status;
        update.status = scheduledEvaluationStatus(effectiveUnit, procedure, data.startTime, status);
      }
      const result = await tx.agendamento.update({
        where: { id: body.id },
        data: update,
        include: { profissional: true },
      });

      if (data.clientName && data.clientName !== latest.clientName) {
        await syncEvaluationClientName(tx, { dealId: getPipelineDealIdFromEvaluationNotes(latest.notes),
          unit: result.unit, clientName: String(data.clientName) });
      }

      if (body.status === 'finalizado' && latest.status !== 'finalizado') {
        await incrementPackageSession(tx, result);
      }

      const groupNotice = await enqueueEvaluationGroupStatusNotice(tx, {
        appointment: result,
        previousStatus: latest.status,
        previousStartTime: latest.startTime,
      });
      return { updated: result, groupNotice };
    });

    const noticeId = groupNotice.status === 'queued' ? groupNotice.noticeId : null;
    if (noticeId) after(async () => { await dispatchEvaluationGroupNotice(noticeId); });
    return NextResponse.json({ ...updated, groupNotice });
  } catch (err) {
    if (err instanceof EvaluationReadOnlyError) return NextResponse.json({ error: err.message }, { status: 403 });
    if (err instanceof AppointmentClientNameError) return NextResponse.json({ error: err.message, code: err.code }, { status: 400 });
    if (err instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
    console.error('Agenda PUT error:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Erro ao atualizar agendamento' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const guard = requireUnitGuard(req);
  if (guard instanceof NextResponse) return guard;

  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'ID required' }, { status: 400 });

  try {
    const agendamento = await prisma.agendamento.findUnique({ where: { id }, include: { profissional: true } });
    if (!agendamento) return NextResponse.json({ error: 'Agendamento não encontrado' }, { status: 404 });

    // UNIT GUARD: Check record belongs to user's unit
    try { guard.enforceUnit(agendamento.unit); } catch (e) {
      if (e instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
      throw e;
    }
    enforceSharedEvaluationWriteAccess(guard, agendamento, "delete");

    // If agendamento is finalized, check permissions
    if (agendamento.status === 'finalizado') {
      const canExcluirFinalizado = guard.isAdmin || !!(guard.permissions?.excluirFinalizado);
      if (!canExcluirFinalizado) {
        return NextResponse.json(
          { error: 'Este agendamento já possui sessão concluída e só pode ser excluído por um administrador ou usuário com permissão específica.' },
          { status: 403 }
        );
      }

      try {
        await prisma.auditLog.create({
          data: {
            userName: guard.userName, action: 'delete', entity: 'agendamento', entityId: id,
            unit: guard.userUnit,
            details: JSON.stringify({
              type: 'exclusão_sessão_finalizada', clientName: agendamento.clientName,
              procedimento: agendamento.procedimento, profissional: agendamento.profissional?.name,
              startTime: agendamento.startTime, endTime: agendamento.endTime, unit: agendamento.unit,
              deletedBy: guard.userName, deletedByRole: guard.userRole, deletedById: guard.userId,
              deletedAt: new Date().toISOString(),
            }),
          },
        });
      } catch (auditErr) { console.error('Audit log error (non-blocking):', auditErr); }
    }

    await prisma.agendamento.delete({ where: { id } });
    return NextResponse.json({ ok: true, deleted: agendamento });
  } catch (err) {
    if (err instanceof EvaluationReadOnlyError) return NextResponse.json({ error: err.message }, { status: 403 });
    console.error('Agenda DELETE error:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Erro ao excluir agendamento' }, { status: 500 });
  }
}
