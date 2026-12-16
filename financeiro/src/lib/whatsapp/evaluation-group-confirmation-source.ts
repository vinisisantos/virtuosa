import { Prisma } from "@prisma/client";
import { phoneLookupKey } from "@/lib/phone";
import { normalizedPhoneKeySql } from "@/lib/whatsapp/phone-sql";
import { EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER } from "@/lib/whatsapp/evaluation-schedule-confirmation-message";
import { getEvaluationGroupUnitConfigByInstance, type EvaluationGroupConfig } from "@/lib/whatsapp/evaluation-group-notice-config";

export function evaluationGroupConfirmationSourcePredicate(params: {
  appointmentId: string;
  startTime: Date;
  appointmentCreatedAt: Date;
  clientPhone: string | null;
  config: EvaluationGroupConfig;
}) {
  const phoneKey = params.clientPhone && /^[+\d ().-]+$/.test(params.clientPhone)
    && /^(55)?[1-9]\d{9,10}$/.test(params.clientPhone.replace(/\D/g, ""))
    ? phoneLookupKey(params.clientPhone) : null;
  return approvedSource({ ...params, startTime: params.startTime.toISOString(), phoneKey });
}

// A mesma regra do aviso individual, aplicada ao lote da agenda (alias a).
export function evaluationGroupAgendaSourcePredicate(config: EvaluationGroupConfig, rescheduled: Prisma.Sql) {
  return approvedSource({
    config,
    rescheduled,
    appointmentId: Prisma.sql`a.id`,
    appointmentCreatedAt: Prisma.sql`a."createdAt"`,
    startTime: Prisma.sql`to_char(a."startTime", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    phoneKey: Prisma.sql`CASE WHEN a."clientPhone" ~ '^[0-9+ ().-]+$'
      AND regexp_replace(a."clientPhone", '[^0-9]', '', 'g') ~ '^(55)?[1-9][0-9]{9,10}$'
      THEN ${normalizedPhoneKeySql(Prisma.sql`a."clientPhone"`)} END`,
  });
}

function approvedSource(params: {
  config: EvaluationGroupConfig;
  rescheduled?: Prisma.Sql;
  appointmentId: string | Prisma.Sql;
  appointmentCreatedAt: Date | Prisma.Sql;
  startTime: string | Prisma.Sql;
  phoneKey: string | null | Prisma.Sql;
}) {
  const { config, startTime, phoneKey } = params;
  const scope = getEvaluationGroupUnitConfigByInstance(config.instanceId);
  if (!scope) return Prisma.sql`false`;
  const brazilianPhonePattern = "^(55)?[1-9][0-9]{9,10}$";

  // O aviso inicial continua sendo a prova do piloto. Sem ele, somente uma
  // solicitação de confirmação da mesma ocorrência, registrada por ID, comprova a caixa.
  // O acesso à PK evita procurar telefones ou varrer o JSON de todo o histórico.
  return Prisma.sql`CASE WHEN EXISTS (
    SELECT 1 FROM "WhatsAppEvaluationGroupNotice" original
    WHERE original."appointmentId" = ${params.appointmentId} AND original."eventKey" = 'scheduled'
  ) THEN EXISTS (
    SELECT 1 FROM "WhatsAppEvaluationGroupNotice" original
    WHERE original."appointmentId" = ${params.appointmentId} AND original."eventKey" = 'scheduled'
      AND original."instanceId" = ${config.instanceId} AND original."groupJid" = ${config.groupJid}
      AND original."configActivatedAt" = ${new Date(config.activatedAt)}
      AND original."appointmentCreatedAt" = ${params.appointmentCreatedAt}
  ) ELSE ${params.rescheduled ?? Prisma.sql`false`} OR (
    SELECT count(*) = 1 AND bool_and(COALESCE(
      source."triggerData"->>'topic' = 'AGENDA'
      AND source."triggerData"->>'action' = ${EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER}
      AND source."triggerData"->>'appointmentId' = ${params.appointmentId}
      AND source."triggerData"->>'startTime' = ${startTime}
      AND source."triggerData"->>'unit' = ${scope.unit}
      AND source."triggerData"->>'instanceId' = ${config.instanceId}
      AND conversation."instanceId" = ${config.instanceId}
      AND contact.phone !~ '[^0-9+ ().-]'
      AND regexp_replace(contact.phone, '[^0-9]', '', 'g') ~ ${brazilianPhonePattern}
      AND ${normalizedPhoneKeySql(Prisma.sql`contact.phone`)} = ${phoneKey}
      AND ${normalizedPhoneKeySql(Prisma.sql`source."contactPhone"`)} = ${phoneKey}
      AND source."contactPhone" !~ '[^0-9+ ().-]'
      AND regexp_replace(source."contactPhone", '[^0-9]', '', 'g') ~ ${brazilianPhonePattern}
      AND length(${phoneKey}::text) BETWEEN 10 AND 11
    , false))
    FROM "Automation" automation
    JOIN "AutomationLog" source ON source.id = 'evaluation-message:'
      || ${EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER} || ':' || automation.id || ':'
      || ${params.appointmentId} || ':' || ${startTime}
      AND source."automationId" = automation.id AND source.result = 'success'
    LEFT JOIN "WhatsAppConversation" conversation ON conversation.id = source."triggerData"->>'conversationId'
    LEFT JOIN "WhatsAppContact" contact ON contact.id = conversation."contactId"
    WHERE automation."triggerType" = ${EVALUATION_CONFIRMATION_REQUEST_AUTOMATION_TRIGGER}
      AND automation.unit = ${scope.unit}
  ) END`;
}

export function evaluationGroupRescheduleSourcePredicate(params: Parameters<typeof evaluationGroupConfirmationSourcePredicate>[0]) {
  // Sem aviso inicial, uma remarcação já validada mantém a cadeia de origem da agenda legada.
  // Um aviso inicial incompatível nunca pode ser contornado por essa continuidade.
  return Prisma.sql`(${evaluationGroupConfirmationSourcePredicate(params)} OR (
    NOT EXISTS (SELECT 1 FROM "WhatsAppEvaluationGroupNotice" original
      WHERE original."appointmentId"=${params.appointmentId} AND original."eventKey"='scheduled')
    AND EXISTS (SELECT 1 FROM "WhatsAppEvaluationGroupNotice" previous
      WHERE previous."appointmentId"=${params.appointmentId} AND previous."eventType"='rescheduled'
        AND previous."startTime"=${params.startTime} AND previous."appointmentCreatedAt"=${params.appointmentCreatedAt}
        AND previous."instanceId"=${params.config.instanceId} AND previous."groupJid"=${params.config.groupJid}
        AND previous."configActivatedAt"=${new Date(params.config.activatedAt)})
  ))`;
}
