'use client';

import { useEffect, useRef, useState } from 'react';
import { CompetencySelector } from '@/components/competency-selector';
import { toast } from '@/components/toast';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { formatCurrency } from '@/lib/currency';
import { nextCompetence, type Competence } from '@/lib/automatic-costs';
import { normalizePayrollSyncUnit, publishPayrollSync } from '@/lib/payroll-client-sync';
import { previewVacationPayroll } from '@/lib/payroll-vacation-preview';
import type { InssBracket, IrrfTable } from '@/lib/payroll-vacation-calculation';
import { vacationCompetences, vacationDaysInCompetence, type PayrollVacationPeriod } from '@/lib/payroll-vacations';
import {
  AUTOMATIC_TRANSPORT_LABEL,
  CURRENT_MINIMUM_WAGE,
  HAZARD_PAY_RATES,
  PAYROLL_ADJUSTMENT_KINDS,
  calculateAutomaticTransportDiscount,
  calculateAdjustmentDelta,
  calculateAdjustmentValue,
  calculatePayrollLegalFigures,
  calculatePayrollTotal,
  getPayrollBaseSalary,
} from '@/lib/payroll-adjustments';
import type {
  EmploymentType,
  HazardPayRate,
  PayrollAdjustmentData,
  PayrollAdjustmentDirection,
  PayrollAdjustmentKind,
  PayrollEntryData,
  PayrollSummary,
} from '@/lib/types';
import styles from './payroll-control.module.css';

interface PayrollControlProps {
  entries: PayrollEntryData[];
  summary: PayrollSummary;
  taxConfig?: { inssBrackets: InssBracket[]; irrfTable: IrrfTable } | null;
  loading: boolean;
  loadError: string;
  competenceMonth: number;
  competenceYear: number;
  paymentPeriod: Competence;
  onChangePaymentPeriod: (period: Competence) => void;
  selectedUnit: string;
  onRefresh: () => Promise<string | null>;
}

interface EmployeeFormState {
  id?: string;
  employeeName: string;
  cargo: string;
  salary: string;
  bonus: string;
  employmentType: EmploymentType;
  hazardPayRate: HazardPayRate;
  hazardPayBase: string;
  transportDiscountEnabled: boolean;
  transportActualCost: string;
  unit: string;
  expectedUpdatedAt?: string;
  scope: PayrollMutationScope;
}

interface AdjustmentDraft {
  payrollEntryId: string;
  kind: PayrollAdjustmentKind;
  direction: PayrollAdjustmentDirection;
  value: string;
  label: string;
  expectedEntryUpdatedAt: string;
  scope: PayrollMutationScope;
}

interface VacationDraft {
  payrollEntryId: string;
  startDate: string;
  endDate: string;
  advanceAlreadyPaid: boolean;
  expectedEntryUpdatedAt: string;
  scope: PayrollMutationScope;
}

interface PayrollMutationScope {
  competenceMonth: number;
  competenceYear: number;
  unit: string;
}

const UNITS = ['Osasco', 'SBC'];
const ADJUSTMENT_ORDER: PayrollAdjustmentKind[] = ['absence', 'award', 'transport', 'advance', 'discount', 'addition', 'other'];
type PayrollStatusFilter = 'all' | 'pending' | 'paid';
type PayrollDetailTab = 'summary' | 'adjustments' | 'vacation';

function samePayrollScope(left: PayrollMutationScope, right: PayrollMutationScope) {
  return left.competenceMonth === right.competenceMonth
    && left.competenceYear === right.competenceYear
    && normalizePayrollSyncUnit(left.unit) === normalizePayrollSyncUnit(right.unit);
}

function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map(part => part[0]?.toUpperCase())
    .join('') || '?';
}

