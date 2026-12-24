import { aliceHealthHistoryRequiresHuman } from '#lib/alice/fear-policy';
import { evaluationReplyAffirms } from '#lib/ai-assistant/evaluation-confirmation';
import { clockPattern } from '#lib/ai-assistant/clock-parser';

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase()
  .replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim();

// A hora sai do leitor único: "10:00hs" e "11.30h" são referências de horário
// como "10h", e um leitor próprio aqui já deixou escolha legítima bloqueada.
export const evaluationTemporalReference = new RegExp([
  String.raw`\b\d{1,2}\/\d{1,2}\b`,
  clockPattern.source,
  String.raw`\b(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?: ?feira)?\b`,
  String.raw`\b(?:manha|tarde|noite|primeiro horario|hoje|hj|amanha)\b`,
].join('|'), 'u');
// Resposta curta a uma oferta, como "11" ou "ss, sexta 11"; o horário só vale se coincidir com a oferta.
const bareHourSelection = /^(?:(?:ss|sim|ok|pode ser|pode)[,\s]+)?(?:(?:(?:na|no)\s+)?(?:segunda|terca|quarta|quinta|sexta|sabado)(?: ?feira)?[,\s]+)?(?:(?:as|a)\s+)?\d{1,2}$/u;
const blocker = /\b(?:nao|nunca|talvez|caso|se|desde que|contanto|sendo (?:gratuit\w*|gratis|de graca)|depend\w*|preciso|pensar|espera|aguard\w*|deixa|desisti|cancel\w*|mudei|retrata\w*|te aviso|eu aviso|vou ver|vou confirmar|depois (?:eu )?confirmo|outro horario|outro dia)\b/u;
const greeting = /^(?:oi|ola|bom dia|boa tarde|boa noite|tudo bem|obrigad[ao]|obg(?:d[ao]?)?)$/u;
const costQuestion = /^(?:tem (?:algum )?custo(?: (?:a|na|para a|da) avaliacao)?|a avaliacao (?:tem (?:algum )?custo|e (?:gratuita|paga))|quanto (?:custa|e) a avaliacao)$/u;
const addressQuestion = /^(?:(?:qual (?:e )?(?:o )?|(?:me )?(?:manda|mande|envia|envie|pode mandar|pode enviar) (?:o )?)(?:endereco|localizacao)(?: (?:da clinica|pra mim|para mim|por favor))*|onde (?:fica|e) (?:a clinica|a virtuosa|o endereco))$/u;
const locationDetailsRequest = /^(?:(?:me (?:passa|manda|envia|diz)|pode (?:me )?(?:passar|mandar|enviar|dizer)|(?:qual|quais)(?: (?:e|sao))?) )?(?:(?:o |a )?(?:endereco|localizacao)(?: (?:da clinica|da unidade))?(?: (?:e|com) (?:um |o |algum )?ponto de referencia)?|(?:um |o |algum )?ponto de referencia)(?: por favor)?$/u;

export function isEvaluationLocationRequest(body: string) {
  const text = normalize(body).replace(/[.!?]+$/gu, '').trim();
  return addressQuestion.test(text) || locationDetailsRequest.test(text);
}

