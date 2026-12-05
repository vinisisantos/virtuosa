import { saoPauloDayRange } from "#lib/date-filter";

export function sbcEvaluationOnEve(unit: string, procedure: string, startTime: Date, now = new Date()) {
  if (unit !== "SBC" || !/avalia/i.test(procedure)) return false;
  const tomorrow = saoPauloDayRange(now).end;
  return startTime >= tomorrow && +startTime < +tomorrow + 86_400_000;
}

export function scheduledEvaluationStatus(unit: string, procedure: string, startTime: Date, status = "pendente", now = new Date()) {
  return ["pendente", "nao_confirmou"].includes(status) && sbcEvaluationOnEve(unit, procedure, startTime, now)
    ? "confirmado" : status;
}
