import { createHash, randomUUID } from "node:crypto";
import { Prisma, type WhatsAppEvaluationGroupNotice } from "@prisma/client";
import { normalizeAppointmentClientName } from "@/lib/appointment-client-name";
import { SAO_PAULO_TIME_ZONE } from "@/lib/date-filter";
import { evaluationGroupAgendaSourcePredicate } from "@/lib/whatsapp/evaluation-group-confirmation-source";
import { prepareGroupDelivery } from "@/lib/whatsapp/evaluation-group-delivery";
import { sbcDigestWindow } from "@/lib/whatsapp/evaluation-group-digest-window";
import {
  EVALUATION_GROUP_SETTING_KEY, normalizeEvaluationGroupProcedure, parseEvaluationGroupConfig, type EvaluationGroupConfig,
} from "@/lib/whatsapp/evaluation-group-notice-config";

type Options = {
  database: Pick<Prisma.TransactionClient, "appSetting" | "$queryRaw" | "$executeRaw">;
  now?: () => Date;
  fetcher?: typeof fetch;
  deadlineMs?: number;
  approvedSetting?: string;
  notice?: Pick<WhatsAppEvaluationGroupNotice, "eventType" | "appointmentId" | "startTime" | "createdAt">;
};
type Window = NonNullable<ReturnType<typeof sbcDigestWindow>>;
type Entry = { id: string; slot: number; name: string; procedure: string; confirmed: boolean };

function agenda(config: EvaluationGroupConfig, window: Window, now: Date) {
  const movedSince = (since: Date) => config.reschedulesActivatedAt ? Prisma.sql`EXISTS (
    SELECT 1 FROM "WhatsAppEvaluationGroupNotice" n WHERE n."appointmentId" = a.id
      AND n."eventType" = 'rescheduled' AND n."startTime" = a."startTime"
      AND n."appointmentCreatedAt" = a."createdAt" AND n."instanceId" = ${config.instanceId}
      AND n."groupJid" = ${config.groupJid} AND n."configActivatedAt" = ${new Date(config.activatedAt)}
      AND n."createdAt" >= ${since}
  )` : Prisma.sql`false`;
  const activatedAt = new Date(config.reschedulesActivatedAt ?? config.activatedAt);
  const today = new Date(Math.max(+activatedAt, +window.start));
  return Prisma.sql`SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', a.id, 'name', a."clientName", 'procedure', a."evaluationProcedure",
    'slot', (extract(epoch from a."startTime") * 1000)::bigint, 'confirmed', a.status = 'confirmado'
  ) ORDER BY a."startTime", a.id), '[]'::jsonb) AS items
  FROM "Agendamento" a
  WHERE a.unit = 'SBC' AND lower(trim(a.procedimento)) IN ('avaliação', 'avaliacao')
    AND a."startTime" > ${now} AND a."startTime" < ${window.end} AND a."createdAt" <= ${now}
    AND (a.status = 'confirmado' OR (a.status = 'pendente' AND (
      a."createdAt" >= ${window.start} OR ${movedSince(today)}
    )))
    AND ${evaluationGroupAgendaSourcePredicate(config, movedSince(activatedAt))}`;
}

function displayName(name: string) {
  const [first, ...rest] = name.split(" ");
  return rest.length ? `${first} ${rest.at(-1)![0]}.` : first;
}

function totals(total: number, pending: number, update: boolean) {
  if (pending) {
    const count = total - pending;
    return `${count} ${count === 1 ? "confirmada" : "confirmadas"} · ${pending} aguardando confirmação`;
  }
  if (!total) return update ? "Nenhuma avaliação restante hoje." : "Nenhuma avaliação confirmada até o momento.";
  return update ? `${total} ${total === 1 ? "avaliação" : "avaliações"} pela frente` : `*Total de hoje: ${total}*`;
}

