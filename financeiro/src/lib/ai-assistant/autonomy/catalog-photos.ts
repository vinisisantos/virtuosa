import { get, head } from "@vercel/blob";
import { createPrivateBlobReadUrl, privateBlobPathname } from "@/lib/whatsapp/media-storage";
import type { AliceAutonomousContext } from "@/lib/ai-assistant/autonomy/context";
import { isAliceTextInput } from "@/lib/alice/audio/history";

const catalogs = { "lipo-laser": "Lipo Laser", gluteos: "Glúteos" } as const;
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

export function requestedAliceCatalog(context: AliceAutonomousContext) {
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
    || (value.catalog !== "lipo-laser" && value.catalog !== "gluteos")
    || !("photos" in value) || !("hasOtherQuestions" in value) || typeof value.hasOtherQuestions !== "boolean") return null;
  const photos = parsePhotos(value.photos, value.catalog);
  return photos ? { kind: value.kind, version: 1, catalog: value.catalog, photos, hasOtherQuestions: value.hasOtherQuestions } : null;
}

export async function loadAliceCatalogPhotos(request: { catalog: Catalog; hasOtherQuestions: boolean }) {
  const manifest = await get(photoPrefix(request.catalog) + "catalogo-v1.json", {
    access: "private", abortSignal: AbortSignal.timeout(5_000),
  });
  if (manifest?.statusCode !== 200 || !manifest.stream || manifest.blob.size > 10_000) return null;
  const data: { schemaVersion?: number; procedure?: string; items?: unknown } = await new Response(manifest.stream).json();
  if (data?.schemaVersion !== 1 || data.procedure !== catalogs[request.catalog]) return null;
  return readAliceCatalogPhotos({ kind: "catalog_photos", version: 1, ...request, photos: data.items });
}

export function aliceCatalogCaption(catalog: Catalog) {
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
