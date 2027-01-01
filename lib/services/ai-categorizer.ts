import { getDb } from '@/lib/db';
import { transactions, categories as categoriesTable, categoryRules, userSettings, aiProposals, accounts, aiProviders } from '@/lib/db/schema';
import { eq, and, or, isNull, asc, desc, gt, inArray, sql } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptRow, decryptRows, decryptField, encryptField } from '@/lib/crypto';
import { SYSTEM_PROMPT } from '@/lib/ai/prompts';
import { buildModelParams, isOpenRouterEndpoint, parseStoredFallbacks } from '@/lib/ai/endpoints';
import { extractJsonObject, isJsonFormatRejection } from '@/lib/ai/json';
import { extractStreamChunk } from '@/lib/ai/stream';
import {
  getAiOptimizationProfile,
  getOpenRouterHeaders,
  isFreeModelId,
  type AiOptimizationMode,
} from '@/lib/ai/optimization';
import { resolveAiProvider } from '@/lib/ai/client';
import { invalidateUserSearchCache } from '@/lib/services/search-cache';
import { findDuplicateRule, evaluateCondition } from '@/lib/services/rules-engine';
import { fetchSecure, validateEndpointUrl } from '@/lib/utils/ssrf';

export { extractJsonObject, isJsonFormatRejection } from '@/lib/ai/json';
export { extractStreamChunk } from '@/lib/ai/stream';

const LOG_TAG = '[ai-categorizer]';
// Adaptive per-batch timeout so slower models (~20 tok/s) aren't killed:
// output grows ~120 tokens per transaction, plus prefill and a cold model
// load on the first batch.
const BATCH_TIMEOUT_BASE_MS = 2 * 60 * 1000;
const BATCH_TIMEOUT_PER_TXN_MS = 30 * 1000;
const FIRST_BATCH_EXTRA_MS = 3 * 60 * 1000;
const BATCH_TIMEOUT_MAX_MS = 30 * 60 * 1000;

function batchTimeoutMs(batchSize: number, isFirstBatch: boolean): number {
  const timeout =
    BATCH_TIMEOUT_BASE_MS +
    Math.max(1, batchSize) * BATCH_TIMEOUT_PER_TXN_MS +
    (isFirstBatch ? FIRST_BATCH_EXTRA_MS : 0);
  return Math.min(timeout, BATCH_TIMEOUT_MAX_MS);
}
const activeAiAnalysisUsers = new Set<string>();

type TransactionInfo = {
  index: number;
  id: string;
  description: string;
  payee: string | null;
  memo: string | null;
  amount: string;
  date: string;
  accountType: string | null;
};

type CategoryInfo = {
  id: string;
  name: string;
  parentName: string | null;
  parentId: string | null;
  color: string;
  isIncome: boolean;
};

type RuleInfo = {
  name: string;
  conditionField: string;
  conditionOperator: string;
  conditionValue: string;
  setCategoryName: string | null;
};

type AiSuggestion =
  | { type: 'categorize'; transactionIndex: number; categoryId: string | null; categoryName: string | null; confidence: number; explanation: string }
  | { type: 'create_category'; name: string; parentName: string | null; isIncome: boolean; color: string; reasoning: string; confidence: number; explanation: string }
  | { type: 'create_rule'; ruleName: string; conditionField: string; conditionOperator: string; conditionValue: string; conditionCaseSensitive: boolean; setCategoryName: string | null; confidence: number; explanation: string };

type AiResponse = {
  suggestions: AiSuggestion[];
  /** Model that actually served the request (OpenRouter failover/reporting). */
  servedModel?: string;
};

/**
 * Gate check for proposing new categories:
 * Drops proposals if category already exists or if fewer than minOccurrences transactions in the batch are assigned to it.
 */
export function shouldProposeCategory(
  catName: string,
  existingCategories: { name: string }[],
  categorizeSuggestions: { type?: string; categoryName?: string; name?: string }[],
  minOccurrences = 2
): boolean {
  const normalized = catName.trim().toLowerCase();
  if (!normalized) return false;
  if (existingCategories.some((c) => c.name.trim().toLowerCase() === normalized)) {
    return false;
  }
  const matchingCount = categorizeSuggestions.filter((s) => {
    if (s.type && s.type !== 'categorize') return false;
    const sCat = String(s.categoryName || s.name || '').trim().toLowerCase();
    return sCat === normalized;
  }).length;
  return matchingCount >= minOccurrences;
}

/**
 * Gate check for proposing automation rules:
 * Drops rules if fewer than minOccurrences transactions in the current batch match the rule's condition.
 */
export function shouldProposeRule(
  rulePayload: { conditionField?: string; conditionOperator?: string; conditionValue?: string; conditionCaseSensitive?: boolean },
  batchTxns: any[],
  minOccurrences = 2
): boolean {
  const condField = String(rulePayload.conditionField || '');
  const condOp = String(rulePayload.conditionOperator || '');
  const condVal = String(rulePayload.conditionValue || '').trim().toLowerCase();
  if (!condField || !condOp || !condVal) return false;

  const testRule = {
    conditions: [{
      field: condField,
      operator: condOp,
      value: condVal,
      caseSensitive: !!rulePayload.conditionCaseSensitive,
    }],
  } as any;

  const matchingCount = batchTxns.filter((tx) => evaluateCondition(testRule, tx as any)).length;
  return matchingCount >= minOccurrences;
}

/**
 * Prune duplicate or stale AI proposals for a user:
 * 1. For `categorize` proposals with `status = 'pending'`, keeps only the newest
 *    proposal per transaction and deletes older duplicates.
 * 2. Marks pending proposals as `applied` if the underlying transaction is already
 *    categorized (`categoryId IS NOT NULL`) or deleted.
 * 3. Removes duplicate pending `create_category` proposals (keeping the newest per name).
 * 4. Removes duplicate pending `create_rule` proposals (keeping the newest per rule condition).
 */
export async function pruneDuplicateProposals(userId: string): Promise<number> {
  const db = getDb();

  try {
    // 1. Delete duplicate pending categorize proposals (keeping newest per transaction)
    const dedupCategorize = await db.execute(sql`
      DELETE FROM ${aiProposals}
      WHERE id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, (payload->>'transactionId')
                   ORDER BY created_at DESC, id DESC
                 ) as rn
          FROM ${aiProposals}
          WHERE user_id = ${userId}
            AND status = 'pending'
            AND type = 'categorize'
            AND (payload->>'transactionId') IS NOT NULL
        ) dupes
        WHERE dupes.rn > 1
      )
    `);

    // 2. Mark pending categorize proposals as applied if the transaction is already categorized or deleted
    const markCategorized = await db.execute(sql`
      UPDATE ${aiProposals}
      SET status = 'applied', updated_at = NOW()
      WHERE user_id = ${userId}
        AND status = 'pending'
        AND type = 'categorize'
        AND (payload->>'transactionId') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ${transactions}
          WHERE (${transactions.id})::text = (${aiProposals.payload}->>'transactionId')
            AND (${transactions.categoryId} IS NOT NULL OR ${transactions.deleted} = true)
        )
    `);

    // 2b. Delete orphaned pending categorize proposals where the transaction no longer exists
    const deleteOrphaned = await db.execute(sql`
      DELETE FROM ${aiProposals}
      WHERE user_id = ${userId}
        AND status = 'pending'
        AND type = 'categorize'
        AND (payload->>'transactionId') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${transactions}
          WHERE (${transactions.id})::text = (${aiProposals.payload}->>'transactionId')
        )
    `);

    // 3. Delete duplicate pending create_category proposals
    const dedupCategory = await db.execute(sql`
      DELETE FROM ${aiProposals}
      WHERE id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, LOWER(payload->>'name')
                   ORDER BY created_at DESC, id DESC
                 ) as rn
          FROM ${aiProposals}
          WHERE user_id = ${userId}
            AND status = 'pending'
            AND type = 'create_category'
            AND (payload->>'name') IS NOT NULL
        ) dupes
        WHERE dupes.rn > 1
      )
    `);

    // 4. Delete duplicate pending create_rule proposals
    const dedupRules = await db.execute(sql`
      DELETE FROM ${aiProposals}
      WHERE id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, (payload->>'conditionField'), (payload->>'conditionOperator'), LOWER(payload->>'conditionValue')
                   ORDER BY created_at DESC, id DESC
                 ) as rn
          FROM ${aiProposals}
          WHERE user_id = ${userId}
            AND status = 'pending'
            AND type = 'create_rule'
            AND (payload->>'conditionField') IS NOT NULL
        ) dupes
        WHERE dupes.rn > 1
      )
    `);

    const totalPruned =
      (Number(dedupCategorize.rowCount) || 0) +
      (Number(markCategorized.rowCount) || 0) +
      (Number(deleteOrphaned.rowCount) || 0) +
      (Number(dedupCategory.rowCount) || 0) +
      (Number(dedupRules.rowCount) || 0);

    if (totalPruned > 0) {
      logger.info(`${LOG_TAG} Pruned duplicate/stale proposals`, { userId: userId, totalPruned });
    }
    return totalPruned;
  } catch (err) {
    logger.error(`${LOG_TAG} Failed to prune duplicate proposals`, { userId, error: String(err) });
    return 0;
  }
}

