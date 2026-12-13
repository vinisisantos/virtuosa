import { extractLeadName, isInsideLeadNameReplyWindow } from '#lib/whatsapp/lead-name';
import { normalizeAppointmentClientName } from '#lib/appointment-client-name';
import { isEvaluationLocationRequest } from '#lib/ai-assistant/evaluation-reply-segments';

export const SBC_EVALUATION_NAME_QUESTION = 'Para registrar sua avaliação no seu nome, como você se chama?';

export const SBC_PENDING_NAME_QUESTION = `A avaliação ainda não foi agendada. ${SBC_EVALUATION_NAME_QUESTION}`;

// A avaliação é registrada com o nome que já está no cadastro. Perguntar de novo
// faz a cliente repetir o que ela já informou e, pior, interrompe o agendamento
// no meio. Sem nome em cadastro a pergunta continua valendo (RULES, regras 7 a 10).
export const EVALUATION_NAME_ALREADY_KNOWN = 'O nome em cadastro já serve para registrar a avaliação. Não pergunte o nome nem peça o nome completo: siga direto para concluir o agendamento.';

type NameMessage = {
  body: string; fromMe: boolean; status: string; type?: string; timestamp?: Date;
  messageId?: string; quotedMessageId?: string | null;
};

const asksName = /(?:como (?:você|voce) (?:se chama|prefere que eu te chame)|qual (?:é |e |seria )?(?:o )?seu nome(?: completo)?(?: para (?:que eu possa |eu )?(?:finalizar|registrar|concluir) (?:o |seu |o seu )?agendamento)?)\s*\?/iu;
const selfIdentification = /^(?:meu nome [ée]|(?:eu )?me chamo|pode me chamar de|(?:eu )?sou [ao]|nome\s*:)\s+/iu;
const namePart = /^(?:\p{Lu}[\p{L}\p{M}’'\-]*|d[ao]s?|de|e)$/u;
const otherIntent = /\b(?:sim|nao|pode|posso|prefiro|dia|segunda|terca|quarta|quinta|sexta|sabado|domingo|hoje|amanha|semana|tarde|noite|manha|depois|antes|quero|vou|fica|seria|ser|isso|esse|qual|foto|volume|medio|maior|menor|obrigad[ao]|combinado|desmarcar|desmarca|adiar|desisti|desisto|imprevisto|cancelar|cancel[ae]|confirmo|mudei|consigo|preciso|acho|talvez|outro|espera|tudo|certo|beleza|ainda|aguardo|entendi|perfeito|urgente|consegui|obg|agora|remarcar|remarca|remarque|remarcacao|cancelamento|agendar|mudou|mudanca|pare|para|parar|adiamento|deixa|esperar|pensar|indisponivel|preenchimento|marcar|confirmado|presente|amei|adorei|favor|reagend\w*|remarcad[ao]|remarque|cancelad[ao]|desmarcad[ao]|desmarque|desmarcar|agendad[ao]|agenda|agende|agendamento|marcad[ao]|troca|trocar|troque|troquei|mudar|muda|mude|altera|alterar|altere|alteracao|desistencia|desistir|nenhum|nenhuma|ninguem|horario|atendente)\b/u;

// Usa a resposta inteira à pergunta de identificação. Uma ressalva, nova escolha
// ou recusa na mesma mensagem não pode virar nome nem autorizar a vaga anterior.
export function nameGivenForEvaluation(messages: readonly NameMessage[], now: Date, {
  questionMaxHours = 24, allowLocationQuestion = false,
}: { questionMaxHours?: number; allowLocationQuestion?: boolean } = {}) {
  const questionIndex = messages.findLastIndex(m => m.fromMe && asksName.test(m.body));
  const question = messages[questionIndex];
  const firstReply = messages[questionIndex + 1];
  const afterAdOpening = firstReply && !firstReply.fromMe && !firstReply.quotedMessageId
    && /^olá! vim pel[oa] .+ posso ter mais informações sobre isso\?$/iu.test(firstReply.body.trim());
  const answerIndex = questionIndex + (afterAdOpening ? 2 : 1);
  const candidateReply = messages[answerIndex];
  const locationQuestion = allowLocationQuestion && candidateReply && !candidateReply.fromMe
    && (!candidateReply.type || candidateReply.type === 'text') && !['deleted', 'error'].includes(candidateReply.status)
    && (!candidateReply.quotedMessageId || candidateReply.quotedMessageId === question?.messageId)
    && isEvaluationLocationRequest(candidateReply.body);
  const answer = messages[answerIndex + (locationQuestion ? 1 : 0)];
  if (!question || !answer || answer.fromMe || (answer.type && answer.type !== 'text')
    || !['sent', 'delivered', 'read', 'played'].includes(question.status)
    || ['deleted', 'error'].includes(answer.status) || !question.timestamp || !answer.timestamp
    || !isInsideLeadNameReplyWindow({ waitingSince: question.timestamp, replyAt: answer.timestamp, maxHours: questionMaxHours })
    || !isInsideLeadNameReplyWindow({ waitingSince: answer.timestamp, replyAt: now })
    || (answer.quotedMessageId && answer.quotedMessageId !== question.messageId)) return null;
  const text = answer.body.trim().replace(/[.!]+$/u, '').trim();
  const plain = text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  if (/[?,;!\n.]/u.test(text) || otherIntent.test(plain.replace(/^pode me chamar de /u, ''))) return null;
  const explicit = selfIdentification.test(text);
  const candidate = explicit ? text.replace(selfIdentification, '') : text;
  // Uma frase livre em resposta ao pedido de nome também pode ser uma mudança de planos.
  const parts = candidate.split(/\s+/u);
  if (!explicit && parts.length > 1 && !parts.every(part => namePart.test(part))) return null;
  return normalizeAppointmentClientName(extractLeadName(candidate, { allowBareName: true }));
}

// Fora de uma pergunta de nome, só a própria apresentação explícita serve de
// evidência. Uma resposta solta pode ser o nome de outra pessoa ou uma intenção.
export function recentSelfReportedEvaluationName(messages: readonly NameMessage[], now: Date) {
  for (const message of messages.slice(-30).reverse()) {
    if (message.fromMe || message.quotedMessageId || (message.type && message.type !== 'text')
      || ['deleted', 'error'].includes(message.status) || !message.timestamp
      || !isInsideLeadNameReplyWindow({ waitingSince: message.timestamp, replyAt: now })) continue;
    const text = message.body.trim().replace(/[.!]+$/u, '').trim();
    if (!/^(?:meu nome [eé]|(?:eu )?me chamo)\s+/iu.test(text)) continue;
    if (/[?,;!\n.]/u.test(text)) return null;
    return normalizeAppointmentClientName(extractLeadName(text));
  }
  return null;
}