const landmarkQuestion = /^(?:voces|vcs|a clinica) fica(?:m)? (?:proxim[oa]s? (?:a|ao|da|do)|perto (?:da|do|de)) .{1,100}$/u;
const thanksEmoji = /^(?:🙏[\u{1f3fb}-\u{1f3ff}]?|❤\uFE0F?)+$/u;
const generalFear = /^(?:(?:eu )?(?:tenho|morro de|estou com|to com) (?:muito )?(?:medo|receio)(?: (?:de|da|do|das|dos|desse|dessa) (?:agulhas?|injecao|dor|doer|procedimento|tratamento|resultado)(?: demais)?)?|(?:mas )?doi(?: muito)?|e doloroso)$/u;
const supplementaryQuestion = /^(?:mas )?(?:como funciona(?: (?:isso|o procedimento|o tratamento))?|como (?:e feit[oa]|e aplicad[oa])(?: (?:o procedimento|o tratamento))?|o que (?:e|seria)(?: (?:isso|o procedimento|o tratamento))?|e injetavel|tem agulha|usa agulha|tem anestesia|usa anestesia|qual (?:e )?(?:o |a )?(?:produto|marca|valor|preco)(?: d[oe] (?:procedimento|tratamento))?|quais (?:sao )?os valores|quanto (?:custa|fica|sai)(?: (?:isso|o procedimento|o tratamento))?|quanto tempo dura(?: (?:o procedimento|o tratamento|a sessao|a avaliacao|o efeito))?|como (?:ficou|fica|ficam|vai ficar)(?: o resultado)?(?: (?:apos|depois) (?:d?o|de) (?:procedimento|tratamento))?|qual (?:e )?o resultado|fica natural|tem (?:mais )?fotos(?: (?:pra|para) ver)?|pode (?:me )?(?:mandar|enviar) (?:mais )?fotos(?: por favor)?)$/u;
const schedulingQuestion = /\b(?:horarios?|vagas?|data|dia|agend\w*|marcar|confirm\w*|disponiv\w*)\b/u;

export type EvaluationReplySegments = {
  selections: string[];
  questions: string[];
  asksEvaluationCost: boolean;
  blocked: boolean;
};

export function evaluationReplyBlocksBooking(body: string) {
  const text = normalize(body);
  return blocker.test(text) || aliceHealthHistoryRequiresHuman(body);
}

/** Separa apenas fronteiras claras; conteúdo desconhecido continua bloqueando a reserva. */
export function splitEvaluationReply(body: string): EvaluationReplySegments {
  const result: EvaluationReplySegments = { selections: [], questions: [], asksEvaluationCost: false, blocked: false };
  if (evaluationReplyBlocksBooking(body)) return { ...result, blocked: true };
  const boundaries = body
    .replace(/,\s*(?=(?:(?:qual|quais|como|quanto|onde|tem|pode|posso|d[oó]i|morro|tenho medo|a avalia[çc][aã]o)\b))/giu, '\n')
    .replace(/\s+e\s+(?=(?:qual|quais|quanto|onde|como)\b)/giu, '\n')
    .replace(/\s+(?=(?:qual (?:[eé] )?(?:o )?(?:valor|pre[çc]o)|quanto (?:custa|fica|sai)|qual (?:o |[eé] )?endere[çc]o|manda o endere[çc]o|d[oó]i muito|morro de medo|tenho medo|tem algum custo|a avalia[çc][aã]o [eé])\b)/giu, '\n');
  const clauses = boundaries.match(/[^.!?\n]+[.!?]?/gu) || [];
  for (const raw of clauses) {
    const clause = raw.trim();
    const text = normalize(clause).replace(/[.!?]+$/gu, '').trim();
    if (!text || greeting.test(text) || thanksEmoji.test(text.replace(/\s+/gu, ''))) continue;
    // Reforço de um aceite em outra mensagem. Isoladamente não escolhe horário.
    if (text === "estarei la" && !clause.includes("?")) continue;
    if (/^(?:eu )?trabalho (?:a|de) noite$/u.test(text)) continue;
    const selection = clause.replace(/[,;.\s]+(?:eu\s+)?saio do trabalho e vou direto[.!]?\s*$/iu, '').trim();
    if (costQuestion.test(text)) { result.asksEvaluationCost = true; continue; }
    if (addressQuestion.test(text)) continue;
    if (landmarkQuestion.test(text)) { result.questions.push(clause); continue; }
    if (evaluationTemporalReference.test(text) || evaluationReplyAffirms(text) || bareHourSelection.test(text)) {
      result.selections.push(selection);
      continue;
    }
    if (generalFear.test(text) || supplementaryQuestion.test(text)) {
      if (schedulingQuestion.test(text)) { result.blocked = true; continue; }
      result.questions.push(clause);
      continue;
    }
    result.blocked = true;
  }
  return result;
}