export async function analyzeUncategorized(
  userId: string,
  onProgress?: (processedCount: number, totalCount: number | null) => void,
  onLog?: (message: string) => void,
  abortController?: AbortController,
  dekOverride?: Uint8Array,
  transactionIds?: string[],
  onModelUpdate?: (info: { model: string; servedModel?: string }) => void,
): Promise<{ proposalsCreated: number; autoApproved: number; errors: string[] }> {
  if (abortController?.signal.aborted) {
    onLog?.('Analysis cancelled by user.');
    return { proposalsCreated: 0, autoApproved: 0, errors: [] };
  }

  if (transactionIds && transactionIds.length === 0) {
    onLog?.('No uncategorized transactions to analyze.');
    return { proposalsCreated: 0, autoApproved: 0, errors: [] };
  }

  if (activeAiAnalysisUsers.has(userId)) {
    logger.info(`${LOG_TAG} Analysis already in progress for user, skipping duplicate run`, { userId });
    onLog?.('Analysis already in progress for this user.');
    return { proposalsCreated: 0, autoApproved: 0, errors: ['Analysis already in progress'] };
  }
  activeAiAnalysisUsers.add(userId);

  const db = getDb();
  const errors: string[] = [];

  try {
    onLog?.('Loading encryption key and user settings...');
    const userSettingsRow = await db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    if (!userSettingsRow.length) {
      const msg = 'User settings not found';
      onLog?.(`Error: ${msg}`);
      return { proposalsCreated: 0, autoApproved: 0, errors: [msg] };
    }

    const settings = userSettingsRow[0];
    if (settings.aiEnabled === false || settings.aiSuggestionsEnabled === false) {
      const msg = 'AI Suggestions are disabled in settings';
      onLog?.(`Info: ${msg}`);
      return { proposalsCreated: 0, autoApproved: 0, errors: [msg] };
    }
    // Accept an explicit DEK so background runs kicked off from sync jobs
    // don't depend on request-scoped auth after the response completes.
    const dek = dekOverride ?? await getSessionDEK();

    // Prune existing duplicate and obsolete proposals before running analysis
    await pruneDuplicateProposals(userId);

    // Enforce the deployment-wide provider (env vars win over saved settings).
    try {
      const { seedUserAiProviders } = await import('@/lib/db/seed-ai-providers');
      await seedUserAiProviders(userId, dek);
    } catch (err) {
      logger.warn(`${LOG_TAG} Failed to enforce env AI provider`, { userId, error: String(err) });
    }

    onLog?.('Resolving AI provider configuration...');
    const activeProvider = await resolveAiProvider(userId, dek);
    if (!activeProvider) {
      const msg = 'No AI provider configured. Add one in Settings → AI Suggestions.';
      onLog?.(`Error: ${msg}`);
      return { proposalsCreated: 0, autoApproved: 0, errors: [msg] };
    }
    const endpoint = activeProvider.endpoint;
    const model = activeProvider.model;
    const fallbacks = activeProvider.fallbacks;

    // Validate endpoint URL against SSRF
    const validation = await validateEndpointUrl(endpoint);
    if (!validation.ok) {
      const msg = `AI provider endpoint is invalid or blocked: ${validation.error}`;
      onLog?.(`Error: ${msg}`);
      logger.error(`${LOG_TAG} Blocked request to invalid AI endpoint`, { endpoint, error: validation.error });
      return { proposalsCreated: 0, autoApproved: 0, errors: [msg] };
    }

    const apiKey = activeProvider.apiKey;

    onLog?.('Fetching categories and rules...');
    const categoryRows = await db
      .select()
      .from(categoriesTable)
      .where(eq(categoriesTable.userId, userId));

    const decryptedCategories = await decryptRows('categories', categoryRows, dek);
    const categoryMap = new Map(decryptedCategories.map((c) => [c.id, c.name]));

    const categories: CategoryInfo[] = decryptedCategories.map((c) => ({
      id: c.id,
      name: c.name,
      parentName: c.parentId ? categoryMap.get(c.parentId) ?? null : null,
      parentId: c.parentId,
      color: c.color,
      isIncome: c.isIncome,
    }));

    const ruleRows = await db
      .select()
      .from(categoryRules)
      .where(
        and(
          eq(categoryRules.userId, userId),
          eq(categoryRules.isActive, true)
        )
      );

    const decryptedRules = await decryptRows('category_rules', ruleRows, dek);
    const rules: RuleInfo[] = decryptedRules.map((r) => ({
      name: r.name,
      conditionField: r.conditionField,
      conditionOperator: r.conditionOperator,
      conditionValue: r.conditionValue,
      setCategoryName: r.setCategoryId ? categoryMap.get(r.setCategoryId) ?? null : null,
    }));

    onLog?.('Counting uncategorized transactions...');
    const baseWhereConditions = [
      eq(transactions.userId, userId),
      isNull(transactions.categoryId),
      eq(transactions.deleted, false),
      or(
        and(
          eq(accounts.isHidden, false),
          eq(accounts.isExcludedFromNetWorth, false)
        ),
        eq(accounts.type, 'paystub')
      ),
      sql`NOT EXISTS (
        SELECT 1 FROM ${aiProposals}
        WHERE ${aiProposals.userId} = ${userId}
          AND ${aiProposals.status} IN ('pending', 'rejected', 'approved')
          AND ${aiProposals.type} = 'categorize'
          AND (${aiProposals.payload}->>'transactionId') = (${transactions.id})::text
      )`,
    ];

    if (transactionIds && transactionIds.length > 0) {
      baseWhereConditions.push(inArray(transactions.id, transactionIds));
    }

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(transactions)
      .leftJoin(accounts, eq(transactions.accountId, accounts.id))
      .where(and(...baseWhereConditions));
    const totalUncategorized = Number(countResult[0]?.count ?? 0);
    onProgress?.(0, totalUncategorized);
    onLog?.(`Found ${totalUncategorized} uncategorized transaction(s)`);

    const optimizationMode: AiOptimizationMode =
      settings.aiOptimizationMode === 'frontier' ? 'frontier' : 'free';
    const optimizationProfile = getAiOptimizationProfile(optimizationMode);
    const batchSize = settings.aiBatchSize ?? optimizationProfile.recommendedBatchSize;
    const autoApproveThreshold = settings.aiAutoApproveThreshold ?? 95;
    // Overall deadline (previously a settings field that nothing enforced).
    const analysisTimeoutSeconds = Math.min(
      Math.max(settings.aiAnalysisTimeoutSeconds ?? 3600, 60),
      3600
    );
    const deadline = Date.now() + analysisTimeoutSeconds * 1000;
    onModelUpdate?.({ model });
    onLog?.(
      `Budget: ${analysisTimeoutSeconds}s overall, mode=${optimizationProfile.mode}, ~${Math.round(batchTimeoutMs(batchSize, true) / 1000)}s for the first batch of ${batchSize} then ~${Math.round(batchTimeoutMs(batchSize, false) / 1000)}s per batch.`
    );
    let proposalsCreated = 0;
    let autoApproved = 0;
    let processedCount = 0;
    let cursorDate: string | null = null;
    let cursorId: string | null = null;
    let hasMore = true;
    let batchNum = 1;
    let jsonModeRejected = false;

    // Query recently rejected proposals to feed negative feedback into the prompt
    const rejectedRows = await db
      .select({
        type: aiProposals.type,
        payload: aiProposals.payload,
      })
      .from(aiProposals)
      .where(
        and(
          eq(aiProposals.userId, userId),
          eq(aiProposals.status, 'rejected'),
        )
      )
      .orderBy(desc(aiProposals.updatedAt))
      .limit(10);

    const rejectionSummaries: string[] = [];
    for (const r of rejectedRows) {
      const p = r.payload as any;
      if (!p) continue;
      if (r.type === 'create_rule' && p.ruleName) {
        rejectionSummaries.push(`Rejected rule "${p.ruleName}" (${p.conditionField || 'description'} ${p.conditionOperator || 'contains'} "${p.conditionValue || ''}")`);
      } else if (r.type === 'create_category' && p.name) {
        rejectionSummaries.push(`Rejected new category "${p.name}"`);
      } else if (r.type === 'categorize' && p.transactionDescription && p.proposedCategoryName) {
        rejectionSummaries.push(`Do NOT categorize "${p.transactionDescription}" as "${p.proposedCategoryName}"`);
      }
    }

    while (hasMore) {
      // Check if analysis has been aborted
      if (abortController?.signal.aborted) {
        onLog?.('Analysis cancelled by user');
        break;
      }

      // Enforce the overall analysis timeout so slow models stop gracefully
      // instead of running unbounded.
      if (Date.now() > deadline) {
        const msg = `Analysis timeout after ${analysisTimeoutSeconds}s — stopping with ${proposalsCreated} proposal(s) so far. Raise the analysis timeout in Settings → AI Suggestions → Automation for slower models.`;
        onLog?.(msg);
        errors.push(msg);
        logger.warn(`${LOG_TAG} Analysis timeout reached`, { userId, proposalsCreated });
        break;
      }

      const cursorConditions = [];
      if (cursorDate !== null && cursorId !== null) {
        cursorConditions.push(
          or(
            gt(transactions.date, cursorDate),
            and(eq(transactions.date, cursorDate), gt(transactions.id, cursorId))
          )
        );
      }

      const txnRows = await db
        .select({
          transaction: transactions,
          account: accounts,
        })
        .from(transactions)
        .leftJoin(accounts, eq(transactions.accountId, accounts.id))
        .where(
          and(
            ...baseWhereConditions,
            ...cursorConditions
          )
        )
        .orderBy(asc(transactions.date), asc(transactions.id))
        .limit(batchSize);

      if (txnRows.length === 0) {
        break;
      }

      // Update cursor to last item in current batch
      const lastRow = txnRows[txnRows.length - 1];
      cursorDate = lastRow.transaction.date;
      cursorId = lastRow.transaction.id;

      // Parallel batch decryption for fast throughput
      const decryptedTxns: TransactionInfo[] = await Promise.all(
        txnRows.map(async (row, i) => {
          const tx = await decryptRow('transactions', row.transaction, dek);
          let accountType: string | null = null;
          if (row.account?.type) {
            accountType = await decryptField(row.account.type, dek);
          }
          return {
            index: i + 1,
            id: tx.id,
            description: tx.description,
            payee: tx.payee,
            memo: tx.memo,
            amount: tx.amount,
            date: tx.date,
            accountType,
          };
        })
      );

      const prompt = buildPrompt(
        categories,
        rules,
        decryptedTxns,
        rejectionSummaries,
        optimizationProfile.maxRulesInPrompt,
      );
      const systemPrompt = settings.aiSystemPrompt || SYSTEM_PROMPT;
      onLog?.(`Batch ${batchNum}: Prepared prompt with ${decryptedTxns.length} transaction(s).`);

      // Per-batch AbortController with a timeout scaled to the batch size
      // (slow models need minutes per batch, plus cold-start on batch 1).
      const perBatchTimeout = batchTimeoutMs(batchSize, batchNum === 1);
      const batchAbortController = new AbortController();
      const batchTimeoutId = setTimeout(() => {
        batchAbortController.abort();
      }, perBatchTimeout);

      // Propagate main cancel signal to per-batch controller
      const onMainAbort = () => {
        if (!batchAbortController.signal.aborted) {
          batchAbortController.abort();
        }
      };
      abortController?.signal.addEventListener('abort', onMainAbort);

      try {
        const batchStart = Date.now();
        logger.info(`${LOG_TAG} Calling AI API (batch ${batchNum})`, { userId, endpoint, model, transactionCount: decryptedTxns.length, usingCustomPrompt: !!settings.aiSystemPrompt });
        onLog?.(`Batch ${batchNum}: Calling model (${model}). Waiting for response...`);
        const aiResponse = await callAiApi(
          endpoint,
          model,
          apiKey,
          prompt,
          systemPrompt,
          batchAbortController.signal,
          fallbacks,
          {
            optimizationMode,
            timeoutMs: perBatchTimeout,
            skipJsonMode: jsonModeRejected,
            onJsonModeRejected: () => {
              jsonModeRejected = true;
            },
          },
        );

        const { suggestions } = aiResponse;
        onModelUpdate?.({ model, servedModel: aiResponse.servedModel });
        const elapsed = ((Date.now() - batchStart) / 1000).toFixed(1);
        const servedNote = aiResponse.servedModel && aiResponse.servedModel !== model ? ` served by ${aiResponse.servedModel}` : '';
        onLog?.(`Batch ${batchNum}: Received response from ${model} in ${elapsed}s${servedNote}. Found ${suggestions.length} suggestion(s).`);
        logger.info(`${LOG_TAG} Received ${suggestions.length} suggestions from AI (batch ${batchNum})`, { userId, servedModel: aiResponse.servedModel });

        let batchProposals = 0;
        let batchAutoApproved = 0;

        for (const suggestion of suggestions) {
          const payload = buildPayload(suggestion, decryptedTxns, categories);
          if (!payload) {
            errors.push(`Invalid suggestion: ${JSON.stringify(suggestion).slice(0, 200)}`);
            continue;
          }

          // Restrict auto-approval strictly to 'categorize' proposals. Rules and categories always require user review.
          const shouldAutoApprove = suggestion.type === 'categorize' && settings.aiAutoApprove && (suggestion.confidence * 100) >= autoApproveThreshold;
          const status = shouldAutoApprove ? 'approved' : 'pending';
          const confidenceStr = String(Math.round(suggestion.confidence * 100));

          if (suggestion.type === 'categorize') {
            const txId = (payload as any).transactionId;
            if (!txId) continue;

            // Ensure transaction is still uncategorized and not deleted in DB
            const [txCheck] = await db
              .select({ categoryId: transactions.categoryId, deleted: transactions.deleted })
              .from(transactions)
              .where(and(eq(transactions.id, txId), eq(transactions.userId, userId)))
              .limit(1);

            if (!txCheck || txCheck.categoryId || txCheck.deleted) {
              continue;
            }

            // Check if a pending proposal already exists for this transaction
            const existing = await db
              .select({ id: aiProposals.id })
              .from(aiProposals)
              .where(
                and(
                  eq(aiProposals.userId, userId),
                  eq(aiProposals.status, 'pending'),
                  eq(aiProposals.type, 'categorize'),
                  sql`(${aiProposals.payload}->>'transactionId') = ${txId}::text`
                )
              )
              .limit(1);

            if (existing.length > 0) {
              await db
                .update(aiProposals)
                .set({
                  status,
                  confidence: confidenceStr,
                  payload: payload as any,
                  explanation: suggestion.explanation,
                  updatedAt: new Date(),
                })
                .where(eq(aiProposals.id, existing[0].id));
            } else {
              await db.insert(aiProposals).values({
                userId: userId,
                type: suggestion.type,
                status,
                confidence: confidenceStr,
                payload: payload as any,
                explanation: suggestion.explanation,
              });
            }
          } else if (suggestion.type === 'create_category') {
            const catName = String((payload as any).name || '').trim().toLowerCase();
            if (!catName) continue;

            if (categories.some((c) => c.name.trim().toLowerCase() === catName)) {
              continue;
            }

            // Frequency check: only propose new categories if at least 2 transactions in this batch are mapped to it
            const shouldPropose = shouldProposeCategory(catName, categories, suggestions as any);
            if (!shouldPropose) {
              logger.info(`${LOG_TAG} Skipping create_category proposal - insufficient transactions assigned in batch or already exists`, { catName });
              continue;
            }

            const existing = await db
              .select({ id: aiProposals.id })
              .from(aiProposals)
              .where(
                and(
                  eq(aiProposals.userId, userId),
                  eq(aiProposals.status, 'pending'),
                  eq(aiProposals.type, 'create_category'),
                  sql`LOWER(${aiProposals.payload}->>'name') = ${catName}`
                )
              )
              .limit(1);

            if (existing.length > 0) {
              continue;
            }

            await db.insert(aiProposals).values({
              userId: userId,
              type: suggestion.type,
              status,
              confidence: confidenceStr,
              payload: payload as any,
              explanation: suggestion.explanation,
            });
          } else if (suggestion.type === 'create_rule') {
            const rulePayload = payload as any;
            const condField = String(rulePayload.conditionField || '');
            const condOp = String(rulePayload.conditionOperator || '');
            const condVal = String(rulePayload.conditionValue || '').trim().toLowerCase();

            // Frequency check: only propose rules if at least 2 transactions in this batch match the rule condition
            const shouldPropose = shouldProposeRule(rulePayload, decryptedTxns);
            if (!shouldPropose) {
              logger.info(`${LOG_TAG} Skipping create_rule proposal - insufficient matching transactions in batch (< 2)`, {
                ruleName: rulePayload.ruleName,
                field: condField,
                value: condVal,
              });
              continue;
            }

            const existing = await db
              .select({ id: aiProposals.id })
              .from(aiProposals)
              .where(
                and(
                  eq(aiProposals.userId, userId),
                  eq(aiProposals.status, 'pending'),
                  eq(aiProposals.type, 'create_rule'),
                  sql`${aiProposals.payload}->>'conditionField' = ${condField}`,
                  sql`${aiProposals.payload}->>'conditionOperator' = ${condOp}`,
                  sql`LOWER(${aiProposals.payload}->>'conditionValue') = ${condVal}`
                )
              )
              .limit(1);

            if (existing.length > 0) {
              continue;
            }

            await db.insert(aiProposals).values({
              userId: userId,
              type: suggestion.type,
              status,
              confidence: confidenceStr,
              payload: payload as any,
              explanation: suggestion.explanation,
            });
          }

          batchProposals++;
          if (shouldAutoApprove) batchAutoApproved++;
        }

        proposalsCreated += batchProposals;
        autoApproved += batchAutoApproved;

        if (batchAutoApproved > 0) {
          onLog?.(`Batch ${batchNum}: Applying ${batchAutoApproved} auto-approved suggestion(s) to database...`);
          await applyApprovedProposals(userId, dek);
        }

        processedCount += txnRows.length;
        onProgress?.(processedCount, totalUncategorized);
        onLog?.(`Batch ${batchNum}: Saved ${batchProposals} proposal(s) ${batchAutoApproved > 0 ? `(${batchAutoApproved} auto-approved)` : ''}.`);
        logger.info(`${LOG_TAG} Batch ${batchNum} complete`, { userId, batchProposals, batchAutoApproved });
      } catch (err) {
        if (abortController?.signal.aborted) {
          onLog?.('Analysis cancelled by user.');
          return { proposalsCreated, autoApproved, errors };
        }
        if (batchAbortController.signal.aborted && !abortController?.signal.aborted) {
          const sizeHint = batchSize <= 5
            ? ' The model may be stalled or extremely slow — check the provider logs and that the model isn’t still loading.'
            : ' Lower the batch size in Settings → AI Suggestions → Automation for slower models.';
          const msg = `Batch ${batchNum} timed out after ${Math.round(perBatchTimeout / 1000)}s, skipping ${txnRows.length} transaction(s).${sizeHint}`;
          onLog?.(msg);
          errors.push(msg);
        } else {
          const errMsg = err instanceof Error ? err.message : String(err);
          const msg = `Batch ${batchNum} failed: ${errMsg}`;
          onLog?.(msg);
          errors.push(msg);
          logger.error(`${LOG_TAG} Batch ${batchNum} failed`, { userId, error: errMsg });
        }
      } finally {
        clearTimeout(batchTimeoutId);
        abortController?.signal.removeEventListener('abort', onMainAbort);
      }

      batchNum++;
      hasMore = txnRows.length >= batchSize;
      if (hasMore && optimizationProfile.interBatchDelayMs > 0 && !abortController?.signal.aborted) {
        await abortableDelay(optimizationProfile.interBatchDelayMs, abortController?.signal);
      }
    }

    onLog?.(`Done: ${proposalsCreated} proposal(s) created, ${autoApproved} auto-approved${errors.length > 0 ? `, ${errors.length} error(s)` : ''}`);
    logger.info(`${LOG_TAG} Analysis complete`, { userId, proposalsCreated, autoApproved, errors: errors.length });

    // Send push notification if there are new pending proposals
    const pendingCount = proposalsCreated - autoApproved;
    if (pendingCount > 0) {
      try {
        const [settings] = await db
          .select({
            notifyAiProposals: userSettings.notifyAiProposals,
          })
          .from(userSettings)
          .where(eq(userSettings.userId, userId))
          .limit(1);

        if (settings?.notifyAiProposals) {
          const { sendPushNotification } = await import('@/lib/services/notifications');
          const uniqueKey = `ai_proposals:${Date.now().toString().slice(0, -5)}`;
          await sendPushNotification(
            userId,
            `AI Proposals Ready`,
            `AI has generated ${pendingCount} new suggestion${pendingCount > 1 ? 's' : ''} for your transactions.`,
            '/transactions?aiSuggestions=true',
            'ai_proposals',
            uniqueKey
          );
        }
      } catch (err) {
        logger.error(`${LOG_TAG} Failed to send AI proposals notification:`, err);
      }
    }

    return { proposalsCreated, autoApproved, errors };

  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    onLog?.(`Critical Error: ${message}`);
    logger.error(`${LOG_TAG} Analysis failed`, { userId, error: message });
    return { proposalsCreated: 0, autoApproved: 0, errors: [message] };
  } finally {
    activeAiAnalysisUsers.delete(userId);
  }
}

