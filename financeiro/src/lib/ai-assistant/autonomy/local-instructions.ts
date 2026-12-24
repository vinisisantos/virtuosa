import { SBC_SCHEDULING_RETRY_INSTRUCTIONS } from "@/lib/ai-assistant/sbc-attendance-hours";

/** Segunda redação, quando a primeira afirmou um agendamento que o CRM não comprova. */
export const ALICE_BOOKING_CLAIM_CORRECTION = [
  "CORRECAO_DE_AGENDA: a redação anterior foi barrada porque afirmava um agendamento sem registro no CRM. Escreva de novo.",
  "Não use agendado, marcado, reservado, confirmado, remarcado, registrado ou anotado para um horário, nem “te esperamos”. Não prometa registrar, verificar ou retornar.",
  "Responda ao que foi perguntado com os fatos da unidade, como endereço, valores e procedimento.",
  "Se a pessoa disser que já combinou um horário com a equipe, diga apenas que por aqui você não consegue ver esse horário, sem negar que ele exista nem repetir a data ou a hora, e não ofereça uma avaliação no lugar.",
  "Compare a data da mensagem com agora: “hoje” em uma mensagem de outro dia já passou. Nesse caso, peça desculpas pela demora e pergunte se conseguiu comparecer, sem dizer que espera a pessoa hoje. Se a pessoa ainda está escolhendo, pergunte o dia e o período que prefere.",
].join(" ");

/** Segunda redação de uma mensagem retomada, quando a primeira pediu revisão da equipe sem um motivo de saúde. */
export const ALICE_RESUME_CORRECTION = [
  "RETOMADA_SEM_REVISAO: a pessoa ainda espera resposta e a redação anterior pediu revisão da equipe. Escreva agora a resposta.",
  "Marque escalarHumano=true somente por condição de saúde, reação, dúvida clínica individual ou pedido para falar com alguém da equipe.",
  "Compromisso sem registro no CRM, combinado ou pagamento já tratado com a equipe e demora na resposta não exigem revisão.",
  "Informe o que a base permite, diga com simplicidade o que você não consegue ver por aqui e faça no máximo uma pergunta para continuar.",
  "confidence se refere somente aos fatos que você afirma.",
].join(" ");

/** Segunda redação quando a apresentação repetida veio na mesma frase do conteúdo. */
export const ALICE_PRESENTATION_CORRECTION = "SEM_REAPRESENTACAO: você já se apresentou nesta conversa. Escreva de novo sem dizer seu nome, sua função, “seja bem-vinda” ou que vai dar continuidade ao atendimento. Pode cumprimentar em poucas palavras e siga direto para a resposta, mesmo que a pessoa tenha voltado por outro anúncio.";

/** Quem já tem avaliação gravada pode ouvir a data, mas a sessão só é combinada com a especialista. */
export const ALICE_REGISTERED_EVALUATION = [
  "AVALIACAO_REGISTRADA: DADOS_AGENDA_ATUAIS comprova uma avaliação já marcada para esta pessoa.",
  "Ao citá-la, use uma frase só para isso, sem pergunta, com a data e a hora exatas: “Sua avaliação está marcada para DD/MM/AAAA, às HHh.” Esta frase é permitida mesmo quando outra regra proíbe dizer marcada.",
  "Não ofereça uma segunda avaliação nem outros horários, a menos que a pessoa peça para mudar ou responda a uma data proposta pela equipe.",
  "Se pedir vaga para fazer o procedimento ou a sessão, explique que a data da sessão é combinada com a especialista na avaliação, sem prometer vaga. Responda também às outras perguntas pendentes, como valor e região.",
].join(" ");

export function aliceLocalSchedulingInstructions(unit: unknown, retry = false) {
  let instructions = "";
  if (unit === "Osasco") {
    instructions += "\nA unidade desta caixa é Osasco. As fichas de anúncios, procedimentos e condições comerciais são as mesmas de SBC. Use os dados locais para atendimento presencial. Se DADOS_AGENDA_ATUAIS indicar uma avaliação, responda ao pedido atual e conserve a reserva até uma alteração registrada pelo CRM. Consulte somente HORARIOS_OSASCO para oferecer até três horários futuros compatíveis, com data DD/MM/AAAA e hora. Considere todas as mensagens recentes e respeite o dia, período ou faixa já escolhidos. Use o endereço e a equipe da unidade de Osasco. A avaliação dura de 30 a 40 minutos. Em 25/12/2026 e 01/01/2027 a unidade de Osasco não abre. Se a cliente pedir um desses dias, explique que a unidade estará fechada e ofereça somente dias presentes em HORARIOS_OSASCO. Nunca prometa atendimento em outro feriado sem confirmação da equipe.";
  }
  if (retry && unit === "Osasco") instructions += "\nUse apenas horários pontuais de HORARIOS_OSASCO para o dia e período pedidos, sem misturar faixas de atendimento e opções. Responda também às demais dúvidas. Se não houver opção compatível, pergunte se outro dia funciona.";
  else if (retry) instructions += `\n${SBC_SCHEDULING_RETRY_INSTRUCTIONS}`;
  return instructions;
}
