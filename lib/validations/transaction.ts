import { z } from "zod";

const yearMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Expected YYYY-MM");

export const TransactionFilterSchema = z.object({
  accountId: z.string().uuid().optional(),
  accountIds: z.string().optional(),
  accountTypes: z.string().optional(),
  accountGroup: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  dateBasis: z.enum(["transaction", "accounting"]).optional(),
  categoryId: z
    .union([
      z.string().uuid(),
      z.literal("uncategorized"),
      z.literal("uncategorized_income"),
    ])
    .optional(),
  categoryIds: z.string().optional(),
  excludeCategoryIds: z.string().optional(),
  search: z.string().max(200).optional(),
  type: z.enum(["income", "expense"]).optional(),
  pending: z.preprocess(
    (val) => (val === "true" ? true : val === "false" ? false : undefined),
    z.boolean().optional(),
  ),
  reviewed: z.preprocess(
    (val) =>
      val === "true" || val === true
        ? true
        : val === "false" || val === false
          ? false
          : undefined,
    z.boolean().optional(),
  ),
  categorizedByAi: z.preprocess(
    (val) =>
      val === "true" || val === true
        ? true
        : val === "false" || val === false
          ? false
          : undefined,
    z.boolean().optional(),
  ),
  ignored: z.preprocess(
    (val) =>
      val === "true" || val === true
        ? true
        : val === "false" || val === false
          ? false
          : undefined,
    z.boolean().optional(),
  ),
  tagId: z.string().uuid().optional(),
  tagIds: z.string().optional(),
  excludeTagId: z.string().uuid().optional(),
  excludeTagIds: z.string().optional(),
  accountTagIds: z.string().optional(),
  minAmount: z.coerce.number().optional(),
  maxAmount: z.coerce.number().optional(),
  limit: z.coerce.number().min(1).max(200).default(50),
  offset: z.coerce.number().min(0).default(0),
  sort: z
    .enum([
      "date",
      "amount",
      "description",
      "account",
      "accountType",
      "category",
      "postedDate",
      "ai",
    ])
    .default("date"),
  order: z.enum(["asc", "desc"]).default("desc"),
  totalAmountOnly: z.coerce.boolean().optional(),
  idsOnly: z.coerce.boolean().optional(),
});

export const PatchTransactionSchema = z.object({
  categoryId: z.string().uuid().nullable().optional(),
  tagIds: z.array(z.string().uuid()).max(100).optional(), // M-5: cap to bound per-row work
  payee: z.string().max(200).optional(),
  notes: z.string().max(2000).optional(),
  memo: z.string().max(500).optional(),
  reviewed: z.boolean().optional(),
  ignored: z.boolean().optional(),
  description: z.string().max(500).optional(),
  amount: z.string().optional(),
  date: z.string().optional(),
  postedDate: z.string().nullable().optional(),
  accountingMonth: yearMonthSchema.nullable().optional(),
  pending: z.boolean().optional(),
});

export const CreateTransactionSchema = z.object({
  accountId: z.string().uuid(),
  date: z.string().min(1),
  accountingMonth: yearMonthSchema.nullable().optional(),
  amount: z.string().min(1),
  description: z.string().max(500).min(1),
  payee: z.string().max(200).optional(),
  memo: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
  categoryId: z.string().uuid().nullable().optional(),
  tagIds: z.array(z.string().uuid()).max(100).optional(), // M-5: cap to bound per-row work
  pending: z.boolean().optional(),
});

export const SplitTransactionSchema = z.object({
  splits: z.array(
    z.object({
      amount: z.string().min(1),
      categoryId: z.string().uuid().nullable().optional(),
      description: z.string().max(500).optional(),
      notes: z.string().max(2000).optional(),
      tagIds: z.array(z.string().uuid()).max(100).optional(), // M-5: cap to bound per-row work
    })
  ).min(2).max(50), // M-5: cap split count
});

export const BulkPatchTransactionSchema = z.object({
  ids: z.array(z.string()).min(1).max(5000).optional(), // M-5: bound IN-lists + decrypt loops
  patch: z.object({
    categoryId: z.string().nullable().optional(),
    tagIds: z.array(z.string().uuid()).max(100).optional(), // M-5: cap to bound per-row work
    reviewed: z.boolean().optional(),
    ignored: z.boolean().optional(),
    accountingMonth: yearMonthSchema.nullable().optional(),
  }),
  selectAllMatching: z.boolean().optional(),
  search: z.string().max(200).optional(),
  type: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  dateBasis: z.enum(["transaction", "accounting"]).optional(),
  accountId: z.string().optional(),
  accountIds: z.string().optional(),
  accountTypes: z.string().optional(),
  categoryId: z.string().optional(),
  categoryIds: z.string().optional(),
  excludeCategoryIds: z.string().optional(),
  tagId: z.string().optional(),
  tagIds: z.string().optional(),
  accountTagIds: z.string().optional(),
  pending: z.string().optional(),
  reviewed: z.string().optional(),
  categorizedByAi: z.string().optional(),
  minAmount: z.string().optional(),
  maxAmount: z.string().optional(),
});

export const BulkDeleteTransactionSchema = z.object({
  ids: z.array(z.string()).min(1).max(50000).optional(), // M-5: bound IN-lists
  selectAllMatching: z.boolean().optional(),
  search: z.string().max(200).optional(),
  type: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  dateBasis: z.enum(["transaction", "accounting"]).optional(),
  accountId: z.string().optional(),
  accountIds: z.string().optional(),
  accountTypes: z.string().optional(),
  categoryId: z.string().optional(),
  categoryIds: z.string().optional(),
  excludeCategoryIds: z.string().optional(),
  tagId: z.string().optional(),
  tagIds: z.string().optional(),
  accountTagIds: z.string().optional(),
  pending: z.string().optional(),
  reviewed: z.string().optional(),
  categorizedByAi: z.string().optional(),
  minAmount: z.string().optional(),
  maxAmount: z.string().optional(),
});
