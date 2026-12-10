"use client";

import { useEffect, useState } from "react";
import { formatCurrency } from "@/lib/currency";

type Sale = {
  pipelineDealId: string;
  clientName: string;
  soldAt: string;
  totalCents: number;
  voidedAt: string | null;
  items: Array<{
    procedureName: string;
    sessions: number | null;
    amountCents: number | null;
    courtesy: boolean;
  }>;
};

type SaleResponse = {
  enabled: boolean;
  totalCents: number;
  count: number;
  hasNext?: boolean;
  sales?: Sale[];
};

const dateDisplay = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" });

export function CrmFinancialSalesPanel({ month, clientId, summary = false }: {
  month?: string;
  clientId?: string;
  summary?: boolean;
}) {
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<SaleResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ unit: "SBC", page: String(page) });
    if (month) query.set("month", month);
    if (clientId) query.set("clientId", clientId);
    if (summary) query.set("summary", "1");
    setResult(null);
    setFailed(false);
    fetch(`/api/crm-financial-sales?${query}`, { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        if (response.status === 403) return { enabled: false } as SaleResponse;
        if (!response.ok) throw new Error("Consulta indisponível.");
        return await response.json() as SaleResponse;
      })
      .then(data => { if (!controller.signal.aborted) setResult(data); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [month, clientId, page, summary, retry]);

  if (result?.enabled === false) return null;

  return (
    <section aria-label="Faturamento contratado no CRM" className="@container mb-4 min-w-0 rounded-2xl border border-[var(--border)] bg-[var(--card-bg)] p-4 sm:p-5">
      <div className="flex flex-col items-start gap-x-6 gap-y-2 @sm:flex-row @sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-bold">Faturamento contratado no CRM</h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">São Bernardo · {clientId ? "Histórico do cliente" : "Competência selecionada"}</p>
        </div>
        {result && (
          <div className="min-w-0">
            <p className="break-words text-xl font-bold tabular-nums">{formatCurrency(result.totalCents / 100)}</p>
            <p className="text-xs text-[var(--text-muted)]">{result.count} {result.count === 1 ? "venda" : "vendas"}</p>
          </div>
        )}
      </div>
      {failed ? (
        <div className="mt-3 text-sm" role="alert">
          Não foi possível consultar as vendas do CRM.
          <button type="button" className="ml-2 min-h-11 underline" onClick={() => setRetry(value => value + 1)}>Tentar novamente</button>
        </div>
      ) : !result ? (
        <p role="status" className="mt-3 text-xs text-[var(--text-muted)]">Carregando vendas do CRM…</p>
      ) : summary ? (
        <p className="mt-3 text-xs text-[var(--text-muted)]">O caixa só considera os recebimentos registrados.</p>
      ) : (
        <>
          {result.sales?.length ? (
            <ul className="mt-3 divide-y divide-[var(--border)]">
              {result.sales.map(sale => (
                <li key={sale.pipelineDealId} className="py-1">
                  <details>
                    <summary className="min-h-11 cursor-pointer break-words py-3 text-sm">
                      <span className="font-semibold">{clientId ? dateDisplay.format(new Date(sale.soldAt)) : sale.clientName}</span>
                      {" · "}{formatCurrency(sale.totalCents / 100)}
                      {" · "}{sale.voidedAt ? "Cancelada" : "Recebimento não informado"}
                    </summary>
                    <ul className="mb-3 ml-4 list-disc space-y-1 break-words text-sm text-[var(--text-muted)]">
                      {!clientId && <li>Venda em {dateDisplay.format(new Date(sale.soldAt))}</li>}
                      {sale.items.map((item, index) => (
                        <li key={`${item.procedureName}-${index}`}>
                          {item.procedureName}
                          {item.sessions !== null && ` · ${item.sessions} ${item.sessions === 1 ? "sessão" : "sessões"}`}
                          {" · "}{item.courtesy ? "Cortesia" : item.amountCents === null ? "Valor registrado no total" : formatCurrency(item.amountCents / 100)}
                        </li>
                      ))}
                    </ul>
                  </details>
                </li>
              ))}
            </ul>
          ) : <p className="mt-3 text-sm text-[var(--text-muted)]">Nenhuma venda do CRM encontrada.</p>}
          {(page > 1 || result.hasNext) && (
            <div className="mt-2 flex flex-wrap gap-4 text-sm">
              {page > 1 && <button type="button" className="min-h-11 underline" onClick={() => setPage(page - 1)}>Anteriores</button>}
              {result.hasNext && <button type="button" className="min-h-11 underline" onClick={() => setPage(page + 1)}>Próximas</button>}
            </div>
          )}
        </>
      )}
    </section>
  );
}
