const normalize = (text: string) => text.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").toLowerCase().replace(/\s+/gu, " ").trim();
const stopContact = [
  /\bnao (?:quero|gostaria de|aceito|desejo) (?:mais )?(?:receber )?(?:mais )?(?:contato|mensage(?:m|ns)|propagandas?|publicidade|promocoes?|notificacoes?)\b/u,
  /\b(?:nao me (?:chame|contate|procure)|nao (?:me )?(?:mande|envie|manda|envia) (?:mais(?: nada)?(?: mensage(?:m|ns))?|mensage(?:m|ns))|nao (?:mande|envie) mais nada)\b(?! (?:fotos?|imagens?|exemplos?))/u,
  /\b(?<!\b(?:vou|preciso|posso) )(?:par[ea]m?|parar) de (?:me )?(?:chamar|contatar|enviar|mandar|ligar)(?! (?:fotos?|imagens?))\b/u,
  /\b(?<!\bvou )par(?:ar?|e|em) com (?:as |essas |estas )?(?:mensagens|propagandas|ligacoes)\b/u,
  /\bnao (?:me (?:perturbe|incomode)|quero (?:mais )?(?:que|q) (?:(?:voces?|vcs?) )?me (?:chamem?|mandem?|enviem?|liguem?|procurem?)(?! (?:fotos?|imagens?)))\b/u,
  /\b(?:me (?:exclua|remova|retire|tira|tire) (?:d[ae]ssa |da )?lista|(?:remova|exclua|retire) meu (?:numero|contato))\b/u,
];
const requestPerson = [
  /\b(?<!nao )(?:quero|queria|prefiro|preciso(?: de)?|gostaria de(?: ter)?) (?:um )?atendimento (?:human[oa]|(?:com|por|de) (?:um[a]? )?(?:human[oa]|pessoa|atendente|recepcionista))\b/u,
  /\b(?<!nao )(?:quero|queria|prefiro|preciso|gostaria de) ser atendid[oa] por (?:um[a]? )?(?:human[oa]|pessoa|atendente|recepcionista|alguem)\b/u,
  /\b(?:pode|poderia|consegue) (?:me )?(?:passar|transferir|encaminhar) (?:para|pra|pro) (?:um[a]? |[oa] )?(?:human[oa]|pessoa|atendente|alguem|recepcionista|equipe)\b/u,
  /\b(?:cham[ae]|(?:pode|poderia) chamar) (?:um[a]? |[oa] )?(?:human[oa]|atendente|recepcionista)\b/u,
  /\b(?<!nao )(?:quero|queria|prefiro|preciso|gostaria de|posso) (?:falar|conversar) com (?:um[a]? |[oa] )?(?:human[oa]|pessoa|atendente|alguem|recepcionista|equipe)\b/u,
  /\b(?:me (?:passa|passe|transfere|transfira|encaminha|encaminhe) (?:para|pra|pro)|quando tiver) (?:um[a]? |[oa] )?(?:human[oa]|pessoa|atendente|alguem|recepcionista|equipe)\b/u,
  /^(?:um[a]? )?(?:atendente|human[oa]|atendimento humano)(?: por favor)?[.!? ]*$/u,
];
const closed = /^(?:(?:mudei de ideia|desisti)[,.! ]+)?(?:agora nao|nao quero mais|sem interesse|nao (?:tenho|quero) (?:mais )?interesse)(?:[,.! ]+(?:obrigad[ao]|obg))?[.! ]*$/u;

// Cada mensagem tem seu próprio sentido. “Não quero fotos, só o valor” não revoga o contato.
export function aliceCustomerBoundary(messages: readonly {body: string}[]) {
  const items = messages.map(m => normalize(m.body));
  if (items.some(text => stopContact.some(pattern => pattern.test(text)))) return "customer_contact_refused";
  if (items.some(text => requestPerson.some(pattern => pattern.test(text)))) return "customer_requested_human";
  if (closed.test(items.at(-1) || "")) return "customer_declined";
  return null;
}
