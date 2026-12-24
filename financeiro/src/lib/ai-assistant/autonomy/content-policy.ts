import { isSbcReportedTimeQuestion } from "@/lib/ai-assistant/autonomy/reported-appointment";
import { OSASCO_CLOSED_DATES, OSASCO_SATURDAY_CLOSING } from "#lib/ai-assistant/autonomy/osasco-agenda";
import { buildSbcEvaluationOptions, sbcEvaluationOptionsOn } from "@/lib/ai-assistant/sbc-scheduling-policy";
import { parseClockTokens, type ClockToken } from "@/lib/ai-assistant/clock-parser";
import { offeredWeekdaysMatchDates, readEvaluationOfferRange } from "@/lib/ai-assistant/evaluation-choice-parser";
import { ALICE_MAX_OFFERED_SLOTS, aliceEvaluationAllowedPeriods, aliceOfferClaimsUnsupportedScarcity,
  evaluationSlotPeriod } from "@/lib/ai-assistant/evaluation-offer-policy";
import { withoutSbcAttendanceDescriptions, withoutSbcOpeningHours } from "@/lib/ai-assistant/sbc-attendance-hours";
import { withoutSbcRecessExplanations } from "@/lib/ai-assistant/sbc-recess-explanation";
import { registeredEvaluationDate, withoutRegisteredEvaluation } from "#lib/ai-assistant/registered-evaluation";
import { saoPauloDateKey } from "#lib/date-filter";

type Clock = ClockToken;
const normalize = (text: string) => text.normalize("NFKD").replace(/\p{Diacritic}|\p{Cf}/gu, "").toLowerCase();

/** Horários da oferta, menos os que descrevem duração de procedimento. `null` quando algum horário é inválido. */
// O descarte de duração passou para o leitor único, que todos os caminhos usam.
const schedulingClocks = (text: string): Clock[] | null => parseClockTokens(text);

export function aliceAutonomySchedulingFailure(messages: string[], now = new Date(), prompt?: unknown, requestedDaySlots: readonly string[] = []) {
  return inspectScheduling(messages, now, prompt, requestedDaySlots).failure;
}

/** Horários concretos de uma oferta já validada; vazio quando a mensagem não oferta nada. */
export function aliceAutonomyOfferedSlots(messages: string[], now = new Date(), prompt?: unknown,
  requestedDaySlots: readonly string[] = []): string[] {
  const { failure, offered } = inspectScheduling(messages, now, prompt, requestedDaySlots);
  return failure ? [] : [...offered].sort();
}

