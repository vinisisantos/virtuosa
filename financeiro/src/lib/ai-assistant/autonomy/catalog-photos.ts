import { isOsascoFacialOffer, OSASCO_FACIAL_OFFER } from "../../facial-osasco.ts";
import { get, head } from "@vercel/blob";
import { createPrivateBlobReadUrl, privateBlobPathname } from "@/lib/whatsapp/media-storage";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { isAliceTextInput } from "@/lib/alice/audio/history";

const catalogs = { "lipo-laser": "Lipo Laser", gluteos: "Glúteos", "preenchimento-osasco": OSASCO_FACIAL_OFFER } as const;
type Catalog = keyof typeof catalogs;
type Photo = { pathname: string; sizeBytes: number };

export type AliceCatalogPhotos = {
  kind: "catalog_photos";
  version: 1;
  catalog: Catalog;
  photos: Photo[];
  hasOtherQuestions: boolean;
};

const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
const endolaser = /\b(?:endo|lipo)[\s-]*laser\b/u;
const gluteos = /\b(?:gluteos?|pump(?: (?:de|d[eo]s?) gluteos?)?)\b/u;
const otherProcedure = /\b(?:botox|dysport|papada|preenchimento (?:labial|facial)|harmonizacao facial|criolipolise|drenagem|detox|bioestimulador|lipo(?![\s-]*laser))\b/u;
const beforeAfter = /\bantes\s*(?:e|\/|-)\s*depois\b/u;
const photoWord = /\b(?:fotos?|imagem|imagens|exemplos?|comparativos?)\b/u;
const photoRequest = /\b(?:tem|teria|possui|ter|pedir|quero|gostaria|manda|mande|envia|envie|mostra|mostre|passa|passe|enviar|mandar|mostrar|receber|ver|consegue|poderia|pode)\b/u;
const photoRejection = /\b(?:nao (?:me )?(?:mande|manda|envie|envia)\b|(?:nao (?:precisa|quero|gostaria)|sem) (?:de |ver |receber )?(?:fotos?|imagens?|antes e depois)\b)/u;
const discussingExistingPhoto = /\b(?:essa|esta|aquela|na|nessa) (?:foto|imagem)\b|\b(?:enviei|mandei|recebeu|recebi|minha foto|foto d[eo] anuncio)\b/u;
const customerPhoto = /\b(?:posso (?:te |lhe )?(?:enviar|mandar|mostrar)|quer que eu (?:envie|mande|mostre)|minhas fotos?|fotos? d[oa] minh[ao])\b/u;
const unrelatedPhoto = /\b(?:fachada|entrada da clinica|foto da clinica|equipamento|aparelho|embalagem|contrato|comprovante|certificado|endereco)\b/u;
const asksAboutCare = /\b(?:cuidados?|restricoes|preparo|repouso|jejum|o que (?:fazer|evitar))\b/u;
const otherQuestion = /\b(?:como funciona|como (?:posso )?pagar|acompanhante|vagas?|quanto|qual|valor|preco|parcel\w*|sessoes?|resultado\w*|mesmo dia|unico dia|horari\w*|onde|endereco|agenda\w*|avaliacao|pagamento)\b/u;

function catalogMention(text: string): Catalog | "ambiguous" | null {
  const laser = endolaser.test(text);
  const gluteal = gluteos.test(text);
  if (otherProcedure.test(text) || laser && gluteal) return "ambiguous";
  return laser ? "lipo-laser" : gluteal ? "gluteos" : null;
}

function asksForPhoto(text: string) {
  if (discussingExistingPhoto.test(text) || customerPhoto.test(text)) return false;
  if (beforeAfter.test(text)) {
    if (asksAboutCare.test(text) && !photoWord.test(text)) return false;
    return photoRequest.test(text) || /^(?:(?:endo|lipo)[\s-]*laser|gluteos? perfeitos?)[: ,.]+antes\s*(?:e|\/|-)\s*depois\b/u.test(text) || /^(?:(?:fotos?|imagens?|exemplos?) (?:d[eo] )?)?antes\s*(?:e|\/|-)\s*depois\b/u.test(text);
  }
  return photoWord.test(text) && !unrelatedPhoto.test(text) && (photoRequest.test(text) || /^(?:fotos?|imagens?)\b/u.test(text));
}

const facialCatalog = "preenchimento-osasco";
export const FACIAL_PHOTO_QUESTION = "Você quer ver o antes e depois dos lábios, do bigode chinês ou das olheiras? 😊";

function facialRegions(text: string) {
  if (/^(?:tod[ao]s|d?[ao]s tres)[!.? ]*$|\b(?:das?|d[eo]s?|as|os) (?:tres|3)(?: regioes| areas)?\b|\btodas (?:as )?(?:regioes|areas)\b/u.test(text)) return ["01", "02", "03"];
  const regions: string[] = [];
  if (/\b(?:bigode|sulcos?(?: nasogenianos?| nasolabiais?)?)\b/u.test(text)) regions.push("01");
  if (/\b(?:labios?|labial|boca|bocao)\b/u.test(text)) regions.push("02");
  if (/\b(?:olheiras?|abaixo dos olhos)\b/u.test(text)) regions.push("03");
  return regions;
}

