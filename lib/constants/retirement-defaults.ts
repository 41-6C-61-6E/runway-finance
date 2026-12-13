// ── 2026 Default Retirement Rules & Constants ─────────────────────────────────

export interface TaxBracket {
  rate: number;
  threshold: number;
}

export interface IRMAABracket {
  magiSingle: number;
  magiJoint: number;
  partBMonthly: number;
  partDMonthly: number;
}

export interface HistoricalYearReturn {
  year: number;
  /** S&P 500 nominal total return for the year (price appreciation + dividends reinvested, e.g. 0.10 = 10%). */
  stocksGrowth: number;
  /** Dividend yield sub-component already included inside stocksGrowth. */
  stocksYield: number;
  /** US Bond (10Y Treasury) nominal total return for the year (price change + coupon yield). */
  bondsGrowth: number;
  /** Bond coupon yield sub-component already included inside bondsGrowth. */
  bondsYield: number;
  inflationRate: number;
}

/**
 * Returns the SECURE 2.0 RMD starting age for a primary-birth year:
 * - <= 1950 → Age 72 (SECURE 1.0)
 * - 1951–1959 → Age 73
 * - 1960+ → Age 75 (SECURE 2.0 §107 / IRC §401(a)(9)(C)(v))
 */
export function getRmdStartAge(birthYear: number | null | undefined, fallback = 73): number {
  if (!birthYear) return fallback;
  if (birthYear <= 1950) return 72;
  if (birthYear <= 1959) return 73;
  return 75; // 1960+ born individuals
}

