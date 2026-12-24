import { prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { phoneLookupKey } from "@/lib/phone";

type Message = { body: string };

/** Nomes e apelidos pelos quais os clientes procuram a equipe no WhatsApp. */
const member = "(?:gabi+|gabriela|clau|claudenice|paloma|larissa|thais|alisson|vinicius)";
const looksFor = [
  new RegExp(String.raw`\b(?:fal\w*|conversar?|conversando|atend(?:id\w*|imento|er)|cham\w*|pass\w*|transf\w*|encaminh\w*) (?:me )?(?:com|para|pra|pro|por|pela|pelo) (?:a |o )?${member}\b`, "u"),
  new RegExp(String.raw`\b(?:quero|queria|preciso d[ao]|cade|chama|chamar) (?:a |o )?${member}\b`, "u"),
  new RegExp(String.raw`\b${member}\b[^.!?\n]{0,12}\b(?:fala|me (?:chama|liga|responde|atende))\b`, "u"),
];

export const TEAM_TRANSFER_REPLY = "Claro! Vou transferir seu atendimento para a nossa equipe, que continua com você por aqui 😊";

export function asksForTeamMember(messages: readonly Message[]) {
  return messages.some(({ body }) => {
    const text = body.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").toLowerCase().replace(/\s+/gu, " ");
    return looksFor.some(pattern => pattern.test(text));
  });
}

async function hasClosedPackage(phone: string, database: Pick<typeof prisma, "$queryRaw">) {
  const key = phoneLookupKey(phone);
  if (!key || key.length < 10) return false;
  const rows = await database.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM "Agendamento" WHERE status='fechou_pacote'
    AND regexp_replace(COALESCE("clientPhone",''),'[^0-9]','','g') IN (${key},${`55${key}`}) LIMIT 1`);
  return rows.length > 0;
}

/** Regra da gestão (24/12/2026): possível compra continua com a Alice; quem já comprou e fala do próprio procedimento vai para a equipe. */
export async function teamMemberRequestNote(messages: readonly Message[], phone: string, database: Pick<typeof prisma, "$queryRaw">) {
  if (!asksForTeamMember(messages)) return null;
  return "A pessoa procurou alguém da equipe pelo nome. Não diga que você é essa pessoa nem que só você atende neste número: a equipe também atende por aqui. "
    + "Se o assunto for interesse em um procedimento, dúvida ou avaliação para uma possível compra, continue você mesma até o fim, sem transferir e sem pedir encaminhamento por causa do nome. "
    + "Se ela ainda não disse o assunto, acolha e pergunte como pode ajudar. "
    + "Peça encaminhamento à equipe somente se ela já comprou e quer falar sobre o procedimento dela. "
    + (await hasClosedPackage(phone, database) ? "O CRM registra que esta pessoa já fechou um pacote."
      : "O CRM não registra pacote fechado para este telefone; confira também o que a conversa mostra.");
}