export function facialPhotoDecision(context: AliceAutonomousContext) {
  if (!isOsascoFacialOffer(context.prompt.UNIDADE, context.prompt.CAMPANHA) || context.handoffReason
    || context.prompt.ANEXOS_NAO_INTERPRETADOS || context.bookingFollowup || !isAliceTextInput(context.source)) return null;
  const history = (context.catalogHistory || context.messages).filter(m => !m.fromMe
    || m.respondedByName !== "Automação de recepção" && !["failed", "error", "deleted"].includes(m.status));
  const end = history.findIndex(m => m.id === context.source.id);
  if (end < 0) return null;
  const recent = history.slice(0, end + 1);
  const lastAnswer = recent.findLastIndex(m => m.fromMe);
  const pending = recent.slice(lastAnswer + 1);
  if (pending.some(m => !isAliceTextInput(m))) return null;
  const text = normalize(pending.map(m => m.body).join(" "));
  if (photoRejection.test(text) || customerPhoto.test(text) || discussingExistingPhoto.test(text)
    || unrelatedPhoto.test(text) || endolaser.test(text) || gluteos.test(text)
    || /\b(?:botox|papada|mamas?|queixo|malar|nariz|mento|rino\w*|corporal|drenagem|anvisa|marca|seringa)\b/u.test(text)) return null;
  if (/\b(?:nao (?:quero|preciso|gostaria)|(?:vou|quero|posso|gostaria de) (?:te )?(?:mandar|enviar)|da minha|dos meus|do meu)\b/u.test(text)) return null;
  const followUp = recent[lastAnswer]?.body === FACIAL_PHOTO_QUESTION;
  const requested = text.split(/[.!?;]+/u).some(clause => asksForPhoto(clause.trim()));
  if (!requested && !followUp) return null;
  let regions = facialRegions(text);
  if (!regions.length && !requested) return null;
  if (!regions.length && !/\bpreenchimento facial\b/u.test(text)) {
    for (const message of recent.slice(0, lastAnswer + 1).slice(-8).reverse()) {
      const previous = normalize(message.body);
      if (/\bpreenchimento facial\b/u.test(previous) || endolaser.test(previous) || gluteos.test(previous)) break;
      if (!message.fromMe && (regions = facialRegions(previous)).length) break;
    }
  }
  return { regions, hasOtherQuestions: otherQuestion.test(text) || asksAboutCare.test(text) || /\b(?:desconto|duracao|dura|anestesia)\b/u.test(text) };
}

export function isFacialCatalog(batch: AliceCatalogPhotos) {
  return batch.catalog === facialCatalog;
}

type CatalogRequest = { catalog: Catalog; hasOtherQuestions: boolean; regions?: string[] };

export function requestedAliceCatalog(context: AliceAutonomousContext): CatalogRequest | null {
  if (isOsascoFacialOffer(context.prompt.UNIDADE, context.prompt.CAMPANHA)) {
    const decision = facialPhotoDecision(context);
    return decision?.regions.length ? { catalog: facialCatalog, ...decision } : null;
  }
  const history = (context.catalogHistory || context.messages).filter(message =>
    !message.fromMe || message.respondedByName !== "Automação de recepção" && !["failed", "error", "deleted"].includes(message.status));
  const sourceIndex = history.findIndex(message => message.id === context.source.id);
  if (sourceIndex < 0 || !isAliceTextInput(context.source)) return null;
  const preceding = history.slice(0, sourceIndex + 1);
  const lastAnswer = preceding.findLastIndex(message => message.fromMe);
  const pending = preceding.slice(lastAnswer + 1);
  const text = pending.filter(isAliceTextInput).map(message => normalize(message.body)).join("\n");
  const clauses = text.split(/[?!.;\n]+/u).map(clause => clause.trim()).filter(Boolean);
  if (!clauses.some(asksForPhoto) || photoRejection.test(text)) return null;

  const explicit = catalogMention(text);
  const quotedId = pending.findLast(message => message.quotedMessageId)?.quotedMessageId;
  const quoted = quotedId ? history.find(message => message.messageId === quotedId) : undefined;
  const priorTopic = () => preceding.slice(0, lastAnswer + 1).slice(-8).reverse()
    .map(message => catalogMention(normalize(message.body))).find(Boolean);
  const campaign = context.prompt.CAMPANHA;
  const catalog = explicit || (quoted && catalogMention(normalize(quoted.body))) || priorTopic()
    || (typeof campaign === "string" && catalogMention(normalize(campaign)));
  if (!catalog || catalog === "ambiguous") return null;

  const hasOtherQuestions = pending.some(message => !isAliceTextInput(message))
    || clauses.some(clause => {
      if (!asksForPhoto(clause)) return otherQuestion.test(clause);
      if (/\b(?:valor(?:es)?|precos?|vagas?|horarios?|pagamento|parcelas?|acompanhante|como funciona|como (?:posso )?pagar)\b/u.test(clause)) return true;
      const remainder = clause.split(/\s+(?:e|tambem)\s+(?=quanto|qual|como|onde|da para|da pra|pode fazer)/u).slice(1).join(" ");
      return Boolean(remainder);
    });
  return { catalog, hasOtherQuestions };
}