function toNumber(value: string) {
  const normalized = value.replace(/\s/g, '').replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatCurrencyInput(value: number) {
  return Math.max(0, value || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatCurrencyInputFromTyping(value: string) {
  const digits = value.replace(/\D/g, '');
  if (!digits) return '';
  return formatCurrencyInput(Number(digits) / 100);
}

function formatPaymentDate(value: string, includeTime = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Data indisponível';

  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    ...(includeTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    timeZone: 'America/Sao_Paulo',
  }).format(date);
}

function formatDateOnly(value: string | Date) {
  const isoDate = (value instanceof Date ? value.toISOString() : value).slice(0, 10);
  const [year, month, day] = isoDate.split('-');
  return `${day}/${month}/${year}`;
}

function formatCompetence({ month, year }: Competence) {
  return `${String(month).padStart(2, '0')}/${year}`;
}

function parseCurrencyInput(value: string) {
  const normalized = value.replace(/\s/g, '').replace(/\./g, '').replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function parseResponse(response: Response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'Não foi possível concluir a operação') as Error & {
      reloadRequired?: boolean;
    };
    error.reloadRequired = response.status === 409 && data.reloadRequired === true;
    throw error;
  }
  return data;
}

function adjustmentDisplay(entry: PayrollEntryData, adjustment: PayrollAdjustmentData) {
  const value = calculateAdjustmentValue(getPayrollBaseSalary(entry), entry.employmentType, adjustment, entry.vacation?.days);
  return adjustment.kind === 'absence'
    ? `${adjustment.quantity || 0} ${(adjustment.quantity || 0) === 1 ? 'dia' : 'dias'}`
    : formatCurrency(value);
}

export function PayrollControl({
  entries,
  summary,
  taxConfig,
  loading,
  loadError,
  competenceMonth,
  competenceYear,
  paymentPeriod,
  onChangePaymentPeriod,
  selectedUnit,
  onRefresh,
}: PayrollControlProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<PayrollStatusFilter>('all');
  const [detailTab, setDetailTab] = useState<PayrollDetailTab>('summary');
  const filterKeyRef = useRef('all:');
  const expansionScopeRef = useRef('');
  const [employeeForm, setEmployeeForm] = useState<EmployeeFormState | null>(null);
  const [adjustmentDraft, setAdjustmentDraft] = useState<AdjustmentDraft | null>(null);
  const [vacationDraft, setVacationDraft] = useState<VacationDraft | null>(null);
  const [busyKey, setBusyKey] = useState('');
  const costsCompetence = nextCompetence({ month: competenceMonth, year: competenceYear });
  const mountedRef = useRef(true);
  const activeScopeRef = useRef<PayrollMutationScope>({ competenceMonth, competenceYear, unit: selectedUnit });
  const modalScopeKeyRef = useRef(`${competenceYear}-${competenceMonth}:${normalizePayrollSyncUnit(selectedUnit)}`);

  activeScopeRef.current = { competenceMonth, competenceYear, unit: selectedUnit };

  const isActiveScope = (scope: PayrollMutationScope) => (
    mountedRef.current && samePayrollScope(scope, activeScopeRef.current)
  );

  const handleMutationError = async (error: unknown, fallback: string, scope: PayrollMutationScope) => {
    if (error instanceof Error && 'reloadRequired' in error && error.reloadRequired === true) {
      if (isActiveScope(scope)) {
        setEmployeeForm(null);
        setAdjustmentDraft(null);
        setVacationDraft(null);
        await onRefresh();
      }
    }
    toast(error instanceof Error ? error.message : fallback, 'error');
  };

  const refreshAfterMutation = async (scope: PayrollMutationScope) => {
    if (!isActiveScope(scope)) {
      publishPayrollSync({ ...scope, revision: null });
      return;
    }

    const revision = await onRefresh();
    publishPayrollSync({ ...scope, revision });
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const scopeKey = `${competenceYear}-${competenceMonth}:${normalizePayrollSyncUnit(selectedUnit)}`;
    if (modalScopeKeyRef.current === scopeKey) return;
    modalScopeKeyRef.current = scopeKey;
    setEmployeeForm(null);
    setAdjustmentDraft(null);
    setVacationDraft(null);
    setSearch('');
    setStatusFilter('all');
    setDetailTab('summary');
  }, [competenceMonth, competenceYear, selectedUnit]);

  useEffect(() => {
    if (loading) return;
    if (entries.length === 0) {
      setExpandedId(null);
      return;
    }

    const expansionScope = `${selectedUnit}:${competenceYear}-${competenceMonth}`;
    if (expansionScopeRef.current !== expansionScope) {
      expansionScopeRef.current = expansionScope;
      setExpandedId(entries[0].id);
      return;
    }

    if (expandedId && !entries.some(entry => entry.id === expandedId)) {
      setExpandedId(null);
    }
  }, [competenceMonth, competenceYear, entries, expandedId, loading, selectedUnit]);

  const draftEntry = adjustmentDraft
    ? entries.find(entry => entry.id === adjustmentDraft.payrollEntryId)
    : undefined;
  const draftConfig = adjustmentDraft ? PAYROLL_ADJUSTMENT_KINDS[adjustmentDraft.kind] : null;
  const draftValue = adjustmentDraft
    ? draftConfig?.input === 'currency'
      ? parseCurrencyInput(adjustmentDraft.value)
      : toNumber(adjustmentDraft.value)
    : 0;
  const draftDelta = draftEntry && adjustmentDraft && draftValue > 0
    ? calculateAdjustmentDelta(getPayrollBaseSalary(draftEntry), draftEntry.employmentType, {
        kind: adjustmentDraft.kind,
        direction: adjustmentDraft.direction,
        quantity: draftConfig?.input === 'days' ? draftValue : null,
        amount: draftConfig?.input === 'currency' ? draftValue : null,
      })
    : 0;

  const displayedPendingPayrollTotal = summary.totalPending + draftDelta;
  const displayedPayrollTotal = summary.totalPayroll + draftDelta;
  const hasUndefinedRegime = summary.undefinedRegimeCount > 0;
  const statsUnavailable = loading || Boolean(loadError);
  const employeeCount = summary.totalEmployees === 1 ? '1 colaborador' : `${summary.totalEmployees} colaboradores`;
  const employeeSummary = `${employeeCount} · ${summary.cltCount} CLT · ${summary.pjCount} PJ${hasUndefinedRegime ? ` · ${summary.undefinedRegimeCount} a definir` : ''}`;
  const normalizedSearch = search.trim().toLocaleLowerCase('pt-BR');
  const visibleEntries = entries.filter(entry => {
    if (statusFilter === 'paid' && entry.paymentStatus !== 'paid') return false;
    if (statusFilter === 'pending' && entry.paymentStatus === 'paid') return false;
    return !normalizedSearch || `${entry.employeeName} ${entry.cargo || ''} ${entry.employmentType || ''}`
      .toLocaleLowerCase('pt-BR').includes(normalizedSearch);
  });
  const firstVisibleEntryId = visibleEntries[0]?.id;
  const visibleExpandedEntry = visibleEntries.some(entry => entry.id === expandedId);

  useEffect(() => {
    const filterKey = `${statusFilter}:${normalizedSearch}`;
    const filtersChanged = filterKeyRef.current !== filterKey;
    filterKeyRef.current = filterKey;
    if (loading || !firstVisibleEntryId || visibleExpandedEntry) return;
    if (!filtersChanged && expandedId === null) return;
    setExpandedId(firstVisibleEntryId);
    setAdjustmentDraft(null);
    setVacationDraft(null);
    setDetailTab('summary');
  }, [expandedId, firstVisibleEntryId, loading, normalizedSearch, statusFilter, visibleExpandedEntry]);

  const openNewEmployee = () => {
    const scope = { competenceMonth, competenceYear, unit: selectedUnit };
    setEmployeeForm({
      employeeName: '',
      cargo: '',
      salary: '',
      bonus: '',
      employmentType: null,
      hazardPayRate: 0,
      hazardPayBase: formatCurrencyInput(CURRENT_MINIMUM_WAGE),
      transportDiscountEnabled: false,
      transportActualCost: '',
      unit: selectedUnit === 'all' ? 'Osasco' : selectedUnit,
      scope,
    });
  };

  const openEditEmployee = (entry: PayrollEntryData) => {
    const scope = { competenceMonth, competenceYear, unit: selectedUnit };
    setEmployeeForm({
      id: entry.id,
      employeeName: entry.employeeName,
      cargo: entry.cargo || '',
      salary: formatCurrencyInput(getPayrollBaseSalary(entry)),
      bonus: entry.bonus ? formatCurrencyInput(entry.bonus) : '',
      employmentType: entry.employmentType,
      hazardPayRate: entry.employmentType === 'CLT' ? entry.hazardPayRate : 0,
      hazardPayBase: formatCurrencyInput(entry.hazardPayBase ?? CURRENT_MINIMUM_WAGE),
      transportDiscountEnabled: entry.adjustments.some(
        adjustment => adjustment.kind === 'transport' && adjustment.label === AUTOMATIC_TRANSPORT_LABEL,
      ),
      transportActualCost: entry.transportActualCost == null ? '' : formatCurrencyInput(entry.transportActualCost),
      unit: selectedUnit === 'all' ? 'Osasco' : selectedUnit,
      expectedUpdatedAt: entry.updatedAt,
      scope,
    });
  };

  const saveEmployee = async () => {
    if (!employeeForm) return;
    const mutationScope = employeeForm.scope;
    if (!isActiveScope(mutationScope)) {
      setEmployeeForm(null);
      return toast('A competência ou a unidade mudou. Abra o cadastro novamente.', 'warning');
    }
    const salary = parseCurrencyInput(employeeForm.salary);
    const bonus = parseCurrencyInput(employeeForm.bonus);
    const hazardPayBase = parseCurrencyInput(employeeForm.hazardPayBase);
    if (!employeeForm.employeeName.trim()) return toast('Informe o nome do colaborador', 'warning');
    if (!employeeForm.employmentType) return toast('Escolha o regime CLT ou PJ', 'warning');
    if (salary <= 0) return toast('Informe um salário maior que zero', 'warning');
    if (employeeForm.hazardPayRate > 0 && hazardPayBase <= 0) {
      return toast('Informe a base da insalubridade', 'warning');
    }

    setBusyKey('employee');
    try {
      const isEditing = Boolean(employeeForm.id);
      const response = await fetch('/api/payroll/entries', {
        method: isEditing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(isEditing ? {
            id: employeeForm.id,
            expectedUpdatedAt: employeeForm.expectedUpdatedAt,
          } : {}),
          employeeName: employeeForm.employeeName.trim(),
          cargo: employeeForm.cargo.trim() || null,
          netSalary: salary,
          baseSalary: salary,
          bonus,
          employmentType: employeeForm.employmentType,
          hazardPayRate: employeeForm.employmentType === 'CLT' ? employeeForm.hazardPayRate : 0,
          hazardPayBase: employeeForm.employmentType === 'CLT' && employeeForm.hazardPayRate > 0
            ? hazardPayBase
            : null,
          transportDiscountEnabled: employeeForm.employmentType === 'CLT' && employeeForm.transportDiscountEnabled,
          transportActualCost: employeeForm.employmentType === 'CLT' && employeeForm.transportDiscountEnabled
            && employeeForm.transportActualCost.trim() ? parseCurrencyInput(employeeForm.transportActualCost) : null,
          ...(!isEditing ? {
            unit: employeeForm.unit,
            competenceMonth: mutationScope.competenceMonth,
            competenceYear: mutationScope.competenceYear,
            isRecurring: true,
          } : {}),
        }),
      });
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      if (isActiveScope(mutationScope)) setEmployeeForm(null);
      toast(isEditing ? 'Colaborador atualizado' : 'Colaborador adicionado', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao salvar colaborador', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const updateRegime = async (entry: PayrollEntryData, employmentType: EmploymentType) => {
    const mutationScope = { competenceMonth, competenceYear, unit: selectedUnit };
    setBusyKey(`regime:${entry.id}`);
    try {
      const response = await fetch('/api/payroll/entries', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: entry.id, employmentType, expectedUpdatedAt: entry.updatedAt }),
      });
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      toast('Regime atualizado', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao atualizar regime', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const deleteEmployee = async (entry: PayrollEntryData) => {
    const mutationScope = { competenceMonth, competenceYear, unit: selectedUnit };
    const confirmed = await confirmDialog({
      title: 'Remover colaborador',
      message: `Remover ${entry.employeeName} desta competência? Os ajustes vinculados também serão removidos e a recorrência não recriará o colaborador neste mês.`,
      confirmText: 'Remover',
      variant: 'danger',
    });
    if (!confirmed) return;
    if (!isActiveScope(mutationScope)) {
      return toast('A competência ou a unidade mudou. Selecione o colaborador novamente.', 'warning');
    }

    setBusyKey(`delete:${entry.id}`);
    try {
      const response = await fetch(
        `/api/payroll/entries?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}`,
        { method: 'DELETE' },
      );
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      toast('Colaborador removido', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao remover colaborador', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const togglePayment = async (entry: PayrollEntryData) => {
    const mutationScope = { competenceMonth, competenceYear, unit: selectedUnit };
    const markAsPaid = entry.paymentStatus !== 'paid';
    const hasFgts = entry.employmentType === 'CLT' && entry.hasFgts;
    const confirmed = await confirmDialog({
      title: markAsPaid ? 'Confirmar pagamento' : 'Desfazer confirmação',
      message: markAsPaid
        ? `Confirmar o pagamento de ${formatCurrency(calculatePayrollTotal(entry))} para ${entry.employeeName}? ${hasFgts ? 'O salário e o FGTS passarão a constar como pagos' : 'O salário passará a constar como pago'} nos Custos.`
        : `Desfazer a confirmação de pagamento de ${entry.employeeName}? ${hasFgts ? 'O salário e o FGTS voltarão a constar como pendentes' : 'O salário voltará a constar como pendente'} nos Custos.`,
      confirmText: markAsPaid ? 'Confirmar pagamento' : 'Desfazer',
      variant: markAsPaid ? 'info' : 'warning',
    });
    if (!confirmed) return;
    if (!isActiveScope(mutationScope)) {
      return toast('A competência ou a unidade mudou. Selecione o pagamento novamente.', 'warning');
    }

    setBusyKey(`payment:${entry.id}`);
    try {
      const response = await fetch('/api/payroll/payment', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: entry.id,
          paymentStatus: markAsPaid ? 'paid' : 'unpaid',
          expectedUpdatedAt: entry.updatedAt,
          ...(mutationScope.unit !== 'all' ? { unit: mutationScope.unit } : {}),
        }),
      });
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      toast(markAsPaid ? 'Pagamento confirmado' : 'Confirmação de pagamento desfeita', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao atualizar pagamento', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const startAdjustment = (entry: PayrollEntryData, kind: PayrollAdjustmentKind) => {
    setExpandedId(entry.id);
    setDetailTab('adjustments');
    setVacationDraft(null);
    setAdjustmentDraft({
      payrollEntryId: entry.id,
      kind,
      direction: PAYROLL_ADJUSTMENT_KINDS[kind].defaultDirection,
      value: '',
      label: '',
      expectedEntryUpdatedAt: entry.updatedAt,
      scope: { competenceMonth, competenceYear, unit: selectedUnit },
    });
  };

  const changeAdjustmentKind = (kind: PayrollAdjustmentKind) => {
    if (!adjustmentDraft) return;
    setAdjustmentDraft({
      ...adjustmentDraft,
      kind,
      direction: PAYROLL_ADJUSTMENT_KINDS[kind].defaultDirection,
      value: '',
    });
  };

  const saveAdjustment = async () => {
    if (!adjustmentDraft || !draftEntry || !draftConfig) return;
    const mutationScope = adjustmentDraft.scope;
    if (!isActiveScope(mutationScope)) {
      setAdjustmentDraft(null);
      return toast('A competência ou a unidade mudou. Abra o ajuste novamente.', 'warning');
    }
    if (!draftEntry.employmentType) return toast('Defina o regime antes de adicionar ajustes', 'warning');
    if (draftValue <= 0) return toast('Informe um valor maior que zero', 'warning');

    setBusyKey('adjustment');
    try {
      const response = await fetch('/api/payroll/adjustments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payrollEntryId: adjustmentDraft.payrollEntryId,
          expectedEntryUpdatedAt: adjustmentDraft.expectedEntryUpdatedAt,
          kind: adjustmentDraft.kind,
          direction: adjustmentDraft.direction,
          label: adjustmentDraft.label,
          quantity: draftConfig.input === 'days' ? draftValue : null,
          amount: draftConfig.input === 'currency' ? draftValue : null,
        }),
      });
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      if (isActiveScope(mutationScope)) setAdjustmentDraft(null);
      toast('Ajuste adicionado', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao adicionar ajuste', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const deleteAdjustment = async (adjustment: PayrollAdjustmentData) => {
    const mutationScope = { competenceMonth, competenceYear, unit: selectedUnit };
    setBusyKey(`adjustment:${adjustment.id}`);
    try {
      const response = await fetch(
        `/api/payroll/adjustments?id=${encodeURIComponent(adjustment.id)}&expectedUpdatedAt=${encodeURIComponent(adjustment.updatedAt)}`,
        { method: 'DELETE' },
      );
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      toast('Ajuste removido', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao remover ajuste', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const startVacation = (entry: PayrollEntryData) => {
    setExpandedId(entry.id);
    setAdjustmentDraft(null);
    setVacationDraft({
      payrollEntryId: entry.id,
      startDate: '',
      endDate: '',
      advanceAlreadyPaid: false,
      expectedEntryUpdatedAt: entry.updatedAt,
      scope: { competenceMonth, competenceYear, unit: selectedUnit },
    });
  };

  const saveVacation = async () => {
    if (!vacationDraft) return;
    const mutationScope = vacationDraft.scope;
    if (!isActiveScope(mutationScope)) {
      setVacationDraft(null);
      return toast('A competência ou a unidade mudou. Abra férias novamente.', 'warning');
    }
    if (!vacationDraft.startDate || !vacationDraft.endDate) {
      return toast('Informe o início e o fim das férias.', 'warning');
    }
    setBusyKey(`vacation:${vacationDraft.payrollEntryId}`);
    try {
      const body = {
        payrollEntryId: vacationDraft.payrollEntryId,
        expectedEntryUpdatedAt: vacationDraft.expectedEntryUpdatedAt,
        startDate: vacationDraft.startDate,
        endDate: vacationDraft.endDate,
        advanceAlreadyPaid: vacationDraft.advanceAlreadyPaid,
      };
      let response = await fetch('/api/payroll/vacations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.status === 428) {
        const preview = await response.json();
        if (!preview.confirmationRequired || !preview.receipt) throw new Error(preview.error || 'Não foi possível conferir o recibo.');
        const receipt = preview.receipt as { vacation: number; third: number; inss: number; net: number; paymentDueDate: string };
        const advanceStatusMessage = preview.matchedCost
          ? ` Despesa localizada: ${preview.matchedCost.name}. O adiantamento consta como ${preview.matchedCost.paid ? 'pago' : 'pendente'} e seguirá esse status.`
          : vacationDraft.advanceAlreadyPaid
            ? ' Você confirmou que o adiantamento já foi pago; ele será lançado como pago e abatido proporcionalmente nas folhas do período.'
            : ' O custo ficará pendente; o abatimento só entra na folha depois da confirmação do pagamento.';
        const confirmed = await confirmDialog({
          title: 'Recibo e custo das férias',
          message: `${preview.error}\nFérias: ${formatCurrency(receipt.vacation)} · 1/3: ${formatCurrency(receipt.third)} · INSS: ${formatCurrency(receipt.inss)} · líquido: ${formatCurrency(receipt.net)}. Data prevista: ${formatDateOnly(receipt.paymentDueDate)}.${advanceStatusMessage}`,
          confirmText: preview.matchedCost ? 'Vincular custo' : vacationDraft.advanceAlreadyPaid ? 'Criar custo pago' : 'Criar custo pendente',
        });
        if (!confirmed) return;
        response = await fetch('/api/payroll/vacations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, confirmCost: true }),
        });
      }
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      if (isActiveScope(mutationScope)) setVacationDraft(null);
      toast('Férias e recibo cadastrados. Confira o pagamento do custo.', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao salvar férias', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const confirmVacationAdvance = async (period: PayrollVacationPeriod) => {
    const mutationScope = { competenceMonth, competenceYear, unit: selectedUnit };
    if (!period.receipt || (period.advanceCostMode !== 'automatic' && period.advanceCostMode !== 'manual')) return;
    const isPaid = period.advanceAmount > 0;
    const paymentDate = period.advancePaidAt
      ? new Date(period.advancePaidAt).toISOString().slice(0, 10)
      : period.receipt.paymentDueDate;
    if (period.advanceCostMode === 'manual' && (!period.linkedBackupId || !period.linkedBackupUpdatedAt)) {
      return toast('Recarregue a Folha para conferir o custo manual vinculado.', 'warning');
    }
    const confirmed = await confirmDialog({
      title: isPaid ? 'Desfazer pagamento do adiantamento' : 'Confirmar adiantamento de férias',
      message: isPaid
        ? `Desfazer a confirmação de ${formatCurrency(period.receipt.net)}? O abatimento será removido das folhas ainda não pagas e o status do custo será atualizado.`
        : `Confirma que ${formatCurrency(period.receipt.net)} foi pago${period.advanceCostMode === 'automatic' ? ` em ${formatDateOnly(paymentDate)}` : ''}? O status será atualizado em Custos e o valor será abatido proporcionalmente nas folhas das competências deste período.`,
      confirmText: isPaid ? 'Desfazer pagamento' : 'Confirmar pagamento',
      variant: isPaid ? 'warning' : 'info',
    });
    if (!confirmed) return;
    if (!isActiveScope(mutationScope)) return toast('A competência ou a unidade mudou. Abra o período novamente.', 'warning');
    setBusyKey(`vacation-payment:${period.id}`);
    try {
      const response = await fetch('/api/payroll/vacations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: period.id,
          paymentStatus: isPaid ? 'unpaid' : 'paid',
          ...(period.advanceCostMode === 'automatic' && !isPaid ? { paymentDate } : {}),
          ...(period.advanceCostMode === 'manual'
            ? { expectedBackupUpdatedAt: period.linkedBackupUpdatedAt }
            : {}),
          expectedUpdatedAt: new Date(period.updatedAt).toISOString(),
        }),
      });
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      for (const competence of vacationCompetences(period)) {
        if (competence.month === mutationScope.competenceMonth && competence.year === mutationScope.competenceYear) continue;
        publishPayrollSync({
          competenceMonth: competence.month,
          competenceYear: competence.year,
          unit: mutationScope.unit,
          revision: null,
        });
      }
      toast(isPaid
        ? 'Pagamento desfeito. A Folha e Custos foram atualizados.'
        : 'Adiantamento confirmado. O abatimento foi recalculado na Folha e em Custos.', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao confirmar o adiantamento', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const deleteVacation = async (id: string, updatedAt: string) => {
    const mutationScope = { competenceMonth, competenceYear, unit: selectedUnit };
    const confirmed = await confirmDialog({
      title: 'Remover férias',
      message: 'Remover este período? As competências ainda não pagas serão recalculadas. Folhas ou adiantamentos já pagos bloqueiam a remoção.',
      confirmText: 'Remover período',
      variant: 'danger',
    });
    if (!confirmed) return;
    if (!isActiveScope(mutationScope)) return toast('A competência ou a unidade mudou.', 'warning');
    setBusyKey(`vacation-delete:${id}`);
    try {
      const response = await fetch(
        `/api/payroll/vacations?id=${encodeURIComponent(id)}&expectedUpdatedAt=${encodeURIComponent(updatedAt)}`,
        { method: 'DELETE' },
      );
      await parseResponse(response);
      await refreshAfterMutation(mutationScope);
      toast('Período de férias removido.', 'success');
    } catch (error) {
      await handleMutationError(error, 'Erro ao remover férias', mutationScope);
    } finally {
      setBusyKey('');
    }
  };

  const saveSheet = async () => {
    const revision = await onRefresh();
    if (revision !== null) toast('Folha atualizada', 'success');
  };

  return (
    <section className={styles.root} aria-labelledby="payroll-title">
      <header className={styles.pageHeader}>
        <div className={styles.pageHeading}>
          <span className={styles.pageIcon}><span className="material-symbols-outlined" aria-hidden="true">payments</span></span>
          <div>
            <h1 id="payroll-title">Folha de Pagamento</h1>
            <p>Gestão Financeira Virtuosa · Competência mensal</p>
          </div>
        </div>
        <div className={styles.headerActions}>
          <button type="button" className={styles.secondaryButton} onClick={openNewEmployee}>
            <span className="material-symbols-outlined" aria-hidden="true">person_add</span>
            Adicionar colaborador
          </button>
          <button type="button" className={styles.primaryButton} disabled={statsUnavailable || entries.length === 0} onClick={() => void saveSheet()}>
            <span className="material-symbols-outlined" aria-hidden="true">save</span>
            Salvar folha
          </button>
        </div>
      </header>

      <CompetencySelector
        month={paymentPeriod.month}
        year={paymentPeriod.year}
        onChangePeriod={onChangePaymentPeriod}
        label="Mês do pagamento"
        summary={statsUnavailable ? '' : employeeSummary}
      />

      <section className={styles.summaryGrid} aria-label="Indicadores da folha" aria-busy={loading}>
        <article className={`${styles.summaryCard} ${styles.pendingCard}`}>
          <span className={`${styles.summaryIcon} material-symbols-outlined`} aria-hidden="true">schedule</span>
          <span className={styles.summaryLabel}>Pendente</span>
          <strong className={styles.summaryValue}>{statsUnavailable ? '—' : formatCurrency(displayedPendingPayrollTotal)}</strong>
          {!statsUnavailable && <span className={styles.summaryMeta}>{summary.pendingCount} {summary.pendingCount === 1 ? 'pagamento pendente' : 'pagamentos pendentes'}{summary.reviewCount > 0 ? ` · ${summary.reviewCount} em revisão` : ''}</span>}
        </article>
        <article className={`${styles.summaryCard} ${styles.paidCard}`}>
          <span className={`${styles.summaryIcon} material-symbols-outlined`} aria-hidden="true">check_circle</span>
          <span className={styles.summaryLabel}>Pago</span>
          <strong className={styles.summaryValue}>{statsUnavailable ? '—' : formatCurrency(summary.totalPaid)}</strong>
          {!statsUnavailable && <span className={styles.summaryMeta}>{summary.paidCount} {summary.paidCount === 1 ? 'pagamento confirmado' : 'pagamentos confirmados'}</span>}
        </article>
        <article className={styles.summaryCard}>
          <span className={`${styles.summaryIcon} material-symbols-outlined`} aria-hidden="true">account_balance_wallet</span>
          <span className={styles.summaryLabel}>Total da folha</span>
          <strong className={styles.summaryValue}>{statsUnavailable ? '—' : formatCurrency(displayedPayrollTotal)}</strong>
          <span className={styles.summaryMeta}>Líquido após INSS e ajustes</span>
        </article>
        <article className={styles.summaryCard}>
          <span className={`${styles.summaryIcon} material-symbols-outlined`} aria-hidden="true">account_balance</span>
          <span className={styles.summaryLabel}>FGTS estimado</span>
          <strong className={styles.summaryValue}>{statsUnavailable ? '—' : formatCurrency(summary.totalFgts)}</strong>
          {!statsUnavailable && <span className={styles.summaryMeta}>
            Insalubridade {formatCurrency(summary.totalHazardPay)} · INSS {formatCurrency(summary.totalInss)}
          </span>}
        </article>
      </section>

      <div className={styles.adjustmentStrip}>
        <strong><span className="material-symbols-outlined" aria-hidden="true">tune</span>Ajustes do mês</strong>
        {!statsUnavailable && (
          <div className={styles.adjustmentAmounts}>
            <span className={styles.credit}>+ {formatCurrency(summary.totalCredits + Math.max(0, draftDelta))}</span>
            <span className={styles.debit}>− {formatCurrency(summary.totalDebits + Math.max(0, -draftDelta))}</span>
          </div>
        )}
        <small>Cálculo em tempo real · Sincronizado com Custos</small>
      </div>

      <section className={`${styles.panel} ${visibleExpandedEntry && !loading && !loadError ? styles.panelWithDetails : ''}`} aria-labelledby="payroll-employees-title">
        <h2 id="payroll-employees-title" className="sr-only">Colaboradores</h2>
        <div className={styles.toolbar}>
          <label className={styles.searchBox}>
            <span className="material-symbols-outlined" aria-hidden="true">search</span>
            <input aria-label="Buscar colaborador" type="search" placeholder="Buscar colaborador..." value={search} onChange={event => setSearch(event.target.value)} />
          </label>
          <div className={styles.statusFilters} role="group" aria-label="Filtrar pagamentos">
            <button type="button" className={statusFilter === 'all' ? styles.filterActive : ''} aria-pressed={statusFilter === 'all'} onClick={() => setStatusFilter('all')}>Todos <span>{summary.totalEmployees}</span></button>
            <button type="button" className={statusFilter === 'pending' ? styles.filterActive : ''} aria-pressed={statusFilter === 'pending'} onClick={() => setStatusFilter('pending')}>Pendentes <span>{summary.pendingCount + summary.reviewCount}</span></button>
            <button type="button" className={statusFilter === 'paid' ? styles.filterActive : ''} aria-pressed={statusFilter === 'paid'} onClick={() => setStatusFilter('paid')}>Pagos <span>{summary.paidCount}</span></button>
          </div>
        </div>

        <div className={styles.tableHeader} aria-hidden="true">
          <span>Colaborador</span>
          <span>Regime</span>
          <span>Líquido</span>
          <span>Status e ações</span>
        </div>

        {loading ? (
          <div className={styles.stateBox} role="status">
            <span className={`${styles.spinner} material-symbols-outlined`} aria-hidden="true">progress_activity</span>
            Carregando folha...
          </div>
        ) : loadError ? (
          <div className={styles.stateBox}>
            <span className="material-symbols-outlined">error</span>
            <strong>{loadError}</strong>
            <button onClick={() => void onRefresh()}>Tentar novamente</button>
          </div>
        ) : entries.length === 0 ? (
          <div className={styles.emptyState}>
            <div className={styles.emptyIcon}><span className="material-symbols-outlined">group_add</span></div>
            <h3>Comece adicionando um colaborador</h3>
            <p>Cadastre salário e regime para calcular a folha desta competência.</p>
            <button className={styles.primaryButton} onClick={openNewEmployee}>Adicionar colaborador</button>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className={styles.stateBox}>
            <span className="material-symbols-outlined">search_off</span>
            Nenhum colaborador corresponde à busca ou ao filtro.
            <button onClick={() => { setSearch(''); setStatusFilter('all'); }}>Limpar filtros</button>
          </div>
        ) : (
          <div className={styles.entryList}>
            {visibleEntries.map(entry => {
              const expanded = expandedId === entry.id;
              const activeDetailTab = detailTab === 'vacation' && entry.employmentType !== 'CLT' ? 'summary' : detailTab;
              const isDraftEntry = adjustmentDraft?.payrollEntryId === entry.id;
              const persistedTotal = calculatePayrollTotal(entry);
              const legalFigures = calculatePayrollLegalFigures(entry);
              const total = persistedTotal + (isDraftEntry ? draftDelta : 0);
              const totalCredits = Math.max(0, entry.bonus || 0) + entry.adjustments
                .filter(adjustment => adjustment.direction === 'credit')
                .reduce((sum, adjustment) => sum + calculateAdjustmentValue(legalFigures.baseSalary, entry.employmentType, adjustment, legalFigures.vacationDays), 0)
                + legalFigures.vacationThird;
              const totalDebits = entry.adjustments
                .filter(adjustment => adjustment.direction === 'debit')
                .reduce((sum, adjustment) => sum + calculateAdjustmentValue(legalFigures.baseSalary, entry.employmentType, adjustment, legalFigures.vacationDays), 0)
                + legalFigures.vacationAdvanceDeduction;
              const creditAdjustments = entry.adjustments.filter(adjustment => adjustment.direction === 'credit');
              const debitAdjustments = entry.adjustments.filter(adjustment => adjustment.direction === 'debit');
              const draftCredit = isDraftEntry && draftDelta > 0 ? draftDelta : 0;
              const totalEarnings = legalFigures.grossSalary + totalCredits - legalFigures.vacationThird + draftCredit;
              const totalDeductions = Math.max(0, totalEarnings - total);
              const absenceDays = entry.adjustments
                .filter(adjustment => adjustment.kind === 'absence')
                .reduce((sum, adjustment) => sum + (adjustment.quantity || 0), 0);
              const vacationPreview = vacationDraft?.payrollEntryId === entry.id
                ? previewVacationPayroll(
                    entry,
                    competenceMonth,
                    competenceYear,
                    vacationDraft.startDate,
                    vacationDraft.endDate,
                    0,
                    taxConfig,
                    vacationDraft.advanceAlreadyPaid,
                  )
                : null;
              const vacationDistribution = vacationPreview && vacationDraft
                ? vacationCompetences(vacationDraft).map(competence => ({
                    ...competence,
                    days: vacationDaysInCompetence(vacationDraft, competence.month, competence.year),
                    costsCompetence: nextCompetence(competence),
                  }))
                : [];

              return (
                <article className={`${styles.entry} ${expanded ? styles.entryExpanded : ''}`} key={entry.id}>
                  <div className={styles.entrySummary}>
                    <button
                      className={styles.expandButton}
                      aria-label={`${expanded ? 'Ocultar' : 'Abrir'} detalhes e ajustes de ${entry.employeeName}`}
                      aria-expanded={expanded}
                      aria-controls={`payroll-details-${entry.id}`}
                      onClick={() => {
                        setExpandedId(expanded ? null : entry.id);
                        if (!expanded) setDetailTab('summary');
                        if (isDraftEntry) setAdjustmentDraft(null);
                        if (vacationDraft?.payrollEntryId === entry.id) setVacationDraft(null);
                      }}
                    >
                      <span className="material-symbols-outlined">{expanded ? 'expand_more' : 'chevron_right'}</span>
                      <span className={styles.expandLabel}>Detalhes e ajustes</span>
                    </button>

                    <div className={styles.employeeIdentity}>
                      <span className={styles.avatar} aria-hidden="true">{initials(entry.employeeName)}</span>
                      <span className={styles.employeeText}>
                        <strong>{entry.employeeName}</strong>
                        <small className={entry.employmentType === 'CLT' ? styles.activeRule : styles.mutedRule}>
                          {entry.employmentType === 'CLT'
                            ? 'Cálculo CLT ativo'
                            : entry.employmentType === 'PJ'
                              ? 'Sem regras CLT'
                              : 'Regime a definir'}
                          {entry.cargo ? ` · ${entry.cargo}` : ''}
                        </small>
                      </span>
                    </div>

                    <div className={styles.regimeCell}>
                      <span className={styles.mobileLabel}>Regime</span>
                      <select
                        aria-label={`Regime de ${entry.employeeName}`}
                        className={`${styles.regimeSelect} ${entry.employmentType ? '' : styles.regimeUndefined}`}
                        value={entry.employmentType || ''}
                        disabled={busyKey === `regime:${entry.id}`}
                        onChange={event => void updateRegime(entry, (event.target.value || null) as EmploymentType)}
                      >
                        <option value="">Definir</option>
                        <option value="CLT">CLT</option>
                        <option value="PJ">PJ</option>
                      </select>
                    </div>

                    <div className={styles.salaryCell}>
                      <span className={styles.mobileLabel}>Salário-base</span>
                      <span className={styles.salaryValues}>
                        <strong>{formatCurrency(legalFigures.baseSalary)}</strong>
                        {legalFigures.hazardPay > 0 && <small>+ {formatCurrency(legalFigures.hazardPay)} insal.</small>}
                      </span>
                    </div>

                    <div className={styles.adjustmentCell}>
                      <span className={styles.mobileLabel}>Ajustes</span>
                      {totalCredits > 0 && <span className={styles.credit}>+ {formatCurrency(totalCredits)}</span>}
                      {totalDebits > 0 && <span className={styles.debit}>− {formatCurrency(totalDebits)}</span>}
                      {totalCredits === 0 && totalDebits === 0 && <span className={styles.mutedValue}>—</span>}
                    </div>

                    <div className={styles.absenceCell}>
                      <span className={styles.mobileLabel}>Faltas</span>
                      <span>{absenceDays || 0} {absenceDays === 1 ? 'dia' : absenceDays > 1 ? 'dias' : ''}</span>
                    </div>

                    <div className={styles.totalCell}>
                      <span className={styles.mobileLabel}>Líquido</span>
                      <strong>{formatCurrency(total)}</strong>
                    </div>

                    <div className={styles.rowStatus}>
                      <span
                        className={`${styles.paymentBadge} ${
                          entry.paymentStatus === 'paid'
                            ? styles.paymentBadgePaid
                            : entry.paymentStatus === 'review'
                              ? styles.paymentBadgeReview
                              : styles.paymentBadgePending
                        }`}
                      >
                        <span className="material-symbols-outlined" aria-hidden="true">
                          {entry.paymentStatus === 'paid' ? 'check_circle' : entry.paymentStatus === 'review' ? 'error' : 'schedule'}
                        </span>
                        {entry.paymentStatus === 'paid'
                          ? entry.paymentDate ? `Pago em ${formatPaymentDate(entry.paymentDate)}` : 'Pagamento confirmado'
                          : entry.paymentStatus === 'review' ? 'Pagamento em revisão' : 'Pagamento pendente'}
                      </span>
                      <div className={styles.rowActions}>
                      <button
                        className={entry.paymentStatus === 'paid' ? styles.rowPaidButton : styles.rowPayButton}
                        disabled={busyKey === `payment:${entry.id}`}
                        aria-busy={busyKey === `payment:${entry.id}`}
                        aria-label={`${entry.paymentStatus === 'paid' ? 'Desfazer pagamento' : 'Confirmar pagamento'} de ${entry.employeeName}`}
                        onClick={() => void togglePayment(entry)}
                      >
                        <span className="material-symbols-outlined">{entry.paymentStatus === 'paid' ? 'undo' : 'check'}</span>
                        {entry.paymentStatus === 'paid' ? 'Desfazer' : entry.paymentStatus === 'review' ? 'Revisar e pagar' : 'Confirmar pagamento'}
                      </button>
                      <button aria-label={`Editar ${entry.employeeName}`} onClick={() => openEditEmployee(entry)}>
                        <span className="material-symbols-outlined">edit</span>
                      </button>
                      <button
                        aria-label={`Remover ${entry.employeeName}`}
                        disabled={busyKey === `delete:${entry.id}`}
                        onClick={() => void deleteEmployee(entry)}
                      >
                        <span className="material-symbols-outlined">delete</span>
                      </button>
                      </div>
                    </div>
                  </div>

                  {expanded && (
                    <div className={styles.detailSlot}>
                    <aside className={styles.expandedPanel} id={`payroll-details-${entry.id}`} aria-labelledby={`payroll-name-${entry.id}`}>
                      <div className={styles.detailHeading}>
                        <span className={styles.avatar} aria-hidden="true">{initials(entry.employeeName)}</span>
                        <div>
                          <h3 id={`payroll-name-${entry.id}`}>{entry.employeeName}</h3>
                          <span>{[entry.cargo, entry.employmentType].filter(Boolean).join(' · ') || 'Regime a definir'}</span>
                        </div>
                        <button
                          type="button"
                          aria-label="Fechar detalhes"
                          onClick={event => {
                            event.currentTarget.closest('article')?.querySelector<HTMLButtonElement>('button[aria-controls]')?.focus();
                            setExpandedId(null);
                          }}
                        ><span className="material-symbols-outlined" aria-hidden="true">close</span></button>
                      </div>
                      <div className={`${styles.detailTabs} ${entry.employmentType !== 'CLT' ? styles.detailTabsTwo : ''}`} aria-label={`Informações de ${entry.employeeName}`}>
                        <button aria-pressed={activeDetailTab === 'summary'} className={activeDetailTab === 'summary' ? styles.detailTabActive : ''} onClick={() => setDetailTab('summary')}>Resumo</button>
                        <button aria-pressed={activeDetailTab === 'adjustments'} className={activeDetailTab === 'adjustments' ? styles.detailTabActive : ''} onClick={() => setDetailTab('adjustments')}>Ajustes</button>
                        {entry.employmentType === 'CLT' && <button aria-pressed={activeDetailTab === 'vacation'} className={activeDetailTab === 'vacation' ? styles.detailTabActive : ''} onClick={() => setDetailTab('vacation')}>Férias</button>}
                      </div>
                      {activeDetailTab === 'summary' && <>
                      <div className={`${styles.paymentStatusBar} ${
                        entry.paymentStatus === 'paid'
                          ? styles.paymentStatusPaid
                          : entry.paymentStatus === 'review'
                            ? styles.paymentStatusReview
                            : styles.paymentStatusPending
                      }`}>
                        <div className={styles.paymentStatusDetails}>
                          <span className={`${styles.paymentStatusIcon} material-symbols-outlined`}>
                            {entry.paymentStatus === 'paid'
                              ? 'check_circle'
                              : entry.paymentStatus === 'review'
                                ? 'error'
                                : 'schedule'}
                          </span>
                          <span>
                            <strong>
                              {entry.paymentStatus === 'paid'
                                ? 'Pagamento confirmado'
                                : entry.paymentStatus === 'review'
                                  ? 'Pagamento em revisão'
                                  : 'Pagamento pendente'}
                            </strong>
                            <small>
                              {entry.paymentStatus === 'paid'
                                ? entry.paymentDate
                                  ? `Confirmado em ${formatPaymentDate(entry.paymentDate, true)}`
                                  : 'Confirmado sem data registrada.'
                                : entry.paymentStatus === 'review'
                                  ? 'Confira os dados antes de confirmar o pagamento.'
                                  : 'Ainda não confirmado nesta competência.'}
                            </small>
                          </span>
                        </div>
                        <button
                          className={entry.paymentStatus === 'paid' ? styles.undoPaymentButton : styles.confirmPaymentButton}
                          disabled={busyKey === `payment:${entry.id}`}
                          aria-busy={busyKey === `payment:${entry.id}`}
                          aria-label={`${entry.paymentStatus === 'paid' ? 'Desfazer pagamento' : 'Confirmar pagamento'} de ${entry.employeeName}`}
                          onClick={() => void togglePayment(entry)}
                        >
                          <span className="material-symbols-outlined">
                            {busyKey === `payment:${entry.id}`
                              ? 'progress_activity'
                              : entry.paymentStatus === 'paid'
                                ? 'undo'
                                : 'check'}
                          </span>
                          {busyKey === `payment:${entry.id}`
                            ? 'Atualizando...'
                            : entry.paymentStatus === 'paid'
                              ? 'Desfazer pagamento'
                              : 'Confirmar pagamento'}
                        </button>
                      </div>

                      <div className={styles.paymentOverview}>
                        <div>
                          <span>Total rendimentos</span>
                          <strong className={styles.credit}>{formatCurrency(totalEarnings)}</strong>
                          <small>Salário, férias e créditos</small>
                        </div>
                        <div>
                          <span>Total descontos</span>
                          <strong className={styles.debit}>{formatCurrency(totalDeductions)}</strong>
                          <small>INSS, adiantamentos e demais débitos</small>
                        </div>
                        <div className={styles.netOverview}>
                          <span>Líquido estimado</span>
                          <strong>{formatCurrency(total)}</strong>
                          <small>Valor previsto ao colaborador</small>
                        </div>
                        <div>
                          <span>FGTS do período</span>
                          <strong>{entry.employmentType === 'CLT' && entry.hasFgts ? formatCurrency(legalFigures.fgts) : 'Não se aplica'}</strong>
                          <small>{entry.employmentType === 'CLT' && entry.hasFgts ? `Base ${formatCurrency(legalFigures.grossSalary)}` : 'Sem incidência'}</small>
                        </div>
                      </div>

                      <div className={styles.breakdownGrid}>
                        <section className={styles.breakdownSection}>
                          <header>
                            <span className="material-symbols-outlined">trending_up</span>
                            Rendimentos
                          </header>
                          {legalFigures.vacationDays > 0 ? (
                            <>
                              <div className={styles.breakdownRow}>
                                <span><strong>Salário fora das férias</strong><small>Proporção da competência</small></span>
                                <strong>{formatCurrency(legalFigures.workedSalary)}</strong>
                              </div>
                              <div className={styles.breakdownRow}>
                                <span><strong>Férias remuneradas</strong><small>{legalFigures.vacationDays} dias nesta competência</small></span>
                                <strong>{formatCurrency(legalFigures.vacationSalary)}</strong>
                              </div>
                              <div className={styles.breakdownRow}>
                                <span><strong>1/3 constitucional de férias</strong><small>Proporcional aos dias nesta competência</small></span>
                                <strong>{formatCurrency(legalFigures.vacationThird)}</strong>
                              </div>
                            </>
                          ) : (
                            <div className={styles.breakdownRow}>
                              <span><strong>Salário-base</strong><small>30 dias</small></span>
                              <strong>{formatCurrency(legalFigures.baseSalary)}</strong>
                            </div>
                          )}
                          {legalFigures.hazardPay > 0 && legalFigures.vacationDays === 0 && (
                            <div className={styles.breakdownRow}>
                              <span>
                                <strong>Insalubridade · {legalFigures.hazardPayRate}%</strong>
                                <small>Base {formatCurrency(legalFigures.hazardPayBase)}</small>
                              </span>
                              <strong>{formatCurrency(legalFigures.hazardPay)}</strong>
                            </div>
                          )}
                          {(entry.bonus || 0) > 0 && (
                            <div className={styles.breakdownRow}>
                              <span><strong>Prêmio produtividade</strong><small>Crédito desta competência</small></span>
                              <strong>{formatCurrency(entry.bonus || 0)}</strong>
                            </div>
                          )}
                          {creditAdjustments.map(adjustment => (
                            <div className={styles.breakdownRow} key={adjustment.id}>
                              <span>
                                <strong>{adjustment.label || PAYROLL_ADJUSTMENT_KINDS[adjustment.kind]?.label || 'Acréscimo'}</strong>
                                <small>{adjustment.kind === 'absence' ? adjustmentDisplay(entry, adjustment) : 'Crédito do mês'}</small>
                              </span>
                              <strong>{formatCurrency(calculateAdjustmentValue(legalFigures.baseSalary, entry.employmentType, adjustment, legalFigures.vacationDays))}</strong>
                              <button
                                aria-label={`Remover ${adjustment.label || 'acréscimo'}`}
                                disabled={busyKey === `adjustment:${adjustment.id}`}
                                onClick={() => void deleteAdjustment(adjustment)}
                              >
                                <span className="material-symbols-outlined">delete</span>
                              </button>
                            </div>
                          ))}
                        </section>

                        <section className={styles.breakdownSection}>
                          <header>
                            <span className="material-symbols-outlined">trending_down</span>
                            Descontos
                          </header>
                          {entry.vacationPayroll ? (
                            <>
                              <div className={styles.breakdownRow}><span><strong>0201 · INSS sobre salários</strong></span><strong>{formatCurrency(entry.vacationPayroll.deductions.inssSalary)}</strong></div>
                              <div className={styles.breakdownRow}><span><strong>0289 · INSS sobre férias</strong><small>Retido no recibo</small></span><strong>{formatCurrency(entry.vacationPayroll.deductions.inssVacationRetained)}</strong></div>
                              <div className={styles.breakdownRow}><span><strong>0202 · INSS complementar</strong></span><strong>{formatCurrency(entry.vacationPayroll.deductions.inssComplement)}</strong></div>
                              {entry.vacationPayroll.deductions.irrf > 0 && <div className={styles.breakdownRow}><span><strong>IRRF</strong></span><strong>{formatCurrency(entry.vacationPayroll.deductions.irrf)}</strong></div>}
                            </>
                          ) : entry.employmentType === 'CLT' && (
                            <div className={styles.breakdownRow}>
                              <span><strong>INSS sobre salários</strong><small>Base {formatCurrency(legalFigures.grossSalary)}</small></span>
                              <strong>{formatCurrency(legalFigures.inss)}</strong>
                            </div>
                          )}
                          {legalFigures.vacationAdvanceDeduction > 0 && (
                            <div className={styles.breakdownRow}>
                              <span><strong>Adiantamento de férias já pago</strong><small>Abatido desta competência</small></span>
                              <strong>{formatCurrency(legalFigures.vacationAdvanceDeduction)}</strong>
                            </div>
                          )}
                          {debitAdjustments.map(adjustment => (
                            <div className={styles.breakdownRow} key={adjustment.id}>
                              <span>
                                <strong>{adjustment.label || PAYROLL_ADJUSTMENT_KINDS[adjustment.kind]?.label || 'Desconto'}</strong>
                                <small>{adjustment.kind === 'absence' ? adjustmentDisplay(entry, adjustment) : 'Desconto do mês'}</small>
                              </span>
                              <strong>{formatCurrency(calculateAdjustmentValue(legalFigures.baseSalary, entry.employmentType, adjustment, legalFigures.vacationDays))}</strong>
                              <button
                                aria-label={`Remover ${adjustment.label || 'desconto'}`}
                                disabled={busyKey === `adjustment:${adjustment.id}`}
                                onClick={() => void deleteAdjustment(adjustment)}
                              >
                                <span className="material-symbols-outlined">delete</span>
                              </button>
                            </div>
                          ))}
                          {entry.employmentType !== 'CLT' && debitAdjustments.length === 0 && (
                            <div className={styles.emptyBreakdown}>Nenhum desconto lançado</div>
                          )}
                        </section>
                      </div>
                      </>}

                      {activeDetailTab === 'vacation' && entry.employmentType === 'CLT' && (
                        <section className={styles.vacationPanel} aria-label={`Férias de ${entry.employeeName}`}>
                          <div className={styles.vacationHeader}>
                            <span>
                              <span className="material-symbols-outlined">beach_access</span>
                              <strong>Férias</strong>
                            </span>
                            {!vacationDraft && (
                              <button
                                className={styles.secondaryButton}
                                onClick={() => startVacation(entry)}
                              >
                                <span className="material-symbols-outlined">add</span>
                                Adicionar período
                              </button>
                            )}
                          </div>
                          <p>Informe somente o período. O recibo e o custo de férias serão calculados automaticamente. Confirme o lançamento do custo antes de salvar e confira os valores com a contabilidade.</p>
                          {entry.vacationAdvanceWarning && (
                            <div role="alert" className={styles.vacationNote}>
                              O adiantamento ainda não consta como pago no custo vinculado. A folha não fará o abatimento até a confirmação do pagamento.
                            </div>
                          )}
                          {(entry.vacationPeriods || []).map(period => (
                            <div className={styles.vacationPeriod} key={period.id}>
                              <span>
                                <strong>{formatDateOnly(period.startDate)} a {formatDateOnly(period.endDate)}</strong>
                                <small>{period.receipt
                                  ? `Recibo líquido ${formatCurrency(period.receipt.net)} · ${period.advanceAmount > 0 ? 'adiantamento pago' : 'pagamento do adiantamento pendente'}`
                                  : period.advanceAmount > 0
                                    ? `Adiantado ${formatCurrency(period.advanceAmount)} em ${formatDateOnly(period.advancePaidAt || period.startDate)}`
                                    : 'Sem adiantamento registrado'}</small>
                             </span>
                              <div className={styles.vacationPeriodActions}>
                                {period.receipt && (period.advanceCostMode === 'automatic' || period.advanceCostMode === 'manual') && (
                                  <button
                                    className={styles.vacationPaidButton}
                                    disabled={busyKey === `vacation-payment:${period.id}`}
                                    onClick={() => void confirmVacationAdvance(period)}
                                  >
                                    {busyKey === `vacation-payment:${period.id}` ? 'Atualizando...' : period.advanceAmount > 0 ? 'Desfazer pagamento' : 'Confirmar pagamento'}
                                  </button>
                                )}
                                <button
                                  className={styles.vacationDeleteButton}
                                  aria-label={`Remover férias de ${formatDateOnly(period.startDate)} a ${formatDateOnly(period.endDate)}`}
                                  disabled={busyKey === `vacation-delete:${period.id}`}
                                  onClick={() => void deleteVacation(period.id, new Date(period.updatedAt).toISOString())}
                                >
                                  <span className="material-symbols-outlined">delete</span>
                                </button>
                              </div>
                            </div>
                          ))}
                          {vacationDraft?.payrollEntryId === entry.id && (
                            <div className={styles.vacationEditor}>
                              <label>
                                <span>Início das férias</span>
                                <input type="date" value={vacationDraft.startDate} onChange={event => setVacationDraft({ ...vacationDraft, startDate: event.target.value })} />
                              </label>
                              <label>
                                <span>Fim das férias</span>
                                <input type="date" value={vacationDraft.endDate} onChange={event => setVacationDraft({ ...vacationDraft, endDate: event.target.value })} />
                              </label>
                              <label className={styles.vacationConfirm}>
                                <input type="checkbox" checked={vacationDraft.advanceAlreadyPaid} onChange={event => setVacationDraft({ ...vacationDraft, advanceAlreadyPaid: event.target.checked })} />
                                <span>O adiantamento já foi pago? Marque somente se o valor já saiu da conta. O sistema registrará a data prevista (dois dias antes do início) e aplicará o abatimento proporcional nas folhas do período.</span>
                              </label>
                              {vacationPreview && (
                                <div className={styles.vacationPreview} role="status" aria-live="polite">
                                  <strong>Prévia da Folha · competência {formatCompetence({ month: competenceMonth, year: competenceYear })}</strong>
                                  <small>Depois de salvar, este líquido aparece como salário em Custos de {formatCompetence(costsCompetence)}. O FGTS aparece separado.</small>
                                  {vacationDistribution.length > 1 && (
                                    <div className={styles.vacationDistribution}>
                                      <strong>Novo período distribuído por competência</strong>
                                      {vacationDistribution.map(competence => (
                                        <span key={`${competence.year}-${competence.month}`}>
                                          Folha {formatCompetence(competence)}: {competence.days} {competence.days === 1 ? 'dia' : 'dias'} de férias → Custos {formatCompetence(competence.costsCompetence)}
                                        </span>
                                      ))}
                                      <small>O líquido acima é apenas desta competência. Premiação e ajustes podem ser diferentes na Folha do outro mês.</small>
                                    </div>
                                  )}
                                  <div className={styles.vacationPreviewGrid}>
                                    <span>Salário trabalhado</span><b>{formatCurrency(vacationPreview.workedSalary)}</b>
                                    <span>Férias · {vacationPreview.days} dias</span><b>{formatCurrency(vacationPreview.vacationSalary)}</b>
                                    <span>1/3 de férias</span><b>{formatCurrency(vacationPreview.vacationThird)}</b>
                                    {vacationPreview.bonus > 0 && <><span>Premiação desta competência</span><b>{formatCurrency(vacationPreview.bonus)}</b></>}
                                    <span>INSS estimado</span><b>−{formatCurrency(vacationPreview.inss)}</b>
                                    {vacationPreview.transportDiscount > 0 && <><span>Vale-transporte</span><b>−{formatCurrency(vacationPreview.transportDiscount)}</b></>}
                                    {vacationPreview.otherAdjustments !== 0 && <><span>Outros ajustes</span><b>{formatCurrency(vacationPreview.otherAdjustments)}</b></>}
                                    {vacationPreview.advanceDeduction > 0 && <><span>Férias já antecipadas</span><b>−{formatCurrency(vacationPreview.advanceDeduction)}</b></>}
                                  </div>
                                  <div className={styles.vacationPreviewNet}><span>Líquido estimado a pagar na folha</span><strong>{formatCurrency(vacationPreview.net)}</strong></div>
                                  {vacationPreview.advanceDeduction === 0 && <small>O abatimento será aplicado após a confirmação do pagamento do adiantamento em Custos.</small>}
                                </div>
                              )}
                              {vacationDraft.startDate && vacationDraft.endDate && !vacationPreview && (
                                <small className={styles.vacationNote}>Confira as datas: o período deve ter de 1 a 30 dias, incluir esta competência e não se sobrepor a férias já cadastradas.</small>
                              )}
                              <small className={styles.vacationNote}>O custo é criado pendente ou vinculado a um lançamento existente; nenhum pagamento será presumido.</small>
                              <div className={styles.vacationActions}>
                                <button className={styles.cancelButton} onClick={() => setVacationDraft(null)}>Cancelar</button>
                                <button
                                  className={styles.primaryButton}
                                  disabled={busyKey === `vacation:${entry.id}`}
                                  onClick={() => void saveVacation()}
                                >
                                  {busyKey === `vacation:${entry.id}` ? 'Salvando...' : 'Salvar férias'}
                                </button>
                              </div>
                            </div>
                          )}
                        </section>
                      )}

                      {activeDetailTab === 'adjustments' && isDraftEntry && adjustmentDraft ? (
                        <div className={styles.adjustmentEditor}>
                          <label>
                            <span>Tipo</span>
                            <select value={adjustmentDraft.kind} onChange={event => changeAdjustmentKind(event.target.value as PayrollAdjustmentKind)}>
                              {ADJUSTMENT_ORDER.filter(kind => kind !== 'absence' || entry.employmentType === 'CLT').map(kind => (
                                <option key={kind} value={kind}>{PAYROLL_ADJUSTMENT_KINDS[kind].label}</option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>Natureza</span>
                            <select
                              value={adjustmentDraft.direction}
                              disabled={adjustmentDraft.kind !== 'other'}
                              onChange={event => setAdjustmentDraft({ ...adjustmentDraft, direction: event.target.value as PayrollAdjustmentDirection })}
                            >
                              <option value="credit">Acréscimo</option>
                              <option value="debit">Desconto</option>
                            </select>
                          </label>
                          {adjustmentDraft.kind === 'other' && (
                            <label>
                              <span>Descrição</span>
                              <input
                                maxLength={80}
                                placeholder="Ex: Bonificação"
                                value={adjustmentDraft.label}
                                onChange={event => setAdjustmentDraft({ ...adjustmentDraft, label: event.target.value })}
                              />
                            </label>
                          )}
                          <label>
                            <span>{draftConfig?.input === 'days' ? 'Quantidade' : 'Valor'}</span>
                            <div className={styles.valueInput}>
                              <span>{draftConfig?.input === 'days' ? 'dias' : 'R$'}</span>
                              <input
                                autoFocus
                                inputMode="numeric"
                                min="0"
                                step={draftConfig?.input === 'days' ? '1' : '0.01'}
                                type={draftConfig?.input === 'days' ? 'number' : 'text'}
                                placeholder="0"
                                value={adjustmentDraft.value}
                                onChange={event => setAdjustmentDraft({
                                  ...adjustmentDraft,
                                  value: draftConfig?.input === 'currency'
                                    ? formatCurrencyInputFromTyping(event.target.value)
                                    : event.target.value,
                                })}
                              />
                            </div>
                          </label>
                          <div className={styles.editorActions}>
                            <button className={styles.cancelButton} onClick={() => setAdjustmentDraft(null)}>Cancelar</button>
                            <button className={styles.primaryButton} disabled={busyKey === 'adjustment'} onClick={() => void saveAdjustment()}>
                              {busyKey === 'adjustment' ? 'Salvando...' : 'Adicionar ajuste'}
                            </button>
                          </div>
                        </div>
                      ) : activeDetailTab !== 'vacation' && (
                        <div className={styles.quickAdjustments}>
                          <strong>Lançar ajuste pontual</strong>
                          <div>
                            <button type="button" className={styles.credit} disabled={!entry.employmentType} onClick={() => startAdjustment(entry, 'addition')}>+ Crédito</button>
                            <button type="button" className={styles.debit} disabled={!entry.employmentType} onClick={() => startAdjustment(entry, 'discount')}>− Desconto</button>
                          </div>
                          {!entry.employmentType && <small>Defina o regime para lançar ajustes.</small>}
                        </div>
                      )}
                    </aside>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {employeeForm && (
        <div className={styles.modalOverlay} onMouseDown={event => event.target === event.currentTarget && setEmployeeForm(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="employee-form-title">
            <div className={styles.modalHeader}>
              <div>
                <h2 id="employee-form-title">{employeeForm.id ? 'Editar colaborador' : 'Adicionar colaborador'}</h2>
                <p>{employeeForm.id ? 'Atualize os dados desta competência.' : 'O cadastro será repetido nas próximas competências.'}</p>
              </div>
              <button aria-label="Fechar" onClick={() => setEmployeeForm(null)}><span className="material-symbols-outlined">close</span></button>
            </div>
            <div className={styles.modalFields}>
              <label>
                <span>Nome do colaborador</span>
                <input autoFocus value={employeeForm.employeeName} onChange={event => setEmployeeForm({ ...employeeForm, employeeName: event.target.value })} placeholder="Nome completo" />
              </label>
              <label>
                <span>Cargo / profissão</span>
                <input value={employeeForm.cargo} onChange={event => setEmployeeForm({ ...employeeForm, cargo: event.target.value })} placeholder="Ex: Esteticista" />
              </label>
              <div className={styles.twoColumns}>
                <label>
                  <span>Regime</span>
                  <select
                    value={employeeForm.employmentType || ''}
                    onChange={event => {
                      const employmentType = (event.target.value || null) as EmploymentType;
                      setEmployeeForm({
                        ...employeeForm,
                        employmentType,
                        hazardPayRate: employmentType === 'CLT' ? employeeForm.hazardPayRate : 0,
                        transportDiscountEnabled: employmentType === 'CLT' ? employeeForm.transportDiscountEnabled : false,
                      });
                    }}
                  >
                    <option value="">Selecione</option>
                    <option value="CLT">CLT</option>
                    <option value="PJ">PJ</option>
                  </select>
                </label>
                <label>
                  <span>Salário-base</span>
                  <div className={styles.valueInput}>
                    <span>R$</span>
                    <input
                      inputMode="numeric"
                      type="text"
                      value={employeeForm.salary}
                      onChange={event => setEmployeeForm({ ...employeeForm, salary: formatCurrencyInputFromTyping(event.target.value) })}
                      placeholder="0,00"
                    />
                  </div>
                </label>
              </div>
              <div className={styles.hazardPayFields}>
                <label>
                  <span>Insalubridade</span>
                  <select
                    value={employeeForm.employmentType === 'CLT' ? employeeForm.hazardPayRate : 0}
                    disabled={employeeForm.employmentType !== 'CLT'}
                    onChange={event => setEmployeeForm({ ...employeeForm, hazardPayRate: Number(event.target.value) as HazardPayRate })}
                  >
                    {HAZARD_PAY_RATES.map(rate => (
                      <option key={rate} value={rate}>{rate === 0 ? 'Não se aplica' : `${rate}%`}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>Base da insalubridade</span>
                  <div className={styles.valueInput}>
                    <span>R$</span>
                    <input
                      inputMode="numeric"
                      type="text"
                      disabled={employeeForm.employmentType !== 'CLT' || employeeForm.hazardPayRate === 0}
                      value={employeeForm.hazardPayBase}
                      onChange={event => setEmployeeForm({ ...employeeForm, hazardPayBase: formatCurrencyInputFromTyping(event.target.value) })}
                      placeholder="1.621,00"
                    />
                  </div>
                </label>
              </div>
              <div className={styles.compensationFields}>
                <label>
                  <span>Prêmio desta competência</span>
                  <div className={styles.valueInput}>
                    <span>R$</span>
                    <input
                      inputMode="numeric"
                      type="text"
                      value={employeeForm.bonus}
                      onChange={event => setEmployeeForm({ ...employeeForm, bonus: formatCurrencyInputFromTyping(event.target.value) })}
                      placeholder="0,00"
                    />
                  </div>
                </label>
                <label className={styles.benefitToggle}>
                  <input
                    type="checkbox"
                    checked={employeeForm.transportDiscountEnabled}
                    disabled={employeeForm.employmentType !== 'CLT'}
                    onChange={event => setEmployeeForm({ ...employeeForm, transportDiscountEnabled: event.target.checked })}
                  />
                  <span>
                    <strong>Descontar vale-transporte</strong>
                    <small>
                      6% do salário-base · {formatCurrency(calculateAutomaticTransportDiscount(parseCurrencyInput(employeeForm.salary)))}
                    </small>
                  </span>
                </label>
                {employeeForm.employmentType === 'CLT' && employeeForm.transportDiscountEnabled && (
                  <label>
                    <span>Custo real do VT neste mês (teto do desconto)</span>
                    <div className={styles.valueInput}>
                      <span>R$</span>
                      <input
                        inputMode="numeric"
                        type="text"
                        value={employeeForm.transportActualCost}
                        onChange={event => setEmployeeForm({ ...employeeForm, transportActualCost: formatCurrencyInputFromTyping(event.target.value) })}
                        placeholder="Informe se conhecido"
                      />
                    </div>
                    <small>Se ficar vazio, a folha usa a estimativa de 6% sem limitar pelo gasto real.</small>
                  </label>
                )}
              </div>
              {!employeeForm.id && selectedUnit === 'all' && (
                <label>
                  <span>Unidade</span>
                  <select value={employeeForm.unit} onChange={event => setEmployeeForm({ ...employeeForm, unit: event.target.value })}>
                    {UNITS.map(unit => <option key={unit} value={unit}>{unit}</option>)}
                  </select>
                </label>
              )}
              <div className={styles.ruleNote}>
                <span className="material-symbols-outlined">info</span>
                {employeeForm.employmentType === 'CLT'
                  ? employeeForm.hazardPayRate > 0
                    ? 'A insalubridade entra no bruto e nas bases estimadas de INSS e FGTS. O vale-transporte, quando marcado, usa somente 6% do salário-base.'
                    : 'Insalubridade não contabilizada. Faltas usam salário-base ÷ 30 e o vale-transporte marcado usa somente 6% do salário-base.'
                  : employeeForm.employmentType === 'PJ'
                    ? 'PJ utiliza somente ajustes monetários manuais.'
                    : 'Escolha o regime para aplicar a regra correta.'}
              </div>
            </div>
            <div className={styles.modalActions}>
              <button className={styles.cancelButton} onClick={() => setEmployeeForm(null)}>Cancelar</button>
              <button className={styles.primaryButton} disabled={busyKey === 'employee'} onClick={() => void saveEmployee()}>
                {busyKey === 'employee' ? 'Salvando...' : 'Salvar colaborador'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
