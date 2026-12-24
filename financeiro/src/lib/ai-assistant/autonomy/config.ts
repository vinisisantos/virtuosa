import { COMERCIAL_SBC_INSTANCE_ID } from "@/lib/ai-assistant/autonomy/unit-window";
import { prisma } from "@/lib/db";
import { ALICE_KNOWLEDGE } from "@/generated/alice-knowledge";
import { AI_ASSISTANT_CONFIG_KEY, parseAiAssistantConfig } from "@/lib/ai-assistant/policy";
import { ALICE_AUTONOMY_CONFIG_KEY, aliceAutonomyConfigKey, parseAliceAutonomyConfig } from "@/lib/ai-assistant/autonomy/policy";

export async function loadAliceAutonomyConfig(database = prisma, instanceId?: string) {
  const configKey = aliceAutonomyConfigKey(instanceId);
  const comercial = instanceId === COMERCIAL_SBC_INSTANCE_ID;
  const settings = await database.appSetting.findMany({
    where: { key: { in: [configKey, AI_ASSISTANT_CONFIG_KEY, ...(comercial ? [ALICE_AUTONOMY_CONFIG_KEY] : [])] } },
    select: { key: true, value: true },
  });
  const config = parseAliceAutonomyConfig(settings.find((item) => item.key === configKey)?.value, instanceId);
  const assistant = parseAiAssistantConfig(settings.find((item) => item.key === AI_ASSISTANT_CONFIG_KEY)?.value);
  // A pausa geral do painel de SBC também vale para a Comercial.
  const sbcRunning = !comercial
    || parseAliceAutonomyConfig(settings.find((item) => item.key === ALICE_AUTONOMY_CONFIG_KEY)?.value).enabled;
  return { ...config, enabled: config.enabled && assistant.enabled && sbcRunning };
}

export function aliceAutonomyRuntimeStatus() {
  const blockers = [
    ...(!ALICE_KNOWLEDGE.available ? ["Base privada da Alice indisponível no servidor."] : []),
    ...(!process.env.ANTHROPIC_API_KEY?.trim() ? ["Claude não configurado no servidor."] : []),
    ...(process.env.ALICE_CONVERSATION_DATA_APPROVED !== "true" ? ["Uso de trechos de conversa não habilitado."] : []),
    ...(process.env.ALICE_ENABLE_LIVE_SUGGESTIONS !== "true" ? ["Geração ao vivo está desativada no servidor."] : []),
  ];
  return { ready: blockers.length === 0, blockers };
}
