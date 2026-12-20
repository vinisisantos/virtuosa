import type { AliceUnit } from "@/lib/ai-assistant/policy";

const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const hormone = /\bhormon\w*/u;
const restriction = /\b(?:(?:nao|nunca|nem) (?:posso|devo|podia|pode)\b.{0,45}\bhormon\w*|proib\w*|restric\w*|problemas? de saude|(?:faco|fazendo|estou em|em) (?:um )?tratamento|trato|trombos\w*|cancer\w*|doenc\w*|diabet\w*|hipertens\w*|pressao alta|tireoid\w*|autoimun\w*|cardiac\w*|epileps\w*|remedi\w*|medicac\w*|medicament\w*|anticoagul\w*|gravid\w*|gestant\w*|gestacao|gravidez|amament\w*|lactant\w*)\b/u;
// Sintoma atual, reação, alergia, pós-procedimento e menor de idade continuam com a equipe.
const teamOnly = /\b(?:alerg\w*|anafilax\w*|reac\w*|rejeic\w*|complicac\w*|infecc\w*|febre|dor|dores|doi|doendo|inchac\w*|inchad\w*|inchou|sangr\w*|falta de ar|desmai\w*|tontura|passando mal|urgenc\w*|emergenc\w*|hospital|internad\w*|dreno|(?:ja )?(?:fiz|apliquei|aplicaram|coloquei)|(?:pos|apos|depois d[aeo])[- ](?:o )?(?:procedimento|aplicac\w*)|menor de idade|1[0-7] anos|anvisa)\b/u;
// Outra pergunta na mesma mensagem não pode ficar sem resposta atrás do texto aprovado.
const otherQuestion = /\b(?:preco|valor|quanto|custa|parcel\w*|endereco|onde fica|foto\w*|dura|duracao|horario\w*|\d{1,2}\s*h|segunda|terca|quarta|quinta|sexta|sabado|domingo|amanha)\b/u;
const gluteal = /\b(?:glute\w*|pump|bumbum)\b/u;
const otherProcedure = /\b(?:botox|endolaser|lipo\w*|drenagem|enzimas|papada|facial|labial|labios|depilacao|celulite|ultraformer)\b/u;

// A Pink Friday e o reticulado usam outro produto: a composição do Pump não vale para eles.
const otherGlutealProduct = /\b(?:pink friday|reticulad\w*|line body|100\s*ml)\b/u;

const INVITE = "A avaliação é gratuita e sem compromisso. Prefere vir durante a semana ou no sábado?";
const REVIEW = "Como você tem essa restrição, a nossa especialista vai avaliar seu histórico de saúde antes de indicar qualquer aplicação, por segurança.";

export const mentionsHormone = (text: string) => hormone.test(normalize(text));

/** Texto aprovado por Vinicius em 19/12/2026: informa a composição e não libera nem proíbe a aplicação. */
export function pumpHormoneRestrictionReply(unit: AliceUnit, pending: readonly string[], recentTopics: readonly string[]) {
  if (unit !== "SBC") return null;
  const question = normalize(pending.join(" \n ")).replace(/\s+/gu, " ");
  if (!hormone.test(question) || !restriction.test(question) || teamOnly.test(question) || otherQuestion.test(question)) return null;
  if (!/\bpump\b/u.test(question) && recentTopics.some(text => otherGlutealProduct.test(normalize(text)))) return null;
  const topic = [question, ...recentTopics.map(normalize)].find(text => gluteal.test(text) || otherProcedure.test(text));
  if (!topic || !gluteal.test(topic) || otherProcedure.test(topic)) return null;
  return "Que bom que você avisou, essa informação é muito importante. O Pump Glúteo não contém hormônios: a fórmula tem ácido hialurônico, colágeno (Verisol®), vitamina C, silício, minerais e um anestésico local.\n\n"
    + `${REVIEW} ${INVITE}`;
}