/**
 * Analyze one uncategorized transaction on demand (per-row "Ask AI" button).
 * Always creates a `pending` proposal for review — never auto-approves.
 */
export async function analyzeSingleTransaction(
  userId: string,
  transactionId: string,
  dek: Uint8Array,
): Promise<{ proposalId: string; type: string; message: string; servedModel?: string }> {
  const db = getDb();

  const settingsRows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  const singleSettings = settingsRows[0];
  if (singleSettings && (singleSettings.aiEnabled === false || singleSettings.aiSuggestionsEnabled === false)) {
    throw new Error('AI Suggestions are disabled in settings');
  }

  const txnRows = await db
    .select({ transaction: transactions, account: accounts })
    .from(transactions)
    .leftJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(and(eq(transactions.id, transactionId), eq(transactions.userId, userId)))
    .limit(1);

  if (!txnRows.length) {
    throw new Error('Transaction not found');
  }
  const txnRow = txnRows[0];
  if (txnRow.transaction.categoryId) {
    throw new Error('Transaction is already categorized');
  }
  if (txnRow.transaction.deleted) {
    throw new Error('Transaction is deleted');
  }

  const tx = await decryptRow('transactions', txnRow.transaction, dek);
  let accountType: string | null = null;
  if (txnRow.account?.type) {
    accountType = await decryptField(txnRow.account.type, dek);
  }
  const txnInfo: TransactionInfo = {
    index: 1,
    id: tx.id,
    description: tx.description,
    payee: tx.payee,
    memo: tx.memo,
    amount: tx.amount,
    date: tx.date,
    accountType,
  };

  const categoryRows = await db
    .select()
    .from(categoriesTable)
    .where(eq(categoriesTable.userId, userId));
  const decryptedCategories = await decryptRows('categories', categoryRows, dek);
  const categoryMap = new Map(decryptedCategories.map((c) => [c.id, c.name]));
  const categories: CategoryInfo[] = decryptedCategories.map((c) => ({
    id: c.id,
    name: c.name,
    parentName: c.parentId ? categoryMap.get(c.parentId) ?? null : null,
    parentId: c.parentId,
    color: c.color,
    isIncome: c.isIncome,
  }));

  const ruleRows = await db
    .select()
    .from(categoryRules)
    .where(and(eq(categoryRules.userId, userId), eq(categoryRules.isActive, true)));
  const decryptedRules = await decryptRows('category_rules', ruleRows, dek);
  const rules: RuleInfo[] = decryptedRules.map((r) => ({
    name: r.name,
    conditionField: r.conditionField,
    conditionOperator: r.conditionOperator,
    conditionValue: r.conditionValue,
    setCategoryName: r.setCategoryId ? categoryMap.get(r.setCategoryId) ?? null : null,
  }));

  const optimizationMode: AiOptimizationMode =
    singleSettings?.aiOptimizationMode === 'frontier' ? 'frontier' : 'free';
  const optimizationProfile = getAiOptimizationProfile(optimizationMode);
  const systemPrompt = singleSettings?.aiSystemPrompt || SYSTEM_PROMPT;

  const provider = await resolveAiProvider(userId, dek);
  if (!provider) {
    throw new Error('No AI provider configured. Add one in Settings → AI Suggestions.');
  }

  const validation = await validateEndpointUrl(provider.endpoint);
  if (!validation.ok) {
    throw new Error(`AI provider endpoint is invalid or blocked: ${validation.error}`);
  }

  const apiKey = provider.apiKey;

  const prompt = buildPrompt(categories, rules, [txnInfo], undefined, optimizationProfile.maxRulesInPrompt);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 120_000);
  let aiResponse: AiResponse;
  try {
    aiResponse = await callAiApi(
      provider.endpoint,
      provider.model,
      apiKey,
      prompt,
      systemPrompt,
      controller.signal,
      provider.fallbacks,
      {
        optimizationMode,
        timeoutMs: 120_000,
      },
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const suggestion =
    aiResponse.suggestions.find((s) => s.type === 'categorize') ?? aiResponse.suggestions[0];
  if (!suggestion) {
    throw new Error('AI returned no suggestions for this transaction');
  }
  const payload = buildPayload(suggestion, [txnInfo], categories);
  if (!payload) {
    throw new Error('AI suggestion could not be matched to this transaction');
  }

  // Remove any previous pending or rejected proposals for this transaction to avoid duplicates
  await db
    .delete(aiProposals)
    .where(
      and(
        eq(aiProposals.userId, userId),
        eq(aiProposals.type, 'categorize'),
        inArray(aiProposals.status, ['pending', 'rejected']),
        sql`(${aiProposals.payload}->>'transactionId') = ${transactionId}::text`
      )
    );

  const [created] = await db
    .insert(aiProposals)
    .values({
      userId: userId,
      type: suggestion.type,
      status: 'pending',
      confidence: String(Math.round(suggestion.confidence * 100)),
      payload: payload as any,
      explanation: suggestion.explanation,
    })
    .returning({ id: aiProposals.id });

  logger.info(`${LOG_TAG} Single-transaction suggestion created`, { userId, transactionId, type: suggestion.type, servedModel: aiResponse.servedModel });
  return {
    proposalId: created.id,
    type: suggestion.type,
    message: 'AI suggestion created — review it in AI Suggestions.',
    servedModel: aiResponse.servedModel ?? provider.model,
  };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildPrompt(
  categories: CategoryInfo[],
  rules: RuleInfo[],
  transactions: TransactionInfo[],
  rejections?: string[],
  maxRules = 40,
): string {
  let prompt = '## Existing Categories\n\n';
  prompt += 'ID | Name | Parent | Type\n';
  prompt += '---|------|--------|----\n';
  categories.forEach((cat, idx) => {
    prompt += `${idx + 1} | ${cat.name} | ${cat.parentName ?? '-'} | ${cat.isIncome ? 'Income' : 'Expense'}\n`;
  });

  prompt += '\n## Active Rules\n\n';
  if (rules.length === 0) {
    prompt += '(none)\n';
  } else {
    const shownRules = rules.slice(0, maxRules);
    for (const rule of shownRules) {
      prompt += `- "${rule.name}": if ${rule.conditionField} ${rule.conditionOperator} "${rule.conditionValue}" → ${rule.setCategoryName ?? 'no category'}\n`;
    }
    if (rules.length > shownRules.length) {
      prompt += `- (...and ${rules.length - shownRules.length} more active rules)\n`;
    }
  }

  if (rejections && rejections.length > 0) {
    prompt += '\n## User Feedback / Rejected Suggestions (Do NOT suggest these again)\n\n';
    for (const rej of rejections) {
      prompt += `- ${rej}\n`;
    }
  }

  prompt += '\n## Uncategorized Transactions\n\n';
  prompt += 'Index | Date | Description | Payee | Amount | Account Type\n';
  prompt += '------|------|-------------|-------|--------|-------------\n';
  for (const tx of transactions) {
    prompt += `${tx.index} | ${tx.date} | ${tx.description} | ${tx.payee ?? '-'} | ${tx.amount} | ${tx.accountType ?? '-'}\n`;
  }

  prompt += '\n## Instructions\n';
  prompt += 'Analyze the transactions above and suggest categorizations using existing categories. ';
  prompt += 'Suggest a rule ONLY if 2 or more transactions in the table above share the exact same payee or merchant pattern. NEVER suggest a rule for a one-off transaction. ';
  prompt += 'Suggest a new category ONLY if 3 or more transactions cannot reasonably fit ANY existing category. ';
  prompt += 'For "categorize" suggestions, transactionIndex must be the 1-based Index matching the transaction from the table above. ';
  prompt += 'Use the category IDs from the table above when referencing existing categories. ';
  prompt += 'Output ONLY the JSON object — no reasoning, no preamble, no text outside the JSON.\n';

  return prompt;
}

function cleanJsonString(content: string): string {
  let clean = content;
  
  const stringKeys = [
    'explanation',
    'reasoning',
    'ruleName',
    'conditionValue',
    'name',
    'parentName',
    'categoryName',
    'color',
    'categoryId'
  ];
  
  for (const key of stringKeys) {
    const regex = new RegExp(`("${key}"\\s*:\\s*")([\\s\\S]*?)("\\s*(?=,|\\n|\\}))`, 'g');
    clean = clean.replace(regex, (match, prefix, value, suffix) => {
      const escapedValue = value.replace(/(?<!\\)"/g, '\\"');
      return prefix + escapedValue + suffix;
    });
  }
  
  clean = clean.replace(/,\s*([\]}])/g, '$1');
  
  return clean;
}



export function parseAiContent(content: string): AiResponse {
  // Strip reasoning traces some models emit despite JSON-only instructions.
  const stripped = content
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();

  let parsedRaw: unknown;
  let jsonText = stripped;
  const jsonMatch = stripped.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) {
    jsonText = jsonMatch[1];
  } else {
    // Last resort: extract the largest balanced {...} block (handles
    // preamble/postamble prose around the JSON object).
    const extracted = extractJsonObject(stripped);
    if (extracted) {
      jsonText = extracted;
    }
  }

  try {
    parsedRaw = JSON.parse(jsonText);
  } catch (firstErr) {
    try {
      const cleanedText = cleanJsonString(jsonText);
      parsedRaw = JSON.parse(cleanedText);
      logger.info(`${LOG_TAG} AI response JSON successfully repaired and parsed after initial failure`, { contentLength: content.length });
    } catch {
      const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      throw new Error(`Failed to parse AI response as JSON: ${errMsg}. Response preview: ${content.slice(0, 200)}`);
    }
  }

  const rawSuggestions =
    parsedRaw && typeof parsedRaw === 'object'
      ? (parsedRaw as { suggestions?: unknown }).suggestions
      : undefined;
  if (!Array.isArray(rawSuggestions)) {
    throw new Error(`AI response missing suggestions array. Response preview: ${content.slice(0, 200)}`);
  }

  const normalized: AiSuggestion[] = [];
  for (const item of rawSuggestions) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const type = raw.type;
    if (type !== 'categorize' && type !== 'create_category' && type !== 'create_rule') {
      continue;
    }

    const rawConf = raw.confidence;
    let confNum =
      typeof rawConf === 'number'
        ? rawConf
        : typeof rawConf === 'string'
          ? Number(rawConf.replace('%', '').trim())
          : NaN;
    if (!Number.isFinite(confNum)) {
      confNum = 0.5;
    } else if (confNum > 1) {
      confNum = confNum / 100;
    }
    confNum = Math.min(1, Math.max(0, confNum));

    const explanation = typeof raw.explanation === 'string' ? raw.explanation : '';

    if (type === 'categorize') {
      const rawIdx = raw.transactionIndex;
      const parsedIdx =
        typeof rawIdx === 'number'
          ? rawIdx
          : typeof rawIdx === 'string'
            ? Number(rawIdx.trim())
            : NaN;
      if (!Number.isInteger(parsedIdx) || parsedIdx < 1) {
        continue;
      }
      normalized.push({
        type: 'categorize',
        transactionIndex: parsedIdx,
        categoryId:
          raw.categoryId === null || raw.categoryId === undefined
            ? null
            : String(raw.categoryId),
        categoryName:
          raw.categoryName === null || raw.categoryName === undefined
            ? null
            : String(raw.categoryName),
        confidence: confNum,
        explanation,
      });
    } else if (type === 'create_category') {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!name) continue;
      normalized.push({
        type: 'create_category',
        name,
        parentName: typeof raw.parentName === 'string' ? raw.parentName : null,
        isIncome: Boolean(raw.isIncome),
        color: typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : '#6366f1',
        reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
        confidence: confNum,
        explanation,
      });
    } else {
      const ruleName = typeof raw.ruleName === 'string' ? raw.ruleName.trim() : '';
      const conditionField = typeof raw.conditionField === 'string' ? raw.conditionField.trim() : '';
      const conditionOperator = typeof raw.conditionOperator === 'string' ? raw.conditionOperator.trim() : '';
      const conditionValue = typeof raw.conditionValue === 'string' ? raw.conditionValue.trim() : '';
      if (!ruleName || !conditionField || !conditionOperator || !conditionValue) continue;
      normalized.push({
        type: 'create_rule',
        ruleName,
        conditionField,
        conditionOperator,
        conditionValue,
        conditionCaseSensitive: Boolean(raw.conditionCaseSensitive),
        setCategoryName: typeof raw.setCategoryName === 'string' ? raw.setCategoryName : null,
        confidence: confNum,
        explanation,
      });
    }
  }

  return { suggestions: normalized };
}

