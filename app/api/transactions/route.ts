import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getDb } from "@/lib/db";
import {
  transactions,
  accounts,
  categories,
  userSettings,
  transactionTags,
  tags,
  accountTags,
} from "@/lib/db/schema";
import {
  eq,
  and,
  or,
  sql,
  gte,
  lte,
  desc,
  asc,
  inArray,
  notInArray,
  isNull,
  isNotNull,
  ne,
} from "drizzle-orm";
import {
  TransactionFilterSchema,
  BulkPatchTransactionSchema,
  BulkDeleteTransactionSchema,
  CreateTransactionSchema,
} from "@/lib/validations/transaction";
import { logger } from "@/lib/logger";
import { getSessionDEK } from "@/lib/crypto-context";
import { getAccountGroupTypes } from "@/lib/constants/account-types";
import { decryptField, encryptField, encryptRow, decryptRow, decryptRows } from "@/lib/crypto";
import { sanitizeText } from "@/lib/utils/sanitize";
import { roundToCents } from "@/lib/utils/format";
import {
  triggerUserSummariesRebuild,
  updateCategorySpendingSummaries,
  updateCategoryIncomeSummaries,
  updateMonthlyCashFlowSummaries,
} from "@/lib/services/sync";
import { getSearchMatchingTransactionIds, invalidateUserSearchCache } from "@/lib/services/search-cache";
import { invalidateUserServerCache } from "@/lib/server-cache";

function buildAccountVisibilityCondition(paystubEnabled: boolean) {
  if (paystubEnabled) {
    return or(
      and(
        eq(accounts.isHidden, false),
        eq(accounts.isExcludedFromNetWorth, false),
      ),
      eq(accounts.type, "paystub"),
    );
  }
  return and(
    eq(accounts.isHidden, false),
    eq(accounts.isExcludedFromNetWorth, false),
    ne(accounts.type, "paystub"),
  );
}

function matchesTransactionTypeFilter(
  typeFilter: string | undefined,
  decryptedAmt: number,
  categoryIsIncome?: boolean | null,
  categoryType?: string | null,
): boolean {
  if (!typeFilter) return true;
  if (typeFilter === "income") {
    if (categoryType === "transfer") return false;
    if (categoryType === "compound") return decryptedAmt > 0;
    return categoryIsIncome === true || (categoryIsIncome == null && decryptedAmt > 0);
  }
  if (typeFilter === "expense") {
    if (categoryType === "transfer") return false;
    if (categoryType === "compound") return decryptedAmt < 0;
    return categoryIsIncome === false || (categoryIsIncome == null && decryptedAmt < 0);
  }
  return true;
}

