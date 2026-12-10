import type { Prisma } from "@prisma/client";
import { roundMoney } from "#lib/pipeline/sale-item-types";

export const CRM_FINANCIAL_SALES_UNIT = "SBC";

export function crmFinancialSalesEnabled(unit: string | undefined | null) {
  return unit === CRM_FINANCIAL_SALES_UNIT && process.env.CRM_FINANCIAL_SALES_SBC_ENABLED === "true";
}

export class CrmFinancialSaleError extends Error {}

type Deal = { id: string; clientId: string; clientName: string; unit: string; value: number };

type SaleItem = {
  procedureName: string;
  sessions: number | null;
  amountCents: number | null;
  discountCents: number | null;
  courtesy: boolean;
};

export function crmSaleCents(value: number) {
  const cents = Math.round(roundMoney(value) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new CrmFinancialSaleError("Informe um valor válido para o fechamento.");
  }
  return cents;
}

export function financialSaleSnapshot(
  value: number,
  items: Array<{ procedureName: string; sessions: number; paidAmount: number; discountAmount: number; itemType: string }>,
  procedures: string[],
) {
  const totalCents = crmSaleCents(value);
  if (!totalCents) throw new CrmFinancialSaleError("O valor fechado precisa ser maior que zero.");
  const snapshot: SaleItem[] = items.length
    ? items.map(item => ({
        procedureName: item.procedureName,
        sessions: item.sessions,
        amountCents: crmSaleCents(item.paidAmount),
        discountCents: crmSaleCents(item.discountAmount),
        courtesy: item.itemType === "courtesy",
      }))
    : procedures.map(procedureName => ({
        procedureName,
        sessions: null,
        amountCents: procedures.length === 1 ? totalCents : null,
        discountCents: null,
        courtesy: false,
      }));
  if (!snapshot.length || (items.length && snapshot.reduce((total, item) => total + (item.amountCents ?? 0), 0) !== totalCents)) {
    throw new CrmFinancialSaleError("Confira os procedimentos e os valores. A soma dos itens deve bater com o fechamento.");
  }
  return { totalCents, items: snapshot };
}

export async function saveCrmFinancialSale(
  db: Prisma.TransactionClient,
  deal: Deal,
  options: {
    procedures: string[];
    soldAt?: Date | null;
    operationKey?: string;
    alreadyClosed?: boolean;
    actor: string;
  },
) {
  if (!crmFinancialSalesEnabled(deal.unit)) return;
  const prior = options.alreadyClosed
    ? await db.crmFinancialSale.findUnique({ where: { pipelineDealId: deal.id } })
    : null;
  // Only approved reconciliations import old sales. Editing an older deal cannot silently import it.
  if (options.alreadyClosed && !prior) return;

  const result = await db.client.updateMany({
    where: { id: deal.clientId, unit: deal.unit, isActive: true },
    data: { stage: "venda" },
  });
  if (!result.count) throw new CrmFinancialSaleError("Vincule um cliente ativo de São Bernardo antes de fechar a venda.");

  const items = await db.pipelineSaleItem.findMany({
    where: { pipelineDealId: deal.id },
    select: { procedureName: true, sessions: true, paidAmount: true, discountAmount: true, itemType: true },
    orderBy: [{ procedureName: "asc" }, { id: "asc" }],
  });
  const snapshot = financialSaleSnapshot(deal.value, items, options.procedures);
  const saleData = {
    totalCents: BigInt(snapshot.totalCents),
    items: snapshot.items,
  };
  const now = new Date();
  await db.crmFinancialSale.upsert({
    where: { pipelineDealId: deal.id },
    create: {
      ...saleData,
      pipelineDealId: deal.id,
      clientId: deal.clientId,
      clientName: deal.clientName,
      unit: deal.unit,
      soldAt: options.soldAt ?? now,
      operationKey: options.operationKey,
    },
    update: {
      ...saleData,
      clientName: deal.clientName,
      voidedAt: null,
      ...(options.soldAt ? { soldAt: options.soldAt } : !options.alreadyClosed ? { soldAt: now } : {}),
      ...(options.operationKey ? { operationKey: options.operationKey } : {}),
    },
  });

  await db.auditLog.create({ data: {
    action: prior ? "update" : "create",
    entity: "crm_financial_sale",
    entityId: deal.id,
    unit: deal.unit,
    userName: options.actor,
    details: JSON.stringify({ event: prior ? "sale_adjusted" : "sale_recorded", totalCents: snapshot.totalCents, previousTotalCents: prior ? Number(prior.totalCents) : undefined }),
  } });
}

export async function voidCrmFinancialSale(db: Prisma.TransactionClient, deal: Pick<Deal, "id" | "unit">, actor: string) {
  if (!crmFinancialSalesEnabled(deal.unit)) return;
  const result = await db.crmFinancialSale.updateMany({
    where: { pipelineDealId: deal.id, unit: deal.unit, voidedAt: null },
    data: { voidedAt: new Date() },
  });
  if (result.count) await db.auditLog.create({ data: {
    action: "update", entity: "crm_financial_sale", entityId: deal.id, unit: deal.unit, userName: actor,
    details: JSON.stringify({ event: "sale_voided" }),
  } });
}
