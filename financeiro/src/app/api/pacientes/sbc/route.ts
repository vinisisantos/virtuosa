import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { canAccessSbcPatients, listSbcOperationalPatients, registerExistingSbcPatient } from '@/lib/sbc-patient-registration';
import { requireUnitGuard, unitAccessDeniedResponse } from '@/lib/unit-guard';

async function authorizeSbcPatients(req: NextRequest) {
  const guard = requireUnitGuard(req, { requestedUnit: 'SBC' });
  if (guard instanceof NextResponse) return guard;
  if (!await canAccessSbcPatients(req, guard.unitFilter)) return unitAccessDeniedResponse();
}

export async function GET(req: NextRequest) {
  const denied = await authorizeSbcPatients(req);
  if (denied) return denied;
  try {
    const clients = await listSbcOperationalPatients(prisma);
    return NextResponse.json({ clients });
  } catch (error) {
    console.error('Falha ao carregar pacientes de SBC', error);
    return NextResponse.json({ error: 'Falha ao carregar pacientes' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const denied = await authorizeSbcPatients(req);
  if (denied) return denied;
  const body = await req.json().catch(() => null);
  if (typeof body?.clientId !== 'string' || !body.clientId.trim()) {
    return NextResponse.json({ error: 'Selecione um contato de São Bernardo' }, { status: 400 });
  }
  try {
    const registered = await registerExistingSbcPatient(prisma, body.clientId);
    if (!registered) {
      return NextResponse.json({ error: 'Contato ativo de São Bernardo não encontrado' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Falha ao registrar paciente de SBC', error);
    return NextResponse.json({ error: 'Falha ao cadastrar paciente. Tente novamente.' }, { status: 500 });
  }
}
