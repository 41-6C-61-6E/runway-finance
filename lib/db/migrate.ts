import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { logger } from '@/lib/logger';

export async function initDb(databaseUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    await runSelfHealingChecks(client);

    const migrationsFolder = path.join(process.cwd(), 'drizzle');
    const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');

    if (!fs.existsSync(journalPath)) {
      logger.warn('[migrate] No migration journal found, skipping migrations');
      return;
    }

    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8'));
    const entries = journal.entries.sort((a: { idx: number }, b: { idx: number }) => a.idx - b.idx);
    const applied = await client.query('SELECT tag FROM drizzle.__drizzle_migrations');
    const appliedTags = new Set(applied.rows.map((r: { tag: string }) => r.tag));

    let count = 0;
    for (const entry of entries) {
      if (appliedTags.has(entry.tag)) continue;

      const sqlPath = path.join(migrationsFolder, entry.tag + '.sql');
      if (!fs.existsSync(sqlPath)) {
        logger.warn(`[migrate] File not found: ${sqlPath}`);
        continue;
      }

      const sql = fs.readFileSync(sqlPath, 'utf-8');
      const hash = crypto.createHash('sha256').update(sql).digest('hex');
      const statements = sql.split('--> statement-breakpoint').map((s: string) => s.trim()).filter(Boolean);

      try {
        await client.query('BEGIN');
        for (const stmt of statements) {
          await client.query(stmt);
        }
        await client.query(
          'INSERT INTO drizzle.__drizzle_migrations (tag, hash, created_at) VALUES ($1, $2, $3)',
          [entry.tag, hash, entry.when || Date.now()]
        );
        await client.query('COMMIT');
        logger.info(`[migrate] Applied: ${entry.tag}`);
        count++;
      } catch (e) {
        await client.query('ROLLBACK');
        logger.error(`[migrate] FAILED: ${entry.tag} - ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      }
    }
    logger.info(`[migrate] Complete: ${count} pending migration(s) applied`);
  } finally {
    client.release();
    await pool.end();
  }
}

async function runSelfHealingChecks(client: any): Promise<void> {
  logger.info('[migrate] Running database self-healing checks...');
  try {
    // 1. Check missing columns in user_settings
    const columnsToCheck = [
      { name: 'use_market_data_for_snapshots', type: 'BOOLEAN NOT NULL DEFAULT FALSE' },
      { name: 'budget_alert_threshold', type: 'INTEGER NOT NULL DEFAULT 80' },
      { name: 'notify_goal_milestones', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'notify_net_worth_milestones', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'net_worth_milestone_interval', type: 'INTEGER NOT NULL DEFAULT 100000' },
      { name: 'notify_ai_proposals', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'max_notifications_per_period', type: 'INTEGER NOT NULL DEFAULT 5' },
      { name: 'notification_limiter_period_minutes', type: 'INTEGER NOT NULL DEFAULT 60' },
      // Columns from migration 0059_add_push_notifications_infrastructure
      { name: 'notify_sync_errors', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'notify_budget_alerts', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'notify_large_transactions', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'large_transaction_threshold', type: 'INTEGER NOT NULL DEFAULT 500' },
      { name: 'notify_monthly_summary', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'notify_weekly_net_worth_change', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'weekly_net_worth_alert_day', type: "TEXT NOT NULL DEFAULT 'sunday'" },
      { name: 'delete_pending_days', type: 'INTEGER NOT NULL DEFAULT 10' },
      { name: 'budget_exclusions', type: "JSONB DEFAULT '{\"categoryIds\":[],\"tagIds\":[]}'::jsonb" },
      { name: 'recurring_exclusions', type: "JSONB DEFAULT '{\"categoryIds\":[],\"accountIds\":[],\"merchantPatterns\":[]}'::jsonb" },
      { name: 'notify_recurring_price_changes', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'notify_upcoming_bills', type: 'BOOLEAN NOT NULL DEFAULT FALSE' },
      { name: 'upcoming_bills_lead_days', type: 'INTEGER NOT NULL DEFAULT 3' },
      { name: 'birth_year', type: 'INTEGER' },
      { name: 'text_size', type: "TEXT NOT NULL DEFAULT 'default'" },
      { name: 'notify_app_updates', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'ai_advice_enabled', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
      { name: 'ai_advice_model', type: 'TEXT' },
      { name: 'ai_advice_include_account_names', type: 'BOOLEAN NOT NULL DEFAULT FALSE' },
      { name: 'ai_advice_consent_host', type: 'TEXT' },
      { name: 'ai_advice_consent_at', type: 'TIMESTAMP WITH TIME ZONE' },
      { name: 'ai_advice_token_profile', type: "TEXT NOT NULL DEFAULT 'balanced'" },
      { name: 'ai_optimization_mode', type: "TEXT NOT NULL DEFAULT 'free'" }
    ];

    for (const col of columnsToCheck) {
      const colCheck = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'user_settings' AND column_name = '${col.name}'
      `);
      if (colCheck.rows.length === 0) {
        logger.info(`[migrate] [self-heal] Adding missing ${col.name} column to user_settings...`);
        await client.query(`
          ALTER TABLE user_settings
          ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}
        `);
      }
    }

    // 3. Check if json_mode column exists on ai_providers
    const colCheck3 = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'ai_providers' AND column_name = 'json_mode'
    `);
    if (colCheck3.rows.length === 0) {
      logger.info('[migrate] [self-heal] Adding missing json_mode column to ai_providers...');
      await client.query(`
        ALTER TABLE ai_providers
        ADD COLUMN IF NOT EXISTS json_mode BOOLEAN NOT NULL DEFAULT FALSE
      `);
    }

    // 3b. Check if fallback_models column exists on ai_providers
    const colCheck3b = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'ai_providers' AND column_name = 'fallback_models'
    `);
    if (colCheck3b.rows.length === 0) {
      logger.info('[migrate] [self-heal] Adding missing fallback_models column to ai_providers...');
      await client.query(`
        ALTER TABLE ai_providers
        ADD COLUMN IF NOT EXISTS fallback_models TEXT
      `);
    }
    // 3c. Check if effective_from and effective_to columns exist on budgets
    const budgetColCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'budgets' AND column_name IN ('effective_from', 'effective_to')
    `);
    const budgetColsFound = new Set(budgetColCheck.rows.map((r: { column_name: string }) => r.column_name));
    if (!budgetColsFound.has('effective_from')) {
      logger.info('[migrate] [self-heal] Adding missing effective_from column to budgets...');
      await client.query(`ALTER TABLE budgets ADD COLUMN IF NOT EXISTS effective_from TEXT`);
    }
    if (!budgetColsFound.has('effective_to')) {
      logger.info('[migrate] [self-heal] Adding missing effective_to column to budgets...');
      await client.query(`ALTER TABLE budgets ADD COLUMN IF NOT EXISTS effective_to TEXT`);
    }

    // 3c. Check if is_discretionary column exists on categories
    const catColCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'categories' AND column_name = 'is_discretionary'
    `);
    if (catColCheck.rows.length === 0) {
      logger.info('[migrate] [self-heal] Adding missing is_discretionary column to categories...');
      await client.query(`ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_discretionary BOOLEAN NOT NULL DEFAULT TRUE`);
    }

    // 3e. Check if current_balance and available_balance columns exist on accounts
    const accountBalanceColsCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'accounts' AND column_name IN ('current_balance', 'available_balance')
    `);
    const accountBalanceColsFound = new Set(accountBalanceColsCheck.rows.map((r: { column_name: string }) => r.column_name));
    if (!accountBalanceColsFound.has('current_balance')) {
      logger.info('[migrate] [self-heal] Adding missing current_balance column to accounts...');
      await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS current_balance TEXT`);
    }
    if (!accountBalanceColsFound.has('available_balance')) {
      logger.info('[migrate] [self-heal] Adding missing available_balance column to accounts...');
      await client.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS available_balance TEXT`);
    }

    // 3f. Check if balance_source column exists on connections tables
    const plaidBalanceSourceCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'plaid_connections' AND column_name = 'balance_source'
    `);
    if (plaidBalanceSourceCheck.rows.length === 0) {
      logger.info('[migrate] [self-heal] Adding missing balance_source column to plaid_connections...');
      await client.query(`ALTER TABLE plaid_connections ADD COLUMN IF NOT EXISTS balance_source TEXT NOT NULL DEFAULT 'current'`);
    }

    const simplefinBalanceSourceCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'simplefin_connections' AND column_name = 'balance_source'
    `);
    if (simplefinBalanceSourceCheck.rows.length === 0) {
      logger.info('[migrate] [self-heal] Adding missing balance_source column to simplefin_connections...');
      await client.query(`ALTER TABLE simplefin_connections ADD COLUMN IF NOT EXISTS balance_source TEXT NOT NULL DEFAULT 'current'`);
    }

    // 3g. Self-heal any accounts that have an empty string, whitespace, or NULL currency
    const emptyCurrencyCheck = await client.query(`
      SELECT id FROM accounts
      WHERE currency IS NULL OR TRIM(currency) = ''
      LIMIT 1
    `);
    if (emptyCurrencyCheck.rows.length > 0) {
      logger.info('[migrate] [self-heal] Fixing accounts with missing/empty currency to USD...');
      await client.query(`
        UPDATE accounts
        SET currency = 'USD'
        WHERE currency IS NULL OR TRIM(currency) = ''
      `);
    }

    // 3h. Migrate deprecated 'hourly' sync_frequency to 'daily' on connections
    const hourlySfCheck = await client.query(`
      SELECT id FROM simplefin_connections
      WHERE sync_frequency = 'hourly'
      LIMIT 1
    `);
    if (hourlySfCheck.rows.length > 0) {
      logger.info('[migrate] [self-heal] Migrating simplefin_connections from hourly to daily sync_frequency...');
      await client.query(`
        UPDATE simplefin_connections
        SET sync_frequency = 'daily'
        WHERE sync_frequency = 'hourly'
      `);
    }

    const hourlyPlaidCheck = await client.query(`
      SELECT id FROM plaid_connections
      WHERE sync_frequency = 'hourly'
      LIMIT 1
    `);
    if (hourlyPlaidCheck.rows.length > 0) {
      logger.info('[migrate] [self-heal] Migrating plaid_connections from hourly to daily sync_frequency...');
      await client.query(`
        UPDATE plaid_connections
        SET sync_frequency = 'daily'
        WHERE sync_frequency = 'hourly'
      `);
    }

    // 6. Check if push_subscriptions table exists
    const tableCheckPush = await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_name = 'push_subscriptions'
    `);
    if (tableCheckPush.rows.length === 0) {
      logger.info('[migrate] [self-heal] Creating missing push_subscriptions table...');
      await client.query(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id    TEXT NOT NULL,
          endpoint   TEXT NOT NULL,
          keys       JSONB NOT NULL,
          user_agent TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    }

    // 7. Check if sent_notifications table exists
    const tableCheckSent = await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_name = 'sent_notifications'
    `);
    if (tableCheckSent.rows.length === 0) {
      logger.info('[migrate] [self-heal] Creating missing sent_notifications table...');
      await client.query(`
        CREATE TABLE IF NOT EXISTS sent_notifications (
          id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          type    TEXT NOT NULL,
          key     TEXT NOT NULL,
          sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    }

    // 8. Check if custom_alert_rules table exists
    const tableCheckCustom = await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_name = 'custom_alert_rules'
    `);
    if (tableCheckCustom.rows.length === 0) {
      logger.info('[migrate] [self-heal] Creating missing custom_alert_rules table...');
      await client.query(`
        CREATE TABLE IF NOT EXISTS custom_alert_rules (
          id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id            TEXT NOT NULL,
          name               TEXT NOT NULL,
          is_enabled         BOOLEAN NOT NULL DEFAULT TRUE,
          trigger_type       TEXT NOT NULL,
          criteria           JSONB NOT NULL,
          condition_operator TEXT DEFAULT 'AND',
          conditions         JSONB,
          created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    } else {
      // Ensure condition_operator and conditions columns exist (migration 0062)
      const colCheckOperator = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'custom_alert_rules' AND column_name = 'condition_operator'
      `);
      if (colCheckOperator.rows.length === 0) {
        logger.info('[migrate] [self-heal] Adding missing condition_operator column to custom_alert_rules...');
        await client.query(`
          ALTER TABLE custom_alert_rules
          ADD COLUMN IF NOT EXISTS condition_operator TEXT DEFAULT 'AND'
        `);
      }

      const colCheckConditions = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'custom_alert_rules' AND column_name = 'conditions'
      `);
      if (colCheckConditions.rows.length === 0) {
        logger.info('[migrate] [self-heal] Adding missing conditions column to custom_alert_rules...');
        await client.query(`
          ALTER TABLE custom_alert_rules
          ADD COLUMN IF NOT EXISTS conditions JSONB
        `);
      }

      const colCheckTree = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'custom_alert_rules' AND column_name = 'condition_tree'
      `);
      if (colCheckTree.rows.length === 0) {
        logger.info('[migrate] [self-heal] Adding missing condition_tree column to custom_alert_rules...');
        await client.query(`
          ALTER TABLE custom_alert_rules
          ADD COLUMN IF NOT EXISTS condition_tree JSONB
        `);
      }
    }

    // Ensure salary_source column exists on plan_flows
    const planFlowsCheck = await client.query(`
      SELECT table_name FROM information_schema.tables WHERE table_name = 'plan_flows'
    `);
    if (planFlowsCheck.rows.length > 0) {
      const colCheckSalarySource = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'plan_flows' AND column_name = 'salary_source'
      `);
      if (colCheckSalarySource.rows.length === 0) {
        logger.info('[migrate] [self-heal] Adding missing salary_source column to plan_flows...');
        await client.query(`
          ALTER TABLE plan_flows
          ADD COLUMN IF NOT EXISTS salary_source TEXT
        `);
      }
    }

    // 9e. Add salary progression columns to plans table
    const plansTableCheck = await client.query(`
      SELECT table_name FROM information_schema.tables WHERE table_name = 'plans'
    `);
    if (plansTableCheck.rows.length > 0) {
      const salaryProgressionCols = [
        { name: 'primary_salary_year', type: "INTEGER NOT NULL DEFAULT 2026" },
        { name: 'primary_salary_raise_pct', type: "TEXT NOT NULL DEFAULT '0'" },
        { name: 'primary_salary_overrides', type: 'JSONB' },
        { name: 'spouse_salary_year', type: "INTEGER NOT NULL DEFAULT 2026" },
        { name: 'spouse_salary_raise_pct', type: "TEXT NOT NULL DEFAULT '0'" },
        { name: 'spouse_salary_overrides', type: 'JSONB' },
      ];
      for (const col of salaryProgressionCols) {
        const colCheck = await client.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'plans' AND column_name = '${col.name}'
        `);
        if (colCheck.rows.length === 0) {
          logger.info(`[migrate] [self-heal] Adding missing ${col.name} column to plans...`);
          await client.query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`);
        }
      }
    }

    // 9f. Add allow_penalty_withdrawals column to plan_settings (migration 0074)
    const planSettingsTableCheck = await client.query(`
      SELECT table_name FROM information_schema.tables WHERE table_name = 'plan_settings'
    `);
    if (planSettingsTableCheck.rows.length > 0) {
      const colCheckPenalty = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'plan_settings' AND column_name = 'allow_penalty_withdrawals'
      `);
      if (colCheckPenalty.rows.length === 0) {
        logger.info('[migrate] [self-heal] Adding missing allow_penalty_withdrawals column to plan_settings...');
        await client.query(`ALTER TABLE plan_settings ADD COLUMN IF NOT EXISTS allow_penalty_withdrawals BOOLEAN NOT NULL DEFAULT TRUE`);
      }
    }

    // 9a. Add unique constraint on sent_notifications(user_id, key) for dedup safety
    const uniqueKeyCheck = await client.query(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE table_name = 'sent_notifications' AND constraint_type = 'UNIQUE'
        AND constraint_name = 'sent_notifications_user_id_key_unique'
    `);
    if (uniqueKeyCheck.rows.length === 0) {
      // Delete any existing duplicates before adding the constraint
      await client.query(`
        DELETE FROM sent_notifications
        WHERE id IN (
          SELECT id FROM (
            SELECT id, row_number() OVER (PARTITION BY user_id, key ORDER BY sent_at DESC) AS rn
            FROM sent_notifications
          ) dup
          WHERE dup.rn > 1
        )
      `);
      await client.query(`
        ALTER TABLE sent_notifications
        ADD CONSTRAINT sent_notifications_user_id_key_unique UNIQUE (user_id, key)
      `);
      logger.info('[migrate] [self-heal] Added unique constraint on sent_notifications(user_id, key)');
    }

    // 9b. Add index on sent_notifications(user_id, sent_at) for rate limiter
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_sent_notifications_user_sent_at
      ON sent_notifications (user_id, sent_at)
    `);

    // 9c. Add index on push_subscriptions(user_id) for subscription lookups
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id
      ON push_subscriptions (user_id)
    `);

    // 9d. Add index on custom_alert_rules(user_id) to prevent full-table scans during sync
    await client.query(`
      CREATE INDEX IF NOT EXISTS custom_alert_rules_user_id_idx
      ON custom_alert_rules (user_id)
    `);

    // 9e. Self-heal high-performance indexes on transactions, snapshots, and AI proposals
    await client.query(`
      CREATE INDEX IF NOT EXISTS transactions_user_date_idx ON transactions (user_id, date);
      CREATE INDEX IF NOT EXISTS transactions_user_account_idx ON transactions (user_id, account_id);
      CREATE INDEX IF NOT EXISTS transactions_user_category_idx ON transactions (user_id, category_id);
      CREATE INDEX IF NOT EXISTS transactions_user_deleted_idx ON transactions (user_id, deleted);
      CREATE INDEX IF NOT EXISTS accounts_user_hidden_idx ON accounts (user_id, is_hidden);
      CREATE INDEX IF NOT EXISTS transactions_user_uncat_idx ON transactions (user_id, date) WHERE category_id IS NULL AND deleted = false;
      CREATE INDEX IF NOT EXISTS transactions_user_pending_idx ON transactions (user_id, id) WHERE pending = true;
      CREATE INDEX IF NOT EXISTS transactions_user_import_idx ON transactions (user_id, import_id);
      CREATE INDEX IF NOT EXISTS transactions_user_parent_idx ON transactions (user_id, parent_id);
      CREATE INDEX IF NOT EXISTS transactions_user_posted_date_idx ON transactions (user_id, posted_date);
      CREATE INDEX IF NOT EXISTS net_worth_snapshots_user_date_idx ON net_worth_snapshots (user_id, snapshot_date);
      CREATE INDEX IF NOT EXISTS monthly_cash_flow_user_ym_idx ON monthly_cash_flow (user_id, year_month);
      CREATE INDEX IF NOT EXISTS ai_proposals_user_status_idx ON ai_proposals (user_id, status);
      CREATE INDEX IF NOT EXISTS ai_proposals_pending_tx_idx ON ai_proposals (user_id, ((payload->>'transactionId'))) WHERE status = 'pending' AND type = 'categorize';
      CREATE INDEX IF NOT EXISTS scheduler_job_logs_user_started_idx ON scheduler_job_logs (user_id, started_at);
      CREATE INDEX IF NOT EXISTS scheduler_job_logs_started_at_idx ON scheduler_job_logs (started_at);
      CREATE INDEX IF NOT EXISTS issues_user_created_idx ON issues (user_id, created_at);
    `);

    // 9f. Self-heal AI proposals: prune duplicates and resolve stale proposals for already categorized transactions
    await client.query(`
      DELETE FROM ai_proposals
      WHERE id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, (payload->>'transactionId')
                   ORDER BY created_at DESC, id DESC
                 ) as rn
          FROM ai_proposals
          WHERE status = 'pending'
            AND type = 'categorize'
            AND (payload->>'transactionId') IS NOT NULL
        ) dupes
        WHERE dupes.rn > 1
      );

      UPDATE ai_proposals
      SET status = 'applied', updated_at = NOW()
      WHERE status = 'pending'
        AND type = 'categorize'
        AND (payload->>'transactionId') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM transactions
          WHERE transactions.id::text = (ai_proposals.payload->>'transactionId')
            AND (transactions.category_id IS NOT NULL OR transactions.deleted = true)
        );
    `);

    // 10. Drop FK constraints that reference the "user" table — the app uses
    //    the "users" (plural) table with usernames and never populates "user".
    //    These FKs were removed in migration 0063; self-heal as a safety net.
    await client.query(`ALTER TABLE push_subscriptions DROP CONSTRAINT IF EXISTS push_subscriptions_user_id_user_id_fk`);
    await client.query(`ALTER TABLE push_subscriptions DROP CONSTRAINT IF EXISTS push_subscriptions_user_id_fkey`);
    await client.query(`ALTER TABLE sent_notifications DROP CONSTRAINT IF EXISTS sent_notifications_user_id_user_id_fk`);
    await client.query(`ALTER TABLE sent_notifications DROP CONSTRAINT IF EXISTS sent_notifications_user_id_fkey`);
    await client.query(`ALTER TABLE custom_alert_rules DROP CONSTRAINT IF EXISTS custom_alert_rules_user_id_user_id_fk`);
    await client.query(`ALTER TABLE custom_alert_rules DROP CONSTRAINT IF EXISTS custom_alert_rules_user_id_fkey`);

    // 11. Ensure equity_grants table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS "equity_grants" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "user_id" text NOT NULL,
        "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
        "company_name" text NOT NULL,
        "grant_name" text NOT NULL,
        "grant_type" text DEFAULT 'iso' NOT NULL,
        "grant_date" date NOT NULL,
        "vesting_start_date" date NOT NULL,
        "expiration_date" date,
        "total_shares" text NOT NULL,
        "exercised_shares" text DEFAULT '0' NOT NULL,
        "sold_shares" text DEFAULT '0' NOT NULL,
        "strike_price" text DEFAULT '0' NOT NULL,
        "current_fmv" text DEFAULT '0' NOT NULL,
        "preferred_price" text,
        "valuation_mode" text DEFAULT 'fmv' NOT NULL,
        "vesting_schedule" text NOT NULL,
        "early_exercise_allowed" boolean DEFAULT false NOT NULL,
        "filed_83b" boolean DEFAULT false NOT NULL,
        "early_exercise_date" date,
        "logo_url" text,
        "notes" text,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL
      );
      ALTER TABLE "equity_grants" ADD COLUMN IF NOT EXISTS "logo_url" text;
      CREATE INDEX IF NOT EXISTS "equity_grants_user_id_idx" ON "equity_grants" ("user_id");
      CREATE INDEX IF NOT EXISTS "equity_grants_account_id_idx" ON "equity_grants" ("account_id");
    `);

    // 12. Ensure system_tax_rules table exists
    const tableCheckTaxRules = await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_name = 'system_tax_rules'
    `);
    if (tableCheckTaxRules.rows.length === 0) {
      logger.info('[migrate] [self-heal] Creating missing system_tax_rules table...');
      await client.query(`
        CREATE TABLE IF NOT EXISTS system_tax_rules (
          id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          tax_year                        INTEGER NOT NULL DEFAULT 2026,
          country                         TEXT NOT NULL DEFAULT 'US',
          standard_deduction_single       TEXT NOT NULL DEFAULT '15000',
          standard_deduction_mfj          TEXT NOT NULL DEFAULT '30000',
          standard_deduction_hoh          TEXT NOT NULL DEFAULT '22500',
          standard_deduction_mfs          TEXT NOT NULL DEFAULT '15000',
          standard_deduction              TEXT NOT NULL DEFAULT '15000',
          additional_std_deduction_65_plus JSONB NOT NULL,
          ordinary_tax_brackets           JSONB NOT NULL,
          head_of_household_brackets      JSONB NOT NULL,
          capital_gains_brackets          JSONB NOT NULL,
          fica_rules                      JSONB NOT NULL,
          social_security_rules           JSONB NOT NULL,
          early_penalty_rules             JSONB NOT NULL,
          niit_rules                      JSONB NOT NULL,
          aca_rules                       JSONB NOT NULL,
          niit_threshold                  TEXT NOT NULL DEFAULT '200000',
          irmaa_thresholds                JSONB NOT NULL,
          ss_taxation_thresholds          JSONB NOT NULL,
          contribution_limits             JSONB NOT NULL,
          gift_estate_exemptions          JSONB NOT NULL,
          aca_subsidy_table               JSONB NOT NULL,
          fpl_amount                      TEXT NOT NULL DEFAULT '15060',
          secure_act_rules                JSONB NOT NULL,
          rmd_uniform_lifetime_table      JSONB NOT NULL,
          created_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS system_tax_rules_tax_year_idx
        ON system_tax_rules (tax_year)
      `);
    }

    // 13. Ensure recurring_transactions table exists
    const tableCheckRec = await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_name = 'recurring_transactions'
    `);
    if (tableCheckRec.rows.length === 0) {
      logger.info('[migrate] [self-heal] Creating missing recurring_transactions table...');
      await client.query(`
        CREATE TABLE IF NOT EXISTS recurring_transactions (
          id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id            TEXT NOT NULL,
          merchant_name      TEXT NOT NULL,
          match_pattern      TEXT NOT NULL,
          category_id        UUID REFERENCES categories(id) ON DELETE SET NULL,
          account_id         UUID REFERENCES accounts(id) ON DELETE CASCADE,
          frequency          TEXT NOT NULL,
          average_amount     TEXT NOT NULL,
          last_amount        TEXT NOT NULL,
          last_date          DATE NOT NULL,
          next_expected_date DATE,
          flow_type          TEXT NOT NULL DEFAULT 'expense',
          is_confirmed       BOOLEAN NOT NULL DEFAULT FALSE,
          is_dismissed       BOOLEAN NOT NULL DEFAULT FALSE,
          is_paused          BOOLEAN NOT NULL DEFAULT FALSE,
          custom_name        TEXT,
          notes              TEXT,
          occurrence_count   INTEGER NOT NULL DEFAULT 0,
          confidence         INTEGER NOT NULL DEFAULT 0,
          created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await client.query(`CREATE INDEX IF NOT EXISTS recurring_txn_user_idx ON recurring_transactions (user_id)`);
      await client.query(`CREATE INDEX IF NOT EXISTS recurring_txn_user_account_idx ON recurring_transactions (user_id, account_id)`);
      await client.query(`CREATE INDEX IF NOT EXISTS recurring_txn_next_date_idx ON recurring_transactions (user_id, next_expected_date)`);
    }

    // 14. Ensure month-alignment and date-override columns exist
    await client.query(`
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS date_overridden BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS accounting_month TEXT;
      CREATE INDEX IF NOT EXISTS transactions_user_accounting_month_idx ON transactions (user_id, accounting_month);
      ALTER TABLE recurring_transactions ADD COLUMN IF NOT EXISTS align_monthly_billing BOOLEAN NOT NULL DEFAULT false;
    `);

    // 15. Ensure net_worth_snapshots.currency and plan_settings Roth/IRMAA columns exist (migration 0109)
    await client.query(`
      ALTER TABLE net_worth_snapshots ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';
      ALTER TABLE plan_settings ADD COLUMN IF NOT EXISTS enable_roth_conversions BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE plan_settings ADD COLUMN IF NOT EXISTS roth_conversion_target_ceiling TEXT NOT NULL DEFAULT 'top_of_12';
      ALTER TABLE plan_settings ADD COLUMN IF NOT EXISTS avoid_irmaa_cliffs BOOLEAN NOT NULL DEFAULT false;
    `);

    // 16. Ensure encrypted goal allocation columns are TEXT (migration 0111)
    const goalTextCols: Array<{
      table: string;
      column: string;
      defaultVal: string | null;
      notNull: boolean;
    }> = [
      { table: 'financial_goals', column: 'allocated_amount', defaultVal: "'0'", notNull: true },
      { table: 'goal_allocation_history', column: 'account_balance', defaultVal: null, notNull: false },
      { table: 'goal_allocation_history', column: 'allocated_amount', defaultVal: "'0'", notNull: false },
      { table: 'goal_allocation_history', column: 'desired_amount', defaultVal: "'0'", notNull: false },
      { table: 'goal_allocation_history', column: 'percentage', defaultVal: "'100'", notNull: false },
      { table: 'goal_allocation_history', column: 'remaining_on_account', defaultVal: "'0'", notNull: false },
    ];
    for (const col of goalTextCols) {
      const colTypeCheck = await client.query(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
        [col.table, col.column]
      );
      if (colTypeCheck.rows.length > 0 && colTypeCheck.rows[0].data_type !== 'text') {
        logger.info(`[migrate] [self-heal] Converting ${col.table}.${col.column} from ${colTypeCheck.rows[0].data_type} to text...`);
        if (col.defaultVal !== null) {
          await client.query(`ALTER TABLE "${col.table}" ALTER COLUMN "${col.column}" DROP DEFAULT`);
        }
        await client.query(`ALTER TABLE "${col.table}" ALTER COLUMN "${col.column}" TYPE text USING "${col.column}"::text`);
        if (col.notNull) {
          await client.query(`UPDATE "${col.table}" SET "${col.column}" = '0' WHERE "${col.column}" IS NULL`);
          await client.query(`ALTER TABLE "${col.table}" ALTER COLUMN "${col.column}" SET NOT NULL`);
        }
        if (col.defaultVal !== null) {
          await client.query(`ALTER TABLE "${col.table}" ALTER COLUMN "${col.column}" SET DEFAULT ${col.defaultVal}`);
        }
      }
    }

    // Mark unapplied migrations as applied if their artifacts already exist.
    // Runs after all self-heal steps above so late self-healed columns (e.g. 0108, 0109)
    // are recognized and recorded without blocking subsequent startup migrations.
    const drizzleDir = path.join(process.cwd(), 'drizzle');
    const markerJournalPath = path.join(drizzleDir, 'meta', '_journal.json');
    const pendingTags = await client.query(`SELECT tag FROM drizzle.__drizzle_migrations`);
    const appliedTagsMap = new Set(pendingTags.rows.map((r: { tag: string }) => r.tag));
    if (fs.existsSync(markerJournalPath)) {
      const markerJournal = JSON.parse(fs.readFileSync(markerJournalPath, 'utf-8'));
      const migrationArtifacts = [
        { tag: '0059_add_push_notifications_infrastructure', check: `SELECT table_name FROM information_schema.tables WHERE table_name = 'push_subscriptions'` },
        { tag: '0060_add_notifications_limiter_and_milestones', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'user_settings' AND column_name = 'budget_alert_threshold'` },
        { tag: '0061_add_custom_alert_rules', check: `SELECT table_name FROM information_schema.tables WHERE table_name = 'custom_alert_rules'` },
        { tag: '0062_lame_starjammers', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'custom_alert_rules' AND column_name = 'condition_operator'` },
        { tag: '0069_kind_sabretooth', check: `SELECT table_name FROM information_schema.tables WHERE table_name = 'plan_accounts'` },
        { tag: '0070_regular_aqueduct', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'plans' AND column_name = 'spouse_name'` },
        { tag: '0071_famous_runaways', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'plan_flows' AND column_name = 'salary_source'` },
        { tag: '0072_account_contributions', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'plans' AND column_name = 'primary_salary'` },
        { tag: '0073_loving_sinister_six', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'plans' AND column_name = 'primary_salary_year'` },
        { tag: '0074_add_allow_penalty_withdrawals', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'plan_settings' AND column_name = 'allow_penalty_withdrawals'` },
        { tag: '0075_naive_secret_warriors', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'user_settings' AND column_name = 'weekly_net_worth_alert_day'` },
        { tag: '0088_rate_limits', check: `SELECT table_name FROM information_schema.tables WHERE table_name = 'rate_limits'` },
        { tag: '0104_add_equity_grants', check: `SELECT table_name FROM information_schema.tables WHERE table_name = 'equity_grants'` },
        { tag: '0108_living_captain_midlands', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'date_overridden'` },
        { tag: '0109_boring_virginia_dare', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'plan_settings' AND column_name = 'enable_roth_conversions'` },
        { tag: '0110_nappy_selene', check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'user_settings' AND column_name = 'ai_optimization_mode'` },
      ];
      for (const { tag, check } of migrationArtifacts) {
        if (appliedTagsMap.has(tag)) continue;
        const result = await client.query(check);
        if (result.rows.length > 0) {
          const entry = markerJournal.entries.find((e: { tag: string }) => e.tag === tag);
          if (!entry) continue;
          const sqlPath = path.join(drizzleDir, entry.tag + '.sql');
          if (!fs.existsSync(sqlPath)) continue;
          const sql = fs.readFileSync(sqlPath, 'utf-8');
          const hash = crypto.createHash('sha256').update(sql).digest('hex');
          await client.query(
            'INSERT INTO drizzle.__drizzle_migrations (tag, hash, created_at) VALUES ($1, $2, $3)',
            [tag, hash, entry.when || Date.now()]
          );
          logger.info(`[migrate] [self-heal] Marked migration ${tag} as applied (artifacts already exist)`);
        }
      }
    }
  } catch (err) {
    logger.error('[migrate] Self-healing checks failed', { error: err instanceof Error ? err.message : String(err) });
    // Don't crash startup on self-healing check failure, but log it
  }
}

async function ensureMigrationsTable(client: any): Promise<void> {
  await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
  await client.query(`
    CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash TEXT NOT NULL,
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW()) * 1000
    )
  `);

  const colCheck = await client.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations' AND column_name = 'tag'
  `);

  if (colCheck.rows.length === 0) {
    logger.info('[migrate] Upgrading __drizzle_migrations table (adding tag column)...');
    await client.query('ALTER TABLE drizzle.__drizzle_migrations ADD COLUMN tag TEXT');

    const journalPath = path.join(process.cwd(), 'drizzle', 'meta', '_journal.json');
    if (fs.existsSync(journalPath)) {
      const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8'));
      for (const entry of journal.entries) {
        const sqlPath = path.join(process.cwd(), 'drizzle', entry.tag + '.sql');
        if (!fs.existsSync(sqlPath)) continue;
        const sql = fs.readFileSync(sqlPath, 'utf-8');
        const hash = crypto.createHash('sha256').update(sql).digest('hex');
        await client.query(
          'UPDATE drizzle.__drizzle_migrations SET tag = $1 WHERE hash = $2 AND tag IS NULL',
          [entry.tag, hash]
        );
      }
    }

    await client.query(
      "UPDATE drizzle.__drizzle_migrations SET tag = 'legacy_' || id WHERE tag IS NULL"
    );

    await client.query('ALTER TABLE drizzle.__drizzle_migrations ALTER COLUMN tag SET NOT NULL');
    await client.query(
      'ALTER TABLE drizzle.__drizzle_migrations ADD CONSTRAINT __drizzle_migrations_tag_key UNIQUE (tag)'
    );
    logger.info('[migrate] Migration table upgraded.');
  }
}