const months = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const writtenDate = new RegExp(`\\b(\\d{1,2}) (?:de )?(${months.join('|')})(?: de (\\d{4}))?\\b`, 'giu');

export function normalizeEvaluationDate(text: string) {
  return text.replace(/\b(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?(?!\d|\.\d)/gu,
    (_date, day, month, year) => `${day}/${month}${year ? `/${year}` : ''}`)
    .replace(writtenDate, (_date, day, month, year) => `${day}/${months.indexOf(month.toLowerCase()) + 1}${year ? `/${year}` : ''}`);
}

/** Extrai a parte de data de um pedido afirmativo. O chamador ainda exige uma data inteira e inequívoca. */
export function evaluationDayRequestText(body: string) {
  return normalize(normalizeEvaluationDate(body)).replace(/[,.!?]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    .replace(/^(?:sim )?(?:eu )?(?:quero|queria|gostaria de|podemos|vamos|pode) (?:marcar?|agendar|fazer) (?:(?:(?:uma|a|minha|a minha) )?avaliacao(?: gratuita)? )?(?:para |pra )?/u, '')
    .replace(/^(?:para|pra) mim (?:pode ser |fica melhor |seria melhor )/u, '')
    .replace(/ (?:funciona (?:para|pra) mim|fica melhor (?:para|pra) mim)$/u, '');
}

/** Preserva o pedido de agendamento quando a cliente explica o deslocamento ou recusa uma opção anterior. */
export function splitDirectEvaluationReplies(bodies: readonly string[]) {
  const lines = bodies.flatMap((body) => body.split(/\r?\n|(?<=[.!?])[ \t]+/u)).map((line) => line.trim()
    .replace(/[,\s]+se poss[ií]vel[.!?]*$/iu, '')
    .replace(/(?<![\p{L}\p{N}])[aàá]s\s+(0?[1-9]|1[01])\s+d[ae]\s+manh[ãa](?!\p{L})/giu, 'às $1h')
    .replace(/\b(\d{1,2});(\d{2})\b/gu, '$1:$2')
    .replace(/\bdia[ \t]+(\d{1,2})[ \t]+(\d{1,2})[ \t]+(\d{2}|\d{4})\b/giu,
      (_, day, month, year) => `${day}/${month}/${year.length === 2 ? `20${year}` : year}`)
    .replace(/\b(\d{1,2}\/\d{1,2}\/)\s?(\d{2})\b/gu, (_date, prefix, year) => `${prefix}20${year}`)
    .replace(/^no caso\s+(?=[aà]s\s+\d)/iu, '')
    .replace(/(?<![\p{L}\p{N}])([aà]s\s+\d{1,2})(?=[.!?]*$)/iu, '$1h')
    .replace(/^([aà]s\s+\d{1,2}(?:h\d{0,2}|:\d{2})?),?\s+(?=n[aã]o consigo chegar[.!]*$)/iu, '$1\n'))
    .flatMap((line) => line.split('\n')).filter(Boolean);

  let rejectedTime: string | null = null;
  if (/^nao consigo chegar[.!]*$/u.test(normalize(lines.at(-1) || ''))) {
    const rejection = normalize(lines.at(-2) || '').match(/^as (\d{1,2})(?:[h:](\d{2})?| horas?)?[.!]*$/u);
    if (rejection) {
      rejectedTime = `${rejection[1].padStart(2, '0')}:${rejection[2] || '00'}`;
      lines.splice(-2);
    }
  }
  const relevant = lines.filter((line) => !/^(?:(?:eu )?(?:saio|saiu) do trabalho as \d{1,2}(?:h\d{0,2}|:\d{2})?(?: e (?:vou|iria) direto)?|(?:eu )?(?:vou|iria) direto)[.!]*$/u.test(normalize(line)));
  return { ...splitEvaluationReply(normalizeEvaluationDate(relevant.join('\n'))), rejectedTime };
}
