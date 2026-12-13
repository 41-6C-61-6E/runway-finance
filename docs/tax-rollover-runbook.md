# Annual Tax & Retirement Rules Rollover Runbook

Update the following constants and database seed helpers whenever new IRS, SSA, CMS, or HHS annual statutory figures are published (typically Oct–Jan prior to the tax year).

## Checklist per Tax Year

1. **`lib/constants/retirement-defaults.ts` (`DEFAULT_<YEAR>_RULES` / active base rules)**
   - **IRS Rev. Proc. (Inflation Adjustments):**
     - `standardDeduction`, `standardDeductionSingle`, `standardDeductionMfj`, `standardDeductionHoH`, `standardDeductionMfs`
     - `additionalStdDeduction65Plus` (`singleOrHoH`, `marriedPerPerson`)
     - `ordinaryTaxBrackets`, `mfjOrdinaryBrackets`, `mfsOrdinaryBrackets`, `headOfHouseholdBrackets`
     - `capitalGainsBrackets`, `mfjCapitalGainsBrackets`, `mfsCapitalGainsBrackets`, `hohCapitalGainsBrackets`
     - `giftEstateExemptions.annualGiftLimit` and `lifetimeEstateLimit`
     - HSA contribution limits (`contributionLimits.hsaSingle`, `hsaFamily`) from Spring IRS HSA Rev. Proc.
   - **IRS Notice (Retirement Plan Limits):**
     - `contributionLimits.k401`, `k401CatchUp`, `k401SpecialCatchUp` (ages 60–63)
     - `contributionLimits.ira`, `iraCatchUp`
   - **SSA COLA & Contribution/Benefit Base:**
     - `ficaRules.ssWageBaseCap`
     - `socialSecurityRules.bendPoint1`, `bendPoint2`
   - **CMS Medicare Part B/D IRMAA:**
     - `irmaaThresholds` (`magiSingle`, `magiJoint`, `partBMonthly`, `partDMonthly` surcharges above standard premium)
   - **HHS Federal Poverty Level:**
     - `acaRules.fplBaseSingle`, `fplAmount`
   - **Historical Returns (`HISTORICAL_RETURNS_DATA`):**
     - Append the completed prior calendar year's actual S&P 500 total return (`stocksGrowth`), dividend yield (`stocksYield`), 10Y Treasury total return (`bondsGrowth`), coupon yield (`bondsYield`), and CPI-U inflation rate (`inflationRate`).

2. **`lib/constants/historical-tax-rules.ts` & `lib/services/system-tax-rules-service.ts`**
   - Archive the completed year's rule overrides into `HISTORICAL_TAX_RULES` before promoting the new year to `DEFAULT_*_RULES`.
   - When overrides specify `ordinaryTaxBrackets` or `capitalGainsBrackets`, ensure `mergeOnDefaults` clears or updates status-specific bracket tables (`mfj*`, `mfs*`, `hoh*`).

3. **`lib/tax/bracket-tax.ts`**
   - Verify `STATE_TAX_TABLE_PRESETS` (CA, NY, NJ, CO, FL, TX, TN) standard deductions and brackets.

4. **Verification**
   - Update statutory boundary tests in `tests/unit/retirement-engine.irmaa.test.ts` and `tests/unit/retirement-engine.test.ts`.
   - Run `pnpm typecheck && pnpm vitest run tests/unit/retirement-engine.test.ts tests/unit/retirement-engine.irmaa.test.ts`.
