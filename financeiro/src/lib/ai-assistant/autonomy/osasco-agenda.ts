import type { Prisma } from "@prisma/client";
import { saoPauloDateKey } from "#lib/date-filter";
import { addDaysToDateKey, buildEvaluationAvailabilitySlots, evaluationAvailabilityRange } from "#lib/evaluation-availability";

export const OSASCO_EVALUATION_MINUTES = 40;

export async function osascoEvaluationSlots(db: Pick<Prisma.TransactionClient, "agendamento">,
  now: Date, selectedDay?: string) {
  const startDate = selectedDay || saoPauloDateKey(now);
  const endDate = selectedDay || addDaysToDateKey(startDate, 6);
  const { start, endExclusive } = evaluationAvailabilityRange(startDate, endDate);
  const occupied = await db.agendamento.findMany({
    where: { unit: "Osasco", procedimento: { contains: "avalia", mode: "insensitive" },
      status: { notIn: ["cancelado", "desmarcou", "falta"] }, startTime: { lt: endExclusive }, endTime: { gt: start } },
    select: { startTime: true, endTime: true },
  });
  return buildEvaluationAvailabilitySlots({ startDate, endDate, now }).filter(slot => {
    const begin = new Date(slot.id + ":00-03:00");
    const end = +begin + OSASCO_EVALUATION_MINUTES * 60_000;
    const saturday = new Date(slot.date + "T12:00:00-03:00").getUTCDay() === 6;
    return slot.time >= (saturday ? "08:00" : "10:00")
      && end <= +new Date(slot.date + (saturday ? "T13:00:00-03:00" : "T20:00:00-03:00"))
      && !occupied.some(row => +row.startTime < end && +row.endTime > +begin);
  }).map(slot => slot.id);
}