const UNCATEGORIZED_CATEGORY_IDS = new Set([
  "uncategorized",
  "uncategorized_income",
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildTransactionDateConditions(
  startDate?: string,
  endDate?: string,
  dateBasis?: "transaction" | "accounting" | string,
) {
  if (!startDate && !endDate) return [];
  if (dateBasis === "accounting") {
    const startYm = startDate ? startDate.slice(0, 7) : undefined;
    const endYm = endDate ? endDate.slice(0, 7) : undefined;
    const accountingBounds = [
      isNotNull(transactions.accountingMonth),
      ...(startYm ? [gte(transactions.accountingMonth, startYm)] : []),
      ...(endYm ? [lte(transactions.accountingMonth, endYm)] : []),
    ];
    const fallbackBounds = [
      isNull(transactions.accountingMonth),
      ...(startDate ? [gte(transactions.date, startDate)] : []),
      ...(endDate ? [lte(transactions.date, endDate)] : []),
    ];
    return [or(and(...accountingBounds), and(...fallbackBounds))!];
  }
  const conditions = [];
  if (startDate) conditions.push(gte(transactions.date, startDate));
  if (endDate) conditions.push(lte(transactions.date, endDate));
  return conditions;
}

function parseCommaSeparatedIds(value?: string) {
  return value
    ? value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : [];
}

function buildCategoryConditions(
  categoryId?: string,
  categoryIds?: string,
  excludeCategoryIds?: string,
) {
  if (categoryIds) {
    const ids = parseCommaSeparatedIds(categoryIds);
    if (ids.length === 0) return [];

    const includesUncategorized = ids.some((id) =>
      UNCATEGORIZED_CATEGORY_IDS.has(id),
    );
    const validCategoryIds = ids.filter((id) => UUID_PATTERN.test(id));

    if (includesUncategorized && validCategoryIds.length > 0) {
      const db = getDb();
      return [
        or(
          isNull(transactions.categoryId),
          inArray(transactions.categoryId, validCategoryIds),
          inArray(
            transactions.categoryId,
            db
              .select({ id: categories.id })
              .from(categories)
              .where(
                or(
                  inArray(categories.parentId, validCategoryIds),
                  inArray(categories.expenseParentId, validCategoryIds),
                )
              )
          ),
          inArray(
            transactions.id,
            db
              .select({ parentId: transactions.parentId })
              .from(transactions)
              .where(
                and(
                  or(
                    inArray(transactions.categoryId, validCategoryIds),
                    inArray(
                      transactions.categoryId,
                      db
                        .select({ id: categories.id })
                        .from(categories)
                        .where(
                          or(
                            inArray(categories.parentId, validCategoryIds),
                            inArray(categories.expenseParentId, validCategoryIds),
                          )
                        )
                    )
                  ),
                  isNotNull(transactions.parentId)
                )
              )
          ),
        ),
      ];
    }

    if (includesUncategorized) {
      return [isNull(transactions.categoryId)];
    }

    if (validCategoryIds.length > 0) {
      const db = getDb();
      return [
        or(
          inArray(transactions.categoryId, validCategoryIds),
          inArray(
            transactions.categoryId,
            db
              .select({ id: categories.id })
              .from(categories)
              .where(
                or(
                  inArray(categories.parentId, validCategoryIds),
                  inArray(categories.expenseParentId, validCategoryIds),
                )
              )
          ),
          inArray(
            transactions.id,
            db
              .select({ parentId: transactions.parentId })
              .from(transactions)
              .where(
                and(
                  or(
                    inArray(transactions.categoryId, validCategoryIds),
                    inArray(
                      transactions.categoryId,
                      db
                        .select({ id: categories.id })
                        .from(categories)
                        .where(
                          or(
                            inArray(categories.parentId, validCategoryIds),
                            inArray(categories.expenseParentId, validCategoryIds),
                          )
                        )
                    )
                  ),
                  isNotNull(transactions.parentId)
                )
              )
          )
        )
      ];
    }

    return [sql`false`];
  }

  if (categoryId) {
    if (UNCATEGORIZED_CATEGORY_IDS.has(categoryId)) {
      return [isNull(transactions.categoryId)];
    }

    if (UUID_PATTERN.test(categoryId)) {
      const db = getDb();
      return [
        or(
          eq(transactions.categoryId, categoryId),
          inArray(
            transactions.categoryId,
            db
              .select({ id: categories.id })
              .from(categories)
              .where(
                or(
                  eq(categories.parentId, categoryId),
                  eq(categories.expenseParentId, categoryId),
                )
              )
          ),
          inArray(
            transactions.id,
            db
              .select({ parentId: transactions.parentId })
              .from(transactions)
              .where(
                and(
                  or(
                    eq(transactions.categoryId, categoryId),
                    inArray(
                      transactions.categoryId,
                      db
                        .select({ id: categories.id })
                        .from(categories)
                        .where(
                          or(
                            eq(categories.parentId, categoryId),
                            eq(categories.expenseParentId, categoryId),
                          )
                        )
                    )
                  ),
                  isNotNull(transactions.parentId)
                )
              )
          )
        )
      ];
    }

    return [sql`false`];
  }

  if (excludeCategoryIds) {
    const ids = parseCommaSeparatedIds(excludeCategoryIds);
    const validIds = ids.filter((id) => UUID_PATTERN.test(id));
    if (validIds.length > 0) {
      return [
        and(
          or(
            isNull(transactions.categoryId),
            notInArray(transactions.categoryId, validIds),
          ),
          notInArray(
            transactions.id,
            getDb()
              .select({ parentId: transactions.parentId })
              .from(transactions)
              .where(
                and(
                  inArray(transactions.categoryId, validIds),
                  isNotNull(transactions.parentId)
                )
              )
          )
        )
      ];
    }
  }

  return [];
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: "unauthenticated", message: "Authentication required" },
      { status: 401 },
    );
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { searchParams } = new URL(request.url);

  const parsed = TransactionFilterSchema.safeParse({
    accountId: searchParams.get("accountId") ?? undefined,
    accountIds: searchParams.get("accountIds") ?? undefined,
    accountTypes:
      searchParams.get("accountTypes") ??
      searchParams.get("accountType") ??
      (searchParams.get("accountGroup")
        ? getAccountGroupTypes(searchParams.get("accountGroup")!).join(",")
        : undefined),
    accountGroup: searchParams.get("accountGroup") ?? undefined,
    startDate: searchParams.get("startDate") ?? undefined,
    endDate: searchParams.get("endDate") ?? undefined,
    dateBasis: searchParams.get("dateBasis") ?? undefined,
    categoryId: searchParams.get("categoryId") ?? undefined,
    categoryIds: searchParams.get("categoryIds") ?? undefined,
    excludeCategoryIds: searchParams.get("excludeCategoryIds") ?? undefined,
    tagId: searchParams.get("tagId") ?? undefined,
    tagIds: searchParams.get("tagIds") ?? undefined,
    excludeTagId: searchParams.get("excludeTagId") ?? undefined,
    excludeTagIds: searchParams.get("excludeTagIds") ?? undefined,
    accountTagIds: searchParams.get("accountTagIds") ?? undefined,
    search: searchParams.get("search") ?? undefined,
    type: searchParams.get("type") ?? undefined,
    pending: searchParams.get("pending") ?? undefined,
    reviewed: searchParams.get("reviewed") ?? undefined,
    categorizedByAi: searchParams.get("categorizedByAi") ?? undefined,
    ignored: searchParams.get("ignored") ?? undefined,
    minAmount: searchParams.get("minAmount") ?? undefined,
    maxAmount: searchParams.get("maxAmount") ?? undefined,
    limit: parseInt(searchParams.get("limit") ?? "50", 10),
    offset: parseInt(searchParams.get("offset") ?? "0", 10),
    sort: searchParams.get("sort") ?? "date",
    order: searchParams.get("order") ?? "desc",
    totalAmountOnly:
      searchParams.get("totalAmountOnly") === "true" ? true : undefined,
  });

  if (!parsed.success) {
    logger.warn("Transaction query validation failed", {
      errors: parsed.error.flatten().fieldErrors,
    });
    return NextResponse.json(
      {
        error: "validation_error",
        message: "Invalid query parameters",
        details: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  const filters = parsed.data;

  // Fetch user settings to respect imported data toggles
  const userSettingsList = await getDb()
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  const userSetting = userSettingsList[0];
  const rawShowImported = userSetting?.showImportedData;
  const importSettings = {
    global: true,
    netWorth: true,
    realEstate: true,
    cashFlowProjections: true,
    ...(typeof rawShowImported === "object" && rawShowImported !== null
      ? rawShowImported
      : {}),
  } as Record<string, boolean>;

  const isImportTransactionsEnabled =
    importSettings.global !== false &&
    importSettings.cashFlowProjections !== false;
  const isPaystubEnabled = userSetting?.paystubEnabled ?? false;

  logger.info("Fetching transactions", {
    accountId: filters.accountId,
    categoryId: filters.categoryId,
    search: filters.search,
    startDate: filters.startDate,
    endDate: filters.endDate,
    limit: filters.limit,
    offset: filters.offset,
    totalAmountOnly: filters.totalAmountOnly,
  });

  // Build where clause (excluding encrypted field filters — applied in memory).
  // Hidden and excluded accounts are global exclusions for user-facing data.
  const whereConditions = [
    eq(transactions.userId, userId),
    buildAccountVisibilityCondition(isPaystubEnabled),
    eq(transactions.deleted, false),
  ];

  if (!isPaystubEnabled) {
    whereConditions.push(ne(transactions.source, "paystub"));
  }

  if (filters.totalAmountOnly) {
    if (filters.ignored !== undefined) {
      whereConditions.push(eq(transactions.ignored, filters.ignored));
      whereConditions.push(isNull(transactions.parentId));
    } else {
      // Include non-ignored transactions; allows active child splits (which have parentId != null and ignored = false)
      // to be included in ledger total amounts in place of their ignored parent.
      whereConditions.push(eq(transactions.ignored, false));
    }
  } else {
    whereConditions.push(isNull(transactions.parentId));
    if (filters.ignored !== undefined) {
      whereConditions.push(eq(transactions.ignored, filters.ignored));
    }
  }

  if (filters.search) {
    const matchingSearchIds = await getSearchMatchingTransactionIds(userId, dek, filters.search);
    if (matchingSearchIds.size === 0) {
      if (filters.idsOnly) {
        return NextResponse.json({ ids: [] });
      }
      if (filters.totalAmountOnly) {
        return NextResponse.json({ totalAmount: 0 });
      }
      return NextResponse.json({
        data: [],
        total: 0,
        totalAmount: 0,
        limit: filters.limit,
        offset: filters.offset,
      });
    }
    whereConditions.push(inArray(transactions.id, Array.from(matchingSearchIds)));
  }

  if (!isImportTransactionsEnabled) {
    whereConditions.push(eq(transactions.isImported, false));
  }

  if (filters.accountIds) {
    const ids = filters.accountIds
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (ids.length > 0) {
      whereConditions.push(inArray(transactions.accountId, ids));
    }
  } else if (filters.accountId) {
    whereConditions.push(eq(transactions.accountId, filters.accountId));
  }
  if (filters.accountTypes) {
    const types = filters.accountTypes
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (types.length > 0) {
      whereConditions.push(inArray(sql`lower(${accounts.type})`, types));
    }
  }
  whereConditions.push(
    ...buildTransactionDateConditions(
      filters.startDate,
      filters.endDate,
      filters.dateBasis,
    ),
  );
  if (filters.pending !== undefined) {
    whereConditions.push(eq(transactions.pending, filters.pending));
  }
  if (filters.reviewed !== undefined) {
    whereConditions.push(eq(transactions.reviewed, filters.reviewed));
  }
  if (filters.categorizedByAi !== undefined) {
    whereConditions.push(
      eq(transactions.categorizedByAi, filters.categorizedByAi),
    );
  }

  // Handle tag filter — resolve to matching transaction IDs via join
  if (filters.tagIds) {
    const tagIdList = filters.tagIds.split(',').map((id) => id.trim()).filter(Boolean);
    if (tagIdList.length > 0) {
      const taggedTxIds = await getDb()
        .select({ transactionId: transactionTags.transactionId })
        .from(transactionTags)
        .where(inArray(transactionTags.tagId, tagIdList));
      const txIds = taggedTxIds.map((r) => r.transactionId);
      if (txIds.length > 0) {
        const childTxnsWithTags = await getDb()
          .select({ parentId: transactions.parentId })
          .from(transactions)
          .where(and(inArray(transactions.id, txIds), isNotNull(transactions.parentId)));
        const parentIds = childTxnsWithTags.map(c => c.parentId).filter(Boolean) as string[];
        const allMatchedIds = Array.from(new Set([...txIds, ...parentIds]));
        whereConditions.push(inArray(transactions.id, allMatchedIds));
      } else {
        // No transactions match these tags — return empty
        whereConditions.push(sql`false`);
      }
    }
  } else if (filters.tagId) {
    const taggedTxIds = await getDb()
      .select({ transactionId: transactionTags.transactionId })
      .from(transactionTags)
      .where(eq(transactionTags.tagId, filters.tagId));
    const txIds = taggedTxIds.map((r) => r.transactionId);
    if (txIds.length > 0) {
      const childTxnsWithTags = await getDb()
        .select({ parentId: transactions.parentId })
        .from(transactions)
        .where(and(inArray(transactions.id, txIds), isNotNull(transactions.parentId)));
      const parentIds = childTxnsWithTags.map(c => c.parentId).filter(Boolean) as string[];
      const allMatchedIds = Array.from(new Set([...txIds, ...parentIds]));
      whereConditions.push(inArray(transactions.id, allMatchedIds));
    } else {
      whereConditions.push(sql`false`);
    }
  }

  // Handle exclude tag filter — resolve to matching transaction IDs via join and exclude them.
  // Direct-match only: a tagged transaction's split parent/children are NOT
  // excluded — only the exact rows carrying the tag.
  if (filters.excludeTagIds || filters.excludeTagId) {
    const rawExclude = filters.excludeTagIds || filters.excludeTagId || '';
    const excludeTagIdList = rawExclude.split(',').map((id) => id.trim()).filter(Boolean);
    if (excludeTagIdList.length > 0) {
      const taggedTxIds = await getDb()
        .select({ transactionId: transactionTags.transactionId })
        .from(transactionTags)
        .where(inArray(transactionTags.tagId, excludeTagIdList));
      const txIds = taggedTxIds.map((r) => r.transactionId).filter(Boolean);
      if (txIds.length > 0) {
        whereConditions.push(notInArray(transactions.id, txIds));
      }
    }
  }

  // Handle account tag filter — resolve to matching account IDs via join
  if (filters.accountTagIds) {
    const tagIdList = filters.accountTagIds.split(',').map((id) => id.trim()).filter(Boolean);
    if (tagIdList.length > 0) {
      const taggedAcctIds = await getDb()
        .select({ accountId: accountTags.accountId })
        .from(accountTags)
        .where(inArray(accountTags.tagId, tagIdList));
      const acctIds = taggedAcctIds.map((r) => r.accountId);
      if (acctIds.length > 0) {
        whereConditions.push(inArray(transactions.accountId, acctIds));
      } else {
        whereConditions.push(sql`false`);
      }
    }
  }

  // Handle category filter
  whereConditions.push(
    ...buildCategoryConditions(filters.categoryId, filters.categoryIds, filters.excludeCategoryIds),
  );

  if (filters.idsOnly) {
    const hasEncryptedFilters = !!(
      filters.minAmount !== undefined ||
      filters.maxAmount !== undefined ||
      filters.type !== undefined
    );

    if (!hasEncryptedFilters) {
      const result = await getDb()
        .select({ id: transactions.id })
        .from(transactions)
        .leftJoin(accounts, eq(transactions.accountId, accounts.id))
        .where(and(...whereConditions));
      return NextResponse.json({ ids: result.map((r) => r.id) });
    }

    let query = getDb()
      .select({
        id: transactions.id,
        amount: transactions.amount,
        description: transactions.description,
        payee: transactions.payee,
        notes: transactions.notes,
        categoryName: categories.name,
        categoryType: categories.categoryType,
        categoryIsIncome: categories.isIncome,
        accountName: accounts.name,
      })
      .from(transactions)
      .leftJoin(accounts, eq(transactions.accountId, accounts.id))
      .leftJoin(categories, eq(transactions.categoryId, categories.id));

    const result = await query.where(and(...whereConditions));

    let filtered = await Promise.all(
      result.map(async (row: any) => {
        const decryptedAmt =
          parseFloat(await decryptField(row.amount, dek)) || 0;
        const amount = Math.abs(decryptedAmt);
        let matchesSearch = true;
        if (filters.search) {
          const q = filters.search.toLowerCase();
          const descDec = (
            await decryptField(row.description, dek)
          ).toLowerCase();
          const payeeDec = row.payee
            ? (await decryptField(row.payee, dek)).toLowerCase()
            : "";
          const notesDec = row.notes
            ? (await decryptField(row.notes, dek)).toLowerCase()
            : "";
          const catDec = row.categoryName
            ? (await decryptField(row.categoryName, dek)).toLowerCase()
            : "";
          const accDec = row.accountName
            ? (await decryptField(row.accountName, dek)).toLowerCase()
            : "";
          const amountDec = decryptedAmt.toString();
          const absAmountDec = amount.toString();
          matchesSearch =
            descDec.includes(q) ||
            payeeDec.includes(q) ||
            notesDec.includes(q) ||
            catDec.includes(q) ||
            accDec.includes(q) ||
            amountDec.includes(q) ||
            absAmountDec.includes(q);
        }
        const matchesType = matchesTransactionTypeFilter(
          filters.type,
          decryptedAmt,
          row.categoryIsIncome,
          row.categoryType,
        );
        return { id: row.id, amount, matchesSearch, matchesType, categoryType: row.categoryType };
      }),
    );

    if (filters.search) {
      filtered = filtered.filter((f) => f.matchesSearch);
    }
    if (filters.type) {
      filtered = filtered.filter((f) => f.matchesType);
    }
    if (filters.minAmount !== undefined) {
      filtered = filtered.filter((f) => f.amount >= filters.minAmount!);
    }
    if (filters.maxAmount !== undefined) {
      filtered = filtered.filter((f) => f.amount <= filters.maxAmount!);
    }

    return NextResponse.json({ ids: filtered.map((f) => f.id) });
  }

  // Optimized path for calculating total amount of matching transactions (Option A)
  if (filters.totalAmountOnly) {
    const selectFields: any = { amount: transactions.amount };
    if (filters.search || filters.type) {
      selectFields.description = transactions.description;
      selectFields.payee = transactions.payee;
      selectFields.notes = transactions.notes;
      selectFields.categoryName = categories.name;
      selectFields.categoryType = categories.categoryType;
      selectFields.categoryIsIncome = categories.isIncome;
      selectFields.accountName = accounts.name;
    }

    let query = getDb()
      .select(selectFields)
      .from(transactions)
      .leftJoin(accounts, eq(transactions.accountId, accounts.id));

    if (filters.search || filters.type) {
      query = query.leftJoin(
        categories,
        eq(transactions.categoryId, categories.id),
      ) as any;
    }

    const result = await query.where(and(...whereConditions));

    let filtered = await Promise.all(
      result.map(async (row: any) => {
        const decryptedAmt =
          parseFloat(await decryptField(row.amount, dek)) || 0;
        const amount = Math.abs(decryptedAmt);
        let matchesSearch = true;
        if (filters.search) {
          const q = filters.search.toLowerCase();
          const descDec = (
            await decryptField(row.description, dek)
          ).toLowerCase();
          const payeeDec = row.payee
            ? (await decryptField(row.payee, dek)).toLowerCase()
            : "";
          const notesDec = row.notes
            ? (await decryptField(row.notes, dek)).toLowerCase()
            : "";
          const catDec = row.categoryName
            ? (await decryptField(row.categoryName, dek)).toLowerCase()
            : "";
          const accDec = row.accountName
            ? (await decryptField(row.accountName, dek)).toLowerCase()
            : "";
          const amountDec = decryptedAmt.toString();
          const absAmountDec = amount.toString();
          matchesSearch =
            descDec.includes(q) ||
            payeeDec.includes(q) ||
            notesDec.includes(q) ||
            catDec.includes(q) ||
            accDec.includes(q) ||
            amountDec.includes(q) ||
            absAmountDec.includes(q);
        }
        const matchesType = matchesTransactionTypeFilter(
          filters.type,
          decryptedAmt,
          row.categoryIsIncome,
          row.categoryType,
        );
        return { amount, signedAmount: decryptedAmt, matchesSearch, matchesType };
      }),
    );

    if (filters.search) {
      filtered = filtered.filter((f) => f.matchesSearch);
    }
    if (filters.type) {
      filtered = filtered.filter((f) => f.matchesType);
    }
    if (filters.minAmount !== undefined) {
      filtered = filtered.filter((f) => f.amount >= filters.minAmount!);
    }
    if (filters.maxAmount !== undefined) {
      filtered = filtered.filter((f) => f.amount <= filters.maxAmount!);
    }

    const totalAmount = roundToCents(filtered.reduce((sum, f) => sum + f.signedAmount, 0));
    return NextResponse.json({ totalAmount });
  }

  const hasEncryptedFilters = !!(
    filters.minAmount !== undefined ||
    filters.maxAmount !== undefined ||
    filters.type !== undefined
  );
  const isEncryptedSort =
    filters.sort === "amount" ||
    filters.sort === "description";

  // If we can paginate in the database, do so! (Massive speedup for page loads/nav)
  if (!hasEncryptedFilters && !isEncryptedSort) {
    // Get total count for SQL path
    const [totalRow] = await getDb()
      .select({ count: sql<number>`count(*)` })
      .from(transactions)
      .leftJoin(accounts, eq(transactions.accountId, accounts.id))
      .where(and(...whereConditions))
      .limit(1);

    const totalBeforeFilters = totalRow?.count ?? 0;
    let orderByClause;
    if (filters.sort === "date") {
      orderByClause =
        filters.order === "asc"
          ? asc(transactions.date)
          : desc(transactions.date);
    } else if (filters.sort === "postedDate") {
      orderByClause =
        filters.order === "asc"
          ? asc(transactions.postedDate)
          : desc(transactions.postedDate);
    } else if (filters.sort === "ai") {
      orderByClause =
        filters.order === "asc"
          ? asc(transactions.categorizedByAi)
          : desc(transactions.categorizedByAi);
    } else if (filters.sort === "account") {
      orderByClause =
        filters.order === "asc"
          ? asc(accounts.displayOrder)
          : desc(accounts.displayOrder);
    } else if (filters.sort === "accountType") {
      orderByClause =
        filters.order === "asc"
          ? asc(accounts.type)
          : desc(accounts.type);
    } else if (filters.sort === "category") {
      orderByClause =
        filters.order === "asc"
          ? asc(categories.displayOrder)
          : desc(categories.displayOrder);
    } else {
      orderByClause = desc(transactions.date);
    }

    const result = await getDb()
      .select({
        transaction: transactions,
        account: {
          name: accounts.name,
          type: accounts.type,
        },
        category: {
          id: categories.id,
          name: categories.name,
          color: categories.color,
          isIncome: categories.isIncome,
          categoryType: categories.categoryType,
        },
      })
      .from(transactions)
      .leftJoin(accounts, eq(transactions.accountId, accounts.id))
      .leftJoin(categories, eq(transactions.categoryId, categories.id))
      .where(and(...whereConditions))
      .orderBy(orderByClause, desc(transactions.date))
      .limit(filters.limit)
      .offset(filters.offset);

    // Decrypt only the sliced paginated records (exactly 50 items)
    const decryptedTxns = await Promise.all(
      result.map(async (row) => {
        const tx = await decryptRow("transactions", row.transaction, dek);
        let accountName: string | null = null;
        if (row.account?.name) {
          accountName = await decryptField(row.account.name, dek);
        }
        let category = row.category;
        if (category?.name) {
          category = {
            ...category,
            name: await decryptField(category.name, dek),
          };
        }
        return { ...tx, accountName, accountType: row.account?.type, category };
      }),
    );

    // Batch fetch tags for this page of transactions
    const txIds = decryptedTxns.map((t: any) => t.id);
    const tagRows = txIds.length > 0
      ? await getDb()
          .select({
            transactionId: transactionTags.transactionId,
            tagId: tags.id,
            tagName: tags.name,
            tagColor: tags.color,
          })
          .from(transactionTags)
          .leftJoin(tags, eq(transactionTags.tagId, tags.id))
          .where(inArray(transactionTags.transactionId, txIds))
      : [];

    // Decrypt tag names and build a map
    const tagsByTxId = new Map<string, any[]>();
    for (const row of tagRows) {
      const name = row.tagName ? await decryptField(row.tagName, dek) : '';
      const tag = { id: row.tagId, name, color: row.tagColor };
      const existing = tagsByTxId.get(row.transactionId) ?? [];
      existing.push(tag);
      tagsByTxId.set(row.transactionId, existing);
    }

    // Batch fetch account tags for the accounts involved in these transactions
    const accountIds = Array.from(new Set(decryptedTxns.map((t: any) => t.accountId).filter(Boolean)));
    const accountTagRows = accountIds.length > 0
      ? await getDb()
          .select({
            accountId: accountTags.accountId,
            tagId: tags.id,
            tagName: tags.name,
            tagColor: tags.color,
          })
          .from(accountTags)
          .leftJoin(tags, eq(accountTags.tagId, tags.id))
          .where(inArray(accountTags.accountId, accountIds))
      : [];

    const accountTagsByAcctId = new Map<string, any[]>();
    for (const row of accountTagRows) {
      const name = row.tagName ? await decryptField(row.tagName, dek) : '';
      const tag = { id: row.tagId, name, color: row.tagColor };
      const existing = accountTagsByAcctId.get(row.accountId) ?? [];
      existing.push(tag);
      accountTagsByAcctId.set(row.accountId, existing);
    }

    const txnsWithTags = decryptedTxns.map((tx: any) => ({
      ...tx,
      tags: tagsByTxId.get(tx.id) ?? [],
      accountTags: accountTagsByAcctId.get(tx.accountId) ?? [],
    }));

    logger.info("Transactions fetched (SQL Paginated)", {
      total: totalBeforeFilters,
      returned: txnsWithTags.length,
    });
    const excludeTagIdsList = (filters.excludeTagIds || filters.excludeTagId)
      ? (filters.excludeTagIds || filters.excludeTagId || '').split(',').map((id) => id.trim()).filter(Boolean)
      : [];

    return NextResponse.json({
      data: await attachSplits(txnsWithTags, dek, excludeTagIdsList),
      total: totalBeforeFilters,
      totalAmount: null, // calculated lazily by client
      limit: filters.limit,
      offset: filters.offset,
    });
  }

  // Fallback path: fetch all matching rows (we need to decrypt before filtering/sorting by encrypted fields)
  const result = await getDb()
    .select({
      transaction: transactions,
      account: {
        name: accounts.name,
        type: accounts.type,
      },
      category: {
        id: categories.id,
        name: categories.name,
        color: categories.color,
        isIncome: categories.isIncome,
        categoryType: categories.categoryType,
      },
    })
    .from(transactions)
    .leftJoin(accounts, eq(transactions.accountId, accounts.id))
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(and(...whereConditions))
    .orderBy(desc(transactions.date));

  // Decrypt all transactions
  const decryptedTxns = await Promise.all(
    result.map(async (row) => {
      const tx = await decryptRow("transactions", row.transaction, dek);
      let accountName: string | null = null;
      if (row.account?.name) {
        accountName = await decryptField(row.account.name, dek);
      }
      let category = row.category;
      if (category?.name) {
        category = {
          ...category,
          name: await decryptField(category.name, dek),
        };
      }
      return { ...tx, accountName, accountType: row.account?.type, category };
    }),
  );

  // Apply search filter in memory
  let filtered = decryptedTxns;
  if (filters.search) {
    const q = filters.search.toLowerCase();
    filtered = filtered.filter((t: any) => {
      const amountDec = String(t.amount ?? "");
      const absAmountDec = String(Math.abs(parseFloat(t.amount) || 0));
      return (
        (String(t.description ?? "").toLowerCase().includes(q)) ||
        (String(t.payee ?? "").toLowerCase().includes(q)) ||
        (String(t.notes ?? "").toLowerCase().includes(q)) ||
        (String(t.category?.name ?? "").toLowerCase().includes(q)) ||
        (String(t.accountName ?? "").toLowerCase().includes(q)) ||
        amountDec.includes(q) ||
        absAmountDec.includes(q)
      );
    });
  }

  // Apply type filter in memory using canonical helper
  if (filters.type) {
    filtered = filtered.filter((t: any) =>
      matchesTransactionTypeFilter(
        filters.type,
        parseFloat(t.amount) || 0,
        t.category?.isIncome,
        t.category?.categoryType,
      )
    );
  }

  // Apply amount filters in memory
  if (filters.minAmount !== undefined) {
    filtered = filtered.filter(
      (t: any) => Math.abs(parseFloat(t.amount) || 0) >= filters.minAmount!,
    );
  }
  if (filters.maxAmount !== undefined) {
    filtered = filtered.filter(
      (t: any) => Math.abs(parseFloat(t.amount) || 0) <= filters.maxAmount!,
    );
  }

  // Sort in memory
  filtered.sort((a: any, b: any) => {
    let aVal: any;
    let bVal: any;

    switch (filters.sort) {
      case "amount":
        aVal = Math.abs(parseFloat(a.amount) || 0);
        bVal = Math.abs(parseFloat(b.amount) || 0);
        break;
      case "description":
        aVal = String(a.description ?? "").toLowerCase();
        bVal = String(b.description ?? "").toLowerCase();
        break;
      case "account":
        aVal = String(a.accountName ?? "").toLowerCase();
        bVal = String(b.accountName ?? "").toLowerCase();
        break;
      case "accountType":
        aVal = String(a.accountType ?? "").toLowerCase();
        bVal = String(b.accountType ?? "").toLowerCase();
        break;
      case "category":
        aVal = String(a.category?.name ?? "").toLowerCase();
        bVal = String(b.category?.name ?? "").toLowerCase();
        break;
      case "postedDate":
        aVal = a.postedDate ? new Date(a.postedDate).getTime() : 0;
        bVal = b.postedDate ? new Date(b.postedDate).getTime() : 0;
        break;
      case "ai":
        aVal = a.categorizedByAi ? 1 : 0;
        bVal = b.categorizedByAi ? 1 : 0;
        break;
      case "date":
      default:
        aVal = a.date ? new Date(a.date).getTime() : 0;
        bVal = b.date ? new Date(b.date).getTime() : 0;
        break;
    }

    if (aVal === bVal) {
      return a.id > b.id ? 1 : -1;
    }

    if (filters.order === "asc") {
      return aVal > bVal ? 1 : -1;
    } else {
      return aVal < bVal ? 1 : -1;
    }
  });

  const total = filtered.length;
  const totalAmount = roundToCents(
    filtered.reduce(
      (sum: number, t: any) => sum + (parseFloat(t.amount) || 0),
      0,
    )
  );

  // Paginate
  const sliced = filtered.slice(filters.offset, filters.offset + filters.limit);

  // Batch fetch tags for this page
  const slicedIds = sliced.map((t: any) => t.id);
  const sliceTagRows = slicedIds.length > 0
    ? await getDb()
        .select({
          transactionId: transactionTags.transactionId,
          tagId: tags.id,
          tagName: tags.name,
          tagColor: tags.color,
        })
        .from(transactionTags)
        .leftJoin(tags, eq(transactionTags.tagId, tags.id))
        .where(inArray(transactionTags.transactionId, slicedIds))
    : [];

  const sliceTagsByTxId = new Map<string, any[]>();
  for (const row of sliceTagRows) {
    const name = row.tagName ? await decryptField(row.tagName, dek) : '';
    const tag = { id: row.tagId, name, color: row.tagColor };
    const existing = sliceTagsByTxId.get(row.transactionId) ?? [];
    existing.push(tag);
    sliceTagsByTxId.set(row.transactionId, existing);
  }

  // Batch fetch account tags for the accounts involved in these transactions
  const sliceAccountIds = Array.from(new Set(sliced.map((t: any) => t.accountId).filter(Boolean)));
  const sliceAccountTagRows = sliceAccountIds.length > 0
    ? await getDb()
        .select({
          accountId: accountTags.accountId,
          tagId: tags.id,
          tagName: tags.name,
          tagColor: tags.color,
        })
        .from(accountTags)
        .leftJoin(tags, eq(accountTags.tagId, tags.id))
        .where(inArray(accountTags.accountId, sliceAccountIds))
    : [];

  const sliceAccountTagsByAcctId = new Map<string, any[]>();
  for (const row of sliceAccountTagRows) {
    const name = row.tagName ? await decryptField(row.tagName, dek) : '';
    const tag = { id: row.tagId, name, color: row.tagColor };
    const existing = sliceAccountTagsByAcctId.get(row.accountId) ?? [];
    existing.push(tag);
    sliceAccountTagsByAcctId.set(row.accountId, existing);
  }

  const slicedWithTags = sliced.map((tx: any) => ({
    ...tx,
    tags: sliceTagsByTxId.get(tx.id) ?? [],
    accountTags: sliceAccountTagsByAcctId.get(tx.accountId) ?? [],
  }));

  logger.info("Transactions fetched (In-Memory Fallback)", {
    total,
    returned: slicedWithTags.length,
  });
  const excludeTagIdsList = (filters.excludeTagIds || filters.excludeTagId)
    ? (filters.excludeTagIds || filters.excludeTagId || '').split(',').map((id) => id.trim()).filter(Boolean)
    : [];

  return NextResponse.json({
    data: await attachSplits(slicedWithTags, dek, excludeTagIdsList),
    total,
    totalAmount,
    limit: filters.limit,
    offset: filters.offset,
  });
}

async function attachSplits(txns: any[], dek: Uint8Array, excludeTagIds: string[] = []) {
  if (txns.length === 0) return txns;
  const parentIds = txns.map((tx: any) => tx.id);
  const childTxns = await getDb()
    .select({
      transaction: transactions,
      category: {
        id: categories.id,
        name: categories.name,
        color: categories.color,
      }
    })
    .from(transactions)
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(and(inArray(transactions.parentId, parentIds), eq(transactions.deleted, false)));

  const decryptedChildren = await Promise.all(
    childTxns.map(async (row) => {
      const tx = await decryptRow("transactions", row.transaction, dek);
      let category = row.category;
      if (category?.name) {
        category = {
          ...category,
          name: await decryptField(category.name, dek),
        };
      }
      return { ...tx, category };
    })
  );

  const childIds = decryptedChildren.map((c: any) => c.id);
  const childTagRows = childIds.length > 0
    ? await getDb()
        .select({
          transactionId: transactionTags.transactionId,
          tagId: tags.id,
          tagName: tags.name,
          tagColor: tags.color,
        })
        .from(transactionTags)
        .leftJoin(tags, eq(transactionTags.tagId, tags.id))
        .where(inArray(transactionTags.transactionId, childIds))
    : [];

  const childTagsByTxId = new Map<string, any[]>();
  for (const row of childTagRows) {
    const name = row.tagName ? await decryptField(row.tagName, dek) : '';
    const tag = { id: row.tagId, name, color: row.tagColor };
    const existing = childTagsByTxId.get(row.transactionId) ?? [];
    existing.push(tag);
    childTagsByTxId.set(row.transactionId, existing);
  }

  const excludedTagSet = new Set(excludeTagIds);
  const decryptedChildrenWithTags = decryptedChildren
    .map((c: any) => ({
      ...c,
      tags: childTagsByTxId.get(c.id) ?? [],
    }))
    .filter((c: any) => {
      if (excludedTagSet.size === 0) return true;
      return !c.tags.some((t: any) => excludedTagSet.has(t.id));
    });

  const finalSplitsByParentId = new Map<string, any[]>();
  for (const child of decryptedChildrenWithTags) {
    if (child.parentId) {
      const existing = finalSplitsByParentId.get(child.parentId) ?? [];
      existing.push(child);
      finalSplitsByParentId.set(child.parentId, existing);
    }
  }

  return txns.map((tx: any) => ({
    ...tx,
    splits: finalSplitsByParentId.get(tx.id) ?? [],
  }));
}

export async function PATCH(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: "unauthenticated", message: "Authentication required" },
      { status: 401 },
    );
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    logger.warn("Transaction PATCH invalid request body");
    return NextResponse.json(
      { error: "validation_error", message: "Invalid request body" },
      { status: 400 },
    );
  }

  const parsed = BulkPatchTransactionSchema.safeParse(body);
  if (!parsed.success) {
    logger.warn("Transaction bulk patch validation failed", {
      errors: parsed.error.flatten().fieldErrors,
    });
    return NextResponse.json(
      {
        error: "validation_error",
        message: "Invalid request body",
        details: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  const { ids, patch, selectAllMatching, ...filterFields } = parsed.data;
  const patchedFields: string[] = [];
  if (patch.categoryId !== undefined) patchedFields.push("categoryId");
  if (patch.tagIds !== undefined) patchedFields.push("tagIds");
  if (patch.reviewed !== undefined) patchedFields.push("reviewed");
  if (patch.ignored !== undefined) patchedFields.push("ignored");
  if (patch.accountingMonth !== undefined) patchedFields.push("accountingMonth");
  logger.info("Patching transactions", {
    selectAllMatching: !!selectAllMatching,
    idsCount: ids?.length,
    patchedFields,
  });

  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.categoryId !== undefined) {
    updateData.categoryId = patch.categoryId;
    updateData.categorizedByAi = false;
  }
  if (patch.reviewed !== undefined) updateData.reviewed = patch.reviewed;
  if (patch.ignored !== undefined) updateData.ignored = patch.ignored;
  if (patch.accountingMonth !== undefined) updateData.accountingMonth = patch.accountingMonth;

  let updated;

  if (selectAllMatching) {
    const userSettingsList = await getDb()
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    const userSetting = userSettingsList[0];
    const rawShowImported = userSetting?.showImportedData;
    const importSettings = {
      global: true,
      netWorth: true,
      realEstate: true,
      cashFlowProjections: true,
      ...(typeof rawShowImported === "object" && rawShowImported !== null
        ? rawShowImported
        : {}),
    } as Record<string, boolean>;

    const isImportTransactionsEnabled =
      importSettings.global !== false &&
      importSettings.cashFlowProjections !== false;
    const isPaystubEnabled = userSetting?.paystubEnabled ?? false;

    const whereConditions = [
      eq(transactions.userId, userId),
      buildAccountVisibilityCondition(isPaystubEnabled),
      eq(transactions.deleted, false),
      isNull(transactions.parentId),
    ];

    if (!isPaystubEnabled) {
      whereConditions.push(ne(transactions.source, "paystub"));
    }

    if (!isImportTransactionsEnabled) {
      whereConditions.push(eq(transactions.isImported, false));
    }

    if (filterFields.accountIds) {
      const splitIds = filterFields.accountIds
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (splitIds.length > 0) {
        whereConditions.push(inArray(transactions.accountId, splitIds));
      }
    } else if (filterFields.accountId) {
      whereConditions.push(eq(transactions.accountId, filterFields.accountId));
    }
    if (filterFields.accountTypes) {
      const types = filterFields.accountTypes
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      if (types.length > 0) {
        whereConditions.push(inArray(accounts.type, types));
      }
    }
    whereConditions.push(
      ...buildTransactionDateConditions(
        filterFields.startDate,
        filterFields.endDate,
        filterFields.dateBasis,
      ),
    );
    if (filterFields.pending !== undefined) {
      whereConditions.push(
        eq(transactions.pending, filterFields.pending === "true"),
      );
    }
    if (filterFields.reviewed !== undefined) {
      whereConditions.push(
        eq(transactions.reviewed, filterFields.reviewed === "true"),
      );
    }
    if (filterFields.categorizedByAi !== undefined) {
      whereConditions.push(
        eq(
          transactions.categorizedByAi,
          filterFields.categorizedByAi === "true",
        ),
      );
    }

    whereConditions.push(
      ...buildCategoryConditions(filterFields.categoryId, filterFields.categoryIds, filterFields.excludeCategoryIds),
    );

    const hasEncryptedFilters = !!(
      filterFields.search ||
      filterFields.minAmount ||
      filterFields.maxAmount ||
      filterFields.type
    );

    if (!hasEncryptedFilters) {
      updated = await getDb()
        .update(transactions)
        .set(updateData)
        .from(accounts)
        .where(and(eq(transactions.accountId, accounts.id), ...whereConditions))
        .returning();
    } else {
      const result = await getDb()
        .select({
          id: transactions.id,
          amount: transactions.amount,
          description: transactions.description,
          payee: transactions.payee,
          notes: transactions.notes,
          categoryName: categories.name,
          categoryIsIncome: categories.isIncome,
          categoryType: categories.categoryType,
        })
        .from(transactions)
        .leftJoin(accounts, eq(transactions.accountId, accounts.id))
        .leftJoin(categories, eq(transactions.categoryId, categories.id))
        .where(and(...whereConditions));

      let filtered = await Promise.all(
        result.map(async (row: any) => {
          const decryptedAmt =
            parseFloat(await decryptField(row.amount, dek)) || 0;
          const amount = Math.abs(decryptedAmt);
          let matchesSearch = true;
          if (filterFields.search) {
            const q = filterFields.search.toLowerCase();
            const descDec = (
              await decryptField(row.description, dek)
            ).toLowerCase();
            const payeeDec = row.payee
              ? (await decryptField(row.payee, dek)).toLowerCase()
              : "";
            const notesDec = row.notes
              ? (await decryptField(row.notes, dek)).toLowerCase()
              : "";
            const catDec = row.categoryName
              ? (await decryptField(row.categoryName, dek)).toLowerCase()
              : "";
            const amountDec = decryptedAmt.toString();
            const absAmountDec = amount.toString();
            matchesSearch =
              descDec.includes(q) ||
              payeeDec.includes(q) ||
              notesDec.includes(q) ||
              catDec.includes(q) ||
              amountDec.includes(q) ||
              absAmountDec.includes(q);
          }
          const matchesType = matchesTransactionTypeFilter(
            filterFields.type,
            decryptedAmt,
            row.categoryIsIncome,
            row.categoryType,
          );
          return { id: row.id, amount, matchesSearch, matchesType };
        }),
      );

      if (filterFields.search) {
        filtered = filtered.filter((f) => f.matchesSearch);
      }
      if (filterFields.type) {
        filtered = filtered.filter((f) => f.matchesType);
      }
      if (filterFields.minAmount) {
        filtered = filtered.filter(
          (f) => f.amount >= parseFloat(filterFields.minAmount!),
        );
      }
      if (filterFields.maxAmount) {
        filtered = filtered.filter(
          (f) => f.amount <= parseFloat(filterFields.maxAmount!),
        );
      }

      const matchingIds = filtered.map((f) => f.id);

      if (matchingIds.length > 0) {
        updated = await getDb()
          .update(transactions)
          .set(updateData)
          .where(
            and(
              eq(transactions.userId, userId),
              inArray(transactions.id, matchingIds),
            ),
          )
          .returning();
      } else {
        updated = [];
      }
    }
  } else {
    updated = await getDb()
      .update(transactions)
      .set(updateData)
      .where(
        and(eq(transactions.userId, userId), inArray(transactions.id, ids!)),
      )
      .returning();
  }

  if (patch.tagIds !== undefined && updated && updated.length > 0) {
    const updatedIds = updated.map((tx) => tx.id);
    await getDb().transaction(async (tx) => {
      // Delete existing tags for these transactions
      await tx
        .delete(transactionTags)
        .where(inArray(transactionTags.transactionId, updatedIds));

      // Insert new tags
      if (patch.tagIds && patch.tagIds.length > 0) {
        const insertValues = updatedIds.flatMap((txId) =>
          patch.tagIds!.map((tagId) => ({
            transactionId: txId,
            tagId,
          }))
        );
        await tx
          .insert(transactionTags)
          .values(insertValues);
      }
    });
  }

  invalidateUserSearchCache(userId);
  invalidateUserServerCache(userId);
  triggerUserSummariesRebuild(userId, dek);

  logger.info("Transactions patched", { updatedCount: updated.length });
  return NextResponse.json({ updated: updated.length });
}

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: "unauthenticated", message: "Authentication required" },
      { status: 401 },
    );
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "validation_error", message: "Invalid request body" },
      { status: 400 },
    );
  }

  const parsed = CreateTransactionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation_error", message: "Invalid request body", details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    );
  }

  const { accountId, date, accountingMonth, amount, description, payee, memo, notes, categoryId, tagIds, pending } = parsed.data;

  logger.info("Creating transaction", { userId, accountId, date });

  // Verify the account belongs to this user
  const [account] = await getDb()
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.userId, userId)))
    .limit(1);

  if (!account) {
    return NextResponse.json(
      { error: "not_found", message: "Account not found" },
      { status: 404 },
    );
  }

  const externalId = crypto.randomUUID();

  const txData = {
    userId,
    accountId,
    externalId,
    date,
    accountingMonth: accountingMonth ?? null,
    amount,
    description: sanitizeText(description, 500),
    payee: payee ? sanitizeText(payee, 200) : null,
    memo: memo ? sanitizeText(memo, 500) : null,
    pending: pending ?? false,
    categoryId: categoryId ?? null,
    notes: notes ? sanitizeText(notes, 2000) : null,
    reviewed: false,
    source: 'manual',
    isImported: false,
  };

  const encrypted = await encryptRow('transactions', txData, dek);

  const [created] = await getDb()
    .insert(transactions)
    .values(encrypted)
    .returning();

  // Handle tags
  if (tagIds && tagIds.length > 0) {
    await getDb().insert(transactionTags).values(
      tagIds.map((tagId) => ({ transactionId: created.id, tagId }))
    );
  }

  invalidateUserSearchCache(userId);
  invalidateUserServerCache(userId);
  triggerUserSummariesRebuild(userId, dek);

  return NextResponse.json(created, { status: 201 });
}

