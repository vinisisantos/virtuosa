'use client';

import { useEffect, useId, useRef, useState } from 'react';

interface Props {
  clientId: string;
  name: string;
  onCancel: () => void;
  onRegistered: () => void;
}

export function SbcPatientRegistrationDialog({ clientId, name, onCancel, onRegistered }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  async function register() {
    setError('');
    setSaving(true);
    try {
      const res = await fetch('/api/pacientes/sbc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error || 'Não foi possível cadastrar o paciente.');
        return;
      }
      onRegistered();
    } catch {
      setError('Falha na conexão. Tente novamente.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onClose={onCancel}
      onCancel={event => { if (saving) event.preventDefault(); }}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md
        overflow-auto overscroll-contain rounded-2xl border border-[var(--border)] bg-[var(--card-bg)]
        p-5 text-[var(--text-main)] shadow-xl backdrop:overflow-hidden backdrop:overscroll-contain
        backdrop:bg-black/60 sm:p-6"
    >
      <h2 id={titleId} className="text-lg font-bold">Cadastrar paciente em São Bernardo?</h2>
      <div id={descriptionId} className="mt-3 space-y-2 break-words text-sm">
        <p className="font-semibold">{name}</p>
        <p>O contato existente será incluído na lista de pacientes. O histórico do CRM e do WhatsApp será preservado.</p>
      </div>
      {error && <p role="alert" className="mt-3 text-sm font-semibold text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
        <button
          type="button"
          autoFocus
          disabled={saving}
          onClick={() => dialog.current?.close()}
          className="min-h-11 rounded-lg border border-[var(--border)] px-4 text-sm font-semibold disabled:opacity-60"
        >
          Cancelar
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => void register()}
          className="min-h-11 rounded-lg bg-[var(--primary)] px-4 text-sm font-bold text-white disabled:opacity-60"
        >
          {saving ? 'Cadastrando…' : 'Cadastrar e abrir ficha'}
        </button>
      </div>
    </dialog>
  );
}
