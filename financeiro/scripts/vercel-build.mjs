import { spawnSync } from "node:child_process";

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: false, env });
  if (result.status !== 0) process.exit(result.status || 1);
}

function migrationDatabaseUrl(value) {
  const url = new URL(value);
  if (url.hostname.endsWith(".pooler.supabase.com") && url.port === "6543") {
    url.port = "5432";
  }
  url.searchParams.delete("pgbouncer");
  url.searchParams.set("connect_timeout", "15");
  return url.toString();
}

run(process.execPath, ["scripts/sync-alice-knowledge.mjs"]);

if (process.env.VERCEL_ENV === "production") {
  if (!process.env.DATABASE_URL) process.exit(1);
  const migrationUrl = migrationDatabaseUrl(process.env.DATABASE_URL);
  const requiredMigrations = [
    "prisma/migrations/20260920120000_pipeline_commercial_status/migration.sql",
    "prisma/migrations/20260730143000_whatsapp_conversation_archiving/migration.sql",
    "prisma/migrations/20260730200000_crm_lead_count_adjustments/migration.sql",
    "prisma/migrations/20260730213000_whatsapp_saved_replies/migration.sql",
    "prisma/migrations/20260801153000_whatsapp_instance_members/migration.sql",
    "prisma/migrations/20260811120000_whatsapp_contact_blocking/migration.sql",
    "prisma/migrations/20260811154500_whatsapp_instance_notification_preferences/migration.sql",
    "prisma/migrations/20260812120000_whatsapp_scheduled_follow_ups/migration.sql",
    "prisma/migrations/20260814013000_whatsapp_internal_notes/migration.sql",
    "prisma/migrations/20260814023000_whatsapp_full_search/migration.sql",
    "prisma/migrations/20260815130000_whatsapp_callback_attempts/migration.sql",
    "prisma/migrations/20260815183000_suppress_closed_package_callbacks/migration.sql",
    "prisma/migrations/20260816113000_whatsapp_saved_reply_positions/migration.sql",
    "prisma/migrations/20260820170000_whatsapp_link_previews/migration.sql",
    "prisma/migrations/20260824163000_extend_osasco_callback_interval/migration.sql",
    "prisma/migrations/20260901120000_order_cost_recognition/migration.sql",
    "prisma/migrations/20260901183000_payroll_entry_exclusions/migration.sql",
    "prisma/migrations/20261002120000_payroll_vacations/migration.sql",
    "prisma/migrations/20261002160000_payroll_vacation_receipt_tax_tables/migration.sql",
    "prisma/migrations/20260901195000_saved_reply_location_by_unit/migration.sql",
    "prisma/migrations/20260903143000_payment_method_fee_configs/migration.sql",
    "prisma/migrations/20260904010000_saved_reply_category_campaign_binding/migration.sql",
    "prisma/migrations/20260908020000_campaign_welcome_queue/migration.sql",
    "prisma/migrations/20260909120000_whatsapp_dispatch_metadata/migration.sql",
    "prisma/migrations/20260909120100_whatsapp_dispatch_index/migration.sql",
    "prisma/migrations/20260920180000_ai_learning_sbc/migration.sql",
    "prisma/migrations/20260920230000_ai_assistant_suggestions_sbc/migration.sql",
    "prisma/migrations/20261004120000_alice_assistant_units/migration.sql",
    "prisma/migrations/20260925160000_ai_readiness_feedback/migration.sql",
    "prisma/migrations/20260922153000_whatsapp_inbound_postprocess_queue/migration.sql",
    "prisma/migrations/20261009010000_whatsapp_status_receipts/migration.sql",
    "prisma/migrations/20261009020000_whatsapp_evaluation_group_notice/migration.sql",
    "prisma/migrations/20261009120000_evaluation_group_confirmation_events/migration.sql",
    "prisma/migrations/20261017120000_evaluation_group_cancellation_events/migration.sql",
    "prisma/migrations/20261017150000_evaluation_group_reschedule_events/migration.sql",
    "prisma/migrations/20261020120000_evaluation_group_osasco_destination/migration.sql",
    "prisma/migrations/20261108230000_alice_auto_schedule/migration.sql",
    "prisma/migrations/20261109010000_alice_autonomous_turns/migration.sql",
    "prisma/migrations/20261109100000_alice_conversation_memory/migration.sql",
    "prisma/migrations/20261109180000_alice_audio_transcription/migration.sql",
    "prisma/migrations/20261114180000_client_referrals_manual_only/migration.sql",
    "prisma/migrations/20261205020000_alice_osasco_weekends/migration.sql",
    "prisma/migrations/20261206180000_alice_sbc_unanswered/migration.sql",
    "prisma/migrations/20261210170000_sbc_order_purchase_costs/migration.sql",
    "prisma/migrations/20261211014500_sbc_patient_icms_profile/migration.sql",
    "prisma/migrations/20261211032000_sbc_patient_registration/migration.sql",
    "prisma/migrations/20261212163000_alice_memory_osasco/migration.sql",
    "prisma/migrations/20261214141500_alice_sbc_returns/migration.sql",
  ];
  for (const migration of requiredMigrations) {
    run("npx", ["prisma", "db", "execute", "--file", migration, "--url", migrationUrl], {
      ...process.env,
      // O host direto do Supabase é IPv6 e não é alcançável no build da Vercel.
      // O SQL idempotente usa o Supavisor em modo sessão (5432); o runtime mantém 6543.
    });
  }
  run(process.execPath, ["scripts/ensure-manual-only-client-index.mjs"], {
    ...process.env,
    DATABASE_URL: migrationUrl,
  });
  run(process.execPath, ["--experimental-strip-types", "--import", "./tests/register-paths.mjs", "scripts/check-alice-audio-provider.mjs"], {
    ...process.env, DATABASE_URL: migrationUrl,
  });
  run(process.execPath, ["scripts/ensure-whatsapp-full-search-indexes.mjs"], {
    ...process.env,
    DATABASE_URL: migrationUrl,
  });
  if (process.env.LEGACY_MODULE_CLEANUP_ON_DEPLOY === "confirmed-after-cutover") {
    run(process.execPath, ["--experimental-strip-types", "scripts/retire-legacy-modules.mjs"], {
      ...process.env,
      DATABASE_URL: migrationUrl,
    });
  }
  run(process.execPath, ["--experimental-strip-types", "--import", "./tests/register-paths.mjs", "scripts/setup-campaign-welcome-cron.mjs"], {
    ...process.env, DATABASE_URL: migrationUrl,
  });
  if (process.env.ALICE_RETIRE_DEEPSEEK_AFTER_CUTOVER !== "confirmed") {
    run(process.execPath, ["--experimental-strip-types", "--import", "./tests/register-paths.mjs", "scripts/setup-ai-learning-cron.mjs"], {
      ...process.env, DATABASE_URL: migrationUrl,
    });
  }
  run(process.execPath, ["--experimental-strip-types", "--import", "./tests/register-paths.mjs", "scripts/setup-whatsapp-inbound-postprocess-cron.mjs"], {
    ...process.env, DATABASE_URL: migrationUrl,
  });
  run(process.execPath, ["--experimental-strip-types", "--import", "./tests/register-paths.mjs", "scripts/setup-alice-autonomy-cron.mjs"], {
    ...process.env, DATABASE_URL: migrationUrl,
  });
}

run("npm", ["run", "build"]);

if (process.env.VERCEL_ENV === "production" && process.env.ALICE_RETIRE_DEEPSEEK_AFTER_CUTOVER === "confirmed") {
  run(process.execPath, ["--experimental-strip-types", "scripts/disable-ai-learning-cron.mjs"], {
    ...process.env,
    DATABASE_URL: migrationDatabaseUrl(process.env.DATABASE_URL),
  });
}
