import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { CRM_FINANCIAL_SALES_UNIT, crmFinancialSalesEnabled } from "@/lib/crm-financial-sale";
import { requireUnitGuard, UnitAccessDeniedError, unitAccessDeniedResponse } from "@/lib/unit-guard";

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const unit = params.get("unit");
  const guard = requireUnitGuard(req, { requestedUnit: unit });
  if (guard instanceof NextResponse) return guard;
  if (!crmFinancialSalesEnabled(unit)) return NextResponse.json({ enabled: false });

  try {
    guard.enforceUnit(CRM_FINANCIAL_SALES_UNIT);
  } catch (error) {
    if (error instanceof UnitAccessDeniedError) return unitAccessDeniedResponse();
    throw error;
  }

  const clientId = params.get("clientId");
  const summaryOnly = params.get("summary") === "1" && !clientId;
  const canList = guard.isAdmin || guard.permissions?.dashboardVendas || guard.permissions?.dashboardRelatorios;
  const canViewSummary = canList || guard.permissions?.dashboard || guard.permissions?.finAnalise;
  if (!(summaryOnly ? canViewSummary : canList)) return unitAccessDeniedResponse();

  const month = params.get("month") ?? "";
  const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
  if (!clientId && !validMonth) {
    return NextResponse.json({ error: "Informe a competência no formato AAAA-MM." }, { status: 400 });
  }
  const start = new Date(`${month}-01T00:00:00-03:00`);
  const nextMonth = new Date(start);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const where = {
    unit: CRM_FINANCIAL_SALES_UNIT,
    ...(clientId
      ? { clientId, client: { unit: CRM_FINANCIAL_SALES_UNIT } }
      : { soldAt: { gte: start, lt: nextMonth }, voidedAt: null }),
  };
  const page = Number(params.get("page") || "1");
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
    return NextResponse.json({ error: "Página inválida." }, { status: 400 });
  }
  const pageSize = 25;
  const headers = { "Cache-Control": "private, no-store" };

  if (summaryOnly) {
    const total = await prisma.crmFinancialSale.aggregate({ where, _sum: { totalCents: true }, _count: true });
    return NextResponse.json({ enabled: true, totalCents: Number(total._sum.totalCents ?? 0), count: total._count }, { headers });
  }

  const [total, rows] = await prisma.$transaction([
    prisma.crmFinancialSale.aggregate({
      where: { ...where, voidedAt: null },
      _sum: { totalCents: true }, _count: true,
    }),
    prisma.crmFinancialSale.findMany({
      where,
      select: { pipelineDealId: true, clientName: true, soldAt: true, totalCents: true, items: true, voidedAt: true },
      orderBy: [{ soldAt: "desc" }, { pipelineDealId: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
    }),
  ], { isolationLevel: "RepeatableRead" });
  return NextResponse.json({
    enabled: true,
    totalCents: Number(total._sum.totalCents ?? 0),
    count: total._count,
    hasNext: rows.length > pageSize,
    sales: rows.slice(0, pageSize).map(sale => ({ ...sale, totalCents: Number(sale.totalCents) })),
  }, { headers });
}