function render(entries: Entry[], day: Date, removed: boolean, previous?: Slot[], eventType?: string) {
  const label = day.toLocaleDateString("pt-BR", { timeZone: SAO_PAULO_TIME_ZONE, weekday: "long" });
  const date = day.toLocaleDateString("pt-BR", { timeZone: SAO_PAULO_TIME_ZONE, day: "2-digit", month: "2-digit" });
  const prior = new Map(previous?.map(item => [item.id, item]));
  let confirmations = 0;
  let rescheduled = false;
  const blocks = entries.map(entry => {
    const old = prior.get(hash(entry.id));
    const moved = old && old.slot !== entry.slot;
    if (moved) rescheduled = true;
    const confirmed = previous && entry.confirmed && !old?.confirmed;
    if (confirmed) confirmations++;
    const time = new Date(entry.slot).toLocaleTimeString("pt-BR", {
      timeZone: SAO_PAULO_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).replace(":", "h");
    const marker = moved ? " 🔄" : confirmed ? " ✅" : !entry.confirmed ? " 🆕" : "";
    const pending = entry.confirmed ? "" : "\n_Aguardando confirmação_";
    return `*${time} — ${displayName(entry.name)}*${marker}\n${entry.procedure}${pending}`;
  });
  const pending = entries.filter(entry => !entry.confirmed).length;
  const title = previous ? "🔄 *Agenda atualizada*" : pending ? "📅 *Avaliações de hoje*" : "📅 *Avaliações confirmadas*";

  return [
    `${title}\n${label[0].toUpperCase() + label.slice(1)}, ${date} · SBC`,
    ...blocks,
    confirmations ? (confirmations === 1 ? "✅ Nova confirmação" : `✅ ${confirmations} novas confirmações`) : "",
    rescheduled || (removed && eventType === "rescheduled") ? "🔄 Avaliação reagendada" : "",
    removed && eventType !== "rescheduled" ? (eventType === "cancelled" ? "❌ Avaliação desmarcada" : "Lista de horários revisada") : "",
    totals(entries.length, pending, !!previous),
  ].filter(Boolean).join("\n\n");
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Slot = { id: string; slot: number; confirmed: boolean };
type Checkpoint = {
  token: string;
  phase: "sending" | "uncertain" | "submitted";
  at: number;
  items: Slot[];
  removed: string[];
  providerId?: string;
};

function slots(entries: Entry[]): Slot[] {
  return entries.map(({ id, slot, confirmed }) => ({ id: hash(id), slot, confirmed }));
}

function changed(previous: Slot[], next: Slot[]) {
  return previous.length !== next.length || next.some((item, index) =>
    previous[index].id !== item.id || previous[index].slot !== item.slot || previous[index].confirmed !== item.confirmed);
}

function coveredBy(checkpoint: Checkpoint, notice: NonNullable<Options["notice"]>) {
  const key = hash(notice.appointmentId);
  const item = checkpoint.items.find(row => row.id === key);
  if (notice.eventType === "cancelled" || (notice.eventType === "rescheduled" && !item)) {
    return checkpoint.removed.includes(key);
  }
  return item?.slot === +notice.startTime && (notice.eventType !== "confirmed" || item.confirmed);
}

export async function processSbcEvaluationDigest(options: Options) {
  const { database } = options;
  const clock = options.now ?? (() => new Date());
  const now = clock();
  const window = sbcDigestWindow(now);
  if (!window || now < window.opening || now > window.close) return { status: "skipped" } as const;
  const setting = options.approvedSetting ? { value: options.approvedSetting }
    : await database.appSetting.findUnique({ where: { key: EVALUATION_GROUP_SETTING_KEY }, select: { value: true } });
  const config = parseEvaluationGroupConfig(setting?.value);
  if (!config?.enabled || !config.confirmationsActivatedAt || Date.parse(config.confirmationsActivatedAt) > +now
    || Date.parse(config.activatedAt) > +now) return { status: "skipped" } as const;
  const key = `sbc-evaluation-digest:v1:${window.day}:${hash(config.groupJid + config.activatedAt)}`;
  const connected = Prisma.sql`i.id = ${config.instanceId} AND i.unit = 'SBC'
    AND i.provider = 'evolution' AND i.status = 'connected'`;
  const [batch] = await database.$queryRaw<Array<{ items: Entry[]; name: string; raw: string | null; revision: string }>>`
    SELECT a.items, md5(a.items::text) AS revision, i.name, s.value AS raw
    FROM (${agenda(config, window, now)}) a
    JOIN "WhatsAppInstance" i ON ${connected}
    LEFT JOIN "AppSetting" s ON s.key = ${key}
  `;
  if (!batch) throw new Error("PRE_SEND_UNAVAILABLE");
  const entries = batch.items.flatMap(item => {
    const name = normalizeAppointmentClientName(item.name);
    const procedure = normalizeEvaluationGroupProcedure(item.procedure);
    return name && procedure ? [{ ...item, name, procedure }] : [];
  });
  const last: Checkpoint | null = batch.raw === null ? null : JSON.parse(batch.raw);
  const items = slots(entries);
  const remaining = last?.items.filter(item => item.slot > +now);
  if (last?.phase === "sending" && +now - last.at < 120_000) return { status: "retry" } as const;
  if (last && remaining && !changed(remaining, items)) {
    if (options.notice && (last.at < +options.notice.createdAt || !coveredBy(last, options.notice))) {
      return { status: "skipped" } as const;
    }
    return { status: "unchanged", phase: last.phase, providerId: last.providerId } as const;
  }
  const send = prepareGroupDelivery(batch.name, config.groupJid, options);
  const active = new Set(items.map(item => item.id));
  const removed = remaining?.filter(item => !active.has(item.id)).map(item => item.id) ?? [];
  const message = render(entries, now, removed.length > 0, remaining, options.notice?.eventType);
  const sentAt = clock();
  const checkpoint: Checkpoint = { phase: "sending", at: +sentAt, token: randomUUID(), items, removed };
  const claimed = JSON.stringify(checkpoint);
  // O cron e a fila concorrem pela mesma versão. O registro precede o HTTP e
  // só contém horários e identificadores opacos, sem nomes ou procedimentos.
  const won = await database.$executeRaw`
    INSERT INTO "AppSetting" ("id", "key", "value", "updatedAt")
    SELECT ${randomUUID()}, ${key}, ${claimed}, ${sentAt}
    WHERE EXISTS (SELECT 1 FROM "AppSetting" WHERE key = ${EVALUATION_GROUP_SETTING_KEY} AND value = ${setting!.value})
      AND EXISTS (SELECT 1 FROM "WhatsAppInstance" i WHERE ${connected} AND i.name = ${batch.name})
      AND (SELECT md5(items::text) FROM (${agenda(config, window, sentAt)}) fresh) = ${batch.revision}
    ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt"
    WHERE "AppSetting".value = ${batch.raw}::text
  `;
  if (won !== 1) return { status: "retry" } as const;
  const result = await send(message).catch(() => ({ status: "uncertain" } as const));
  if (result.status === "expired") {
    // A chamada HTTP nem começou. Desfaz somente a própria reserva.
    if (batch.raw === null) await database.$executeRaw`DELETE FROM "AppSetting" WHERE key = ${key} AND value = ${claimed}`;
    else await database.$executeRaw`UPDATE "AppSetting" SET value = ${batch.raw} WHERE key = ${key} AND value = ${claimed}`;
    return { status: "retry" } as const;
  }
  const receipt = JSON.stringify({ ...checkpoint, phase: result.status,
    providerId: result.status === "submitted" ? result.providerId : undefined });
  try {
    const stored = await database.$executeRaw`UPDATE "AppSetting" SET value = ${receipt}, "updatedAt" = ${clock()}
      WHERE key = ${key} AND value = ${claimed}`;
    if (stored !== 1) return { status: "uncertain" } as const;
  } catch {
    // Mesmo sem gravar o recibo, a reserva bloqueia novo envio desta versão.
    return { status: "uncertain" } as const;
  }
  if (options.notice && !coveredBy(checkpoint, options.notice)) return { status: "skipped" } as const;
  return result;
}
