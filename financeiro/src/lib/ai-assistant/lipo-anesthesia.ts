import { aliceCampaignOpening } from "@/lib/pink-friday-sbc";

type Message = { id: string; body: string; fromMe: boolean; type?: string };
const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
  .replace(/[!?.,]+/gu, " ").replace(/\s+/gu, " ").trim();
// Só a pergunta geral sobre o serviço. Alergia, sintoma ou caso pessoal muda a frase e segue para a profissional.
const generalQuestion = /^(?:(?:oi|ola|bom dia|boa tarde|boa noite|mas|e) )*(?:(?:o procedimento |a aplicacao |isso )?(?:precisa ser|e|sera|vai ser) (?:feit[oa]|realizad[oa]|aplicad[oa]) com (?:a )?anestesia|(?:e |tem que ser )?com anestesia|(?:tem|usa|usam|leva|precisa(?: de)?|vai|inclui|voces usam|voces utilizam|e aplicad[oa]|aplica|aplicam)(?: a)? anestesia)(?: local)?(?: (?:no local|na aplicacao|na hora|no procedimento))?$/u;

export const asksGeneralAnesthesia = (text: string) => generalQuestion.test(normalize(text));

/** Lipo Laser e Endolaser são o mesmo procedimento em SBC; papada, pacotes e outras lipos ficam de fora. */
export function isSbcLipoLaser(unit: unknown, campaign: unknown) {
  return unit === "SBC" && typeof campaign === "string"
    && /^(?:lipo|endo)[ -]?laser(?: pink friday)?$/u.test(normalize(campaign));
}

const answer = "Sim, o Lipo Laser é feito com anestesia local, para deixar você mais confortável durante o procedimento. 😊\n\n"
  + "Nossos clientes costumam relatar uma pressão na região, e a sensação varia de pessoa para pessoa.";

/** Resposta da equipe de SBC em 23/12/2026, sem a promessa de ausência de dor. */
export function sbcLipoAnesthesiaReply(params: { unit: unknown; campaign: unknown; messages: readonly Message[]; scheduled: boolean }) {
  if (!isSbcLipoLaser(params.unit, params.campaign)) return null;
  const last = params.messages.findLastIndex(message => message.fromMe);
  const pending = params.messages.slice(last + 1).filter(message => aliceCampaignOpening(message.body, "SBC") === null);
  if (last < 0 || !pending.length || pending.some(message => message.type && message.type !== "text")
    || !asksGeneralAnesthesia(pending.at(-1)!.body)) return null;
  // "Preciso ver minha disponibilidade" antes da pergunta não pede outra resposta nem um novo convite.
  const checkingDates = pending.slice(0, -1).every(message => /^(?:eu )?(?:preciso|vou) ver (?:a )?(?:minha )?(?:disponibilidade|agenda)$/u.test(normalize(message.body)));
  if (!checkingDates) return null;
  if (params.scheduled) return answer;
  return `${answer}\n\n${pending.length > 1 ? "Quando souber sua disponibilidade, me avise que eu te ajudo a marcar a avaliação gratuita."
    : "Quer que eu te ajude a agendar a avaliação gratuita?"}`;
}
