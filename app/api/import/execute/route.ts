import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { getSessionDEK } from '@/lib/crypto-context';
import { encryptField, decryptField } from '@/lib/crypto';
import { parseCsv, parseDateField, determineTransactionSign, parseAmount } from '@/lib/utils/csv-parser';
import { transactions, accountSnapshots, accounts, categories, importLog } from '@/lib/db/schema';
import { eq, and, sql, desc, inArray, gte, lte } from 'drizzle-orm';
import { randomUUID, createHash } from 'crypto';
import { generateHistoricalAccountSnapshots, getEarliestTransactionDate, recalculateNetWorthSnapshots, formatToCents, roundToCents } from '@/lib/services/account-history';
import { triggerUserSummariesRebuild } from '@/lib/services/sync';
import { logger } from '@/lib/logger';
import { invalidateUserSearchCache } from '@/lib/services/search-cache';

type ImportType = 'transactions' | 'account_snapshots';

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const db = getDb();

  try {
    const body = await request.json();
    const {
      csvText,
      importType,
      columnMapping,
      accountMapping,
      categoryMapping,
      newAccounts,
      newCategories,
      startDate,
      endDate,
      snapshotDayOfMonth,
    } = body;

    if (!csvText || !importType || !columnMapping) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    if (importType !== 'transactions' && importType !== 'account_snapshots') {
      return NextResponse.json({ error: 'Invalid import type' }, { status: 400 });
    }

    // Server-side size cap (defense in depth — the client also enforces 50MB).
    // Reject oversized payloads before we spend CPU parsing/encrypting them.
    const MAX_CSV_BYTES = 50 * 1024 * 1024; // 50 MB
    if (typeof csvText === 'string' && csvText.length > MAX_CSV_BYTES) {
      return NextResponse.json(
        { error: 'CSV file is too large. The maximum size is 50 MB.' },
        { status: 413 }
      );
    }

    // Validate required columns
    if (importType === 'transactions') {
      if (!columnMapping.date || !columnMapping.amount || !columnMapping.description) {
        return NextResponse.json({ error: 'Transactions import requires date, amount, and description columns' }, { status: 400 });
      }
      if (!columnMapping.account) {
        return NextResponse.json({ error: 'Transactions import requires an account column' }, { status: 400 });
      }
    } else {
      if (!columnMapping.date || !columnMapping.balance || !columnMapping.account) {
        return NextResponse.json({ error: 'Account snapshots import requires date, balance, and account columns' }, { status: 400 });
      }
    }

    const parsed = parseCsv(csvText);
    if (parsed.headers.length === 0) {
      return NextResponse.json({ error: 'Could not parse CSV' }, { status: 400 });
    }

    logger.info(`[import/execute] Received import request`, {
      userId,
      importType,
      csvTextLength: csvText ? csvText.length : 0,
      accountMappingCount: Object.keys(accountMapping || {}).length,
      categoryMappingCount: Object.keys(categoryMapping || {}).length,
      newAccountsCount: Object.keys(newAccounts || {}).length,
      newCategoriesCount: Object.keys(newCategories || {}).length,
    });

    const EXCLUDED = '__excluded__';
    const warnings: string[] = [];

    // Step 1: Pre-generate IDs for new accounts and populate accountIdByRef
    // Validate that mapped accounts and categories belong to userId
    const existingAccounts = await db
      .select({ id: accounts.id, type: accounts.type })
      .from(accounts)
      .where(eq(accounts.userId, userId));
    const validAccountIds = new Set(existingAccounts.map((a) => a.id));
    const accountTypeById = new Map<string, string>(existingAccounts.map((a) => [a.id, a.type]));

    const existingCategories = await db
      .select({ id: categories.id })
      .from(categories)
      .where(eq(categories.userId, userId));
    const validCategoryIds = new Set(existingCategories.map((c) => c.id));

    // Treat empty/unmapped account selections as excluded
    const accountIdByRef = new Map<string, string | typeof EXCLUDED>();
    let excludedAccountCount = 0;
    if (accountMapping) {
      for (const [csvRef, accountId] of Object.entries(accountMapping)) {
        if (!accountId || accountId === EXCLUDED) {
          excludedAccountCount++;
          accountIdByRef.set(csvRef, EXCLUDED);
        } else if (validAccountIds.has(accountId as string)) {
          accountIdByRef.set(csvRef, accountId as string);
        } else {
          logger.warn(`[import/execute] Account ID ${accountId} does not belong to user ${userId} - skipping`);
          excludedAccountCount++;
          accountIdByRef.set(csvRef, EXCLUDED);
        }
      }
    }
    if (newAccounts && typeof newAccounts === 'object') {
      for (const [csvRef, info] of Object.entries(newAccounts)) {
        const newId = randomUUID();
        accountIdByRef.set(csvRef, newId);
        const newType = (info as { type?: string } | null)?.type;
        if (newType) {
          accountTypeById.set(newId, newType);
        }
      }
    }

    // Step 2: Pre-generate IDs for new categories and populate categoryIdByName
    // Skip unmapped entries (empty string) so they become uncategorized
    logger.info(`[import/execute] categoryMapping received`, { categoryMapping });
    const categoryIdByName = new Map<string, string>();
    const unmappedCategories: string[] = [];
    if (categoryMapping) {
      for (const [csvName, categoryId] of Object.entries(categoryMapping)) {
        if (categoryId && typeof categoryId === 'string' && categoryId !== 'new') {
          if (validCategoryIds.has(categoryId)) {
            // Valid existing category ID belonging to user — map it directly
            categoryIdByName.set(csvName, categoryId);
          } else {
            logger.warn(`[import/execute] Category ID ${categoryId} does not belong to user ${userId} - marking uncategorized`, { csvName });
            unmappedCategories.push(csvName);
          }
        } else if (categoryId === 'new') {
          // 'new' means the user intended to create a category; the actual ID comes
          // from newCategories below. If newCategories has no entry for this name
          // (e.g. the user never filled out the form), treat it as unmapped.
          if (!newCategories || !(csvName in newCategories)) {
            unmappedCategories.push(csvName);
            logger.info(`[import/execute] Category mapped as 'new' but no creation data provided — treating as uncategorized`, { csvName });
          }
          // else: newCategories loop below will set the real UUID
        } else {
          unmappedCategories.push(csvName);
          logger.info(`[import/execute] Skipping unmapped category (will be uncategorized)`, { csvName });
        }
      }
    }
    if (unmappedCategories.length > 0) {
      warnings.push(`Unmapped categories (${unmappedCategories.map(n => `"${n}"`).join(', ')}) will be imported as uncategorized`);
    }
    if (excludedAccountCount > 0) {
      warnings.push(`${excludedAccountCount} account(s) excluded or unmapped — corresponding rows will be skipped`);
    }
    if (newCategories && typeof newCategories === 'object') {
      for (const csvName of Object.keys(newCategories)) {
        categoryIdByName.set(csvName, randomUUID());
      }
    }

    const importId = randomUUID();
    const csvToSystem: Record<string, string> = {};
    for (const [systemField, csvColumn] of Object.entries(columnMapping)) {
      if (csvColumn) {
        csvToSystem[csvColumn as string] = systemField;
      }
    }

    const transactionsToInsert: any[] = [];
    const snapshotsToInsert: any[] = [];
    const transactionMeta: { accountId: string; date: string; amount: string }[] = [];
    const hashOccurrences = new Map<string, number>();
    let recordsSkipped = 0;
    let recordsErrored = 0;

    // Process allRows and encrypt fields in bounded chunks (250 rows/batch)
    const mappedRows: any[] = [];
    const CHUNK_SIZE = 250;

    for (let chunkIdx = 0; chunkIdx < parsed.allRows.length; chunkIdx += CHUNK_SIZE) {
      const chunk = parsed.allRows.slice(chunkIdx, chunkIdx + CHUNK_SIZE);
      const chunkResults = await Promise.all(
        chunk.map(async (row) => {
          try {
            const mapped: Record<string, string> = {};
            for (const [csvCol, value] of Object.entries(row)) {
              const systemField = csvToSystem[csvCol];
              if (systemField) {
                mapped[systemField] = value;
              }
            }

            if (mapped.date) {
              const parsedRowDate = parseDateField(mapped.date, importType === 'account_snapshots' ? snapshotDayOfMonth : undefined);
              if (startDate && parsedRowDate < startDate) {
                return { skipped: true };
              }
              if (endDate && parsedRowDate > endDate) {
                return { skipped: true };
              }
            }

            const csvAccountRef = mapped.account;
            if (!csvAccountRef) {
              return { skipped: true };
            }

            const resolved = accountIdByRef.get(csvAccountRef);
            if (!resolved || resolved === EXCLUDED) {
              return { skipped: true };
            }
            const resolvedAccountId = resolved;
            const resolvedCategoryId = mapped.category ? categoryIdByName.get(mapped.category) : null;

            if (importType === 'transactions') {
              // Parse the raw amount, handling bank conventions like
              // "(1,234.56)", "1234.56-", "1.234,56" (EU), and "1,234.56".
              let parsedAmount = parseAmount(mapped.amount || '');

              if (mapped.type) {
                const resolvedAccountType = accountTypeById.get(resolvedAccountId);
                parsedAmount = determineTransactionSign(parsedAmount, mapped.type, resolvedAccountType);
              }

              const formattedAmount = formatToCents(roundToCents(parsedAmount));
              const dateVal = parseDateField(mapped.date);
              // Reject rows whose date could not be parsed into a valid
              // YYYY-MM-DD calendar date instead of inserting a bad date.
              if (!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) {
                return { errored: true };
              }

              // Normalize text fields before hashing so that trivial
              // differences (whitespace, case) don't defeat deduplication.
              const normPayee = (mapped.payee || '').trim().toLowerCase();
              const normDescription = (mapped.description || '').trim().toLowerCase();
              const normMemo = (mapped.memo || '').trim().toLowerCase();
              const contentHash = createHash('sha256')
                .update(`${resolvedAccountId}|${dateVal}|${formattedAmount}|${normPayee}|${normDescription}|${normMemo}`)
                .digest('hex')
                .substring(0, 32);
              const occ = hashOccurrences.get(contentHash) ?? 0;
              hashOccurrences.set(contentHash, occ + 1);
              const externalId = `imported-${contentHash}#${occ}`;

              const encryptedAmount = await encryptField(formattedAmount, dek);
              const encryptedDescription = await encryptField(mapped.description || '', dek);
              const encryptedPayee = mapped.payee ? await encryptField(mapped.payee, dek) : null;
              const encryptedMemo = mapped.memo ? await encryptField(mapped.memo, dek) : null;
              const encryptedNotes = mapped.notes ? await encryptField(mapped.notes, dek) : null;

              return {
                type: 'transaction',
                data: {
                  userId,
                  accountId: resolvedAccountId,
                  externalId,
                  date: dateVal,
                  amount: encryptedAmount,
                  description: encryptedDescription,
                  payee: encryptedPayee ?? undefined,
                  memo: encryptedMemo ?? undefined,
                  notes: encryptedNotes ?? undefined,
                  categoryId: resolvedCategoryId ?? undefined,
                  source: 'import',
                  isImported: true,
                  importId,
                  reviewed: true,
                },
                // Plain (unencrypted) values used only for post-import
                // duplicate detection — never inserted into the DB.
                meta: {
                  accountId: resolvedAccountId,
                  date: dateVal,
                  amount: formattedAmount,
                },
              };
            } else {
              const rawBalance = parseAmount(mapped.balance || '');
              const roundedBalance = roundToCents(rawBalance);
              const encryptedBalance = await encryptField(formatToCents(roundedBalance), dek);

              const snapshotDate = parseDateField(mapped.date, snapshotDayOfMonth ?? 'end');
              if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) {
                return { errored: true };
              }

              return {
                type: 'snapshot',
                data: {
                  userId,
                  accountId: resolvedAccountId,
                  snapshotDate,
                  balance: encryptedBalance,
                  isImported: true,
                  importId,
                  isSynthetic: false,
                },
              };
            }
          } catch (err) {
            return { errored: true };
          }
        })
      );
      mappedRows.push(...chunkResults);
    }

    for (const res of mappedRows) {
      if (res.skipped) {
        recordsSkipped++;
      } else if (res.errored) {
        recordsErrored++;
      } else if (res.type === 'transaction') {
        transactionsToInsert.push(res.data);
        if (res.meta) transactionMeta.push(res.meta);
      } else if (res.type === 'snapshot') {
        snapshotsToInsert.push(res.data);
      }
    }

    // Compute an accurate "records imported" count by pre-querying which
    // externalIds already exist. Rows that collide with the unique
    // (accountId, externalId) constraint are skipped by onConflictDoNothing,
    // so they should not be counted as imported.
    let existingTxCount = 0;
    if (transactionsToInsert.length > 0) {
      const txExternalIds = Array.from(
        new Set(transactionsToInsert.map((t) => t.externalId))
      );
      // Query in batches to avoid an overly large IN clause.
      const BATCH = 1000;
      for (let i = 0; i < txExternalIds.length; i += BATCH) {
        const batch = txExternalIds.slice(i, i + BATCH);
        const existing = await db
          .select({ externalId: transactions.externalId })
          .from(transactions)
          .where(
            and(
              eq(transactions.userId, userId),
              inArray(transactions.externalId, batch)
            )
          );
        existingTxCount += existing.length;
      }
    }

    const recordsImported =
      (transactionsToInsert.length - existingTxCount) + snapshotsToInsert.length;

    let dataStartDate: string | null = null;
    let dataEndDate: string | null = null;

    const allDates: string[] = [];
    for (const tx of transactionsToInsert) {
      if (tx.date) allDates.push(tx.date);
    }
    for (const snap of snapshotsToInsert) {
      if (snap.snapshotDate) allDates.push(snap.snapshotDate);
    }

    if (allDates.length > 0) {
      allDates.sort();
      dataStartDate = allDates[0];
      dataEndDate = allDates[allDates.length - 1];
    }

    logger.info(`[import/execute] Processing import chunks`, {
      transactionsToInsert: transactionsToInsert.length,
      snapshotsToInsert: snapshotsToInsert.length,
      recordsSkipped,
      recordsErrored,
    });

    await db.transaction(async (tx) => {
      const encryptedFileContent = await encryptField(csvText, dek);

      // Step 1: Create import log entry FIRST so FK constraints on import_id are satisfied
      await tx.insert(importLog).values({
        id: importId,
        userId,
        fileName: body.fileName || 'unknown.csv',
        importType: importType as ImportType,
        status: recordsErrored > 0 && recordsImported > 0 ? 'partial' : recordsErrored > 0 ? 'failed' : 'completed',
        recordsImported,
        recordsSkipped,
        recordsErrored,
        columnMapping,
        accountMapping: Object.fromEntries(accountIdByRef),
        categoryMapping: Object.fromEntries(categoryIdByName),
        startDate: startDate ? parseDateField(startDate) : null,
        endDate: endDate ? parseDateField(endDate) : null,
        dataStartDate,
        dataEndDate,
        fileContent: encryptedFileContent,
      });

      // Step 2: Create any new accounts
      if (newAccounts && typeof newAccounts === 'object') {
        for (const [csvRef, accountData] of Object.entries(newAccounts)) {
          const data = accountData as { name: string; type: string; currency?: string; institution?: string };
          const encryptedName = await encryptField(data.name, dek);
          const encryptedBalance = await encryptField('0', dek);
          const encryptedInstitution = data.institution ? await encryptField(data.institution, dek) : null;
          const newAccountId = accountIdByRef.get(csvRef) as string;

          await tx.insert(accounts).values({
            id: newAccountId,
            userId,
            externalId: 'imported-' + randomUUID(),
            name: encryptedName,
            balance: encryptedBalance,
            type: data.type || 'checking',
            currency: data.currency || 'USD',
            institution: encryptedInstitution ?? undefined,
            connectionId: null,
          });
        }
      }

      // Step 3: Create any new categories (properly encrypted)
      if (newCategories && typeof newCategories === 'object') {
        for (const [csvName, catData] of Object.entries(newCategories)) {
          const data = catData as { name: string; color?: string; isIncome?: boolean; parentId?: string | null };
          const newCategoryId = categoryIdByName.get(csvName) as string;

          await tx.insert(categories).values({
            id: newCategoryId,
            userId,
            name: await encryptField(data.name, dek),
            color: data.color || '#6366f1',
            isIncome: data.isIncome ?? false,
            parentId: data.parentId || null,
          });
        }
      }

      // Step 4: Batch insert transactions or snapshots (chunked to avoid huge queries)
      const CHUNK_SIZE = 500;
      if (transactionsToInsert.length > 0) {
        logger.info(`[import/execute] Inserting transactions chunk`, { count: transactionsToInsert.length, chunkSize: CHUNK_SIZE });
        for (let i = 0; i < transactionsToInsert.length; i += CHUNK_SIZE) {
          const chunk = transactionsToInsert.slice(i, i + CHUNK_SIZE);
          await tx
            .insert(transactions)
            .values(chunk)
            .onConflictDoNothing({ target: [transactions.accountId, transactions.externalId] });
        }
      }

      if (snapshotsToInsert.length > 0) {
        logger.info(`[import/execute] Inserting account snapshots chunk`, { count: snapshotsToInsert.length, chunkSize: CHUNK_SIZE });
        for (let i = 0; i < snapshotsToInsert.length; i += CHUNK_SIZE) {
          const chunk = snapshotsToInsert.slice(i, i + CHUNK_SIZE);
          await tx.insert(accountSnapshots)
            .values(chunk)
            .onConflictDoUpdate({
              target: [accountSnapshots.userId, accountSnapshots.accountId, accountSnapshots.snapshotDate],
              set: {
                balance: sql`EXCLUDED.balance`,
                isImported: sql`EXCLUDED.is_imported`,
                importId: sql`EXCLUDED.import_id`,
                isSynthetic: sql`EXCLUDED.is_synthetic`,
              },
            });
        }
      }
    });

    // Step 4b: Post-import duplicate detection. Flag imported transactions that
    // match an existing NON-imported transaction on (accountId, date, amount) —
    // a strong signal the user re-imported data they already have from bank sync.
    // We scope the lookup to the affected accounts (a bounded set) and match on
    // the plain (accountId, date) columns first, only decrypting amounts for the
    // rows that already match on those two fields.
    let possibleDuplicates = 0;
    if (transactionMeta.length > 0) {
      try {
        const dupKeys = new Set(
          transactionMeta.map((m) => `${m.accountId}|${m.date}|${m.amount}`)
        );
        const affectedTxAccountIds = Array.from(
          new Set(transactionMeta.map((m) => m.accountId))
        );
        const BATCH = 500;
        const matchedKeys = new Set<string>();
        // Bound the lookup to the import's date range so we don't scan (and
        // decrypt) an account's entire bank-synced history.
        const dupDateFilter =
          dataStartDate && dataEndDate
            ? and(gte(transactions.date, dataStartDate), lte(transactions.date, dataEndDate))
            : undefined;
        for (let i = 0; i < affectedTxAccountIds.length; i += BATCH) {
          const batch = affectedTxAccountIds.slice(i, i + BATCH);
          const existing = await db
            .select({
              accountId: transactions.accountId,
              date: transactions.date,
              amount: transactions.amount,
            })
            .from(transactions)
            .where(
              and(
                eq(transactions.userId, userId),
                eq(transactions.isImported, false),
                inArray(transactions.accountId, batch),
                dupDateFilter
              )
            );
          for (const row of existing) {
            const plainAmount = await decryptField(row.amount, dek);
            const key = `${row.accountId}|${row.date}|${plainAmount}`;
            if (dupKeys.has(key)) {
              matchedKeys.add(key);
            }
          }
        }
        possibleDuplicates = matchedKeys.size;
        if (possibleDuplicates > 0) {
          warnings.push(
            `${possibleDuplicates} imported transaction(s) match existing transactions (same account, date, and amount). Review them to avoid double-counting.`
          );
        }
      } catch (dupError) {
        const msg = dupError instanceof Error ? dupError.message : String(dupError);
        logger.warn(`[import/execute] Duplicate detection failed (non-fatal)`, { error: msg });
      }
    }

    // Step 5: Post-import processing (Snapshots and Summary updates)
    try {
      const affectedAccountIds = new Set<string>();
      for (const tx of transactionsToInsert) {
        if (tx.accountId) affectedAccountIds.add(tx.accountId);
      }
      for (const snap of snapshotsToInsert) {
        if (snap.accountId) affectedAccountIds.add(snap.accountId);
      }
      if (newAccounts && typeof newAccounts === 'object') {
        for (const csvRef of Object.keys(newAccounts)) {
          const accId = accountIdByRef.get(csvRef);
          if (accId && accId !== EXCLUDED) {
            affectedAccountIds.add(accId);
          }
        }
      }

      if (affectedAccountIds.size > 0) {
        const todayStr = new Date().toISOString().split('T')[0];
        logger.info(`[import/execute] Regenerating snapshots for affected accounts`, { count: affectedAccountIds.size });
        for (const acctId of affectedAccountIds) {
          const earliestTx = await getEarliestTransactionDate(acctId);
          const fromDateStr = earliestTx || todayStr;
          await generateHistoricalAccountSnapshots(
            acctId,
            userId,
            fromDateStr,
            todayStr,
            dek
          );

          // Sync the main accounts table balance with the latest snapshot balance
          const [latestSnapshot] = await db
            .select({ balance: accountSnapshots.balance })
            .from(accountSnapshots)
            .where(
              and(
                eq(accountSnapshots.accountId, acctId),
                eq(accountSnapshots.userId, userId)
              )
            )
            .orderBy(desc(accountSnapshots.snapshotDate))
            .limit(1);

          if (latestSnapshot) {
            await db
              .update(accounts)
              .set({
                balance: latestSnapshot.balance,
                balanceDate: new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(accounts.id, acctId),
                  eq(accounts.userId, userId)
                )
              );
          }
        }
      }

      // Historically recalculate the daily net worth snapshots table
      await recalculateNetWorthSnapshots(userId, dek);

      // Schedule coalesced summary rebuilds (cash flow, category spending, category income)
      triggerUserSummariesRebuild(userId, dek);
      logger.info(`[import/execute] Snapshots regenerated; summaries rebuild scheduled.`);
    } catch (postImportError) {
      const msg = postImportError instanceof Error ? postImportError.message : String(postImportError);
      logger.error(`[import/execute] Error in post-import snapshot/summary updates`, { error: msg });
      warnings.push(`Post-import snapshot/summary update encountered an issue. You can recalculate snapshots from Settings > Analytics.`);
    }

    if (transactionsToInsert.length > 0) {
      invalidateUserSearchCache(userId);
    }

    return NextResponse.json({
      success: true,
      importId,
      recordsImported,
      recordsSkipped,
      recordsErrored,
      possibleDuplicates,
      status: recordsErrored > 0 && recordsImported > 0 ? 'partial' : recordsErrored > 0 ? 'failed' : 'completed',
      warnings: warnings.length > 0 ? warnings : undefined,
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error(`[import/execute] Import failed`, {
      message: rawMessage,
      error: error instanceof Error ? error.stack : String(error),
    });

    // Classify common Postgres errors into user-friendly messages
    let cleanMessage: string;
    let statusCode = 500;
    if (rawMessage.includes('Failed query:')) {
      if (rawMessage.includes('violates foreign key constraint')) {
        statusCode = 409;
        if (rawMessage.includes('user_id')) {
          cleanMessage = 'Import failed: Your user account reference is invalid. This is a system configuration issue — please contact support.';
        } else if (rawMessage.includes('account_id')) {
          cleanMessage = 'Import failed: Some account references in your CSV don\'t match any existing account. Check your account mapping and try again.';
        } else if (rawMessage.includes('category_id')) {
          cleanMessage = 'Import failed: Some category references in your CSV don\'t match any existing category. Check your category mapping and try again.';
        } else {
          cleanMessage = 'Import failed: A reference in your data is invalid. Make sure all accounts and categories are properly mapped.';
        }
      } else if (rawMessage.includes('violates unique constraint') || rawMessage.includes('duplicate key')) {
        statusCode = 409;
        cleanMessage = 'Import failed: Duplicate records detected. Some of these transactions may have already been imported. Check for duplicates in your CSV.';
      } else if (rawMessage.includes('invalid input syntax for type date') || rawMessage.includes('date/time')) {
        statusCode = 400;
        cleanMessage = 'Import failed: Some dates in your CSV could not be understood. Make sure dates are in a supported format (e.g. "May 23, 2026" or "YYYY-MM-DD").';
      } else if (rawMessage.includes('invalid input syntax for type uuid')) {
        statusCode = 400;
        cleanMessage = 'Import failed: A UUID value in your data is invalid. This may indicate a corrupt account or category reference.';
      } else {
        cleanMessage = 'Import failed: A database error occurred. Check that all required columns are mapped and your CSV data is valid.';
      }
    } else {
      cleanMessage = 'Import failed: An unexpected error occurred while processing records. Please check your data and try again.';
    }

    return NextResponse.json(
      { error: 'import_failed', message: cleanMessage },
      { status: statusCode }
    );
  }
}