export type CallAiApiOptions = {
  optimizationMode?: AiOptimizationMode;
  timeoutMs?: number;
  skipJsonMode?: boolean;
  onJsonModeRejected?: () => void;
};

export async function callAiApi(
  endpoint: string,
  model: string,
  apiKey: string,
  prompt: string,
  systemPrompt: string,
  signal?: AbortSignal,
  fallbacks: string[] = [],
  options?: CallAiApiOptions,
): Promise<AiResponse> {
  const profile = getAiOptimizationProfile(options?.optimizationMode);
  const url = `${endpoint.replace(/\/$/, '')}/chat/completions`;
  const openRouter = isOpenRouterEndpoint(endpoint);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(openRouter ? getOpenRouterHeaders() : {}),
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  // Skip response_format when optimizing for free models / openrouter/free or after an earlier rejection.
  const usePlainOnly =
    Boolean(options?.skipJsonMode) || !profile.preferJsonResponseFormat || isFreeModelId(model);
  const jsonModes = usePlainOnly ? [false] : [true, false];

  let lastError: unknown = null;
  for (const useJsonFormat of jsonModes) {
    const baseBody: Record<string, unknown> = {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt },
      ],
      temperature: 0.1,
      stream: true,
      ...(openRouter
        ? { reasoning: { effort: profile.categorizerReasoningEffort, exclude: true } }
        : { enable_thinking: false }),
      ...(useJsonFormat ? { response_format: { type: 'json_object' } } : {}),
    };

    try {
      const result = await callAiApiOnce(
        url,
        endpoint,
        headers,
        baseBody,
        model,
        fallbacks,
        signal,
        options?.timeoutMs ?? 120_000,
      );
      if (!useJsonFormat && !usePlainOnly) {
        logger.info(`${LOG_TAG} Plain (non-JSON-mode) request succeeded`, { model });
      }
      return result;
    } catch (err) {
      if (
        useJsonFormat &&
        err instanceof Error &&
        !signal?.aborted &&
        isJsonFormatRejection(err.message)
      ) {
        logger.info(`${LOG_TAG} Server rejected response_format, retrying without JSON mode`, {
          model,
          error: err.message.slice(0, 200),
        });
        options?.onJsonModeRejected?.();
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('AI API call failed after retries');
}

function parseCategorizerInStreamError(chunk: Record<string, unknown>): { status?: number; message: string } | null {
  const errVal = chunk.error;
  if (!errVal) return null;
  if (typeof errVal === 'string') return { message: errVal.slice(0, 300) };
  if (typeof errVal === 'object' && errVal !== null) {
    const obj = errVal as Record<string, unknown>;
    const rawCode = obj.code ?? obj.status;
    const status =
      typeof rawCode === 'number'
        ? rawCode
        : typeof rawCode === 'string' && /^\d{3}$/.test(rawCode)
          ? Number(rawCode)
          : undefined;
    const message = typeof obj.message === 'string' ? obj.message.slice(0, 300) : JSON.stringify(obj).slice(0, 300);
    return { status, message };
  }
  return { message: String(errVal).slice(0, 300) };
}

async function callAiApiOnce(
  url: string,
  endpoint: string,
  headers: Record<string, string>,
  baseBody: Record<string, unknown>,
  primaryModel: string,
  fallbacks: string[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<AiResponse> {
  const MAX_RETRIES = 2;
  const candidateModels = [
    primaryModel,
    ...fallbacks.filter((m) => m && m.trim() !== primaryModel.trim()),
  ];

  let lastError: Error | null = null;

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const activeModel = candidateModels[mIdx];
    const remainingFallbacks = candidateModels.slice(mIdx + 1);
    const hasNextFallback = remainingFallbacks.length > 0;
    const body: Record<string, unknown> = {
      ...baseBody,
      ...buildModelParams(endpoint, activeModel, remainingFallbacks),
    };

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      try {
        // H-5: user-configured endpoint → fetchSecure validates URL + hops.
        const response = await fetchSecure(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          timeoutMs,
          signal,
        });

        if (!response.ok) {
          const text = await response.text();
          const err = new Error(`AI API error: ${response.status} ${text.slice(0, 500)}`);
          lastError = err;

          if (response.status === 401 || response.status === 403) {
            throw err;
          }

          if ((response.status === 429 || response.status === 404) && hasNextFallback) {
            logger.warn(`${LOG_TAG} Failing over to fallback model`, {
              status: response.status,
              fromModel: activeModel,
              toModel: candidateModels[mIdx + 1],
            });
            break;
          }

          const isRetryable = response.status === 429 || response.status >= 500;
          if (isRetryable && attempt < MAX_RETRIES && !signal?.aborted) {
            let delay = Math.pow(2, attempt) * 1000;
            const retryAfter = response.headers.get('retry-after');
            if (retryAfter) {
              const sec = parseInt(retryAfter, 10);
              if (!isNaN(sec) && sec > 0 && sec <= 10) {
                delay = sec * 1000;
              }
            }
            await abortableDelay(delay, signal);
            continue;
          }

          if (hasNextFallback && isRetryable) {
            logger.warn(`${LOG_TAG} Retries exhausted, failing over to fallback model`, {
              status: response.status,
              fromModel: activeModel,
              toModel: candidateModels[mIdx + 1],
            });
            break;
          }

          throw err;
        }

        const reader = response.body?.getReader();
        if (!reader) {
          const err = new Error('AI API returned response body that is not readable');
          lastError = err;
          if (hasNextFallback) break;
          throw err;
        }

        const contentType = response.headers.get('content-type') ?? '';

        // Some OpenAI-compatible servers (e.g. Open WebUI in certain configs)
        // ignore `stream: true` and return a single JSON payload instead of
        // SSE. Handle that shape directly.
        if (contentType.includes('application/json')) {
          const data = (await response.json()) as Record<string, unknown>;
          const extracted = extractStreamChunk(data);
          const choices = Array.isArray(data.choices) ? data.choices : [];
          const msg = choices[0] && typeof choices[0] === 'object' ? (choices[0] as { message?: Record<string, unknown> }).message : undefined;
          const direct =
            extracted.text ||
            (typeof msg?.reasoning === 'string' && msg.reasoning) ||
            (typeof msg?.reasoning_content === 'string' && msg.reasoning_content) ||
            extracted.completedText ||
            '';
          if (!direct) {
            const err = new Error(
              `AI API returned a non-streaming JSON response with no message content (model: ${activeModel}). Raw keys: ${Object.keys(data ?? {}).join(',') || 'none'}`
            );
            lastError = err;
            if (hasNextFallback) break;
            if (attempt < 1 && !signal?.aborted) {
              await abortableDelay(400, signal);
              continue;
            }
            throw err;
          }
          const parsed = parseAiContent(direct);
          if (typeof data?.model === 'string' && data.model) {
            parsed.servedModel = data.model;
          }
          return parsed;
        }

        const decoder = new TextDecoder();
        let content = '';
        let buffer = '';
        let rawSnippet = '';
        let sawReasoningOnly = false;
        let completedSnapshot = '';
        let servedModel: string | undefined;
        let inStreamErr: { status?: number; message: string } | null = null;
        const seenEvents: string[] = [];

        const handleSseLine = (line: string) => {
          const cleanLine = line.trim();
          if (!cleanLine) return;
          if (cleanLine.startsWith('event:')) {
            const name = cleanLine.slice(6).trim();
            if (name && !seenEvents.includes(name)) {
              seenEvents.push(name);
            }
            return;
          }
          if (!cleanLine.startsWith('data:')) return;
          const dataStr = cleanLine.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') return;

          let parsedObj: unknown;
          try {
            parsedObj = JSON.parse(dataStr);
          } catch {
            return;
          }
          if (!parsedObj || typeof parsedObj !== 'object') return;
          const parsedChunk = parsedObj as Record<string, unknown>;

          const streamErr = parseCategorizerInStreamError(parsedChunk);
          if (streamErr) {
            inStreamErr = streamErr;
            return;
          }

          if (!servedModel && typeof parsedChunk.model === 'string') {
            servedModel = parsedChunk.model;
          }

          const choices = Array.isArray(parsedChunk.choices) ? parsedChunk.choices : [];
          const first = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
          if (first?.finish_reason === 'error' && !inStreamErr) {
            inStreamErr = { message: 'AI provider returned a stream error' };
            return;
          }

          const { text, reasoning, completedText } = extractStreamChunk(parsedChunk);
          content += text;
          if (completedText) {
            completedSnapshot = completedText;
          }
          if (!text && reasoning) {
            sawReasoningOnly = true;
          }
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const decoded = decoder.decode(value, { stream: true });
            if (!rawSnippet && decoded) {
              rawSnippet = decoded.slice(0, 200);
            }
            buffer += decoded;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              handleSseLine(line);
              if (inStreamErr) break;
            }
            if (inStreamErr) break;
          }

          if (!inStreamErr) {
            buffer += decoder.decode();
            if (buffer.trim()) {
              handleSseLine(buffer);
            }
          }

          // Responses-API servers may only deliver the full text in the
          // completed-event snapshot rather than as deltas.
          if (!content && completedSnapshot) {
            content = completedSnapshot;
          }
        } finally {
          reader.releaseLock();
        }

        if (inStreamErr && !content) {
          const capturedErr: { status?: number; message: string } = inStreamErr;
          const err = new Error(
            capturedErr.status
              ? `AI API error: ${capturedErr.status} ${capturedErr.message}`
              : `AI stream error: ${capturedErr.message}`
          );
          lastError = err;
          if (capturedErr.status === 401 || capturedErr.status === 403) {
            throw err;
          }
          if (hasNextFallback) {
            logger.warn(`${LOG_TAG} In-stream error, failing over to fallback model`, {
              fromModel: activeModel,
              toModel: candidateModels[mIdx + 1],
              status: capturedErr.status,
            });
            break;
          }
          const isRetryable =
            capturedErr.status === 429 || (capturedErr.status !== undefined && capturedErr.status >= 500);
          if (isRetryable && attempt < MAX_RETRIES && !signal?.aborted) {
            await abortableDelay(Math.pow(2, attempt) * 1000, signal);
            continue;
          }
          throw err;
        }

        if (!content) {
          const hint = sawReasoningOnly
            ? ' The model streamed only reasoning (reasoning_content) with no answer content — disable thinking mode for this model or use a non-reasoning model.'
            : '';
          const events = seenEvents.length > 0 ? ` Stream events seen: ${seenEvents.slice(0, 8).join(',')}.` : '';
          const err = new Error(
            `AI API returned empty response (model: ${activeModel}, content-type: ${contentType || 'unknown'}).${hint}${events} First bytes: ${rawSnippet || '(none)'}`.slice(0, 600)
          );
          lastError = err;
          if (hasNextFallback) {
            logger.warn(`${LOG_TAG} Empty response, failing over to fallback model`, {
              fromModel: activeModel,
              toModel: candidateModels[mIdx + 1],
            });
            break;
          }
          if (!sawReasoningOnly && attempt < 1 && !signal?.aborted) {
            await abortableDelay(400, signal);
            continue;
          }
          throw err;
        }

        const parsed = parseAiContent(content);
        if (servedModel) {
          parsed.servedModel = servedModel;
        }
        return parsed;
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        lastError = err instanceof Error ? err : new Error(message);

        // Non-retryable HTTP 4xx (except 429) should bubble immediately (so JSON-mode fallback can catch 400/404)
        const isNonRetryableHttp = /^AI API error: 4(?!29)[0-9]{2}/.test(message);
        if (isNonRetryableHttp) {
          throw lastError;
        }

        const isTimeout =
          (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) ||
          (err instanceof Error && /timeout|abort/i.test(err.name));

        if (isTimeout && hasNextFallback) {
          logger.warn(`${LOG_TAG} Batch request timed out, failing over to fallback model`, {
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
          });
          break;
        }

        if (attempt < MAX_RETRIES && !isTimeout) {
          await abortableDelay(Math.pow(2, attempt) * 1000, signal);
          continue;
        }

        if (hasNextFallback) {
          logger.warn(`${LOG_TAG} Request failed, failing over to fallback model`, {
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
            error: message.slice(0, 200),
          });
          break;
        }

        throw lastError;
      }
    }
  }

  throw lastError ?? new Error('AI API call failed after retries');
}

