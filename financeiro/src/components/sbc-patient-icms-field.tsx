'use client';

import { useId } from 'react';
import { isSbcPatientIcmsStatus, SBC_PATIENT_ICMS_OPTIONS, type SbcPatientIcmsStatus } from '@/lib/sbc-patient-icms-status';

interface SbcPatientIcmsFieldProps {
  value: SbcPatientIcmsStatus | '';
  onChange: (value: SbcPatientIcmsStatus | '') => void;
  disabled?: boolean;
}

export function SbcPatientIcmsField({ value, onChange, disabled }: SbcPatientIcmsFieldProps) {
  const id = useId();
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1.5 block text-sm font-bold text-[var(--text-main)]">
        Situação no ICMS <span className="font-normal text-[var(--text-muted)]">(opcional)</span>
      </label>
      <select
        id={id}
        name="sbcIcmsStatus"
        className="min-h-12 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 text-base text-[var(--text-main)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]"
        value={value}
        disabled={disabled}
        onChange={event => onChange(isSbcPatientIcmsStatus(event.target.value) ? event.target.value : '')}
      >
        <option value="">Não informado</option>
        {SBC_PATIENT_ICMS_OPTIONS.map(option => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}