export const DEFAULT_2026_RULES = {
  taxYear: 2026,
  country: 'US',
  filingStatus: 'single',
  standardDeduction: '16100',
  standardDeductionSingle: '16100',
  standardDeductionMfj: '32200',
  standardDeductionHoH: '24150',
  standardDeductionMfs: '16100',
  additionalStdDeduction65Plus: {
    singleOrHoH: 2050,
    marriedPerPerson: 1650,
  },
  ordinaryTaxBrackets: [
    { rate: 0.10, threshold: 0 },
    { rate: 0.12, threshold: 12400 },
    { rate: 0.22, threshold: 50400 },
    { rate: 0.24, threshold: 105700 },
    { rate: 0.32, threshold: 201775 },
    { rate: 0.35, threshold: 256225 },
    { rate: 0.37, threshold: 640600 },
  ],
  mfjOrdinaryBrackets: [
    { rate: 0.10, threshold: 0 },
    { rate: 0.12, threshold: 24800 },
    { rate: 0.22, threshold: 100800 },
    { rate: 0.24, threshold: 211400 },
    { rate: 0.32, threshold: 403550 },
    { rate: 0.35, threshold: 512450 },
    { rate: 0.37, threshold: 768700 },
  ],
  mfsOrdinaryBrackets: [
    { rate: 0.10, threshold: 0 },
    { rate: 0.12, threshold: 12400 },
    { rate: 0.22, threshold: 50400 },
    { rate: 0.24, threshold: 105700 },
    { rate: 0.32, threshold: 201775 },
    { rate: 0.35, threshold: 256225 },
    { rate: 0.37, threshold: 384350 },
  ],
  headOfHouseholdBrackets: [
    { rate: 0.10, threshold: 0 },
    { rate: 0.12, threshold: 17700 },
    { rate: 0.22, threshold: 67450 },
    { rate: 0.24, threshold: 105700 },
    { rate: 0.32, threshold: 201750 },
    { rate: 0.35, threshold: 256200 },
    { rate: 0.37, threshold: 640600 },
  ],
  capitalGainsBrackets: [
    { rate: 0.00, threshold: 0 },
    { rate: 0.15, threshold: 49450 },
    { rate: 0.20, threshold: 545500 },
  ],
  mfjCapitalGainsBrackets: [
    { rate: 0.00, threshold: 0 },
    { rate: 0.15, threshold: 98900 },
    { rate: 0.20, threshold: 613700 },
  ],
  mfsCapitalGainsBrackets: [
    { rate: 0.00, threshold: 0 },
    { rate: 0.15, threshold: 49450 },
    { rate: 0.20, threshold: 306850 },
  ],
  hohCapitalGainsBrackets: [
    { rate: 0.00, threshold: 0 },
    { rate: 0.15, threshold: 66300 },
    { rate: 0.20, threshold: 579600 },
  ],
  ficaRules: {
    ssTaxRate: 0.062,
    medicareTaxRate: 0.0145,
    addMedicareTaxRate: 0.009,
    addMedicareThresholdSingle: 200000,
    addMedicareThresholdMfj: 250000,
    addMedicareThresholdMfs: 125000,
    // 2026 OASDI taxable maximum — SSA Contribution & Benefit Base (ssa.gov/OACT/COLA/cbb.html):
    // "For earnings in 2026, this base is $184,500" → max OASDI contribution $11,439.
    ssWageBaseCap: 184500,
  },
  socialSecurityRules: {
    bendPoint1: 1286,
    bendPoint2: 7749,
    claimingMultipliers: {
      62: 0.70,
      63: 0.75,
      64: 0.80,
      65: 0.8667,
      66: 0.9333,
      67: 1.00,
      68: 1.08,
      69: 1.16,
      70: 1.24,
    } as Record<number, number>,
  },
  earlyPenaltyRules: {
    ira401kPenaltyAge: 59.5,
    ruleOf55Age: 55,
    hsaPenaltyAge: 65,
    ira401kPenaltyRate: 0.10,
    hsaPenaltyRate: 0.20,
  },
  niitRules: {
    rate: 0.038,
    thresholdSingle: 200000,
    thresholdMfj: 250000,
    thresholdMfs: 125000,
  },
  acaRules: {
    benchmarkCostSingle: 8400,
    benchmarkCostMfj: 16800,
    fplBaseSingle: 15960,
    fplMfjMultiplier: 1.35,
  },
  niitThreshold: '200000',
  irmaaThresholds: [
    { magiSingle: 0, magiJoint: 0, partBMonthly: 0.00, partDMonthly: 0.00 },
    { magiSingle: 109000, magiJoint: 218000, partBMonthly: 81.20, partDMonthly: 14.50 },
    { magiSingle: 137000, magiJoint: 274000, partBMonthly: 202.90, partDMonthly: 37.50 },
    { magiSingle: 171000, magiJoint: 342000, partBMonthly: 324.60, partDMonthly: 60.40 },
    { magiSingle: 205000, magiJoint: 410000, partBMonthly: 446.30, partDMonthly: 83.30 },
    { magiSingle: 500000, magiJoint: 750000, partBMonthly: 487.00, partDMonthly: 91.00 },
  ],
  ssTaxationThresholds: {
    single: { tier1: 25000, tier2: 34000 },
    married_joint: { tier1: 32000, tier2: 44000 },
  },
  contributionLimits: {
    ira: 7500,
    iraCatchUp: 1100, // age >= 50
    k401: 24500,
    k401CatchUp: 8000, // age >= 50
    k401SpecialCatchUp: 11250, // SECURE 2.0 ages 60-63 (IRC §414(v)(2)(E))
    hsaSingle: 4400,
    hsaFamily: 8750,
    hsaCatchUp: 1000, // age >= 55
  },
  giftEstateExemptions: {
    annualGiftLimit: 19000,
    lifetimeEstateLimit: 15000000,
  },
  acaSubsidyTable: [
    { fplPercent: 100, premiumCapPercent: 0.00 },
    { fplPercent: 150, premiumCapPercent: 0.00 },
    { fplPercent: 200, premiumCapPercent: 0.02 },
    { fplPercent: 250, premiumCapPercent: 0.04 },
    { fplPercent: 300, premiumCapPercent: 0.06 },
    { fplPercent: 400, premiumCapPercent: 0.085 },
  ],
  fplAmount: '15960',
  secureActRules: {
    rmdAge: 73,
    inheritedIraYears: 10,
  },
  rmdUniformLifetimeTable: {
    70: 29.1, 71: 28.2, 72: 27.4,
    73: 26.5, 74: 25.5, 75: 24.6, 76: 23.7, 77: 22.9, 78: 22.0, 79: 21.1, 80: 20.2,
    81: 19.3, 82: 18.5, 83: 17.7, 84: 16.8, 85: 16.0, 86: 15.2, 87: 14.4, 88: 13.7,
    89: 12.9, 90: 12.2, 91: 11.5, 92: 10.8, 93: 10.1, 94: 9.5,  95: 8.9,  96: 8.4,
    97: 7.8,  98: 7.3,  99: 6.8,  100: 6.4, 101: 6.0, 102: 5.6, 103: 5.2, 104: 4.9,
    105: 4.6, 106: 4.3, 107: 4.1, 108: 3.9, 109: 3.7, 110: 3.5, 111: 3.4, 112: 3.3,
    113: 3.1, 114: 3.0, 115: 2.9, 116: 2.8, 117: 2.7, 118: 2.5, 119: 2.3, 120: 2.0,
  } as Record<number, number>,
};

