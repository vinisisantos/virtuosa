export const SBC_PATIENT_ICMS_OPTIONS = [
  { value: 'contribuinte', label: 'Contribuinte' },
  { value: 'isento', label: 'Isento' },
  { value: 'nao_contribuinte', label: 'Não contribuinte' },
] as const;

export type SbcPatientIcmsStatus = (typeof SBC_PATIENT_ICMS_OPTIONS)[number]['value'];

export function isSbcPatientIcmsStatus(value: unknown): value is SbcPatientIcmsStatus {
  return SBC_PATIENT_ICMS_OPTIONS.some(option => option.value === value);
}
