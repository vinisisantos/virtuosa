import { saoPauloDateKey } from "#lib/date-filter";

/**
 * Recesso e expedientes reduzidos de SBC. A grade semanal não conhece feriado:
 * sem esta tabela a Alice ofertava 21 horários no Natal e 21 no Ano Novo.
 * Datas já passadas podem ser removidas sem mudar comportamento.
 */
export const SBC_RECESS = [
  { from: "2026-12-24", to: "2026-12-25", reopen: "2026-12-26" },
  { from: "2026-12-31", to: "2027-01-01", reopen: "2027-01-02" },
] as const;
export const SBC_SHORT_DAYS: Record<string, number> = { "2026-12-05": 12 * 60 + 30 };

/** Data explícita além deste horizonte não vira oferta nem remarcação. */
export const SBC_SCHEDULING_HORIZON_DAYS = 30;
/** `first` é a segunda-feira que inicia a contagem das semanas de janeiro, não a reabertura. */
export const SBC_JANUARY_OPEN = { since: "2026-12-15", first: "2027-01-04", until: "2027-01-31" };

export function sbcSchedulingHorizonDays(today: string) {
  const { since, until } = SBC_JANUARY_OPEN;
  if (today < since || today > until) return SBC_SCHEDULING_HORIZON_DAYS;
  return Math.max(SBC_SCHEDULING_HORIZON_DAYS, (Date.parse(until) - Date.parse(today)) / 86_400_000);
}

export const SBC_ATTENDANCE_HOURS = {
  weekday: { firstMinute: 10 * 60, lastMinute: 20 * 60 },
  saturday: { firstMinute: 8 * 60, lastMinute: 13 * 60 },
} as const;

export function sbcAttendanceHours(weekday: number) {
  return weekday === 0 ? null : SBC_ATTENDANCE_HOURS[weekday === 6 ? "saturday" : "weekday"];
}

export function sbcRecessOn(key: string) {
  return SBC_RECESS.find(({ from, to }) => key >= from && key <= to) ?? null;
}

/** Expediente real do dia: recesso fecha, dia reduzido encurta. */
export function sbcAttendanceHoursOn(key: string, weekday: number) {
  if (sbcRecessOn(key)) return null;
  const hours = sbcAttendanceHours(weekday);
  if (!hours) return null;
  const lastMinute = SBC_SHORT_DAYS[key];
  return lastMinute === undefined ? hours : { firstMinute: hours.firstMinute, lastMinute };
}

const dayMonth = (key: string) => `${key.slice(8)}/${key.slice(5, 7)}`;

/** O recesso só entra no prompt enquanto existe; depois dele a frase sai sozinha. */
export function sbcRecessInstruction(now: Date): string[] {
  const today = saoPauloDateKey(now);
  const closures = SBC_RECESS.filter(({ to }) => to >= today)
    .map(({ from, to, reopen }) => `de ${dayMonth(from)} a ${dayMonth(to)} (retomamos em ${dayMonth(reopen)})`);
  if (!closures.length) return [];
  return [`RECESSO_SBC. São Bernardo não realiza avaliações ${closures.join(" e ")}.`
    + ` Nas demais datas, ofereça avaliações na grade normal, inclusive entre os recessos.`
    + ` Se a data pedida estiver fechada, explique em uma mensagem separada da oferta de alternativas.`
    + ` Mesmo com a clínica fechada, você pode agendar e reagendar agora para os dias de atendimento, inclusive em janeiro de 2027.`
    + ` Não peça que a cliente espere a reabertura ou volte a chamar. Ofereça somente opções de HORARIOS_SBC`
    + ` compatíveis com o pedido. Uma semana é preferência, pergunte pela data e hora se faltarem opções.`
    + ` Só confirme depois da escolha e do registro pelo CRM.`];
}