// ── IRS Uniform Lifetime Table III (RMD Divisors) ────────────────────────────
export const IRS_UNIFORM_LIFETIME_TABLE: Record<number, number> = {
  70: 29.1,
  71: 28.2,
  72: 27.4,
  73: 26.5,
  74: 25.5,
  75: 24.6,
  76: 23.7,
  77: 22.9,
  78: 22.0,
  79: 21.1,
  80: 20.2,
  81: 19.3,
  82: 18.5,
  83: 17.7,
  84: 16.8,
  85: 16.0,
  86: 15.2,
  87: 14.4,
  88: 13.7,
  89: 12.9,
  90: 12.2,
  91: 11.5,
  92: 10.8,
  93: 10.1,
  94: 9.5,
  95: 8.9,
  96: 8.4,
  97: 7.8,
  98: 7.3,
  99: 6.8,
  100: 6.4,
  101: 6.0,
  102: 5.6,
  103: 5.2,
  104: 4.9,
  105: 4.6,
  106: 4.3,
  107: 4.1,
  108: 3.9,
  109: 3.7,
  110: 3.5,
  111: 3.4,
  112: 3.3,
  113: 3.1,
  114: 3.0,
  115: 2.9,
  116: 2.8,
  117: 2.7,
  118: 2.5,
  119: 2.3,
  120: 2.0,
};

