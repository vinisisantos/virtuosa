'use client';

import { useState, type FormEvent } from 'react';
import { SbcPatientIcmsField } from '@/components/sbc-patient-icms-field';
import type { SbcPatientIcmsStatus } from '@/lib/sbc-patient-icms-status';

interface SbcPatientIcmsCardProps {
  clientId: string;
  initialStatus: SbcPatientIcmsStatus | null;
}

export function SbcPatientIcmsCard({ clientId, initialStatus }: SbcPatientIcmsCardProps) {
  const [savedStatus, setSavedStatus] = useState<SbcPatientIcmsStatus | ''>(initialStatus ?? '');
  const [status, setStatus] = useState<SbcPatientIcmsStatus | ''>(savedStatus);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || status === savedStatus) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const res = await fetch('/api/clients', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: clientId, sbcIcmsStatus: status || null }),
      });
      const body = await res.json();
      if (!res.ok || !body.success) {
        setFeedback({ text: body.error || 'Não foi possível salvar. Tente novamente.', error: true });
        return;
      }
      setSavedStatus(status);
      setFeedback({ text: 'Situação no ICMS atualizada.', error: false });
    } catch {
      setFeedback({ text: 'Não foi possível salvar. Tente novamente.', error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      aria-label="Situação fiscal do paciente"
      onSubmit={save}
      className="min-w-0 rounded-2xl border border-[var(--border)] bg-[var(--card-bg)] p-3.5 sm:p-4"
    >
      <SbcPatientIcmsField
        value={status}
        onChange={value => { setStatus(value); setFeedback(undefined); }}
        disabled={saving}
      />
      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        <button
          type="submit"
          disabled={saving || status === savedStatus}
          className="min-h-12 w-full rounded-xl bg-[var(--primary)] px-4 text-sm font-bold text-white disabled:opacity-50 sm:w-auto"
        >
          {saving ? 'Salvando...' : 'Salvar situação no ICMS'}
        </button>
        <span role="status" className={feedback?.error ? 'text-sm text-red-600 dark:text-red-400' : 'text-sm text-[var(--text-main)]'}>
          {feedback?.text}
        </span>
      </div>
    </form>
  );
}
