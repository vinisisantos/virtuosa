'use client';
import { Fragment, useState, useRef, useEffect, useMemo, useSyncExternalStore } from 'react';
import { toast } from '@/components/toast';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { FixedExpense, Bill, LogEntry, fmt, FIXED_CATEGORIES, BILL_CATEGORIES, MONTHS, formatCurrency } from '@/hooks/useDashboard';
import { DatePicker } from '@/components/ui/date-picker';
import { CostCategoryGrid, CostFormMoreOptions, CostRecurrencePicker, DueDateShortcuts } from './cost-expense-form';
import { dueDateShortcuts } from '@/lib/cost-due-date-shortcuts';
import { EditableProductExpenseItem, ProductExpenseItemsEditor, ProductExpenseSummary } from './product-expense-items-editor';
import { CostReferenceMonthPicker } from './cost-reference-month-picker';
import { AutomaticCostGroupingNotice, CostExpenseList, CostGroupingPicker } from './cost-expense-list';
import { automaticExpenseGroupKey, groupingCandidates, manualCostMonth } from '@/lib/cost-expense-groups';
import { LucratividadeView } from './lucratividade-view';
import { CostCalendar } from './cost-calendar';
import { RevenueView } from './revenue-view';
import { isManualRevenue } from '@/lib/revenue';
import { CostRecurrence, currentMonthStartDateKey, recurringCostOccurrencesInMonth, resolveRecurringCostsInMonth, todayDateKey } from '@/lib/cost-recurrence';
import {
  buildAutomaticProductExpenseName,
  isProductExpenseCategory,
  normalizeProductExpenseFreight,
  normalizeProductExpenseItems,
  sumProductExpenseItems,
  sumProductExpenseTotal,
  type ProductExpenseItem,
} from '@/lib/product-expense-items';
import { costEntryMatchesMonth, normalizeCostReferenceMonth, resolveCostReferenceMonth } from '@/lib/cost-reference-month';
import { resolveCostEntryUnit } from '@/lib/cost-entry-unit';
import { previousCompetence } from '@/lib/automatic-costs';
import { CostValueVisibilityContext, useCostValueFormatter } from './cost-value-visibility';
import styles from './costs-overview.module.css';
import {
  normalizePayrollSyncUnit,
  payrollSyncSignalAffectsScope,
  publishPayrollSync,
  subscribePayrollSync,
} from '@/lib/payroll-client-sync';

/* ─── Types ─── */
export interface CostRow {
  id: string | number;
  name: string;
  value: number;
  periodTotal: number;
  occurrenceCount: number;
  type: 'fixo' | 'variavel';
  recurrence: CostRecurrence;
  category: string;
  dueInfo: string;
  isPaid: boolean;
  paidPortion: number;
  pendingPortion: number;
  recognizedPortion: number;
  isHistorical: boolean;
  source: 'fixed' | 'bill' | 'automatic-payroll' | 'automatic-products' | 'automatic-vacation';
  raw: any;
}

interface AutomaticPayrollUnit {
  unit: string;
  salaryTotal: number;
  fgtsTotal: number;
  total: number;
  employeeCount: number;
}

interface AutomaticPayrollEntry {
  id: string;
  employeeName: string;
  unit: string;
  salary: number;
  fgts: number;
  total: number;
  paymentStatus: string;
  paymentDate: string | null;
  updatedAt: string;
}

interface AutomaticPayrollCost {
  competenceMonth: number;
  competenceYear: number;
  salaryTotal: number;
  fgtsTotal: number;
  total: number;
  employeeCount: number;
  paidTotal: number;
  pendingTotal: number;
  paidSalaryTotal: number;
  pendingSalaryTotal: number;
  paidFgtsTotal: number;
  pendingFgtsTotal: number;
  units: AutomaticPayrollUnit[];
  entries: AutomaticPayrollEntry[];
}

interface AutomaticProductOrder {
  id: string;
  productName: string;
  totalPrice: number;
  costRecognizedAt: string;
  status: string;
  unit: string | null;
}

interface AutomaticVacationAdvance {
  id: string;
  employeeName: string;
  unit: string;
  startDate: string;
  endDate: string;
  amount: number;
  date: string;
  isPaid: boolean;
  updatedAt: string;
}

interface AutomaticCostsResponse {
  payrollRevision?: { revision: string; lastModifiedAt: string | null };
  automaticCostsRevision?: { revision: string; lastModifiedAt: string | null };
  payroll: AutomaticPayrollCost | null;
  payrollCompetence: { month: number; year: number };
  missingPayrollUnits: string[];
  canManagePayrollPayments: boolean;
  productOrders: AutomaticProductOrder[];
  productOrdersTotal: number;
  vacationAdvances: AutomaticVacationAdvance[];
}

interface ProductCostEntry {
  key: string;
  title: string;
  sourceLabel: string;
  dueDate: string;
  items: ProductExpenseItem[];
  productsTotal: number;
  freight: number;
  total: number;
  status: 'paid' | 'pending' | 'recognized';
  row?: CostRow;
  canEdit: boolean;
  canTogglePaid: boolean;
  canDelete: boolean;
}

const MONTHS_SHORT = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
const COSTS_SIDE_PANEL_QUERY = '(min-width: 1180px)';
const COST_DETAILS_ID = 'cost-expense-details';