// ── Historical S&P 500 & US Bond Indices (Full 1928–2025 annual data) ──────────
export const HISTORICAL_RETURNS_DATA: HistoricalYearReturn[] = [
  { year: 1928, stocksGrowth: 0.3788, stocksYield: 0.0405, bondsGrowth: 0.0084, bondsYield: 0.0333, inflationRate: -0.0116 },
  { year: 1929, stocksGrowth: -0.1191, stocksYield: 0.0437, bondsGrowth: 0.0420, bondsYield: 0.0360, inflationRate: 0.0058 },
  { year: 1930, stocksGrowth: -0.2848, stocksYield: 0.0520, bondsGrowth: 0.0454, bondsYield: 0.0329, inflationRate: -0.0640 },
  { year: 1931, stocksGrowth: -0.4384, stocksYield: 0.0682, bondsGrowth: -0.0256, bondsYield: 0.0370, inflationRate: -0.0932 },
  { year: 1932, stocksGrowth: -0.0819, stocksYield: 0.0710, bondsGrowth: 0.0879, bondsYield: 0.0346, inflationRate: -0.1027 },
  { year: 1933, stocksGrowth: 0.4998, stocksYield: 0.0440, bondsGrowth: 0.0186, bondsYield: 0.0309, inflationRate: 0.0076 },
  { year: 1934, stocksGrowth: -0.0144, stocksYield: 0.0420, bondsGrowth: 0.0796, bondsYield: 0.0297, inflationRate: 0.0152 },
  { year: 1935, stocksGrowth: 0.4674, stocksYield: 0.0380, bondsGrowth: 0.0447, bondsYield: 0.0270, inflationRate: 0.0224 },
  { year: 1936, stocksGrowth: 0.3194, stocksYield: 0.0370, bondsGrowth: 0.0502, bondsYield: 0.0268, inflationRate: 0.0146 },
  { year: 1937, stocksGrowth: -0.3534, stocksYield: 0.0480, bondsGrowth: 0.0138, bondsYield: 0.0273, inflationRate: 0.0288 },
  { year: 1938, stocksGrowth: 0.2928, stocksYield: 0.0390, bondsGrowth: 0.0421, bondsYield: 0.0256, inflationRate: -0.0278 },
  { year: 1939, stocksGrowth: -0.0110, stocksYield: 0.0410, bondsGrowth: 0.0441, bondsYield: 0.0236, inflationRate: 0.0000 },
  { year: 1940, stocksGrowth: -0.1067, stocksYield: 0.0530, bondsGrowth: 0.0304, bondsYield: 0.0221, inflationRate: 0.0071 },
  { year: 1941, stocksGrowth: -0.1277, stocksYield: 0.0620, bondsGrowth: -0.0202, bondsYield: 0.0205, inflationRate: 0.0993 },
  { year: 1942, stocksGrowth: 0.1917, stocksYield: 0.0540, bondsGrowth: 0.0322, bondsYield: 0.0246, inflationRate: 0.0903 },
  { year: 1943, stocksGrowth: 0.2506, stocksYield: 0.0470, bondsGrowth: 0.0247, bondsYield: 0.0247, inflationRate: 0.0304 },
  { year: 1944, stocksGrowth: 0.1903, stocksYield: 0.0460, bondsGrowth: 0.0258, bondsYield: 0.0248, inflationRate: 0.0228 },
  { year: 1945, stocksGrowth: 0.3582, stocksYield: 0.0390, bondsGrowth: 0.0380, bondsYield: 0.0237, inflationRate: 0.0223 },
  { year: 1946, stocksGrowth: -0.1187, stocksYield: 0.0380, bondsGrowth: 0.0313, bondsYield: 0.0219, inflationRate: 0.1813 },
  { year: 1947, stocksGrowth: 0.0000, stocksYield: 0.0571, bondsGrowth: -0.0226, bondsYield: 0.0225, inflationRate: 0.0901 },
  { year: 1948, stocksGrowth: 0.0516, stocksYield: 0.0539, bondsGrowth: 0.0195, bondsYield: 0.0244, inflationRate: 0.0271 },
  { year: 1949, stocksGrowth: 0.1830, stocksYield: 0.0663, bondsGrowth: 0.0466, bondsYield: 0.0224, inflationRate: -0.0180 },
  { year: 1950, stocksGrowth: 0.3081, stocksYield: 0.0627, bondsGrowth: 0.0043, bondsYield: 0.0232, inflationRate: 0.0579 },
  { year: 1951, stocksGrowth: 0.2368, stocksYield: 0.0560, bondsGrowth: -0.0393, bondsYield: 0.0257, inflationRate: 0.0587 },
  { year: 1952, stocksGrowth: 0.1815, stocksYield: 0.0528, bondsGrowth: 0.0227, bondsYield: 0.0268, inflationRate: 0.0088 },
  { year: 1953, stocksGrowth: -0.0121, stocksYield: 0.0558, bondsGrowth: 0.0414, bondsYield: 0.0283, inflationRate: 0.0062 },
  { year: 1954, stocksGrowth: 0.5256, stocksYield: 0.0404, bondsGrowth: 0.0329, bondsYield: 0.0252, inflationRate: -0.0050 },
  { year: 1955, stocksGrowth: 0.3260, stocksYield: 0.0380, bondsGrowth: -0.0134, bondsYield: 0.0284, inflationRate: 0.0037 },
  { year: 1956, stocksGrowth: 0.0744, stocksYield: 0.0394, bondsGrowth: -0.0226, bondsYield: 0.0336, inflationRate: 0.0286 },
  { year: 1957, stocksGrowth: -0.1046, stocksYield: 0.0435, bondsGrowth: 0.0680, bondsYield: 0.0347, inflationRate: 0.0302 },
  { year: 1958, stocksGrowth: 0.4372, stocksYield: 0.0322, bondsGrowth: -0.0210, bondsYield: 0.0383, inflationRate: 0.0176 },
  { year: 1959, stocksGrowth: 0.1206, stocksYield: 0.0305, bondsGrowth: -0.0265, bondsYield: 0.0433, inflationRate: 0.0150 },
  { year: 1960, stocksGrowth: 0.0034, stocksYield: 0.0334, bondsGrowth: 0.1164, bondsYield: 0.0388, inflationRate: 0.0148 },
  { year: 1961, stocksGrowth: 0.2664, stocksYield: 0.0287, bondsGrowth: 0.0206, bondsYield: 0.0402, inflationRate: 0.0067 },
  { year: 1962, stocksGrowth: -0.0881, stocksYield: 0.0340, bondsGrowth: 0.0569, bondsYield: 0.0385, inflationRate: 0.0122 },
  { year: 1963, stocksGrowth: 0.2261, stocksYield: 0.0303, bondsGrowth: 0.0168, bondsYield: 0.0414, inflationRate: 0.0165 },
  { year: 1964, stocksGrowth: 0.1642, stocksYield: 0.0298, bondsGrowth: 0.0373, bondsYield: 0.0417, inflationRate: 0.0119 },
  { year: 1965, stocksGrowth: 0.1240, stocksYield: 0.0300, bondsGrowth: 0.0072, bondsYield: 0.0449, inflationRate: 0.0192 },
  { year: 1966, stocksGrowth: -0.0997, stocksYield: 0.0333, bondsGrowth: 0.0369, bondsYield: 0.0465, inflationRate: 0.0335 },
  { year: 1967, stocksGrowth: 0.2380, stocksYield: 0.0304, bondsGrowth: -0.0158, bondsYield: 0.0570, inflationRate: 0.0304 },
  { year: 1968, stocksGrowth: 0.1081, stocksYield: 0.0300, bondsGrowth: 0.0327, bondsYield: 0.0616, inflationRate: 0.0472 },
  { year: 1969, stocksGrowth: -0.0825, stocksYield: 0.0331, bondsGrowth: -0.0501, bondsYield: 0.0788, inflationRate: 0.0611 },
  { year: 1970, stocksGrowth: 0.0356, stocksYield: 0.0370, bondsGrowth: 0.1675, bondsYield: 0.0650, inflationRate: 0.0557 },
  { year: 1971, stocksGrowth: 0.1412, stocksYield: 0.0300, bondsGrowth: 0.0979, bondsYield: 0.0589, inflationRate: 0.0327 },
  { year: 1972, stocksGrowth: 0.1876, stocksYield: 0.0270, bondsGrowth: 0.0282, bondsYield: 0.0641, inflationRate: 0.0341 },
  { year: 1973, stocksGrowth: -0.1466, stocksYield: 0.0360, bondsGrowth: -0.0111, bondsYield: 0.0674, inflationRate: 0.0871 },
  { year: 1974, stocksGrowth: -0.2647, stocksYield: 0.0540, bondsGrowth: 0.0199, bondsYield: 0.0740, inflationRate: 0.1234 },
  { year: 1975, stocksGrowth: 0.3700, stocksYield: 0.0410, bondsGrowth: 0.0361, bondsYield: 0.0775, inflationRate: 0.0694 },
  { year: 1976, stocksGrowth: 0.2384, stocksYield: 0.0380, bondsGrowth: 0.1598, bondsYield: 0.0687, inflationRate: 0.0486 },
  { year: 1977, stocksGrowth: -0.0718, stocksYield: 0.0460, bondsGrowth: 0.0129, bondsYield: 0.0778, inflationRate: 0.0670 },
  { year: 1978, stocksGrowth: 0.0656, stocksYield: 0.0530, bondsGrowth: -0.0078, bondsYield: 0.0913, inflationRate: 0.0902 },
  { year: 1979, stocksGrowth: 0.1852, stocksYield: 0.0520, bondsGrowth: 0.0067, bondsYield: 0.1033, inflationRate: 0.1331 },
  { year: 1980, stocksGrowth: 0.3174, stocksYield: 0.0530, bondsGrowth: -0.0299, bondsYield: 0.1243, inflationRate: 0.1252 },
  { year: 1981, stocksGrowth: -0.0491, stocksYield: 0.0540, bondsGrowth: 0.0820, bondsYield: 0.1398, inflationRate: 0.0892 },
  { year: 1982, stocksGrowth: 0.2042, stocksYield: 0.0490, bondsGrowth: 0.3281, bondsYield: 0.1047, inflationRate: 0.0383 },
  { year: 1983, stocksGrowth: 0.2234, stocksYield: 0.0430, bondsGrowth: 0.0320, bondsYield: 0.1182, inflationRate: 0.0379 },
  { year: 1984, stocksGrowth: 0.0615, stocksYield: 0.0450, bondsGrowth: 0.1373, bondsYield: 0.1155, inflationRate: 0.0395 },
  { year: 1985, stocksGrowth: 0.3124, stocksYield: 0.0420, bondsGrowth: 0.2571, bondsYield: 0.0899, inflationRate: 0.0380 },
  { year: 1986, stocksGrowth: 0.1849, stocksYield: 0.0340, bondsGrowth: 0.2428, bondsYield: 0.0722, inflationRate: 0.0110 },
  { year: 1987, stocksGrowth: 0.0523, stocksYield: 0.0360, bondsGrowth: -0.0496, bondsYield: 0.0886, inflationRate: 0.0443 },
  { year: 1988, stocksGrowth: 0.1650, stocksYield: 0.0360, bondsGrowth: 0.0822, bondsYield: 0.0914, inflationRate: 0.0442 },
  { year: 1989, stocksGrowth: 0.3149, stocksYield: 0.0330, bondsGrowth: 0.1769, bondsYield: 0.0793, inflationRate: 0.0465 },
  { year: 1990, stocksGrowth: -0.0317, stocksYield: 0.0360, bondsGrowth: 0.0624, bondsYield: 0.0824, inflationRate: 0.0611 },
  { year: 1991, stocksGrowth: 0.3055, stocksYield: 0.0310, bondsGrowth: 0.1500, bondsYield: 0.0670, inflationRate: 0.0306 },
  { year: 1992, stocksGrowth: 0.0767, stocksYield: 0.0290, bondsGrowth: 0.0740, bondsYield: 0.0670, inflationRate: 0.0290 },
  { year: 1993, stocksGrowth: 0.0999, stocksYield: 0.0270, bondsGrowth: 0.1421, bondsYield: 0.0580, inflationRate: 0.0275 },
  { year: 1994, stocksGrowth: 0.0133, stocksYield: 0.0280, bondsGrowth: -0.0804, bondsYield: 0.0784, inflationRate: 0.0267 },
  { year: 1995, stocksGrowth: 0.3743, stocksYield: 0.0230, bondsGrowth: 0.2348, bondsYield: 0.0558, inflationRate: 0.0254 },
  { year: 1996, stocksGrowth: 0.2307, stocksYield: 0.0200, bondsGrowth: 0.0143, bondsYield: 0.0643, inflationRate: 0.0332 },
  { year: 1997, stocksGrowth: 0.3336, stocksYield: 0.0160, bondsGrowth: 0.0994, bondsYield: 0.0575, inflationRate: 0.0170 },
  { year: 1998, stocksGrowth: 0.2858, stocksYield: 0.0130, bondsGrowth: 0.1492, bondsYield: 0.0465, inflationRate: 0.0161 },
  { year: 1999, stocksGrowth: 0.2104, stocksYield: 0.0120, bondsGrowth: -0.0825, bondsYield: 0.0645, inflationRate: 0.0268 },
  { year: 2000, stocksGrowth: -0.0910, stocksYield: 0.0120, bondsGrowth: 0.1666, bondsYield: 0.0511, inflationRate: 0.0339 },
  { year: 2001, stocksGrowth: -0.1189, stocksYield: 0.0140, bondsGrowth: 0.0557, bondsYield: 0.0505, inflationRate: 0.0155 },
  { year: 2002, stocksGrowth: -0.2210, stocksYield: 0.0180, bondsGrowth: 0.1512, bondsYield: 0.0383, inflationRate: 0.0238 },
  { year: 2003, stocksGrowth: 0.2869, stocksYield: 0.0160, bondsGrowth: 0.0038, bondsYield: 0.0425, inflationRate: 0.0188 },
  { year: 2004, stocksGrowth: 0.1088, stocksYield: 0.0160, bondsGrowth: 0.0449, bondsYield: 0.0422, inflationRate: 0.0326 },
  { year: 2005, stocksGrowth: 0.0491, stocksYield: 0.0180, bondsGrowth: 0.0287, bondsYield: 0.0439, inflationRate: 0.0342 },
  { year: 2006, stocksGrowth: 0.1579, stocksYield: 0.0180, bondsGrowth: 0.0196, bondsYield: 0.0470, inflationRate: 0.0254 },
  { year: 2007, stocksGrowth: 0.0549, stocksYield: 0.0190, bondsGrowth: 0.1021, bondsYield: 0.0402, inflationRate: 0.0408 },
  { year: 2008, stocksGrowth: -0.3700, stocksYield: 0.0320, bondsGrowth: 0.2010, bondsYield: 0.0221, inflationRate: 0.0010 },
  { year: 2009, stocksGrowth: 0.2646, stocksYield: 0.0200, bondsGrowth: -0.1112, bondsYield: 0.0384, inflationRate: 0.0272 },
  { year: 2010, stocksGrowth: 0.1506, stocksYield: 0.0180, bondsGrowth: 0.0846, bondsYield: 0.0329, inflationRate: 0.0150 },
  { year: 2011, stocksGrowth: 0.0211, stocksYield: 0.0210, bondsGrowth: 0.1604, bondsYield: 0.0188, inflationRate: 0.0296 },
  { year: 2012, stocksGrowth: 0.1600, stocksYield: 0.0220, bondsGrowth: 0.0297, bondsYield: 0.0176, inflationRate: 0.0174 },
  { year: 2013, stocksGrowth: 0.3239, stocksYield: 0.0190, bondsGrowth: -0.0910, bondsYield: 0.0303, inflationRate: 0.0150 },
  { year: 2014, stocksGrowth: 0.1369, stocksYield: 0.0190, bondsGrowth: 0.1075, bondsYield: 0.0217, inflationRate: 0.0076 },
  { year: 2015, stocksGrowth: 0.0138, stocksYield: 0.0210, bondsGrowth: 0.0128, bondsYield: 0.0227, inflationRate: 0.0073 },
  { year: 2016, stocksGrowth: 0.1196, stocksYield: 0.0200, bondsGrowth: 0.0069, bondsYield: 0.0245, inflationRate: 0.0207 },
  { year: 2017, stocksGrowth: 0.2183, stocksYield: 0.0180, bondsGrowth: 0.0280, bondsYield: 0.0241, inflationRate: 0.0211 },
  { year: 2018, stocksGrowth: -0.0438, stocksYield: 0.0210, bondsGrowth: -0.0002, bondsYield: 0.0268, inflationRate: 0.0191 },
  { year: 2019, stocksGrowth: 0.3149, stocksYield: 0.0180, bondsGrowth: 0.0964, bondsYield: 0.0192, inflationRate: 0.0229 },
  { year: 2020, stocksGrowth: 0.1840, stocksYield: 0.0160, bondsGrowth: 0.1133, bondsYield: 0.0093, inflationRate: 0.0136 },
  { year: 2021, stocksGrowth: 0.2871, stocksYield: 0.0130, bondsGrowth: -0.0442, bondsYield: 0.0151, inflationRate: 0.0704 },
  { year: 2022, stocksGrowth: -0.1811, stocksYield: 0.0170, bondsGrowth: -0.1783, bondsYield: 0.0387, inflationRate: 0.0645 },
  { year: 2023, stocksGrowth: 0.2629, stocksYield: 0.0160, bondsGrowth: 0.0553, bondsYield: 0.0388, inflationRate: 0.0335 },
  { year: 2024, stocksGrowth: 0.2423, stocksYield: 0.0150, bondsGrowth: 0.0168, bondsYield: 0.0443, inflationRate: 0.0270 },
  { year: 2025, stocksGrowth: 0.1788, stocksYield: 0.0130, bondsGrowth: 0.0670, bondsYield: 0.0425, inflationRate: 0.0270 },
];

