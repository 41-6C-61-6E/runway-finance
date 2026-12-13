# ADR 001: Unified Account Taxonomy and Canonical Group Order

## Status
Accepted

## Context
Multiple disparate account taxonomy definitions, grouping orders, and icon mappings existed across client and server components. Certain views omitted or misclassified manual and real estate assets.

## Decision
1. Standardize account grouping into canonical `GROUP_ORDER`:
   `['Banking', 'Credit', 'Investments', 'Real Estate', 'Loans', 'Liabilities', 'Assets']`
2. All asset subtypes (`cash`, `realestate`, `single-family`, `condo`, `townhouse`, `multi-family`, `vehicle`, `crypto`, `metals`, etc.) are listed consistently in `ASSET_ACCOUNT_TYPES`, `TYPE_HIERARCHY`, and `ACCOUNT_TYPE_LABELS`.
3. Centralize type definitions in `lib/constants/account-types.ts`, `lib/utils/account-scope.ts`, and `lib/types/account.ts`.

## Consequences
Consistent net worth rollups, predictable ordering in overview grids and hierarchy trees, and zero divergence across financial review audits.