const clock = (minute: number) => `${Math.floor(minute / 60)}h${minute % 60 ? String(minute % 60).padStart(2, "0") : ""}`;
export const SBC_WEEKDAY_ATTENDANCE = `De segunda a sexta, atendemos das ${clock(SBC_ATTENDANCE_HOURS.weekday.firstMinute)} às ${clock(SBC_ATTENDANCE_HOURS.weekday.lastMinute)}.`;
export const SBC_SATURDAY_ATTENDANCE = `Aos sábados, atendemos das ${clock(SBC_ATTENDANCE_HOURS.saturday.firstMinute)} às ${clock(SBC_ATTENDANCE_HOURS.saturday.lastMinute)}.`;
export const SBC_OUT_OF_HOURS_INSTRUCTIONS = `PERIODO_DE_ATENDIMENTO_SBC. ${SBC_WEEKDAY_ATTENDANCE} ${SBC_SATURDAY_ATTENDANCE} Não há avaliações no domingo. Os inícios de avaliação seguem intervalos de 30 minutos. Ao informar os períodos, preserve literalmente a frase acima correspondente ao dia, como uma frase independente; ela descreve funcionamento e não uma lista de vagas. Quando a cliente pedir um dia ou horário fora da grade, explique o período de atendimento daquele dia e que só podemos agendar dentro da grade. Continue buscando uma alternativa compatível com o trabalho, dia e período já informados; quando sábado não comportar o horário, pergunte se existe possibilidade durante a semana. Não repita opções recusadas nem encaminhe para humano apenas por incompatibilidade de horário. Descrever o período de atendimento não é oferecer todos os horários nem reservar uma avaliação. Para ofertas concretas continue usando somente HORARIOS_SBC, poucas opções com data, e registre apenas escolha inequívoca pelo CRM.`;
export const SBC_SCHEDULING_RETRY_INSTRUCTIONS = `CORRECAO_DE_HORARIOS. A resposta anterior sugeriu uma opção que o sistema não pode enviar. Nesta recuperação não ofereça data nem opção concreta de horário. Responda primeiro às dúvidas pendentes de preço ou pagamento com as condições aprovadas para a oferta identificada. Só retome a agenda depois de responder à dúvida comercial e se a cliente quiser avançar. Ao retomar a agenda, você pode explicar o período de atendimento usando literalmente estas frases independentes: ${SBC_WEEKDAY_ATTENDANCE} ${SBC_SATURDAY_ATTENDANCE} Explique que só agendamos dentro desses períodos. Reconheça a restrição da cliente sem repetir horários numéricos fora dessas frases e pergunte por uma alternativa compatível de dia ou período. Se a cliente ainda não estava tratando da agenda, mantenha a explicação ou a resposta da etapa atual do atendimento, apenas sem citar horários. Continue a negociação como Alice, sem delegar a confirmação de alternativas de agenda à equipe. Não diga que consultou, reservou ou agendou.`;

/** Somente as duas descrições factuais canônicas ficam fora do limite de ofertas; o restante segue validado. */
export function withoutSbcAttendanceDescriptions(text: string) {
  const normalize = (value: string) => value.normalize("NFKD").replace(/\p{Diacritic}|\p{Cf}/gu, "").toLowerCase();
  let result = text;
  for (const description of [SBC_WEEKDAY_ATTENDANCE, SBC_SATURDAY_ATTENDANCE]) {
    const sentence = normalize(description).replace(/[.,]/gu, "").replace(/\s+/gu, " ").trim();
    const pattern = sentence.split(" ").map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("[,\\s]+");
    result = result.replace(new RegExp(`(^|[.!?]\\s*)${pattern}(?=[.!?,;\\s]|$)`, "gu"), "$1");
  }
  return result;
}

const weekdayHours = /\b(?:de |durante a semana,? de )?segunda(?:-feira)? a(?:te)? sexta(?:-feira)?,? (?:(?:atendemos|funcionamos|estamos abertos|o (?:atendimento|horario) e),? )?(?:das |de )?10(?:h(?:00)?|:00) (?:as|a|ate as|ate) 20(?:h(?:00)?|:00)(?![\p{L}\p{N}])/gu;
const saturdayHours = /\b(?:aos )?sabados,? (?:(?:atendemos|funcionamos|estamos abertos|o (?:atendimento|horario) e),? )?(?:das |de )?0?8(?:h(?:00)?|:00) (?:as|a|ate as|ate) 13(?:h(?:00)?|:00)(?![\p{L}\p{N}])/gu;

/** Informar o funcionamento exato de SBC com outras palavras não é ofertar vaga. Qualquer outro horário segue validado. */
export function withoutSbcOpeningHours(normalizedText: string) {
  return normalizedText.replace(weekdayHours, " ").replace(saturdayHours, " ");
}
