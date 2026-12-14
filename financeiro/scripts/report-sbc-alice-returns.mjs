import { prisma } from "../src/lib/db.ts";
import { sbcOpeningResults } from "../src/lib/ai-assistant/autonomy/sbc-return-results.ts";

function result(count, total) {
  if (!total) return "sem amostra";
  const percentage = (count / total).toLocaleString("pt-BR", { style: "percent", maximumFractionDigits: 1 });
  return `${count}/${total} (${percentage})`;
}

try {
  const asOf = new Date();
  const { groups, states } = await prisma.$transaction(
    async (db) => {
      await db.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      await db.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
      const groups = await sbcOpeningResults(db, asOf);
      const states = await db.$queryRaw`
      SELECT state AS estado, count(*)::int AS conversas, count("nudgedAt")::int AS aceites
      FROM "AliceSbcReturn" GROUP BY state ORDER BY state`;
      return { groups, states };
    },
    { timeout: 25000, isolationLevel: "RepeatableRead" },
  );
  console.log("Abertura de Lipo Laser em SBC até", asOf.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }));
  console.table(
    ["control", "short"].map((variant) => {
      const g = groups.find((group) => group.variant === variant) ?? {};
      return {
        Abertura: variant === "control" ? "Atual" : "Curta",
        Expostas: g.exposed ?? 0,
        "Retorno antes de 2h": result(g.responded2, g.mature2),
        "Retorno em 24h": result(g.responded24, g.mature24),
        "Espontâneo em 24h": result(g.responded24 - g.afterNudge24, g.mature24),
        "Após retomada em 24h": result(g.afterNudge24, g.mature24),
        "Agendou em 24h": result(g.evaluations24, g.mature24),
        "Agendou em 72h": result(g.evaluations72, g.mature72),
      };
    }),
  );
  console.log(
    "Cada coluna considera somente conversas que completaram a janela desde a abertura. Agendamentos contam pela data de criação da avaliação em SBC.",
  );
  console.log(
    "Acompanhamento de todas as campanhas de SBC. Aceites indicam confirmação do provedor. Confira os estados uncertain e dispatching antes de qualquer ação manual.",
  );
  console.table(states);
} catch (error) {
  console.error("Não foi possível consultar o acompanhamento de SBC.", error.code ?? error.name);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
