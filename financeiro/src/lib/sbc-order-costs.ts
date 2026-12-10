import type { Order, Prisma } from '@prisma/client';
import { costRecognitionDateKey, parseCostRecognitionDate } from '@/lib/automatic-costs';

type CostOrder = Pick<Order, 'id' | 'unit' | 'status' | 'totalPrice' | 'purchasedAt' | 'costRecognizedAt' | 'updatedAt'>;

export type OrderEdit = Partial<Pick<Order,
  'productName' | 'quantity' | 'urgency' | 'status' | 'notes' | 'unitPrice'
  | 'totalPrice' | 'unit' | 'estimatedArrival' | 'sourceUrl'
>>;

type CostDates = { purchasedAt?: Date; costRecognizedAt?: Date };

const purchaseDayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function prepareSbcOrderCostDates(order: CostOrder, edit: OrderEdit, now = new Date()): CostDates {
  if (order.unit !== 'SBC' || (edit.unit !== undefined && edit.unit !== 'SBC')) return {};

  const status = edit.status ?? order.status;
  const totalPrice = edit.totalPrice === undefined ? order.totalPrice : edit.totalPrice;
  const firstPurchase = order.purchasedAt === null && order.status === 'Aguardando' && status === 'Pedido';
  const purchaseDate = firstPurchase ? parseCostRecognitionDate(purchaseDayFormatter.format(now)).value : order.purchasedAt;
  const purchaseDay = costRecognitionDateKey(purchaseDate);
  if (!purchaseDate || !purchaseDay || purchaseDay < '2026-12-01') return {};

  const dates: CostDates = firstPurchase ? { purchasedAt: purchaseDate } : {};
  if (
    !order.costRecognizedAt
    && (status === 'Pedido' || status === 'Entregue')
    && totalPrice !== null && Number.isFinite(totalPrice) && totalPrice > 0
    && (firstPurchase || (order.totalPrice ?? 0) <= 0)
  ) dates.costRecognizedAt = purchaseDate;
  return dates;
}

export function automaticCostAudit(previous: Date | null, current: Date | null) {
  if (previous || !current) return [];
  return [{ field: 'costRecognizedAt', oldValue: null, newValue: costRecognitionDateKey(current) }];
}

export class OrderEditConflict extends Error {
  constructor() {
    super('O pedido ou a solicitação mudou em outra sessão. Atualize a lista e tente novamente.');
  }
}

export async function applyOrderEdit(tx: Prisma.TransactionClient, order: CostOrder, edit: OrderEdit) {
  if (order.unit !== 'SBC') {
    return tx.order.update({ where: { id: order.id }, data: edit });
  }

  const dates = prepareSbcOrderCostDates(order, edit);
  if (dates.costRecognizedAt) {
    const manuallyRemoved = await tx.orderAuditLog.findFirst({
      where: { orderId: order.id, action: 'reconhecimento_custo_removido' },
      select: { id: true },
    });
    if (manuallyRemoved) delete dates.costRecognizedAt;
  }

  // Price, status, and manual cost changes must use the same version of the order.
  const { count } = await tx.order.updateMany({
    where: {
      id: order.id,
      unit: order.unit,
      updatedAt: order.updatedAt,
      status: order.status,
      totalPrice: order.totalPrice,
      purchasedAt: order.purchasedAt,
      costRecognizedAt: order.costRecognizedAt,
    },
    data: { ...edit, ...dates },
  });
  if (count !== 1) throw new OrderEditConflict();
  return { id: order.id, ...edit, ...dates, costRecognizedAt: dates.costRecognizedAt ?? order.costRecognizedAt };
}