function subscribeToCostsLayout(onChange: () => void) {
  const media = window.matchMedia(COSTS_SIDE_PANEL_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function costStatus(row: CostRow) {
  if (row.recognizedPortion > 0) return { kind: 'recognized', label: 'Lançado', icon: 'inventory_2' };
  if (row.paidPortion > 0 && row.pendingPortion > 0) return { kind: 'partial', label: 'Parcial', icon: 'pending' };
  if (row.isPaid) return { kind: 'paid', label: 'Pago', icon: 'check_circle' };
  return { kind: 'pending', label: 'Pendente', icon: 'schedule' };
}

function automaticCostLabel(row: CostRow) {
  if (row.source === 'automatic-payroll') return 'Automático · Folha';
  if (row.source === 'automatic-products') return 'Automático · Pedidos';
  return 'Automático · Férias';
}

function CostStatus({ row }: { row: CostRow }) {
  const status = costStatus(row);
  return <span className={styles.status} data-status={status.kind}>
    <span className="material-symbols-outlined" aria-hidden="true">{status.icon}</span>
    {status.label}
  </span>;
}

function editableProductItem(name = '', value = ''): EditableProductExpenseItem {
  return {
    id: `produto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    quantity: '1',
    value,
  };
}

function currencyInputValue(value: number) {
  return formatCurrency(String(Math.round(value * 100)));
}

function currencyInputToNumber(value: string) {
  const digits = value.replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) / 100 : 0;
}

function formatDateKey(dateKey: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return 'Sem vencimento';
  return dateKey.split('-').reverse().join('/');
}

function productExpenseBreakdown(name: string, total: number, rawItems: unknown, rawFreight: unknown) {
  const freight = Math.min(normalizeProductExpenseFreight(rawFreight), total);
  const normalizedItems = normalizeProductExpenseItems(rawItems);
  if (normalizedItems.length > 0) {
    const productsTotal = sumProductExpenseItems(normalizedItems);
    return {
      items: normalizedItems,
      productsTotal,
      freight,
      total: sumProductExpenseTotal(normalizedItems, freight),
    };
  }

  const productsTotal = Math.max(0, Math.round((total - freight) * 100) / 100);
  return {
    items: productsTotal > 0
      ? [{ id: `legado-${name}`, name, quantity: 1, value: productsTotal }]
      : [],
    productsTotal,
    freight,
    total: Math.round((productsTotal + freight) * 100) / 100,
  };
}

function storedUserCanAccessOrders() {
  try {
    const user = JSON.parse(localStorage.getItem('virtuosa_user') || '{}');
    const permissions = user.permissions || {};
    return user.role === 'ADMINISTRADOR'
      || permissions.admin === true
      || permissions.pedidos === true;
  } catch {
    return false;
  }
}

function AutomaticCostDetails({
  row,
  canOpenOrders,
  canManagePayrollPayments,
  payrollPaymentBusyId,
  onTogglePayrollPayment,
  onToggleVacationAdvance,
}: {
  row: CostRow;
  canOpenOrders: boolean;
  canManagePayrollPayments: boolean;
  payrollPaymentBusyId: string;
  onTogglePayrollPayment: (entry: AutomaticPayrollEntry) => void;
  onToggleVacationAdvance: (advance: AutomaticVacationAdvance, paymentDate: string) => void;
}) {
  const formatAmount = useCostValueFormatter();

  if (row.source === 'automatic-vacation') {
    const advance = row.raw as AutomaticVacationAdvance;
    return (
      <div style={{ padding: 14, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--bg)', display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'end', justifyContent: 'space-between' }}>
        <div style={{ minWidth: 0 }}>
          <strong>Recibo de férias · {advance.employeeName}</strong>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: 4 }}>
            {advance.unit} · {formatAmount(advance.amount)} · {advance.isPaid ? 'adiantamento pago' : 'adiantamento pendente'}
          </div>
        </div>
        {canManagePayrollPayments && (
          <form onSubmit={event => {
            event.preventDefault();
            const input = event.currentTarget.elements.namedItem('paymentDate') as HTMLInputElement | null;
            onToggleVacationAdvance(advance, input?.value || advance.date);
          }} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 8 }}>
            {!advance.isPaid && <label style={{ display: 'grid', gap: 4, fontSize: '0.75rem' }}>
              Data efetiva do pagamento
              <input key={advance.updatedAt} name="paymentDate" type="date" defaultValue={advance.date} required style={{ minHeight: 44, borderRadius: 8, padding: '7px 10px', border: '1px solid var(--border)', background: 'var(--card-bg)', color: 'var(--text-main)' }} />
            </label>}
            <button type="submit" disabled={payrollPaymentBusyId === advance.id} style={{ minHeight: 44, padding: '9px 12px', borderRadius: 9, border: '1px solid var(--border)', background: 'var(--card-bg)', color: 'var(--primary)', fontWeight: 800, cursor: 'pointer' }}>
              {advance.isPaid ? 'Desfazer pagamento' : 'Confirmar pagamento'}
            </button>
          </form>
        )}
      </div>
    );
  }
  if (row.source === 'automatic-payroll') {
    const payroll = row.raw as AutomaticPayrollCost;

    return (
      <div style={{ padding: 18, border: '1px solid var(--border)', borderRadius: 14, background: 'var(--bg)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
          <div>
            <div style={{ color: 'var(--text-main)', fontWeight: 800, fontSize: '0.9rem' }}>Composição da folha</div>
            <div style={{ marginTop: 3, color: 'var(--text-muted)', fontSize: '0.75rem', lineHeight: 1.45 }}>
              Os valores são sincronizados automaticamente com a Folha de Pagamento.
            </div>
          </div>
          <span style={{ padding: '4px 8px', borderRadius: 999, background: 'rgba(139,92,246,0.12)', color: 'var(--primary)', fontSize: '0.7rem', fontWeight: 800 }}>
            {payroll.employeeCount} {payroll.employeeCount === 1 ? 'pessoa' : 'pessoas'}
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
          <div style={{ padding: 12, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--card-bg)' }}>
            <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', fontWeight: 700 }}>SALÁRIOS · LÍQUIDO DA FOLHA</div>
            <div style={{ marginTop: 4, color: 'var(--text-main)', fontSize: '1rem', fontWeight: 850 }}>{formatAmount(payroll.salaryTotal)}</div>
          </div>
          <div style={{ padding: 12, borderRadius: 10, border: '1px solid rgba(245,158,11,0.35)', background: 'rgba(245,158,11,0.09)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--cost-amber)', fontSize: '0.7rem', fontWeight: 850 }}>
              <span className="material-symbols-outlined" style={{ fontSize: 15 }}>account_balance</span>
              FGTS DESTACADO
            </div>
            <div style={{ marginTop: 4, color: 'var(--cost-amber)', fontSize: '1rem', fontWeight: 900 }}>{formatAmount(payroll.fgtsTotal)}</div>
          </div>
          <div style={{ padding: 12, borderRadius: 10, border: '1px solid rgba(139,92,246,0.3)', background: 'rgba(139,92,246,0.08)' }}>
            <div style={{ color: 'var(--primary)', fontSize: '0.7rem', fontWeight: 800 }}>CUSTO PENDENTE · SALÁRIO + FGTS</div>
            <div style={{ marginTop: 4, color: 'var(--text-main)', fontSize: '1rem', fontWeight: 900 }}>{formatAmount(payroll.pendingTotal)}</div>
            <div style={{ marginTop: 4, color: 'var(--text-muted)', fontSize: '0.66rem', fontWeight: 700 }}>
              Pago {formatAmount(payroll.paidTotal)} · Total somado aos custos {formatAmount(payroll.total)}
            </div>
          </div>
        </div>

        {payroll.units.length > 1 && (
          <div style={{ display: 'grid', gap: 8, marginTop: 14 }}>
            {payroll.units.map(unit => (
              <div key={unit.unit} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '9px 11px', borderRadius: 9, background: 'var(--card-bg)', border: '1px solid var(--border)', fontSize: '0.75rem' }}>
                <span style={{ color: 'var(--text-main)', fontWeight: 750 }}>{unit.unit} · {unit.employeeCount} {unit.employeeCount === 1 ? 'pessoa' : 'pessoas'}</span>
                <span style={{ color: 'var(--text-muted)', fontWeight: 700 }}>Salários {formatAmount(unit.salaryTotal)} · <strong style={{ color: '#b45309' }}>FGTS {formatAmount(unit.fgtsTotal)}</strong> · Total {formatAmount(unit.total)}</span>
              </div>
            ))}
          </div>
        )}

        {(payroll.entries || []).length > 0 && (
          <div className={styles.employeePayments}>
            <div id="cost-payroll-payments" tabIndex={-1} style={{ color: 'var(--text-main)', fontSize: '0.78rem', fontWeight: 800 }}>
              Pagamentos por colaborador
            </div>
            {(payroll.entries || []).map(entry => {
              const isPaid = entry.paymentStatus === 'paid';
              const isBusy = payrollPaymentBusyId === entry.id;
              return (
                <div key={entry.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, padding: '11px 12px', borderRadius: 10, background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
                  <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                    <div className={styles.employeeName}>{entry.employeeName}</div>
                    <div style={{ marginTop: 3, color: 'var(--text-muted)', fontSize: '0.68rem' }}>
                      {entry.unit} · FGTS da empresa {formatAmount(entry.fgts)} · Custo total {formatAmount(entry.total)}
                    </div>
                  </div>
                  <div style={{ minWidth: 90, color: 'var(--text-main)', fontSize: '0.8rem', fontWeight: 850 }} aria-label={`Salário líquido ${formatAmount(entry.salary)}`}>
                    {formatAmount(entry.salary)}
                  </div>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '5px 8px', borderRadius: 7, background: isPaid ? 'rgba(34,197,94,0.1)' : 'rgba(239,68,68,0.1)', color: isPaid ? '#22c55e' : '#ef4444', fontSize: '0.7rem', fontWeight: 800 }}>
                    <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{isPaid ? 'check_circle' : 'schedule'}</span>
                    {isPaid
                      ? `Pago${entry.paymentDate ? ` em ${new Date(entry.paymentDate).toLocaleDateString('pt-BR')}` : ''}`
                      : 'Pendente'}
                  </span>
                  {canManagePayrollPayments && (
                    <button
                      type="button"
                      className={`${styles.detailAction} ${styles.employeePayment}`}
                      data-pay-action={isPaid ? 'undo' : 'confirm'}
                      disabled={isBusy}
                      onClick={() => onTogglePayrollPayment(entry)}
                    >
                      {isBusy ? 'Atualizando...' : isPaid ? 'Desfazer pagamento' : 'Confirmar pagamento'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div style={{ marginTop: 12, color: 'var(--text-muted)', fontSize: '0.72rem', lineHeight: 1.45 }}>
          {canManagePayrollPayments
            ? 'A confirmação é individual e atualiza automaticamente Folha e Custos. '
            : 'Somente leitura em Custos. As alterações na Folha são atualizadas aqui automaticamente. '}
          Como a folha não possui baixa separada de FGTS, o status do encargo acompanha o status de pagamento de cada pessoa.
        </div>
      </div>
    );
  }

  const orders = row.raw as AutomaticProductOrder[];
  return (
    <div style={{ padding: 18, border: '1px solid var(--border)', borderRadius: 14, background: 'var(--bg)' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
        <div>
          <div style={{ color: 'var(--text-main)', fontWeight: 800, fontSize: '0.9rem' }}>Pedidos lançados em Produtos</div>
          <div style={{ marginTop: 3, color: 'var(--text-muted)', fontSize: '0.75rem', lineHeight: 1.45 }}>
            Cada pedido entra no total pela data escolhida em Pedidos.
          </div>
        </div>
        {canOpenOrders && (
          <a href="/pedidos" style={{ display: 'inline-flex', minHeight: 44, alignItems: 'center', gap: 5, padding: '8px 11px', borderRadius: 9, border: '1px solid var(--border)', background: 'var(--card-bg)', color: 'var(--primary)', textDecoration: 'none', fontSize: '0.75rem', fontWeight: 800 }}>
            Gerenciar pedidos
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>open_in_new</span>
          </a>
        )}
      </div>
      <div style={{ display: 'grid', gap: 8 }}>
        {orders.map(order => (
          <div key={order.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(160px, 1fr) auto', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 10, background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-main)', fontSize: '0.78rem', fontWeight: 750 }}>{order.productName}</div>
              <div style={{ marginTop: 3, color: 'var(--text-muted)', fontSize: '0.68rem' }}>
                {order.costRecognizedAt.slice(0, 10).split('-').reverse().join('/')} · {order.unit || 'Sem unidade'} · {order.status}
              </div>
            </div>
            <div style={{ color: 'var(--text-main)', fontSize: '0.8rem', fontWeight: 850 }}>{formatAmount(order.totalPrice)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ProductCostsView({
  entries,
  loading,
  canOpenOrders,
  onAdd,
  onEdit,
  onTogglePaid,
  onDelete,
}: {
  entries: ProductCostEntry[];
  loading: boolean;
  canOpenOrders: boolean;
  onAdd: () => void;
  onEdit: (row: CostRow) => void;
  onTogglePaid: (row: CostRow) => void;
  onDelete: (row: CostRow) => void;
}) {
  const formatAmount = useCostValueFormatter();
  const productsTotal = entries.reduce((sum, entry) => sum + entry.productsTotal, 0);
  const freightTotal = entries.reduce((sum, entry) => sum + entry.freight, 0);
  const grandTotal = entries.reduce((sum, entry) => sum + entry.total, 0);

  return (
    <section className="product-costs-view">
      <div className="product-costs-heading">
        <div>
          <h2>Pedidos de produtos</h2>
          <p>Cada compra permanece separada pelo próprio vencimento, com produtos e frete discriminados.</p>
        </div>
        <div className="product-costs-heading-actions">
          {canOpenOrders && (
            <a href="/pedidos">
              <span className="material-symbols-outlined">open_in_new</span>
              Pedidos do sistema
            </a>
          )}
          <button type="button" onClick={onAdd}>
            <span className="material-symbols-outlined">add</span>
            Novo pedido
          </button>
        </div>
      </div>

      {entries.length === 0 ? (
        <div className="product-costs-empty">
          <span className="material-symbols-outlined">inventory_2</span>
          <strong>{loading ? 'Atualizando produtos...' : 'Nenhum pedido de produtos neste mês'}</strong>
          {!loading && <span>Cadastre o primeiro pedido para iniciar a categoria Produtos.</span>}
        </div>
      ) : (
        <div className="product-costs-orders">
          {entries.map((entry, index) => (
            <article key={entry.key} className="product-cost-order">
              <header className="product-cost-order-header">
                <div className="product-cost-order-title">
                  <span className="product-cost-order-index">Pedido {index + 1}</span>
                  <h3>{entry.title}</h3>
                  <div className="product-cost-order-meta">
                    <span>{entry.sourceLabel}</span>
                    <span className={`product-cost-status product-cost-status-${entry.status}`}>
                      {entry.status === 'paid' ? 'Pago' : entry.status === 'recognized' ? 'Lançado' : 'Pendente'}
                    </span>
                  </div>
                </div>
                <div className="product-cost-order-due">
                  <span>Vencimento</span>
                  <strong>{formatDateKey(entry.dueDate)}</strong>
                </div>
                {entry.row && (entry.canEdit || entry.canTogglePaid || entry.canDelete) && (
                  <div className="product-cost-order-actions">
                    {entry.canEdit && (
                      <button type="button" onClick={() => onEdit(entry.row!)} title="Editar pedido" aria-label={`Editar ${entry.title}`}>
                        <span className="material-symbols-outlined">edit</span>
                      </button>
                    )}
                    {entry.canTogglePaid && (
                      <button
                        type="button"
                        onClick={() => onTogglePaid(entry.row!)}
                        title={entry.status === 'paid' ? 'Desfazer pagamento' : 'Marcar como pago'}
                        aria-label={entry.status === 'paid' ? `Desfazer pagamento de ${entry.title}` : `Marcar ${entry.title} como pago`}
                        className={entry.status === 'paid' ? 'danger' : 'success'}
                      >
                        <span className="material-symbols-outlined">{entry.status === 'paid' ? 'close' : 'check'}</span>
                      </button>
                    )}
                    {entry.canDelete && (
                      <button type="button" onClick={() => onDelete(entry.row!)} title="Excluir pedido" aria-label={`Excluir ${entry.title}`} className="danger">
                        <span className="material-symbols-outlined">delete</span>
                      </button>
                    )}
                  </div>
                )}
              </header>

              <div className="product-cost-items">
                <div className="product-cost-items-labels" aria-hidden="true">
                  <span>Produto</span>
                  <span>Qtd.</span>
                  <span>Valor unitário</span>
                  <span>Subtotal</span>
                </div>
                {entry.items.map(item => (
                  <div key={`${entry.key}-${item.id}`} className="product-cost-item">
                    <strong>{item.name}</strong>
                    <span data-label="Qtd.">{item.quantity}</span>
                    <span data-label="Valor unitário">{formatAmount(item.value)}</span>
                    <span data-label="Subtotal">{formatAmount(item.quantity * item.value)}</span>
                  </div>
                ))}
              </div>

              <footer className="product-cost-order-summary">
                <div><span>Produtos</span><strong>{formatAmount(entry.productsTotal)}</strong></div>
                <div><span>Frete</span><strong>{formatAmount(entry.freight)}</strong></div>
                <div className="product-cost-order-total"><span>Total do pedido</span><strong>{formatAmount(entry.total)}</strong></div>
              </footer>
            </article>
          ))}
        </div>
      )}

      <div className="product-costs-total">
        <div><span>Total dos produtos</span><strong>{formatAmount(productsTotal)}</strong></div>
        <div><span>Total dos fretes</span><strong>{formatAmount(freightTotal)}</strong></div>
        <div className="product-costs-grand-total"><span>Total geral</span><strong>{formatAmount(grandTotal)}</strong></div>
      </div>
    </section>
  );
}

/* ═══════════════════════════════════════════ */
/* ─── MAIN COMPONENT ─── */
/* ═══════════════════════════════════════════ */
type CostsViewMode = 'pagamentos' | 'produtos' | 'receitas' | 'calendario' | 'lucratividade';
const COST_VIEWS: Record<CostsViewMode, string> = {
  pagamentos: 'Despesas',
  produtos: 'Produtos',
  receitas: 'Receitas',
  calendario: 'Calendário',
  lucratividade: 'DRE gerencial',
};

const FIELD_LABEL_STYLE: React.CSSProperties = { display: 'block', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8 };
const FIELD_INPUT_STYLE: React.CSSProperties = { width: '100%', minHeight: 46, padding: '12px 14px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text-main)', fontSize: 16, fontFamily: 'inherit' };

export function CustosUnificado({
  d,
  initialView = 'pagamentos',
  dreOnly = false,
}: {
  d: any;
  initialView?: CostsViewMode;
  dreOnly?: boolean;
}) {
  /* ─── UI state ─── */
  const [viewMode, setViewMode] = useState<CostsViewMode>(initialView);
  const [filterStatus, setFilterStatus] = useState<'all' | 'pago' | 'pendente'>('all');
  const [filterType, setFilterType] = useState<'all' | 'fixo' | 'variavel'>('all');
  const [showAddForm, setShowAddForm] = useState(false);
  const [recurrence, setRecurrence] = useState<CostRecurrence>('once');
  const [editingRow, setEditingRow] = useState<CostRow | null>(null);
  const [addName, setAddName] = useState('');
  const [addValue, setAddValue] = useState('');
  const [addCategory, setAddCategory] = useState('Outros');
  const [addDueDate, setAddDueDate] = useState('');
  const [addRefMonth, setAddRefMonth] = useState('');
  const [addObs, setAddObs] = useState('');
  const [groupSelection, setGroupSelection] = useState<{ scope: string; value: string | null } | null>(null);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [lastSavedCost, setLastSavedCost] = useState<{ name: string; value: number; otherMonthLabel: string } | null>(null);
  const [productItems, setProductItems] = useState<EditableProductExpenseItem[]>([]);
  const [productFreight, setProductFreight] = useState('');
  const [customCategories, setCustomCategories] = useState<string[]>([]);
  const [generatingReport, setGeneratingReport] = useState(false);
  const [automaticCostsSnapshot, setAutomaticCosts] = useState<AutomaticCostsResponse | null>(null);
  const [loadingAutomaticCosts, setLoadingAutomaticCosts] = useState(true);
  const [automaticCostsErrorSnapshot, setAutomaticCostsError] = useState<string | null>(null);
  const [valuesHidden, setValuesHidden] = useState(false);
  const formatAmount = (value: number) => valuesHidden ? 'R$ ••••••' : fmt(value);
  const [selection, setSelection] = useState<{ scope: string; key: string | null } | null>(null);
  const sideDetails = useSyncExternalStore(subscribeToCostsLayout, () => window.matchMedia(COSTS_SIDE_PANEL_QUERY).matches, () => false);
  const [automaticCostsRefreshVersion, setAutomaticCostsRefreshVersion] = useState(0);
  const [payrollPaymentBusyId, setPayrollPaymentBusyId] = useState('');
  const [canOpenOrders] = useState(storedUserCanAccessOrders);
  const automaticCostsScopeRef = useRef('');
  const automaticCostsRef = useRef<AutomaticCostsResponse | null>(null);
  const payrollRevisionRef = useRef<{ scope: string; revision: string | null }>({
    scope: '',
    revision: null,
  });
  const pendingPayrollRevisionRef = useRef<{ scope: string; revision: string } | null>(null);
  const requestedAutomaticCostsScope = `${normalizePayrollSyncUnit(d.selectedUnit)}:${d.selectedYear}-${d.selectedMonth + 1}`;
  const visibleAutomaticCostsScopeRef = useRef(requestedAutomaticCostsScope);
  visibleAutomaticCostsScopeRef.current = requestedAutomaticCostsScope;
  const automaticCosts = automaticCostsScopeRef.current === requestedAutomaticCostsScope
    ? automaticCostsSnapshot
    : null;
  const automaticCostsError = automaticCostsScopeRef.current === requestedAutomaticCostsScope
    ? automaticCostsErrorSnapshot
    : null;

  const isProductExpense = isProductExpenseCategory(addCategory);
  const calculatedProductItems = useMemo(() => productItems.map(item => ({
    quantity: Number(item.quantity),
    value: currencyInputToNumber(item.value),
  })), [productItems]);
  const productItemsSubtotal = useMemo(() => sumProductExpenseItems(calculatedProductItems), [calculatedProductItems]);
  const productFreightValue = useMemo(() => normalizeProductExpenseFreight(currencyInputToNumber(productFreight)), [productFreight]);
  const productExpenseTotal = useMemo(() => sumProductExpenseTotal(calculatedProductItems, productFreightValue), [calculatedProductItems, productFreightValue]);

  useEffect(() => {
    const controller = new AbortController();
    const loadAutomaticCosts = async () => {
      const normalizedUnit = normalizePayrollSyncUnit(d.selectedUnit);
      const scope = `${normalizedUnit}:${d.selectedYear}-${d.selectedMonth + 1}`;
      const competence = previousCompetence({ month: d.selectedMonth + 1, year: d.selectedYear });
      const payrollScope = `${normalizedUnit}:${competence.year}-${competence.month}`;
      const scopeChanged = automaticCostsScopeRef.current !== scope;
      automaticCostsScopeRef.current = scope;
      setLoadingAutomaticCosts(true);
      if (scopeChanged) {
        automaticCostsRef.current = null;
        setAutomaticCosts(null);
        payrollRevisionRef.current = { scope: payrollScope, revision: null };
        pendingPayrollRevisionRef.current = null;
      }
      setAutomaticCostsError(null);
      try {
        const params = new URLSearchParams({
          month: String(d.selectedMonth + 1),
          year: String(d.selectedYear),
          unit: normalizedUnit,
        });
        const response = await fetch(`/api/costs/automatic?${params.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar os custos automáticos.');
        if (automaticCostsScopeRef.current !== scope) return;
        automaticCostsRef.current = payload;
        setAutomaticCosts(payload);
        payrollRevisionRef.current = {
          scope: payrollScope,
          revision: typeof payload.automaticCostsRevision?.revision === 'string'
            ? payload.automaticCostsRevision.revision
            : typeof payload.payrollRevision?.revision === 'string'
              ? payload.payrollRevision.revision
            : null,
        };
        pendingPayrollRevisionRef.current = null;
      } catch (error) {
        if (controller.signal.aborted) return;
        pendingPayrollRevisionRef.current = null;
        setAutomaticCostsError(error instanceof Error ? error.message : 'Não foi possível carregar os custos automáticos.');
      } finally {
        if (!controller.signal.aborted) setLoadingAutomaticCosts(false);
      }
    };
    loadAutomaticCosts();
    return () => controller.abort();
  }, [automaticCostsRefreshVersion, d.selectedMonth, d.selectedUnit, d.selectedYear]);

  useEffect(() => {
    const controller = new AbortController();
    const competence = previousCompetence({
      month: d.selectedMonth + 1,
      year: d.selectedYear,
    });
    const normalizedUnit = normalizePayrollSyncUnit(d.selectedUnit);
    const scope = `${normalizedUnit}:${competence.year}-${competence.month}`;
    if (payrollRevisionRef.current.scope !== scope) {
      payrollRevisionRef.current = { scope, revision: null };
      pendingPayrollRevisionRef.current = null;
    }
    let checking = false;

    const checkPayrollRevision = async () => {
      if (document.visibilityState !== 'visible' || checking) return;
      checking = true;
      try {
        const params = new URLSearchParams({
          month: String(competence.month),
          year: String(competence.year),
          unit: normalizedUnit,
          costMonth: String(d.selectedMonth + 1),
          costYear: String(d.selectedYear),
        });
        const response = await fetch(`/api/payroll/revision?${params.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return;

        const payload = await response.json();
        if (typeof payload.revision !== 'string') return;

        const current = payrollRevisionRef.current;
        if (current.scope !== scope) return;
        // O baseline vem da mesma consulta que calculou os custos. Nunca
        // associamos uma revisão nova a uma fotografia antiga.
        if (current.revision === null) return;
        if (current.revision !== payload.revision) {
          const pending = pendingPayrollRevisionRef.current;
          if (pending?.scope === scope && pending.revision === payload.revision) return;
          pendingPayrollRevisionRef.current = { scope, revision: payload.revision };
          setAutomaticCostsRefreshVersion(version => version + 1);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('Não foi possível verificar a revisão remota da folha.', error);
        }
      } finally {
        checking = false;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkPayrollRevision();
    };
    const handleFocus = () => void checkPayrollRevision();
    const handlePageShow = () => void checkPayrollRevision();
    const unsubscribePayrollSync = subscribePayrollSync(signal => {
      if (!payrollSyncSignalAffectsScope(signal, {
        competenceMonth: competence.month,
        competenceYear: competence.year,
        unit: normalizedUnit,
      })) return;
      if (document.visibilityState !== 'visible') return;
      // O sinal pode representar uma unidade dentro da visão global; a nova
      // fotografia completa fornece a revisão composta autoritativa.
      setAutomaticCostsRefreshVersion(version => version + 1);
    });
    const interval = window.setInterval(() => void checkPayrollRevision(), 60_000);

    void checkPayrollRevision();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      unsubscribePayrollSync();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [d.selectedMonth, d.selectedUnit, d.selectedYear]);

  const togglePayrollPayment = async (entry: AutomaticPayrollEntry) => {
    const actionScope = visibleAutomaticCostsScopeRef.current;
    const payrollCompetence = automaticCostsRef.current?.payroll;
    const isPaid = entry.paymentStatus === 'paid';
    const confirmed = await confirmDialog({
      title: isPaid ? 'Desfazer pagamento' : 'Confirmar pagamento',
      message: isPaid
        ? `Deseja devolver o pagamento de ${entry.employeeName} para pendente? O salário e o FGTS serão atualizados juntos.`
        : `Confirma o pagamento de ${entry.employeeName}? O salário e o FGTS serão marcados como pagos juntos.`,
      confirmText: isPaid ? 'Desfazer' : 'Confirmar',
      variant: isPaid ? 'warning' : 'info',
    });
    if (!confirmed) return;
    if (visibleAutomaticCostsScopeRef.current !== actionScope) {
      toast('A unidade ou competência mudou. Confirme o pagamento novamente na tela atual.', 'warning');
      return;
    }

    setPayrollPaymentBusyId(entry.id);
    try {
      const response = await fetch('/api/payroll/payment', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: entry.id,
          unit: entry.unit,
          paymentStatus: isPaid ? 'unpaid' : 'paid',
          expectedUpdatedAt: entry.updatedAt,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 409 && payload.reloadRequired) {
        setAutomaticCostsRefreshVersion(version => version + 1);
      }
      if (!response.ok) throw new Error(payload.error || 'Não foi possível atualizar o pagamento');
      toast(isPaid ? 'Pagamento devolvido para pendente' : 'Pagamento confirmado', 'success');
      if (payrollCompetence) {
        publishPayrollSync({
          competenceMonth: payrollCompetence.competenceMonth,
          competenceYear: payrollCompetence.competenceYear,
          unit: entry.unit,
          revision: null,
        });
      }
      setAutomaticCostsRefreshVersion(version => version + 1);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Não foi possível atualizar o pagamento', 'error');
    } finally {
      setPayrollPaymentBusyId('');
    }
  };

  const toggleVacationAdvance = async (advance: AutomaticVacationAdvance, paymentDate: string) => {
    const scope = visibleAutomaticCostsScopeRef.current;
    const confirmed = await confirmDialog({
      title: advance.isPaid ? 'Desfazer adiantamento' : 'Confirmar adiantamento',
      message: advance.isPaid
        ? `Desfazer o pagamento das férias de ${advance.employeeName}? O abatimento será removido da folha ainda não paga.`
        : `Confirma que ${formatAmount(advance.amount)} foi pago a ${advance.employeeName} em ${paymentDate.split('-').reverse().join('/')}? O valor será abatido da folha das competências correspondentes.`,
      confirmText: advance.isPaid ? 'Desfazer' : 'Confirmar pagamento',
      variant: advance.isPaid ? 'warning' : 'info',
    });
    if (!confirmed) return;
    if (scope !== visibleAutomaticCostsScopeRef.current) {
      toast('A unidade ou o mês mudou. Abra o custo novamente.', 'warning');
      return;
    }
    setPayrollPaymentBusyId(advance.id);
    try {
      const response = await fetch('/api/payroll/vacations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: advance.id, paymentStatus: advance.isPaid ? 'unpaid' : 'paid',
          paymentDate, expectedUpdatedAt: advance.updatedAt,
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Não foi possível atualizar o adiantamento.');
      toast('Adiantamento atualizado na Folha e em Custos.', 'success');
      setAutomaticCostsRefreshVersion(version => version + 1);
      const first = new Date(`${advance.startDate}T00:00:00.000Z`);
      const last = new Date(`${advance.endDate}T00:00:00.000Z`);
      for (let year = first.getUTCFullYear(), month = first.getUTCMonth() + 1;
        year < last.getUTCFullYear() || (year === last.getUTCFullYear() && month <= last.getUTCMonth() + 1);
        month += 1) {
        if (month > 12) { year += 1; month = 1; }
        publishPayrollSync({ competenceMonth: month, competenceYear: year, unit: advance.unit, revision: null });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Erro ao atualizar adiantamento', 'error');
    } finally {
      setPayrollPaymentBusyId('');
    }
  };

  /* ─── Derived Data ─── */
  const filteredFixed = d.fixedExpenses.filter((e: FixedExpense) => e.value > 0 && (d.selectedUnit === 'all' || !e.unit || e.unit === d.selectedUnit));
  const selectedMonthKey = `${d.selectedYear}-${String(d.selectedMonth + 1).padStart(2, '0')}`;
  const unitFilteredBills = d.bills.filter((b: Bill) => d.selectedUnit === 'all' || !b.unit || b.unit === d.selectedUnit);
  const filteredBills = unitFilteredBills.filter((b: Bill) => {
    if (b.type === 'fixo') return true;
    return costEntryMatchesMonth(b.refMonth, b.dueDateManual, d.selectedYear, d.selectedMonth);
  });

  const availableCategories = useMemo(() => {
    const baseCategories = recurrence === 'once' ? BILL_CATEGORIES : FIXED_CATEGORIES;
    const savedCategories = [...filteredFixed, ...filteredBills]
      .map(expense => expense.category?.trim())
      .filter((category): category is string => Boolean(category));

    return Array.from(new Set([...baseCategories, ...savedCategories, ...customCategories]));
  }, [customCategories, filteredBills, filteredFixed, recurrence]);

  const allCostRows: CostRow[] = useMemo(() => {
    const rows: CostRow[] = [];

    const payroll = automaticCosts?.payroll;
    if (payroll && payroll.total > 0) {
      const competenceLabel = `${String(payroll.competenceMonth).padStart(2, '0')}/${payroll.competenceYear}`;
      rows.push({
        id: `automatic-payroll-${competenceLabel}`,
        name: 'Folha de pagamento',
        value: payroll.total,
        periodTotal: payroll.total,
        occurrenceCount: 1,
        recurrence: 'once',
        type: 'fixo',
        category: 'Salários',
        dueInfo: `Automático · dia 5`,
        isPaid: payroll.pendingTotal <= 0 && payroll.paidTotal > 0,
        paidPortion: payroll.paidTotal,
        pendingPortion: payroll.pendingTotal,
        recognizedPortion: 0,
        isHistorical: false,
        source: 'automatic-payroll',
        raw: payroll,
      });
    }

    (automaticCosts?.vacationAdvances || []).forEach(advance => {
      rows.push({
        id: `automatic-vacation-${advance.id}`,
        name: `Férias – adiantamento ${advance.employeeName}`,
        value: advance.amount,
        periodTotal: advance.amount,
        occurrenceCount: 1,
        recurrence: 'once',
        type: 'fixo',
        category: 'Salários',
        dueInfo: advance.date.split('-').reverse().join('/'),
        isPaid: advance.isPaid,
        paidPortion: advance.isPaid ? advance.amount : 0,
        pendingPortion: advance.isPaid ? 0 : advance.amount,
        recognizedPortion: 0,
        isHistorical: false,
        source: 'automatic-vacation',
        raw: advance,
      });
    });

    const productOrders = automaticCosts?.productOrders || [];
    const productOrdersTotal = automaticCosts?.productOrdersTotal
      ?? productOrders.reduce((sum, order) => sum + order.totalPrice, 0);
    if (productOrders.length > 0 && productOrdersTotal > 0) {
      rows.push({
        id: `automatic-products-${selectedMonthKey}`,
        name: d.selectedUnit === 'SBC' ? 'Pedidos' : 'Pedidos de produtos',
        value: productOrdersTotal,
        periodTotal: productOrdersTotal,
        occurrenceCount: 1,
        recurrence: 'once',
        type: 'variavel',
        category: 'Produtos',
        dueInfo: `${productOrders.length} ${productOrders.length === 1 ? 'pedido lançado' : 'pedidos lançados'}`,
        isPaid: false,
        paidPortion: 0,
        pendingPortion: 0,
        recognizedPortion: productOrdersTotal,
        isHistorical: false,
        source: 'automatic-products',
        raw: productOrders,
      });
    }

    resolveRecurringCostsInMonth<FixedExpense>(filteredFixed, d.selectedYear, d.selectedMonth).forEach(e => {
      const fixedRecurrence = e.recurrence || 'monthly';
      const occurrences = recurringCostOccurrencesInMonth(e, d.selectedYear, d.selectedMonth);
      if (occurrences.length === 0) return;
      rows.push({
        id: e.id, name: e.name, value: e.value, periodTotal: e.value * occurrences.length,
        occurrenceCount: occurrences.length, recurrence: fixedRecurrence,
        type: 'fixo', category: e.category,
        dueInfo: fixedRecurrence === 'weekly'
          ? `Semanal · ${occurrences.length} vencimentos`
          : `Mensal · dia ${Number(occurrences[0].slice(8, 10))}`,
        isPaid: false, paidPortion: 0, pendingPortion: e.value * occurrences.length, recognizedPortion: 0,
        isHistorical: Boolean(e.effectiveTo && e.effectiveTo < todayDateKey()), source: 'fixed', raw: e,
      });
    });
    filteredBills.forEach((b: Bill) => {
      const isPaid = d.isBillPaid(b);
      const dueInfo = b.type === 'fixo'
        ? `Dia ${b.dueDay}`
        : (b.dueDateManual ? new Date(b.dueDateManual + 'T12:00:00').toLocaleDateString('pt-BR') : '—');
      rows.push({
        id: b.id, name: b.name, value: b.value, periodTotal: b.value,
        occurrenceCount: 1, recurrence: b.type === 'fixo' ? 'monthly' : 'once',
        type: b.type, category: b.category,
        dueInfo, isPaid, paidPortion: isPaid ? b.value : 0, pendingPortion: isPaid ? 0 : b.value, recognizedPortion: 0,
        isHistorical: false,
        source: 'bill', raw: b,
      });
    });
    return rows.sort((a, b) => {
      const automaticDifference = Number(b.source.startsWith('automatic-')) - Number(a.source.startsWith('automatic-'));
      return automaticDifference || b.periodTotal - a.periodTotal;
    });
  }, [automaticCosts, d, filteredBills, filteredFixed, selectedMonthKey]);

  const costRows = useMemo(() => allCostRows.filter(r => {
      if (filterStatus === 'pago' && r.paidPortion <= 0) return false;
      if (filterStatus === 'pendente' && r.pendingPortion <= 0) return false;
      if (filterType === 'fixo' && r.type !== 'fixo') return false;
      if (filterType === 'variavel' && r.type !== 'variavel') return false;
      return true;
    }).map(row => {
      const isPartial = row.paidPortion > 0 && row.pendingPortion > 0;
      if (!isPartial || filterStatus === 'all') return row;
      const filteredValue = filterStatus === 'pago' ? row.paidPortion : row.pendingPortion;
      return {
        ...row,
        value: filteredValue,
        periodTotal: filteredValue,
        occurrenceCount: 1,
        isPaid: filterStatus === 'pago',
        paidPortion: filterStatus === 'pago' ? filteredValue : 0,
        pendingPortion: filterStatus === 'pendente' ? filteredValue : 0,
        recognizedPortion: 0,
      };
    }).sort((a, b) => {
      const automaticDifference = Number(b.source.startsWith('automatic-')) - Number(a.source.startsWith('automatic-'));
      return automaticDifference || b.periodTotal - a.periodTotal;
    }), [allCostRows, filterStatus, filterType]);

  const automaticCalendarExpenses = useMemo(() => {
    const expenses: Array<{
      key: string;
      name: string;
      value: number;
      category: string;
      date: string;
      isPaid: boolean;
      isRecognized?: boolean;
    }> = [];
    const payroll = automaticCosts?.payroll;
    if (payroll && payroll.total > 0) {
      if (payroll.paidSalaryTotal > 0) {
        expenses.push({
          key: `automatic-payroll-salary-paid-${selectedMonthKey}`,
          name: 'Salários pagos',
          value: payroll.paidSalaryTotal,
          category: 'Salários',
          date: `${selectedMonthKey}-05`,
          isPaid: true,
        });
      }
      if (payroll.pendingSalaryTotal > 0) {
        expenses.push({
          key: `automatic-payroll-salary-pending-${selectedMonthKey}`,
          name: 'Salários pendentes',
          value: payroll.pendingSalaryTotal,
          category: 'Salários',
          date: `${selectedMonthKey}-05`,
          isPaid: false,
        });
      }
      if (payroll.paidFgtsTotal > 0) {
        expenses.push({
          key: `automatic-payroll-fgts-paid-${selectedMonthKey}`,
          name: 'FGTS pago',
          value: payroll.paidFgtsTotal,
          category: 'Encargos trabalhistas',
          date: `${selectedMonthKey}-05`,
          isPaid: true,
        });
      }
      if (payroll.pendingFgtsTotal > 0) {
        expenses.push({
          key: `automatic-payroll-fgts-pending-${selectedMonthKey}`,
          name: 'FGTS pendente',
          value: payroll.pendingFgtsTotal,
          category: 'Encargos trabalhistas',
          date: `${selectedMonthKey}-05`,
          isPaid: false,
        });
      }
    }
    (automaticCosts?.vacationAdvances || []).forEach(advance => expenses.push({
      key: `automatic-vacation-${advance.id}`,
      name: `Férias – adiantamento ${advance.employeeName}`,
      value: advance.amount,
      category: 'Salários',
      date: advance.date,
      isPaid: advance.isPaid,
    }));
    automaticCosts?.productOrders.forEach(order => {
      expenses.push({
        key: `automatic-order-${order.id}`,
        name: order.productName,
        value: order.totalPrice,
        category: 'Produtos',
        date: order.costRecognizedAt.slice(0, 10),
        isPaid: false,
        isRecognized: true,
      });
    });
    return expenses;
  }, [automaticCosts, selectedMonthKey]);

  const reportAutomaticExpenses = useMemo(() => automaticCalendarExpenses.map(expense => ({
    name: expense.name,
    category: expense.category,
    type: expense.category === 'Produtos' ? 'Pedido' : 'Folha automática',
    dueDate: expense.date.split('-').reverse().join('/'),
    value: expense.value,
    status: expense.isRecognized
      ? 'Lançado' as const
      : expense.isPaid ? 'Pago' as const : 'Pendente' as const,
  })), [automaticCalendarExpenses]);

  const resetForm = () => {
    setGroupSelection(null);
    setShowMoreOptions(false);
    setLastSavedCost(null);
    setAddName(''); setAddValue(''); setAddCategory('Outros');
    setAddDueDate(''); setAddRefMonth(''); setAddObs(''); setProductItems([]); setProductFreight(''); setRecurrence('once'); setEditingRow(null);
  };

  const openAddForm = () => {
    resetForm();
    setShowAddForm(true);
  };

  const openProductForm = () => {
    resetForm();
    setAddCategory('Produtos');
    setProductItems([editableProductItem()]);
    setShowAddForm(true);
  };

  const getActiveFixedVersion = (row: CostRow) => {
    if (row.source !== 'fixed') return null;
    const seriesId = row.raw.seriesId || String(row.raw.id);
    return d.fixedExpenses.find((expense: FixedExpense) =>
      !expense.effectiveTo && (expense.seriesId || String(expense.id)) === seriesId
    ) || null;
  };

  const productCostEntries = useMemo(() => {
    const entries: ProductCostEntry[] = [];

    allCostRows.forEach(row => {
      if (!isProductExpenseCategory(row.category)) return;

      if (row.source === 'automatic-products') {
        (row.raw as AutomaticProductOrder[]).forEach(order => {
          const breakdown = productExpenseBreakdown(order.productName, order.totalPrice, null, 0);
          entries.push({
            key: `automatic-order-${order.id}`,
            title: order.productName,
            sourceLabel: 'Módulo Pedidos',
            dueDate: order.costRecognizedAt.slice(0, 10),
            ...breakdown,
            status: 'recognized',
            canEdit: false,
            canTogglePaid: false,
            canDelete: false,
          });
        });
        return;
      }

      const breakdown = productExpenseBreakdown(row.name, row.value, row.raw.items, row.raw.freight);
      const commonEntry = {
        title: row.name,
        sourceLabel: row.source === 'fixed' ? 'Manual recorrente' : 'Manual',
        ...breakdown,
        status: row.isPaid ? 'paid' as const : 'pending' as const,
        row,
        canEdit: !row.isPaid && (!row.isHistorical || Boolean(d.fixedExpenses.find((expense: FixedExpense) => (
          !expense.effectiveTo
          && (expense.seriesId || String(expense.id)) === (row.raw.seriesId || String(row.raw.id))
        )))),
        canTogglePaid: row.source === 'bill',
        canDelete: !row.isHistorical,
      };

      if (row.source === 'fixed') {
        recurringCostOccurrencesInMonth(row.raw, d.selectedYear, d.selectedMonth).forEach(date => {
          entries.push({
            key: `manual-fixed-${row.id}-${date}`,
            dueDate: date,
            ...commonEntry,
          });
        });
        return;
      }

      const lastDay = new Date(d.selectedYear, d.selectedMonth + 1, 0).getDate();
      const dueDay = Math.min(Math.max(Number(row.raw.dueDay) || 1, 1), lastDay);
      entries.push({
        key: `manual-bill-${row.id}`,
        dueDate: row.raw.dueDateManual || `${selectedMonthKey}-${String(dueDay).padStart(2, '0')}`,
        ...commonEntry,
      });
    });

    return entries.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.title.localeCompare(b.title, 'pt-BR'));
  }, [allCostRows, d.selectedMonth, d.selectedYear, d.fixedExpenses, selectedMonthKey]);

  const productTargetMonthKey = useMemo(() => {
    if (recurrence === 'once') {
      const normalizedReference = normalizeCostReferenceMonth(
        addRefMonth,
        Number(addDueDate.slice(0, 4)) || d.selectedYear,
      );
      if (normalizedReference) return normalizedReference;
    }
    return addDueDate.slice(0, 7) || selectedMonthKey;
  }, [addDueDate, addRefMonth, d.selectedYear, recurrence, selectedMonthKey]);

  const existingProductLaunchCount = useMemo(() => {
    const [targetYear, targetMonth] = productTargetMonthKey.split('-').map(Number);
    if (!targetYear || !targetMonth) return 0;
    const matchesUnit = (unit?: string | null) => d.selectedUnit === 'all' || !unit || unit === d.selectedUnit;
    const manualBills = d.bills.filter((bill: Bill) => (
      isProductExpenseCategory(bill.category)
      && matchesUnit(bill.unit)
      && (bill.type === 'fixo' || costEntryMatchesMonth(bill.refMonth, bill.dueDateManual, targetYear, targetMonth - 1))
    )).length;
    const manualFixed = resolveRecurringCostsInMonth<FixedExpense>(
      d.fixedExpenses.filter((expense: FixedExpense) => isProductExpenseCategory(expense.category) && matchesUnit(expense.unit)),
      targetYear,
      targetMonth - 1,
    ).length;
    const automaticOrders = productTargetMonthKey === selectedMonthKey
      ? automaticCosts?.productOrders.length || 0
      : 0;
    return manualBills + manualFixed + automaticOrders;
  }, [automaticCosts?.productOrders.length, d.bills, d.fixedExpenses, d.selectedUnit, productTargetMonthKey, selectedMonthKey]);

  const groupingMonth = manualCostMonth(recurrence === 'once' ? addRefMonth : undefined, addDueDate);
  const groupingUnit = resolveCostEntryUnit(d.selectedUnit, recurrence === 'once' ? d.billUnit : d.fixedUnit);
  const groupingScope = JSON.stringify([groupingMonth, groupingUnit, addCategory, recurrence]);
  const selectedGroup = groupSelection?.scope === groupingScope ? groupSelection.value : null;
  const hasAutomaticGrouping = !editingRow && !isProductExpense && Boolean(automaticExpenseGroupKey(groupingUnit, addCategory, groupingMonth));
  const groupingDraftValue = currencyInputToNumber(addValue) * (recurrence === 'once' ? 1
    : recurringCostOccurrencesInMonth({ value: 0, date: addDueDate, recurrence }, Number(groupingMonth.slice(0, 4)), Number(groupingMonth.slice(5, 7)) - 1).length);
  const canGroupNewExpense = !editingRow && recurrence === 'once' && !isProductExpense && !hasAutomaticGrouping;
  const canSaveAndContinue = !editingRow && !isProductExpense;
  const hasMoreOptions = recurrence === 'once' || canGroupNewExpense;
  const moreOptionsOpen = showMoreOptions || Boolean(addRefMonth) || selectedGroup !== null;
  const moreOptionsSummary = [
    recurrence === 'once' && (addRefMonth ? `Referência ${addRefMonth.split('-').reverse().join('/')}` : 'Mês de referência'),
    canGroupNewExpense && (selectedGroup !== null ? 'Agrupando' : 'Agrupar'),
  ].filter(Boolean).join(' · ');
  const dueShortcuts = useMemo(
    () => dueDateShortcuts([...d.fixedExpenses, ...d.bills], addCategory, d.selectedYear, d.selectedMonth, todayDateKey()),
    [d.fixedExpenses, d.bills, addCategory, d.selectedYear, d.selectedMonth],
  );
  const shouldRequestProductTitle = !isProductExpense || Boolean(editingRow) || existingProductLaunchCount === 0;
  const automaticProductTitle = buildAutomaticProductExpenseName(
    existingProductLaunchCount + 1,
    addDueDate,
    productTargetMonthKey,
  );

  const openEditForm = (row: CostRow) => {
    if (row.source.startsWith('automatic-')) return;
    if (row.isPaid) return;
    const activeVersion = row.isHistorical ? getActiveFixedVersion(row) : null;
    if (row.isHistorical && !activeVersion) return;
    const editableRow = activeVersion
      ? {
          ...row,
          id: activeVersion.id,
          name: activeVersion.name,
          value: activeVersion.value,
          category: activeVersion.category,
          recurrence: activeVersion.recurrence || 'monthly',
          isHistorical: false,
          raw: activeVersion,
        }
      : row;
    setEditingRow(editableRow);
    setAddName(editableRow.name);
    setAddValue(formatCurrency(String(Math.round(editableRow.value * 100))));
    setAddCategory(editableRow.category || 'Outros');
    if (isProductExpenseCategory(editableRow.category)) {
      const storedItems = normalizeProductExpenseItems(editableRow.raw.items);
      const items = storedItems.length > 0
        ? storedItems
        : [{ id: `legado-${editableRow.id}`, name: editableRow.name, quantity: 1, value: editableRow.value }];
      setProductItems(items.map(item => ({
        id: item.id,
        name: item.name,
        quantity: String(item.quantity),
        value: currencyInputValue(item.value),
      })));
      const storedFreight = normalizeProductExpenseFreight(editableRow.raw.freight);
      setProductFreight(storedFreight > 0 ? currencyInputValue(storedFreight) : '');
    } else {
      setProductItems([]);
      setProductFreight('');
    }
    const legacyFixedBillDate = editableRow.source === 'bill' && editableRow.raw.type === 'fixo'
      ? `${d.selectedYear}-${String(d.selectedMonth + 1).padStart(2, '0')}-${String(editableRow.raw.dueDay || 1).padStart(2, '0')}`
      : '';
    setAddDueDate(editableRow.source === 'fixed' ? editableRow.raw.date || '' : editableRow.raw.dueDateManual || legacyFixedBillDate);
    setAddRefMonth(resolveCostReferenceMonth(editableRow.raw.refMonth, editableRow.raw.dueDateManual, d.selectedYear) || '');
    setAddObs(editableRow.raw.obs || '');
    setRecurrence(editableRow.recurrence);
    setShowAddForm(true);
  };

  /* ─── Add/edit cost handler ─── */
  const handleSave = (keepOpen = false) => {
    const normalizedItems = isProductExpense
      ? normalizeProductExpenseItems(productItems.map(item => ({
          id: item.id,
          name: item.name,
          quantity: Number(item.quantity),
          value: currencyInputToNumber(item.value),
        })))
      : [];
    if (isProductExpense && normalizedItems.length !== productItems.length) {
      return alert('Informe nome, quantidade inteira maior que zero e valor unitário para todos os produtos.');
    }
    const freight = isProductExpense ? normalizeProductExpenseFreight(currencyInputToNumber(productFreight)) : 0;
    const val = isProductExpense ? sumProductExpenseTotal(normalizedItems, freight) : currencyInputToNumber(addValue);
    const expenseName = isProductExpense && !shouldRequestProductTitle
      ? automaticProductTitle
      : addName.trim() || (isProductExpense ? '' : addCategory);
    if (!expenseName || val <= 0) return alert(isProductExpense
      ? 'Informe o título do primeiro pedido e os produtos.'
      : 'Informe o valor da despesa.');
    if (!addDueDate) return alert('Informe a data.');
    const referenceMonth = recurrence === 'once'
      ? normalizeCostReferenceMonth(addRefMonth, Number(addDueDate.slice(0, 4)) || d.selectedYear)
      : undefined;
    if (recurrence === 'once' && addRefMonth && !referenceMonth) {
      return alert('Selecione um mês de referência válido ou deixe o campo vazio.');
    }
    const fixedEntryUnit = resolveCostEntryUnit(d.selectedUnit, d.fixedUnit);
    const billEntryUnit = resolveCostEntryUnit(d.selectedUnit, d.billUnit);
    const groupingTarget = canGroupNewExpense && selectedGroup !== null
      ? groupingCandidates({ fixed: d.fixedExpenses, bills: d.bills }, groupingMonth, groupingUnit, addCategory)
          .find(candidate => `${candidate.target.source}:${candidate.target.id}` === selectedGroup)?.target
      : undefined;
    if (canGroupNewExpense && selectedGroup !== null && !groupingTarget) {
      toast('Selecione uma despesa compatível ou desative o agrupamento.', 'warning');
      return;
    }

    const fixedDraft = {
      name: expenseName,
      value: addValue,
      category: addCategory,
      date: addDueDate,
      unit: fixedEntryUnit,
      obs: addObs,
      recurrence: recurrence === 'weekly' ? 'weekly' : 'monthly',
      items: isProductExpense ? normalizedItems : undefined,
      freight: isProductExpense && freight > 0 ? freight : undefined,
    };
    const billDraft = {
          name: expenseName,
          value: addValue,
          type: 'variavel',
          dueDate: addDueDate,
          category: addCategory,
          unit: billEntryUnit,
          refMonth: referenceMonth || '',
          obs: addObs,
          items: isProductExpense ? normalizedItems : undefined,
          freight: isProductExpense && freight > 0 ? freight : undefined,
          groupTarget: groupingTarget,
    };

    let saved = false;
    if (!editingRow) {
      saved = recurrence === 'once' ? d.addBill(billDraft) : d.addFixed(fixedDraft);
    } else if (editingRow.source === 'fixed') {
      if (recurrence === 'once') {
        saved = d.addBill(billDraft);
        if (saved) d.endFixed(editingRow.id, todayDateKey());
      } else {
        saved = d.reviseFixed(editingRow.id, fixedDraft, currentMonthStartDateKey());
      }
    } else if (recurrence === 'once') {
      d.editBill(editingRow.id, {
        name: expenseName, value: val, type: 'variavel', dueDay: null,
        dueDateManual: addDueDate, category: addCategory, unit: billEntryUnit,
        refMonth: referenceMonth, obs: addObs || undefined,
        items: isProductExpense ? normalizedItems : undefined,
        freight: isProductExpense && freight > 0 ? freight : undefined,
      });
      saved = true;
    } else {
      saved = d.addFixed(fixedDraft);
      if (saved) d.deleteBill(editingRow.id);
    }

    if (!saved) return;
    const targetMonthKey = recurrence === 'once'
      ? referenceMonth || addDueDate.slice(0, 7)
      : addDueDate.slice(0, 7);
    const shouldFollowMonth = recurrence === 'once' || targetMonthKey > selectedMonthKey;
    const landsInOtherMonth = !editingRow && shouldFollowMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(targetMonthKey) && targetMonthKey !== selectedMonthKey;
    const [targetYear, targetMonth] = targetMonthKey.split('-').map(Number);
    const otherMonthLabel = landsInOtherMonth ? `${MONTHS[targetMonth - 1]}/${targetYear}` : '';

    if (isProductExpense) {
      // The Produtos tab only lists the selected month, so products still follow the launch month.
      if (landsInOtherMonth) {
        d.setSelectedYear(targetYear);
        d.setSelectedMonth(targetMonth - 1);
      }
      setViewMode('produtos');
      toast('Pedido adicionado na aba Produtos.', 'success');
    } else if (!keepOpen) {
      toast(otherMonthLabel
        ? `Despesa adicionada em ${otherMonthLabel}${recurrence === 'once' ? '' : ' (a partir desse mês)'}.`
        : 'Despesa adicionada.', 'success');
    }

    if (keepOpen && !editingRow && !isProductExpense) {
      setLastSavedCost({ name: expenseName, value: val, otherMonthLabel });
      setAddName(''); setAddValue(''); setGroupSelection(null);
      requestAnimationFrame(() => {
        const valueInput = document.getElementById('cost-value');
        // Keep the confirmation with the new month total in view while typing the next value.
        valueInput?.closest('[role="dialog"] > div')?.scrollTo({ top: 0, behavior: 'smooth' });
        valueInput?.focus({ preventScroll: true });
      });
      return;
    }
    resetForm();
    setShowAddForm(false);
  };

  const handleCreateCategory = (category: string) => {
    setCustomCategories(current => current.some(item => item.toLocaleLowerCase('pt-BR') === category.toLocaleLowerCase('pt-BR'))
      ? current
      : [...current, category]);
  };

  const handleCategoryChange = (category: string) => {
    setAddCategory(category);
    if (isProductExpenseCategory(category) && productItems.length === 0) {
      setProductItems([editableProductItem('', addValue)]);
    }
  };

  /* ─── Delete handler ─── */
  const handleDelete = (row: CostRow) => {
    if (row.source.startsWith('automatic-')) return;
    if (confirm(`Deseja excluir ${row.name}?`)) {
      if (row.source === 'fixed') d.deleteFixed(row.id);
      else d.deleteBill(row.id);
    }
  };

  const handleGenerateReport = async () => {
    if (generatingReport || loadingAutomaticCosts || automaticCostsError || d.backupLoading || d.backupError) return;
    setGeneratingReport(true);
    try {
      const { downloadMonthlyFinancialReport } = await import('@/lib/monthly-financial-report');
      await downloadMonthlyFinancialReport({
        selectedMonth: d.selectedMonth,
        selectedYear: d.selectedYear,
        selectedUnit: d.selectedUnit,
        logs: d.logs,
        fixedExpenses: d.fixedExpenses,
        bills: d.bills,
        additionalExpenses: reportAutomaticExpenses,
      });
    } catch (error) {
      console.error('[Financial Report] Falha ao gerar PDF:', error);
      alert(error instanceof Error
        ? error.message
        : 'Não foi possível gerar o relatório financeiro. Tente novamente.');
    } finally {
      setGeneratingReport(false);
    }
  };

  const totalPendente = costRows.reduce((sum, row) => sum + row.pendingPortion, 0);
  const totalPago = costRows.reduce((sum, row) => sum + row.paidPortion, 0);
  const totalLancado = costRows.reduce((sum, row) => sum + row.recognizedPortion, 0);
  const totalDespesas = totalPendente + totalPago + totalLancado;
  const displayedExpenseRows = costRows.filter(row => !isProductExpenseCategory(row.category)
    || (d.selectedUnit === 'SBC' && row.source === 'automatic-products'));
  const automaticExpenseRows = displayedExpenseRows.filter(row => row.source.startsWith('automatic-'));
  const manualExpenseRows = displayedExpenseRows.filter(row => !row.source.startsWith('automatic-'));
  const totalAutomatic = costRows.reduce((sum, row) => row.source.startsWith('automatic-') ? sum + row.periodTotal : sum, 0);
  const totalManual = totalDespesas - totalAutomatic;
  const pendingCount = costRows.filter(row => row.pendingPortion > 0).length;
  const paidCount = costRows.filter(row => row.paidPortion > 0).length;
  const costKey = (row: CostRow) => `${row.source}:${row.id}`;
  const activeKey = selection?.scope === requestedAutomaticCostsScope
    ? selection.key
    : sideDetails && displayedExpenseRows[0] ? costKey(displayedExpenseRows[0]) : null;
  const selectedRow = displayedExpenseRows.find(row => costKey(row) === activeKey);
  const toggleDetails = (row: CostRow) => setSelection({
    scope: requestedAutomaticCostsScope,
    key: row === selectedRow ? null : costKey(row),
  });
  const toggleManualPayment = (row: CostRow) => row.isPaid ? d.unmarkBillPaid(row.raw) : d.markPaid(Number(row.id));
  const manualActionsDisabled = d.backupLoading || Boolean(d.backupError);
  const selectedIsAutomatic = selectedRow?.source.startsWith('automatic-');
  const selectedPayroll = selectedRow?.source === 'automatic-payroll' ? selectedRow.raw as AutomaticPayrollCost : null;
  const selectedUnit = selectedPayroll
    ? selectedPayroll.units.length === 1 ? selectedPayroll.units[0].unit : null
    : selectedRow?.raw.unit;
  const details = selectedRow && (
    <aside id={COST_DETAILS_ID} className={styles.inspector} aria-labelledby="cost-details-title">
      <div className={styles.inspectorHeader}>
        <div>
          <h3 id="cost-details-title">{selectedRow.name}</h3>
          <p>{selectedIsAutomatic ? automaticCostLabel(selectedRow) : selectedRow.category}{selectedUnit ? ` · ${selectedUnit}` : ''}</p>
          <p>{selectedRow.dueInfo}</p>
        </div>
        <button
          type="button"
          className={styles.closeDetails}
          aria-label="Fechar detalhes da despesa"
          onClick={() => {
            document.querySelector<HTMLButtonElement>(`button[aria-controls="${COST_DETAILS_ID}"][aria-expanded="true"]`)?.focus({ preventScroll: true });
            toggleDetails(selectedRow);
          }}
        ><span className="material-symbols-outlined" aria-hidden="true">close</span></button>
      </div>
      <div className={styles.statusBox}>
        <CostStatus row={selectedRow} />
        {selectedPayroll && selectedPayroll.entries?.length > 0 && (
          <button type="button" className={styles.detailAction} onClick={() => {
            const payments = document.getElementById('cost-payroll-payments');
            payments?.focus({ preventScroll: true });
            payments?.scrollIntoView({ block: 'nearest' });
          }}>Ver pagamentos por colaborador</button>
        )}
        {selectedRow.source === 'bill' && (
          <button
            type="button"
            className={styles.detailAction}
            data-pay-action={selectedRow.isPaid ? 'undo' : 'confirm'}
            disabled={manualActionsDisabled}
            onClick={() => toggleManualPayment(selectedRow)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">{selectedRow.isPaid ? 'undo' : 'check'}</span>
            {selectedRow.isPaid ? 'Desfazer baixa' : 'Confirmar baixa'}
          </button>
        )}
      </div>
      <div className={styles.detailFigures}>
        <div><small>Valor total</small><strong>{formatAmount(selectedRow.periodTotal)}</strong><small>{filterStatus === 'all' ? 'Custo no mês' : 'Custo no filtro'}</small></div>
        <div><small>Classificação</small><strong>{selectedRow.type === 'fixo' ? 'Fixo' : 'Variável'}</strong><small>{selectedRow.occurrenceCount} {selectedRow.occurrenceCount === 1 ? 'lançamento' : 'lançamentos'}</small></div>
      </div>
      {selectedIsAutomatic ? (
        <AutomaticCostDetails
          row={selectedRow}
          canOpenOrders={canOpenOrders}
          canManagePayrollPayments={automaticCosts?.canManagePayrollPayments === true}
          payrollPaymentBusyId={payrollPaymentBusyId}
          onTogglePayrollPayment={entry => void togglePayrollPayment(entry)}
          onToggleVacationAdvance={(advance, paymentDate) => void toggleVacationAdvance(advance, paymentDate)}
        />
      ) : (
        <div className={styles.composition}>
          <strong>Composição do lançamento</strong>
          <p>{selectedRow.recurrence === 'weekly' ? 'Semanal' : selectedRow.recurrence === 'monthly' ? 'Mensal' : 'Único'} · {formatAmount(selectedRow.value)} por lançamento</p>
          {selectedRow.raw.obs && <p>{selectedRow.raw.obs}</p>}
        </div>
      )}
    </aside>
  );
  const dreDataUnavailable = viewMode === 'lucratividade'
    && (d.backupLoading || Boolean(d.backupError) || !automaticCosts);

  return (
    <CostValueVisibilityContext.Provider value={valuesHidden}>
    <div className={`costs-page ${styles.root} ${dreOnly ? styles.standalone : ''}`}>
      <header className={styles.header}>
        {!dreOnly && (
          <div className={styles.heading}>
            <span className={styles.headingIcon}><span className="material-symbols-outlined" aria-hidden="true">account_balance</span></span>
            <div><h1>Custos</h1><p>Gestão Financeira Virtuosa · Controle de despesas e repasses</p></div>
          </div>
        )}
        <div className={styles.actions}>
          <button
            type="button"
            onClick={() => setValuesHidden(current => !current)}
            aria-pressed={valuesHidden}
            aria-label={valuesHidden ? 'Mostrar valores' : 'Ocultar valores'}
          >
            <span className="material-symbols-outlined" aria-hidden="true">{valuesHidden ? 'visibility_off' : 'visibility'}</span>
            {valuesHidden ? 'Mostrar valores' : 'Ocultar valores'}
          </button>
          <button
            type="button"
            onClick={handleGenerateReport}
            disabled={generatingReport || loadingAutomaticCosts || Boolean(automaticCostsError) || manualActionsDisabled}
            title={automaticCostsError || d.backupError ? 'Relatório indisponível enquanto todos os dados financeiros não carregarem' : 'Gerar relatório financeiro mensal em PDF'}
          >
            <span className={`${styles.reportIcon} material-symbols-outlined`} aria-hidden="true">picture_as_pdf</span>
            {generatingReport ? 'Gerando...' : loadingAutomaticCosts || d.backupLoading ? 'Atualizando...' : 'Relatório PDF'}
          </button>
          {viewMode === 'pagamentos' && (
            <>
              {canOpenOrders && <a href="/pedidos"><span className="material-symbols-outlined" aria-hidden="true">shopping_cart</span>Pedidos</a>}
              <button type="button" className={styles.primary} onClick={openAddForm} disabled={manualActionsDisabled}>
                <span className="material-symbols-outlined" aria-hidden="true">add</span>Nova Despesa
              </button>
            </>
          )}
        </div>
      </header>
      <div className={styles.navigation}>
        <PeriodSelector selectedMonth={d.selectedMonth} setSelectedMonth={d.setSelectedMonth} selectedYear={d.selectedYear} setSelectedYear={d.setSelectedYear} />
        <div className={styles.tabs} role="tablist" aria-label="Visões de custos e DRE">
          {(Object.keys(COST_VIEWS) as CostsViewMode[]).filter(view => !dreOnly || view === 'lucratividade').map(view => (
            <button type="button" key={view} role="tab" aria-selected={viewMode === view} onClick={() => setViewMode(view)}>{COST_VIEWS[view]}</button>
          ))}
        </div>
      </div>

      {automaticCostsError && (
        <div role="alert" style={{ marginBottom: 16, padding: '12px 14px', borderRadius: 12, border: '1px solid rgba(245,158,11,0.3)', background: 'rgba(245,158,11,0.08)', color: '#b45309', fontSize: '0.82rem', fontWeight: 650 }}>
          {automaticCosts
            ? 'Mantendo a última atualização válida dos custos automáticos. '
            : 'Custos manuais carregados. '}
          {automaticCostsError}
        </div>
      )}

      {viewMode === 'lucratividade' && d.backupError && (
        <div role="alert" style={{ marginBottom: 16, padding: '12px 14px', borderRadius: 12, border: '1px solid rgba(239,68,68,0.28)', background: 'rgba(239,68,68,0.08)', color: '#b91c1c', fontSize: '0.82rem', fontWeight: 650 }}>
          {d.backupError} O DRE foi bloqueado para não exibir totais incompletos.
        </div>
      )}

      {!loadingAutomaticCosts && !automaticCostsError && automaticCosts && automaticCosts.missingPayrollUnits.length > 0 && (
        <div role="status" style={{ marginBottom: 16, padding: '12px 14px', borderRadius: 12, border: '1px solid rgba(59,130,246,0.28)', background: 'rgba(59,130,246,0.08)', color: '#2563eb', fontSize: '0.82rem', fontWeight: 650, lineHeight: 1.5 }}>
          <strong>Folha ainda não refletida:</strong>{' '}
          não há folha cadastrada para {automaticCosts.missingPayrollUnits.join(', ')}.
          Cadastre a folha do mês selecionado em Folha de Pagamento; os valores aparecerão aqui automaticamente, sem copiar ou estimar dados.
        </div>
      )}

      {dreDataUnavailable ? (
        <div
          role={automaticCostsError || d.backupError ? 'alert' : 'status'}
          style={{
            minHeight: 180,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
            border: '1px solid var(--border)',
            borderRadius: 16,
            background: 'var(--card-bg)',
            color: 'var(--text-muted)',
            textAlign: 'center',
            fontWeight: 650,
          }}
        >
          {automaticCostsError
            ? 'Não foi possível atualizar os custos automáticos. Tente novamente para exibir o DRE sem valores incompletos.'
            : d.backupError
              ? 'Não foi possível carregar receitas e despesas. Atualize a página para tentar novamente.'
              : 'Atualizando todos os valores do DRE…'}
        </div>
      ) : viewMode === 'lucratividade' ? (
        <LucratividadeView
          d={d}
          automaticFixedCosts={(automaticCosts?.payroll?.total || 0)
            + (automaticCosts?.vacationAdvances || []).reduce((sum, advance) => sum + advance.amount, 0)}
          automaticVariableCosts={automaticCosts?.productOrdersTotal || 0}
        />
      ) : viewMode === 'produtos' ? (
        <ProductCostsView
          entries={productCostEntries}
          loading={loadingAutomaticCosts}
          canOpenOrders={canOpenOrders}
          onAdd={openProductForm}
          onEdit={openEditForm}
          onTogglePaid={row => row.isPaid ? d.unmarkBillPaid(row.raw) : d.markPaid(row.id)}
          onDelete={handleDelete}
        />
      ) : viewMode === 'receitas' ? (
        <RevenueView d={d} />
      ) : viewMode === 'calendario' ? (
        <CostCalendar
          fixedExpenses={filteredFixed}
          bills={unitFilteredBills}
          revenues={d.logs.filter((entry: LogEntry) =>
            isManualRevenue(entry) && (d.selectedUnit === 'all' || entry.unit === d.selectedUnit)
          )}
          selectedMonth={d.selectedMonth}
          selectedYear={d.selectedYear}
          automaticExpenses={automaticCalendarExpenses}
        />
      ) : (
        <>
          <section className={styles.summary} aria-label="Resumo de custos do mês" aria-busy={loadingAutomaticCosts || d.backupLoading}>
            <article className={styles.indicator}>
              <h2>Total pendente</h2>
              <span className="material-symbols-outlined" aria-hidden="true">schedule</span>
              <strong>{formatAmount(totalPendente)}</strong>
              <small>{pendingCount} {pendingCount === 1 ? 'lançamento aguardando baixa' : 'lançamentos aguardando baixa'}</small>
            </article>
            <article className={styles.indicator}>
              <h2>Total pago</h2>
              <span className="material-symbols-outlined" aria-hidden="true">check_circle</span>
              <strong>{formatAmount(totalPago)}</strong>
              <small>{paidCount} {paidCount === 1 ? 'lançamento com pagamento' : 'lançamentos com pagamento'}</small>
            </article>
            <article className={styles.indicator}>
              <h2>Total do mês</h2>
              <span className="material-symbols-outlined" aria-hidden="true">account_balance_wallet</span>
              <strong>{formatAmount(totalDespesas)}</strong>
              <small>Automático {formatAmount(totalAutomatic)} · Manual {formatAmount(totalManual)}</small>
              {totalLancado > 0 && <small>Inclui {formatAmount(totalLancado)} do módulo Pedidos</small>}
              {loadingAutomaticCosts && <small role="status">Atualizando folha e pedidos...</small>}
            </article>
          </section>

          <div className={styles.workspace} data-side-details={sideDetails && Boolean(selectedRow)}>
            <section className={styles.list} aria-labelledby="cost-list-title">
              <div className={styles.filters}>
                <div role="group" aria-label="Status do pagamento">
                  {(['all', 'pendente', 'pago'] as const).map(option => (
                    <button type="button" key={option} aria-pressed={filterStatus === option} onClick={() => setFilterStatus(option)}>
                      {option === 'all' ? 'Todos os Status' : option === 'pendente' ? 'Pendentes' : 'Pagos'}
                    </button>
                  ))}
                </div>
                <div role="group" aria-label="Tipo de custo">
                  {(['all', 'fixo', 'variavel'] as const).map(option => (
                    <button type="button" key={option} aria-pressed={filterType === option} onClick={() => setFilterType(option)}>
                      {option === 'all' ? 'Todos os Tipos' : option === 'fixo' ? 'Custos Fixos' : 'Custos Variáveis'}
                    </button>
                  ))}
                </div>
              </div>
              <div className={styles.listHeading}>
                <h2 id="cost-list-title">Custos automáticos e despesas manuais</h2>
                <small>{displayedExpenseRows.length} {displayedExpenseRows.length === 1 ? 'item' : 'itens'}</small>
              </div>

              {automaticExpenseRows.length > 0 && (
                <div className={styles.autoTable}>
                  <table>
                    <caption className="sr-only">Custos automáticos</caption>
                    <thead>
                      <tr>
                        <th scope="col">Despesa / Categoria</th>
                        <th scope="col">Tipo</th>
                        <th scope="col">Valor</th>
                        <th scope="col">Status</th>
                        <th scope="col"><span className="sr-only">Detalhes</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {automaticExpenseRows.map(row => {
                        const payroll = row.source === 'automatic-payroll' ? row.raw as AutomaticPayrollCost : null;
                        const displayedValue = payroll
                          ? filterStatus === 'pago' ? payroll.paidSalaryTotal : filterStatus === 'pendente' ? payroll.pendingSalaryTotal : payroll.salaryTotal
                          : row.value;
                        const displayedFgts = payroll
                          ? filterStatus === 'pago' ? payroll.paidFgtsTotal : filterStatus === 'pendente' ? payroll.pendingFgtsTotal : payroll.fgtsTotal
                          : 0;
                        const expanded = row === selectedRow;
                        return (
                          <Fragment key={row.id}>
                            <tr className={`cost-main-row ${styles.autoRow}`} data-selected={expanded}>
                              <td className="cost-name-cell">
                                <strong className={styles.rowTitle}>{row.name}</strong>
                                <span className={styles.rowMeta}>{row.category} · {automaticCostLabel(row)} · {row.dueInfo}</span>
                              </td>
                              <td className={styles.rowKindCell}><span className={styles.rowType}>{row.type === 'fixo' ? 'Fixo' : 'Variável'}</span></td>
                              <td className="cost-value-cell">
                                {formatAmount(displayedValue)}
                                {payroll && (
                                  <div className={styles.rowMeta}>
                                    Salários líquidos · FGTS {formatAmount(displayedFgts)} · Custo total {formatAmount(displayedValue + displayedFgts)}
                                    {filterStatus === 'all' && ` · Pago ${formatAmount(payroll.paidTotal)} · Pendente ${formatAmount(payroll.pendingTotal)}`}
                                  </div>
                                )}
                              </td>
                              <td className={styles.rowStatusCell}><CostStatus row={row} /></td>
                              <td className={styles.rowActionsCell}>
                                <button
                                  type="button"
                                  className={styles.rowIcon}
                                  aria-expanded={expanded}
                                  aria-controls={expanded ? COST_DETAILS_ID : undefined}
                                  aria-label={`${expanded ? 'Recolher' : 'Exibir'} detalhes de ${row.name}`}
                                  onClick={() => toggleDetails(row)}
                                >
                                  <span className="material-symbols-outlined" aria-hidden="true">{expanded ? 'expand_less' : 'chevron_right'}</span>
                                </button>
                              </td>
                            </tr>
                            {expanded && !sideDetails && <tr className={styles.inlineDetailRow}><td colSpan={5}>{details}</td></tr>}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              <CostExpenseList
                rows={manualExpenseRows}
                month={selectedMonthKey}
                filtered={filterStatus !== 'all' || filterType !== 'all'}
                loading={d.backupLoading}
                error={d.backupError}
                canEdit={row => !row.isPaid && (!row.isHistorical || Boolean(getActiveFixedVersion(row)))}
                onEdit={openEditForm}
                onDelete={handleDelete}
                onTogglePaid={toggleManualPayment}
                onUngroup={row => d.ungroupCostEntry({ source: row.source, id: Number(row.id) }, selectedMonthKey)}
                selectedRow={selectedRow}
                onToggleDetails={toggleDetails}
                detailsId={COST_DETAILS_ID}
                inlineDetails={sideDetails ? undefined : details}
              />
            </section>
            {sideDetails && details}
          </div>
        </>
      )}

      {showAddForm && (
        <div role="dialog" aria-modal="true" aria-label={editingRow ? 'Editar despesa' : 'Nova despesa'} style={{ position: 'fixed', inset: 0, padding: 16, background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)', zIndex: 10000, display: 'flex', alignItems: 'center', justifyContent: 'center', animation: 'fadeSlide 0.2s ease-out', overflowY: 'auto' }}>
          <div style={{ background: 'var(--card-bg)', width: '100%', maxWidth: 600, maxHeight: 'calc(100dvh - 32px)', overflowY: 'auto', borderRadius: 20, padding: 'clamp(20px, 5vw, 32px)', border: '1px solid var(--border)', boxShadow: '0 24px 60px rgba(0,0,0,0.2)' }}>
            <h2 style={{ margin: '0 0 20px', fontSize: '1.3rem', fontWeight: 800, color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="material-symbols-outlined" style={{ color: 'var(--primary)' }}>{editingRow ? 'edit' : 'add_circle'}</span>
              {editingRow
                ? isProductExpense ? 'Editar Pedido' : 'Editar Despesa'
                : isProductExpense ? 'Novo Pedido' : 'Nova Despesa'}
            </h2>

            <div style={{ display: 'grid', gap: 18 }}>
              {lastSavedCost && (
                <div className="cost-form-saved" role="status">
                  <span className="material-symbols-outlined" aria-hidden="true">check_circle</span>
                  <div>
                    <strong>{lastSavedCost.name} · {formatAmount(lastSavedCost.value)} adicionada{lastSavedCost.otherMonthLabel ? ` em ${lastSavedCost.otherMonthLabel}` : ''}</strong>
                    <p>Total de {MONTHS[d.selectedMonth]}/{d.selectedYear}: {formatAmount(totalDespesas)}</p>
                  </div>
                </div>
              )}
              <div>
                <span style={FIELD_LABEL_STYLE}>Do que é esse gasto?</span>
                <CostCategoryGrid
                  value={addCategory}
                  onChange={handleCategoryChange}
                  categories={availableCategories}
                  onCreateCategory={handleCreateCategory}
                />
              </div>

              {isProductExpense && (shouldRequestProductTitle ? (
                <div>
                  <label htmlFor="cost-product-title" style={FIELD_LABEL_STYLE}>
                    {editingRow ? 'Título do Pedido' : 'Título do primeiro pedido do mês'}
                  </label>
                  <input id="cost-product-title" type="text" value={addName} onChange={e => setAddName(e.target.value)} placeholder="Ex: Compra de setembro, Fornecedor..." style={FIELD_INPUT_STYLE} />
                </div>
              ) : (
                <div className="product-expense-auto-title" aria-live="polite">
                  <span className="material-symbols-outlined">auto_awesome</span>
                  <div>
                    <strong>{automaticProductTitle}</strong>
                    <p>Já existe lançamento de Produtos neste mês. A identificação será criada automaticamente.</p>
                  </div>
                </div>
              ))}

              {isProductExpense && (
                <ProductExpenseItemsEditor
                  items={productItems}
                  total={productItemsSubtotal}
                  onChange={setProductItems}
                />
              )}

              {isProductExpense && (
                <ProductExpenseSummary
                  itemsSubtotal={productItemsSubtotal}
                  freight={productFreight}
                  total={productExpenseTotal}
                  onFreightChange={setProductFreight}
                />
              )}

              {isProductExpense && (
                <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '0.76rem', lineHeight: 1.5 }}>
                  Após salvar, este lançamento aparecerá na aba Produtos do mês de referência.
                </p>
              )}

              <div>
                <div className="product-expense-value-date" style={{ display: 'grid', gridTemplateColumns: isProductExpense ? 'minmax(0, 1fr)' : 'minmax(0, 1.2fr) minmax(0, 1fr)', gap: 12 }}>
                  {!isProductExpense && (
                    <div style={{ minWidth: 0 }}>
                      <label htmlFor="cost-value" style={FIELD_LABEL_STYLE}>Valor</label>
                      <input id="cost-value" type="text" inputMode="numeric" value={addValue} onChange={e => setAddValue(formatCurrency(e.target.value))} placeholder="R$ 0,00" style={{ ...FIELD_INPUT_STYLE, height: 50, fontSize: '1.2rem', fontWeight: 800 }} />
                    </div>
                  )}
                  <div style={{ minWidth: 0 }}>
                    <span style={FIELD_LABEL_STYLE}>{recurrence === 'once' ? 'Vencimento' : 'Primeiro vencimento'}</span>
                    <DatePicker
                      value={addDueDate}
                      onChange={setAddDueDate}
                      variant="input"
                      calendarSize="small"
                      placeholder="DD/MM/AAAA"
                      inputStyle={{ height: 50, borderRadius: 10 }}
                    />
                  </div>
                </div>
                <DueDateShortcuts shortcuts={dueShortcuts} value={addDueDate} onChange={setAddDueDate} />
              </div>

              {!isProductExpense && (
                <div>
                  <label htmlFor="cost-detail" style={FIELD_LABEL_STYLE}>
                    Detalhe <span style={{ fontWeight: 500 }}>(opcional)</span>
                  </label>
                  <input id="cost-detail" type="text" value={addName} onChange={e => setAddName(e.target.value)} placeholder="Ex: Vivo Fibra – unidade SBC" style={FIELD_INPUT_STYLE} />
                  <p style={{ margin: '6px 0 0', color: 'var(--text-muted)', fontSize: '0.74rem', lineHeight: 1.4 }}>
                    Se ficar vazio, aparece como “{addCategory}” na lista.
                  </p>
                </div>
              )}

              <div>
                <span style={FIELD_LABEL_STYLE}>Repete?</span>
                <CostRecurrencePicker value={recurrence} onChange={setRecurrence} />
                {editingRow?.source === 'fixed' && (
                  <div style={{ marginTop: 8, color: 'var(--text-muted)', fontSize: '0.72rem', lineHeight: 1.4 }}>
                    A nova configuração valerá a partir de hoje. Os meses anteriores serão preservados.
                  </div>
                )}
              </div>

              {hasAutomaticGrouping && <AutomaticCostGroupingNotice
                fixed={d.fixedExpenses} bills={d.bills} month={groupingMonth} unit={groupingUnit}
                category={addCategory} value={groupingDraftValue}
              />}

              {hasMoreOptions && (
                <CostFormMoreOptions open={moreOptionsOpen} summary={moreOptionsSummary} onToggle={() => setShowMoreOptions(!moreOptionsOpen)}>
                  {recurrence === 'once' && (
                    <CostReferenceMonthPicker
                      value={addRefMonth}
                      dueDate={addDueDate}
                      selectedYear={d.selectedYear}
                      onChange={setAddRefMonth}
                    />
                  )}
                  {canGroupNewExpense && <CostGroupingPicker
                    fixed={d.fixedExpenses} bills={d.bills}
                    month={groupingMonth} unit={groupingUnit} category={addCategory}
                    selection={selectedGroup}
                    disabled={d.backupLoading || Boolean(d.backupError)}
                    onChange={value => setGroupSelection({ scope: groupingScope, value })}
                  />}
                </CostFormMoreOptions>
              )}
            </div>

            <div className="cost-form-actions" data-actions={canSaveAndContinue ? 3 : 2}>
              <button type="button" onClick={() => { resetForm(); setShowAddForm(false); }} className="cost-form-cancel">
                {lastSavedCost ? 'Fechar' : 'Cancelar'}
              </button>
              {canSaveAndContinue && (
                <button type="button" onClick={() => handleSave(true)} className="cost-form-continue">
                  Salvar e lançar outro
                </button>
              )}
              <button type="button" onClick={() => handleSave()} className="cost-form-submit">
                {editingRow
                  ? 'Salvar Alterações'
                  : isProductExpense
                    ? 'Adicionar Pedido'
                    : currencyInputToNumber(addValue) > 0 ? `Adicionar · ${formatAmount(currencyInputToNumber(addValue))}` : 'Adicionar Despesa'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        .cost-form-actions { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 10px; margin-top: 24px; }
        .cost-form-actions button { min-width: 0; min-height: 48px; padding: 12px; border-radius: 10px; font-family: inherit; font-size: 0.95rem; font-weight: 700; cursor: pointer; }
        .cost-form-cancel, .cost-form-continue { border: 1px solid var(--border); background: var(--bg); color: var(--text-main); }
        .cost-form-continue { color: var(--primary) !important; border-color: rgba(139, 92, 246, 0.45) !important; }
        .cost-form-submit { border: none; background: var(--primary); color: #fff; box-shadow: 0 4px 12px rgba(230, 0, 126, 0.2); }
        .cost-form-actions[data-actions="3"] { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
        .cost-form-actions[data-actions="3"] .cost-form-submit { grid-column: 1 / -1; grid-row: 1; }
        .cost-form-saved { display: flex; align-items: flex-start; gap: 10px; padding: 12px 14px; border: 1px solid rgba(16, 185, 129, 0.35); border-radius: 10px; background: rgba(16, 185, 129, 0.1); color: var(--text-main); }
        .cost-form-saved > span { color: #10b981; font-size: 20px; }
        .cost-form-saved strong { display: block; font-size: 0.85rem; overflow-wrap: anywhere; }
        .cost-form-saved p { margin: 3px 0 0; color: var(--text-muted); font-size: 0.78rem; font-weight: 600; }
        @media (min-width: 640px) {
          .cost-form-actions[data-actions="3"] { grid-template-columns: minmax(0, 0.7fr) minmax(0, 1.3fr) minmax(0, 1.4fr); }
          .cost-form-actions[data-actions="3"] button { white-space: nowrap; }
          .cost-form-actions[data-actions="3"] .cost-form-submit { grid-column: auto; grid-row: auto; }
        }
        @keyframes fadeSlide {
          from { opacity: 0; transform: translateY(-10px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .product-expense-auto-title {
          display: flex;
          align-items: flex-start;
          gap: 10px;
          padding: 12px 14px;
          border: 1px solid rgba(139, 92, 246, 0.3);
          border-radius: 10px;
          background: rgba(139, 92, 246, 0.08);
          color: var(--text-main);
        }
        .product-expense-auto-title > span { color: var(--primary); font-size: 20px; }
        .product-expense-auto-title strong { display: block; font-size: 0.85rem; }
        .product-expense-auto-title p { margin: 3px 0 0; color: var(--text-muted); font-size: 0.72rem; line-height: 1.4; }
        .product-costs-view { display: grid; gap: 16px; }
        .product-costs-heading {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 18px;
          padding: 20px;
          border: 1px solid var(--border);
          border-radius: 16px;
          background: var(--card-bg);
        }
        .product-costs-heading h2 { margin: 0; color: var(--text-main); font-size: 1.1rem; font-weight: 850; }
        .product-costs-heading p { max-width: 620px; margin: 5px 0 0; color: var(--text-muted); font-size: 0.78rem; line-height: 1.45; }
        .product-costs-heading-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
        .product-costs-heading-actions a,
        .product-costs-heading-actions button {
          display: inline-flex;
          min-height: 44px;
          align-items: center;
          justify-content: center;
          gap: 6px;
          padding: 9px 13px;
          border-radius: 10px;
          border: 1px solid var(--border);
          background: var(--bg);
          color: var(--text-main);
          font: inherit;
          font-size: 0.78rem;
          font-weight: 800;
          text-decoration: none;
          cursor: pointer;
        }
        .product-costs-heading-actions button { border-color: var(--primary); background: var(--primary); color: #fff; }
        .product-costs-heading-actions .material-symbols-outlined { font-size: 17px; }
        .product-costs-empty {
          display: grid;
          min-height: 220px;
          place-items: center;
          align-content: center;
          gap: 7px;
          padding: 30px;
          border: 1px dashed var(--border);
          border-radius: 16px;
          background: var(--card-bg);
          color: var(--text-muted);
          text-align: center;
        }
        .product-costs-empty .material-symbols-outlined { font-size: 40px; color: var(--primary); opacity: 0.8; }
        .product-costs-empty strong { color: var(--text-main); font-size: 0.95rem; }
        .product-costs-empty span:last-child { font-size: 0.78rem; }
        .product-costs-orders { display: grid; gap: 14px; }
        .product-cost-order {
          overflow: hidden;
          border: 1px solid var(--border);
          border-radius: 16px;
          background: var(--card-bg);
          box-shadow: 0 3px 10px rgba(0, 0, 0, 0.025);
        }
        .product-cost-order-header {
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto auto;
          align-items: center;
          gap: 16px;
          padding: 17px 18px;
          border-bottom: 1px solid var(--border);
          background: var(--bg);
        }
        .product-cost-order-title { min-width: 0; }
        .product-cost-order-index { color: var(--primary); font-size: 0.66rem; font-weight: 850; text-transform: uppercase; letter-spacing: 0.06em; }
        .product-cost-order-title h3 { margin: 3px 0 0; overflow-wrap: anywhere; color: var(--text-main); font-size: 0.98rem; font-weight: 820; }
        .product-cost-order-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 6px; color: var(--text-muted); font-size: 0.69rem; font-weight: 700; }
        .product-cost-status { padding: 3px 7px; border-radius: 999px; }
        .product-cost-status-paid { background: rgba(34, 197, 94, 0.1); color: #22c55e; }
        .product-cost-status-pending { background: rgba(239, 68, 68, 0.1); color: #ef4444; }
        .product-cost-status-recognized { background: rgba(139, 92, 246, 0.11); color: var(--primary); }
        .product-cost-order-due { min-width: 105px; text-align: right; }
        .product-cost-order-due span { display: block; color: var(--text-muted); font-size: 0.66rem; font-weight: 750; text-transform: uppercase; letter-spacing: 0.04em; }
        .product-cost-order-due strong { display: block; margin-top: 4px; color: var(--text-main); font-size: 0.86rem; }
        .product-cost-order-actions { display: flex; align-items: center; gap: 6px; }
        .product-cost-order-actions button {
          display: grid;
          width: 40px;
          height: 40px;
          place-items: center;
          border: 0;
          border-radius: 9px;
          background: rgba(139, 92, 246, 0.1);
          color: var(--primary);
          cursor: pointer;
        }
        .product-cost-order-actions button.success { background: rgba(34, 197, 94, 0.1); color: #22c55e; }
        .product-cost-order-actions button.danger { background: rgba(239, 68, 68, 0.1); color: #ef4444; }
        .product-cost-order-actions .material-symbols-outlined { font-size: 18px; }
        .product-cost-items { display: grid; gap: 0; padding: 8px 18px; }
        .product-cost-items-labels,
        .product-cost-item {
          display: grid;
          grid-template-columns: minmax(180px, 1fr) 64px 130px 130px;
          align-items: center;
          gap: 12px;
        }
        .product-cost-items-labels { padding: 7px 10px; color: var(--text-muted); font-size: 0.66rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.035em; }
        .product-cost-items-labels span:not(:first-child) { text-align: right; }
        .product-cost-item { min-height: 48px; padding: 9px 10px; border-top: 1px solid var(--border); color: var(--text-main); font-size: 0.78rem; }
        .product-cost-item strong { min-width: 0; overflow-wrap: anywhere; font-weight: 720; }
        .product-cost-item > span { text-align: right; font-variant-numeric: tabular-nums; }
        .product-cost-item > span:last-child { font-weight: 820; }
        .product-cost-order-summary {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 8px;
          padding: 14px 18px 18px;
        }
        .product-cost-order-summary > div,
        .product-costs-total > div { display: grid; gap: 4px; padding: 11px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg); }
        .product-cost-order-summary span,
        .product-costs-total span { color: var(--text-muted); font-size: 0.67rem; font-weight: 760; text-transform: uppercase; letter-spacing: 0.035em; }
        .product-cost-order-summary strong { color: var(--text-main); font-size: 0.88rem; }
        .product-cost-order-summary .product-cost-order-total { border-color: rgba(249, 115, 22, 0.32); background: rgba(249, 115, 22, 0.07); }
        .product-cost-order-summary .product-cost-order-total strong { color: #f97316; }
        .product-costs-total {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 12px;
          padding: 16px;
          border: 1px solid rgba(249, 115, 22, 0.32);
          border-radius: 16px;
          background: rgba(249, 115, 22, 0.055);
        }
        .product-costs-total > div { background: var(--card-bg); }
        .product-costs-total strong { color: var(--text-main); font-size: 1.05rem; }
        .product-costs-total .product-costs-grand-total { border-color: rgba(249, 115, 22, 0.4); background: rgba(249, 115, 22, 0.1); }
        .product-costs-total .product-costs-grand-total strong { color: #f97316; font-size: 1.15rem; }
        @media (max-width: 640px) {
          .product-expense-value-date { grid-template-columns: minmax(0, 1fr) !important; }
          .product-costs-heading { align-items: stretch; padding: 16px; }
          .product-costs-heading,
          .product-cost-order-header { grid-template-columns: minmax(0, 1fr); flex-direction: column; }
          .product-costs-heading-actions { justify-content: stretch; }
          .product-costs-heading-actions a,
          .product-costs-heading-actions button { flex: 1 1 145px; }
          .product-cost-order-header { gap: 12px; padding: 15px 14px; }
          .product-cost-order-due { min-width: 0; text-align: left; }
          .product-cost-order-actions { justify-content: flex-start; }
          .product-cost-order-actions button { width: 44px; height: 44px; }
          .product-cost-items { padding: 5px 14px; }
          .product-cost-items-labels { display: none; }
          .product-cost-item { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; padding: 12px 0; }
          .product-cost-item strong { grid-column: 1 / -1; }
          .product-cost-item > span { display: grid; gap: 3px; text-align: left; }
          .product-cost-item > span::before { content: attr(data-label); color: var(--text-muted); font-size: 0.61rem; font-weight: 780; text-transform: uppercase; }
          .product-cost-order-summary,
          .product-costs-total { grid-template-columns: minmax(0, 1fr); }
          .product-cost-order-summary { padding: 12px 14px 15px; }
          .product-costs-total { gap: 8px; padding: 12px; }
        }
      `}</style>
    </div>
    </CostValueVisibilityContext.Provider>
  );
}

/* ═══ REUSABLE SUB-COMPONENTS ═══ */

/* ─── Period Selector ─── */
function PeriodSelector({ selectedMonth, setSelectedMonth, selectedYear, setSelectedYear }: {
  selectedMonth: number; setSelectedMonth: (m: number) => void;
  selectedYear: number; setSelectedYear: (y: number) => void;
}) {
  const [showPicker, setShowPicker] = useState(false);
  const [pickerYear, setPickerYear] = useState(selectedYear);
  const pickerRef = useRef<HTMLDivElement>(null);
  const monthButton = useRef<HTMLButtonElement>(null);
  const now = new Date();
  const isCurrentMonth = selectedMonth === now.getMonth() && selectedYear === now.getFullYear();

  useEffect(() => {
    if (!showPicker) return;
    const closeOutside = (event: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) setShowPicker(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [showPicker]);

  function moveMonth(delta: number) {
    const period = new Date(selectedYear, selectedMonth + delta, 1);
    setSelectedMonth(period.getMonth());
    setSelectedYear(period.getFullYear());
  }

  return (
    <div
      className={styles.periodPicker}
      ref={pickerRef}
      onKeyDown={event => {
        if (event.key === 'Escape' && showPicker) {
          setShowPicker(false);
          monthButton.current?.focus();
        }
      }}
    >
      <div className={styles.period} role="group" aria-label="Mês de Custos">
        <button type="button" onClick={() => moveMonth(-1)} aria-label="Mês anterior">
          <span className="material-symbols-outlined" aria-hidden="true">chevron_left</span>
        </button>
        <button
          ref={monthButton}
          type="button"
          className={styles.monthName}
          aria-expanded={showPicker}
          aria-controls={showPicker ? 'cost-month-picker' : undefined}
          onClick={() => { setPickerYear(selectedYear); setShowPicker(!showPicker); }}
        >
          {MONTHS[selectedMonth]} {selectedYear}
          <span className="material-symbols-outlined" aria-hidden="true">expand_more</span>
        </button>
        <button type="button" onClick={() => moveMonth(1)} aria-label="Próximo mês">
          <span className="material-symbols-outlined" aria-hidden="true">chevron_right</span>
        </button>
        {!isCurrentMonth && (
          <button type="button" onClick={() => { setSelectedMonth(now.getMonth()); setSelectedYear(now.getFullYear()); }}>
            Hoje
          </button>
        )}
      </div>

      {showPicker && (
        <div id="cost-month-picker" className={styles.monthPicker} role="group" aria-label="Selecionar mês e ano">
          <div className={styles.pickerYear}>
            <button type="button" onClick={() => setPickerYear(pickerYear - 1)} aria-label="Ano anterior">
              <span className="material-symbols-outlined" aria-hidden="true">chevron_left</span>
            </button>
            <strong>{pickerYear}</strong>
            <button type="button" onClick={() => setPickerYear(pickerYear + 1)} aria-label="Próximo ano">
              <span className="material-symbols-outlined" aria-hidden="true">chevron_right</span>
            </button>
          </div>
          <div className={styles.pickerMonths}>
            {MONTHS_SHORT.map((label, month) => (
              <button
                type="button"
                key={label}
                aria-label={MONTHS[month]}
                aria-pressed={month === selectedMonth && pickerYear === selectedYear}
                onClick={() => {
                  setSelectedMonth(month);
                  setSelectedYear(pickerYear);
                  setShowPicker(false);
                  monthButton.current?.focus();
                }}
              >{label}</button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