export function buildPayload(
  suggestion: AiSuggestion,
  txns: TransactionInfo[],
  categories: CategoryInfo[],
): Record<string, unknown> | null {
  const normalize = (val: string | null | undefined) => (val === '' ? null : (val ?? null));

  switch (suggestion.type) {
    case 'categorize': {
      let tx = txns.find((t) => t.index === suggestion.transactionIndex);
      if (!tx && typeof suggestion.transactionIndex === 'number') {
        tx = txns[suggestion.transactionIndex - 1] ?? txns[suggestion.transactionIndex];
      }
      if (!tx) return null;

      const categoryId = normalize(suggestion.categoryId);
      const categoryName = normalize(suggestion.categoryName);

      let resolvedCategory: CategoryInfo | null = null;
      if (categoryId) {
        // 1. Exact UUID match (backwards compatibility)
        resolvedCategory = categories.find((c) => c.id === categoryId) ?? null;
        // 2. Compact 1-based numeric index match
        if (!resolvedCategory && /^\d+$/.test(categoryId.trim())) {
          const idx = Number(categoryId.trim());
          if (Number.isInteger(idx) && idx >= 1 && idx <= categories.length) {
            resolvedCategory = categories[idx - 1];
          }
        }
      }
      // 3. Case-insensitive name match fallback
      if (!resolvedCategory && categoryName) {
        resolvedCategory =
          categories.find((c) => c.name.toLowerCase() === categoryName.toLowerCase()) ?? null;
      }

      return {
        type: 'categorize',
        transactionId: tx.id,
        transactionDescription: tx.description,
        proposedCategoryId: resolvedCategory?.id ?? null,
        proposedCategoryName: categoryName ?? resolvedCategory?.name ?? null,
      };
    }
    case 'create_category': {
      const parentName = normalize(suggestion.parentName);
      let parentId: string | null = null;
      if (parentName) {
        const parent = categories.find((c) => c.name.toLowerCase() === parentName.toLowerCase() && !c.parentId);
        parentId = parent?.id ?? null;
      }
      return {
        type: 'create_category',
        name: suggestion.name,
        parentName: parentName,
        parentId,
        color: suggestion.color,
        isIncome: suggestion.isIncome,
      };
    }
    case 'create_rule': {
      const setCategoryName = normalize(suggestion.setCategoryName);
      let setCategoryId: string | null = null;
      if (setCategoryName) {
        const cat = categories.find((c) => c.name.toLowerCase() === setCategoryName.toLowerCase());
        setCategoryId = cat?.id ?? null;
      }
      return {
        type: 'create_rule',
        ruleName: suggestion.ruleName,
        conditionField: suggestion.conditionField,
        conditionOperator: suggestion.conditionOperator,
        conditionValue: suggestion.conditionValue,
        conditionCaseSensitive: suggestion.conditionCaseSensitive,
        setCategoryId,
        setCategoryName: setCategoryName,
      };
    }
    default:
      return null;
  }
}