export async function DELETE(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: "unauthenticated", message: "Authentication required" },
      { status: 401 },
    );
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    logger.warn("Transaction DELETE invalid request body");
    return NextResponse.json(
      { error: "validation_error", message: "Invalid request body" },
      { status: 400 },
    );
  }

  const parsed = BulkDeleteTransactionSchema.safeParse(body);
  if (!parsed.success) {
    logger.warn("Transaction bulk delete validation failed", {
      errors: parsed.error.flatten().fieldErrors,
    });
    return NextResponse.json(
      {
        error: "validation_error",
        message: "Invalid request body",
        details: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  const { ids, selectAllMatching, ...filterFields } = parsed.data;
  logger.info("Deleting transactions", {
    selectAllMatching: !!selectAllMatching,
    idsCount: ids?.length,
  });

  let updated;

  if (selectAllMatching) {
    const userSettingsList = await getDb()
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    const userSetting = userSettingsList[0];
    const rawShowImported = userSetting?.showImportedData;
    const importSettings = {
      global: true,
      netWorth: true,
      realEstate: true,
      cashFlowProjections: true,
      ...(typeof rawShowImported === "object" && rawShowImported !== null
        ? rawShowImported
        : {}),
    } as Record<string, boolean>;

    const isImportTransactionsEnabled =
      importSettings.global !== false &&
      importSettings.cashFlowProjections !== false;
    const isPaystubEnabled = userSetting?.paystubEnabled ?? false;

    const whereConditions = [
      eq(transactions.userId, userId),
      buildAccountVisibilityCondition(isPaystubEnabled),
      eq(transactions.deleted, false),
      isNull(transactions.parentId),
    ];

    if (!isPaystubEnabled) {
      whereConditions.push(ne(transactions.source, "paystub"));
    }

    if (!isImportTransactionsEnabled) {
      whereConditions.push(eq(transactions.isImported, false));
    }

    if (filterFields.accountIds) {
      const splitIds = filterFields.accountIds
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (splitIds.length > 0) {
        whereConditions.push(inArray(transactions.accountId, splitIds));
      }
    } else if (filterFields.accountId) {
      whereConditions.push(eq(transactions.accountId, filterFields.accountId));
    }
    if (filterFields.accountTypes) {
      const types = filterFields.accountTypes
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      if (types.length > 0) {
        whereConditions.push(inArray(accounts.type, types));
      }
    }
    whereConditions.push(
      ...buildTransactionDateConditions(
        filterFields.startDate,
        filterFields.endDate,
        filterFields.dateBasis,
      ),
    );
    if (filterFields.pending !== undefined) {
      whereConditions.push(
        eq(transactions.pending, filterFields.pending === "true"),
      );
    }
    if (filterFields.reviewed !== undefined) {
      whereConditions.push(
        eq(transactions.reviewed, filterFields.reviewed === "true"),
      );
    }
    if (filterFields.categorizedByAi !== undefined) {
      whereConditions.push(
        eq(
          transactions.categorizedByAi,
          filterFields.categorizedByAi === "true",
        ),
      );
    }

    whereConditions.push(
      ...buildCategoryConditions(filterFields.categoryId, filterFields.categoryIds, filterFields.excludeCategoryIds),
    );

    const hasEncryptedFilters = !!(
      filterFields.search ||
      filterFields.minAmount ||
      filterFields.maxAmount ||
      filterFields.type
    );

    if (!hasEncryptedFilters) {
      updated = await getDb()
        .update(transactions)
        .set({ deleted: true, updatedAt: new Date() })
        .from(accounts)
        .where(and(eq(transactions.accountId, accounts.id), ...whereConditions))
        .returning();
    } else {
      const result = await getDb()
        .select({
          id: transactions.id,
          amount: transactions.amount,
          description: transactions.description,
          payee: transactions.payee,
          notes: transactions.notes,
          categoryName: categories.name,
          categoryIsIncome: categories.isIncome,
          categoryType: categories.categoryType,
        })
        .from(transactions)
        .leftJoin(accounts, eq(transactions.accountId, accounts.id))
        .leftJoin(categories, eq(transactions.categoryId, categories.id))
        .where(and(...whereConditions));

      let filtered = await Promise.all(
        result.map(async (row: any) => {
          const decryptedAmt =
            parseFloat(await decryptField(row.amount, dek)) || 0;
          const amount = Math.abs(decryptedAmt);
          let matchesSearch = true;
          if (filterFields.search) {
            const q = filterFields.search.toLowerCase();
            const descDec = (
              await decryptField(row.description, dek)
            ).toLowerCase();
            const payeeDec = row.payee
              ? (await decryptField(row.payee, dek)).toLowerCase()
              : "";
            const notesDec = row.notes
              ? (await decryptField(row.notes, dek)).toLowerCase()
              : "";
            const catDec = row.categoryName
              ? (await decryptField(row.categoryName, dek)).toLowerCase()
              : "";
            const amountDec = decryptedAmt.toString();
            const absAmountDec = amount.toString();
            matchesSearch =
              descDec.includes(q) ||
              payeeDec.includes(q) ||
              notesDec.includes(q) ||
              catDec.includes(q) ||
              amountDec.includes(q) ||
              absAmountDec.includes(q);
          }
          const matchesType = matchesTransactionTypeFilter(
            filterFields.type,
            decryptedAmt,
            row.categoryIsIncome,
            row.categoryType,
          );
          return { id: row.id, amount, matchesSearch, matchesType };
        }),
      );

      if (filterFields.search) {
        filtered = filtered.filter((f) => f.matchesSearch);
      }
      if (filterFields.type) {
        filtered = filtered.filter((f) => f.matchesType);
      }
      if (filterFields.minAmount) {
        filtered = filtered.filter(
          (f) => f.amount >= parseFloat(filterFields.minAmount!),
        );
      }
      if (filterFields.maxAmount) {
        filtered = filtered.filter(
          (f) => f.amount <= parseFloat(filterFields.maxAmount!),
        );
      }

      const matchingIds = filtered.map((f) => f.id);

      if (matchingIds.length > 0) {
        updated = await getDb()
          .update(transactions)
          .set({ deleted: true, updatedAt: new Date() })
          .where(
            and(
              eq(transactions.userId, userId),
              inArray(transactions.id, matchingIds),
            ),
          )
          .returning();
      } else {
        updated = [];
      }
    }
  } else {
    updated = await getDb()
      .update(transactions)
      .set({ deleted: true, updatedAt: new Date() })
      .where(
        and(eq(transactions.userId, userId), inArray(transactions.id, ids!)),
      )
      .returning();
  }

  const deletedIds = updated.map((u) => u.id);
  if (deletedIds.length > 0) {
    // Soft delete child split transactions whose parent was just soft deleted (WS-06-F12)
    await getDb()
      .update(transactions)
      .set({ deleted: true, updatedAt: new Date() })
      .where(
        and(
          eq(transactions.userId, userId),
          inArray(transactions.parentId, deletedIds)
        )
      );
  }

  invalidateUserSearchCache(userId);
  invalidateUserServerCache(userId);
  triggerUserSummariesRebuild(userId, dek);

  logger.info("Transactions deleted", { deletedCount: updated.length });
  return NextResponse.json({ updated: updated.length });
}