function inspectScheduling(messages: string[], now: Date, prompt?: unknown, requestedDaySlots: readonly string[] = []) {
  const fields = prompt && typeof prompt === "object" ? prompt as Record<string, unknown> : {};
  const osasco = fields.UNIDADE === "Osasco";
  const proposedGrid = osasco ? fields.HORARIOS_OSASCO : fields.HORARIOS_SBC;
  const slots = osasco
    ? (Array.isArray(proposedGrid) ? proposedGrid.filter((s): s is string => typeof s === "string" && +new Date(s + ":00-03:00") > +now) : [])
    : buildSbcEvaluationOptions(now);
  const requestedSlots = Array.isArray(proposedGrid) ? new Set(proposedGrid.filter((slot): slot is string => typeof slot === "string")) : null;
  const permitted = new Set([...slots.filter((slot) => !requestedSlots || requestedSlots.has(slot)),
    ...(osasco ? [] : requestedDaySlots).filter((slot) => sbcEvaluationOptionsOn(slot.slice(0, 10), now).includes(slot))]);
  const dateKeys = [...new Set([...permitted].map((slot) => slot.slice(0, 10)))];
  const periods = aliceEvaluationAllowedPeriods(prompt, now);
  const offered = new Set<string>();
  const fail = (reason: string) => ({ failure: reason, offered });
  const allow = (key: string, time: string) => {
    const slot = `${key}T${time}`;
    if (!permitted.has(slot) || !periods.has(evaluationSlotPeriod(time))) return false;
    offered.add(slot);
    return offered.size <= ALICE_MAX_OFFERED_SLOTS;
  };
  for (const message of messages) {
    // Esta pergunta operacional repete somente a preferência antes de consultar a data.
    if (fields.UNIDADE === "SBC" && isSbcReportedTimeQuestion(message)) continue;
    if (aliceOfferClaimsUnsupportedScarcity(message)) return fail("unsupported_scarcity");
    let text = withoutSbcAttendanceDescriptions(normalize(withoutRegisteredEvaluation(message, registeredEvaluationDate(prompt))));
    if (fields.UNIDADE === "SBC") {
      text = withoutSbcOpeningHours(text);
      // Explicar o recesso não oferta o dia. Com horário na mensagem, a conferência continua completa.
      if (schedulingClocks(text)?.length === 0) text = withoutSbcRecessExplanations(text);
    }
    if (osasco) {
      text = text.replace(normalize(OSASCO_SATURDAY_CLOSING), " ");
      // Explicar que a unidade fecha no feriado não é ofertar o dia. Com horário na frase, segue a validação.
      text = text.replace(/[^.!?\n]+/gu, sentence => {
        const dates = [...sentence.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)];
        return dates.length && /\b(?:nao (?:abre|abrimos|abrira|vai abrir|funciona|havera atendimento)|(?:estara|estaremos|fica|esta) fechad[ao]s?)\b/u.test(sentence)
          && schedulingClocks(sentence)?.length === 0
          && dates.every(([, day, month, year]) => OSASCO_CLOSED_DATES.some(key =>
            key.slice(5) === `${month.padStart(2, "0")}-${day.padStart(2, "0")}` && (!year || key.startsWith(year)))) ? " " : sentence;
      });
    }
    if (fields.UNIDADE === "SBC" && fields.RETOMADA_POR_ESPERA) {
      // A duração do acesso a uma foto não informa um horário de avaliação.
      text = text.replace(/\b(?:link|acesso)\s+(?:privado\s+)?(?:fica |ficara |estara |e )?(?:disponivel|valido)\s+por\s+\d+\s+horas?\b/gu, "link temporario");
      // A data de reabertura e uma escolha histórica não são vagas oferecidas na semana atual.
      const year = Number(saoPauloDateKey(now).slice(0, 4));
      text = text.replace(/[^.!?\n]+/gu, sentence => {
        if (!/\b(?:reabr(?:e|imos|ira)|reabertura|tinha escolhido|tentou confirmar)\b/u.test(sentence)
          || /\b(?:vaga|disponiv\w*|posso (?:marcar|agendar)|tenho horario)\b/u.test(sentence)
          // Hora inválida conta como horário presente: a frase não é limpa por engano.
          || schedulingClocks(sentence)?.length !== 0) return sentence;
        const dates = [...sentence.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)];
        if (dates.length !== 1) return sentence;
        const [, day, month, explicitYear] = dates[0];
        const suffix = month.padStart(2, "0") + "-" + day.padStart(2, "0");
        const candidates = (explicitYear ? [Number(explicitYear)] : [year - 1, year, year + 1])
          .map(y => y + "-" + suffix).filter(key => {
            const date = new Date(key + "T12:00:00Z");
            return Number.isFinite(+date) && date.toISOString().slice(0, 10) === key;
          }).sort((a, b) => Math.abs(Date.parse(a) - +now) - Math.abs(Date.parse(b) - +now));
        return candidates.length && offeredWeekdaysMatchDates(sentence, [candidates[0]]) ? " " : sentence;
      });
    }
    if (!offeredWeekdaysMatchDates(text, dateKeys)) return fail("inconsistent_weekday");
    const dates = [...text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu)];
    const times = schedulingClocks(text);
    // Hora impossível na oferta ("25h90") nunca deve passar como mensagem sem horário.
    if (!times) return fail("invalid_clock");
    if (!times.length) continue;
    // A confirmação da agenda usa uma oferta com data explícita. "Amanhã"
    // ou somente "10h" não fornecem uma chave estável para validar o envio.
    if (!dates.length) return fail("clock_requires_date");
    // Em listas com vários dias a data precede seus horários, conforme o contrato do gerador.
    if (dates.length > 1 && times.some((time) => time.index < dates[0].index!)) return fail("clock_before_date");
    for (const [index, date] of dates.entries()) {
      const [, day, month, year] = date;
      const keys = dateKeys.filter((key) => key.slice(5, 10) === `${month.padStart(2, "0")}-${day.padStart(2, "0")}`
        && (!year || key.startsWith(year)));
      if (keys.length !== 1) return fail("date_outside_grid");
      const scopedTimes = dates.length === 1 ? times : times.filter((time) => time.index >= date.index! + date[0].length
        && time.index < (dates[index + 1]?.index ?? text.length));
      if (scopedTimes.length === 1) {
        const [time] = scopedTimes;
        const before = text.slice(Math.max(0, time.index - 45), time.index);
        const after = text.slice(time.index + time.length, dates[index + 1]?.index ?? text.length);
        if (/\b(?:a partir (?:das?|de)|apos(?: as?)?|depois das?|ate(?: as?)?)\s*$/u.test(before)
          || /^\s*(?:em diante|ate (?:fechar|o fechamento))/u.test(after)) return fail("open_range");
      }
      const range = readEvaluationOfferRange(text, scopedTimes);
      // Novas ofertas separam funcionamento canônico e opções; o parser mantém compatibilidade com o histórico.
      if (range === null) return fail("ambiguous_range");
      if (range?.options.length) return fail("mixed_range_and_options");
      for (const time of scopedTimes) if (!allow(keys[0], time.time)) return fail("option_outside_policy");
      if (range) {
        for (let minute = range.start.minute; minute <= range.end.minute; minute += 30) {
          const time = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
          if (!allow(keys[0], time)) return fail("option_outside_policy");
        }
      }
    }
  }
  return { failure: null as string | null, offered };
}

export function aliceAutonomySchedulingTextValid(messages: string[], now = new Date(), prompt?: unknown, requestedDaySlots?: readonly string[]) {
  return aliceAutonomySchedulingFailure(messages, now, prompt, requestedDaySlots) === null;
}