export async function applyApprovedProposals(userId: string, dek: Uint8Array): Promise<void> {
  const db = getDb();

  const pending = await db
    .select()
    .from(aiProposals)
    .where(and(
      eq(aiProposals.userId, userId),
      eq(aiProposals.status, 'approved'),
    ))
    .orderBy(asc(aiProposals.createdAt));

  if (pending.length === 0) return;

  logger.info(`${LOG_TAG} Applying ${pending.length} approved proposals`, { userId });

  // Load all existing categories and decrypt them
  const categoryRows = await db
    .select()
    .from(categoriesTable)
    .where(eq(categoriesTable.userId, userId));
  const decryptedCategories = await decryptRows('categories', categoryRows, dek);

  // Set of valid category IDs to check existence later
  const existingIds = new Set<string>();
  // Map of lowercase category name to ID
  const nameToId = new Map<string, string>();
  for (const cat of decryptedCategories) {
    existingIds.add(cat.id);
    nameToId.set(cat.name.trim().toLowerCase(), cat.id);
  }

  const categoryIdMap = new Map<string, string>();

  // First pass: Process all create_category proposals and check for duplicates
  for (const proposal of pending) {
    if (proposal.type !== 'create_category') continue;
    const payload = proposal.payload as any;
    const normName = payload.name.trim().toLowerCase();

    // Check if category already exists in memory (case insensitive)
    const existingId = nameToId.get(normName);

    if (existingId) {
      // Category already exists, map it to the existing ID
      categoryIdMap.set(payload.name, existingId);
      logger.info(`${LOG_TAG} Category "${payload.name}" already exists`, { userId, categoryId: existingId });
    } else {
      const encrypted = await encryptField(payload.name, dek);
      const [created] = await db
        .insert(categoriesTable)
        .values({
          userId: userId,
          parentId: payload.parentId,
          name: encrypted,
          color: payload.color ?? '#6366f1',
          isIncome: payload.isIncome ?? false,
          isSystem: false,
          createdByAi: true,
          displayOrder: 999,
        })
        .returning();

      categoryIdMap.set(payload.name, created.id);
      nameToId.set(normName, created.id);
      existingIds.add(created.id);
      logger.info(`${LOG_TAG} Created category "${payload.name}"`, { userId, categoryId: created.id });
    }
  }

  // Second pass: Process remaining proposals (categorize and create_rule)
  for (const proposal of pending) {
    const payload = proposal.payload as any;

    switch (proposal.type) {
      case 'categorize': {
        let categoryId = payload.proposedCategoryId;
        // Verify proposedCategoryId exists in the database
        if (categoryId) {
          const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categoryId);
          if (!isValidUuid || !existingIds.has(categoryId)) {
            categoryId = null;
          }
        }
        // Fallback to lookup by name
        if (!categoryId && payload.proposedCategoryName) {
          categoryId = categoryIdMap.get(payload.proposedCategoryName) ?? 
                       nameToId.get(payload.proposedCategoryName.trim().toLowerCase()) ?? 
                       null;
        }
        if (categoryId) {
          await db
            .update(transactions)
            .set({ categoryId, reviewed: true, categorizedByAi: true, updatedAt: new Date() })
            .where(
              and(
                eq(transactions.id, payload.transactionId),
                eq(transactions.userId, userId)
              )
            );
          logger.info(`${LOG_TAG} Categorized transaction ${payload.transactionId}`, { userId, categoryId });
        }
        break;
      }
      case 'create_rule': {
        let setCategoryId = payload.setCategoryId;
        // Verify setCategoryId exists in the database
        if (setCategoryId) {
          const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(setCategoryId);
          if (!isValidUuid || !existingIds.has(setCategoryId)) {
            setCategoryId = null;
          }
        }
        // Fallback to lookup by name
        if (!setCategoryId && payload.setCategoryName) {
          setCategoryId = categoryIdMap.get(payload.setCategoryName) ?? 
                          nameToId.get(payload.setCategoryName.trim().toLowerCase()) ?? 
                          null;
        }

        const duplicate = await findDuplicateRule(userId, dek, {
          conditionField: payload.conditionField,
          conditionOperator: payload.conditionOperator,
          conditionValue: payload.conditionValue,
          conditionCaseSensitive: payload.conditionCaseSensitive ?? false,
          setCategoryId,
          overrideExisting: false,
        });

        if (duplicate) {
          logger.info(`${LOG_TAG} Approved create_rule proposal - duplicate rule already exists, skipping insert`, { userId, ruleId: duplicate.id });
          if (!duplicate.isActive) {
            await db
              .update(categoryRules)
              .set({ isActive: true, updatedAt: new Date() })
              .where(eq(categoryRules.id, duplicate.id));
          }
          break;
        }

        const encryptedRule = await encryptField(payload.ruleName, dek);
        await db
          .insert(categoryRules)
          .values({
            userId: userId,
            name: encryptedRule,
            priority: 999,
            isActive: true,
            conditionField: payload.conditionField,
            conditionOperator: payload.conditionOperator,
            conditionValue: await encryptField(payload.conditionValue, dek),
            conditionCaseSensitive: payload.conditionCaseSensitive ?? false,
            setCategoryId,
            isSystem: false,
            createdByAi: true,
          })
          .returning();
        logger.info(`${LOG_TAG} Created rule "${payload.ruleName}"`, { userId });
        break;
      }
    }
  }

  // Mark all processed proposals as applied
  const appliedIds = pending.map((p) => p.id);
  await db
    .update(aiProposals)
    .set({ status: 'applied', updatedAt: new Date() })
    .where(inArray(aiProposals.id, appliedIds));

  // Also resolve any duplicate pending proposals for the newly categorized transactions
  const categorizedTxIds = pending
    .filter((p) => p.type === 'categorize')
    .map((p) => (p.payload as any)?.transactionId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  if (categorizedTxIds.length > 0) {
    await db
      .update(aiProposals)
      .set({ status: 'applied', updatedAt: new Date() })
      .where(
        and(
          eq(aiProposals.userId, userId),
          eq(aiProposals.status, 'pending'),
          eq(aiProposals.type, 'categorize'),
          sql`(${aiProposals.payload}->>'transactionId')::text = ANY(${categorizedTxIds}::text[])`
        )
      );
  }

  logger.info(`${LOG_TAG} All approved proposals applied and marked as applied`, { userId, count: pending.length });
  invalidateUserSearchCache(userId);
}