const photoPrefix = (catalog: Catalog) => `alice/acervo/${catalog}/`;
const maxPhotoBytes = 4 * 1024 * 1024;

function parsePhotos(value: unknown, catalog: Catalog): Photo[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 5) return null;
  const prefix = photoPrefix(catalog);
  const photos: Photo[] = [];
  for (const photo of value) {
    if (typeof photo?.pathname !== "string" || !photo.pathname.startsWith(prefix)
      || !/^\d{2}-[a-f0-9]{16}\.png$/u.test(photo.pathname.slice(prefix.length))
      || !Number.isSafeInteger(photo.sizeBytes) || photo.sizeBytes < 1 || photo.sizeBytes > maxPhotoBytes) return null;
    photos.push({ pathname: photo.pathname, sizeBytes: photo.sizeBytes });
  }
  return new Set(photos.map(photo => photo.pathname)).size === photos.length ? photos : null;
}

export function readAliceCatalogPhotos(value: unknown): AliceCatalogPhotos | null {
  if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "catalog_photos"
    || !("version" in value) || value.version !== 1 || !("catalog" in value)
    || (value.catalog !== "lipo-laser" && value.catalog !== "gluteos" && value.catalog !== facialCatalog)
    || !("photos" in value) || !("hasOtherQuestions" in value) || typeof value.hasOtherQuestions !== "boolean") return null;
  const photos = parsePhotos(value.photos, value.catalog);
  return photos ? { kind: value.kind, version: 1, catalog: value.catalog, photos, hasOtherQuestions: value.hasOtherQuestions } : null;
}

export async function loadAliceCatalogPhotos(request: CatalogRequest) {
  const manifest = await get(photoPrefix(request.catalog) + "catalogo-v1.json", {
    access: "private", abortSignal: AbortSignal.timeout(5_000),
  });
  if (manifest?.statusCode !== 200 || !manifest.stream || manifest.blob.size > 10_000) return null;
  const data: { schemaVersion?: number; procedure?: string; items?: unknown } = await new Response(manifest.stream).json();
  if (data?.schemaVersion !== 1 || data.procedure !== catalogs[request.catalog]) return null;
  const batch = readAliceCatalogPhotos({ kind: "catalog_photos", version: 1, ...request, photos: data.items });
  if (!batch || batch.catalog !== facialCatalog) return batch;
  const prefix = photoPrefix(facialCatalog);
  if (batch.photos.length !== 3 || batch.photos.some((p, i) => !p.pathname.startsWith(prefix + "0" + (i + 1) + "-"))) return null;
  const photos = batch.photos.filter(p => request.regions?.includes(p.pathname.slice(prefix.length, prefix.length + 2)));
  return photos.length && photos.length === request.regions?.length ? { ...batch, photos } : null;
}

export function aliceCatalogCaption(catalog: Catalog, pathname?: string) {
  if (catalog === facialCatalog) {
    const region = ["no bigode chinês", "nos lábios", "nas olheiras"][Number(pathname?.split("/").at(-1)?.slice(0, 2)) - 1];
    return `Antes e depois do preenchimento ${region || "facial"}. 😊 O resultado é individual e a quantidade de produto pode variar.`;
  }
  if (catalog === "gluteos") {
    return "Tenho fotos de antes e depois de Glúteos Perfeitos! Seguem alguns exemplos. O acervo não identifica quantos ml foram usados em cada foto, então as imagens podem mostrar um volume diferente do que você está procurando.";
  }
  return "Aqui estão alguns exemplos de antes e depois de Endolaser (Lipo Laser). Os resultados variam de pessoa para pessoa.";
}

export async function prepareAliceCatalogImage(photo: Photo) {
  const blob = await head(photo.pathname, { abortSignal: AbortSignal.timeout(5_000) });
  if (privateBlobPathname(blob.url) !== photo.pathname || blob.contentType !== "image/png" || blob.size !== photo.sizeBytes) {
    throw new Error("Foto do acervo indisponível ou inválida.");
  }
  return {
    url: blob.url,
    providerReference: await createPrivateBlobReadUrl(blob.url, 10 * 60 * 1000),
    fileName: photo.pathname.split("/").at(-1)!,
    mimeType: "image/png" as const,
    sizeBytes: blob.size,
  };
}
