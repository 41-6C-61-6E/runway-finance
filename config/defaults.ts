// ── General Settings ─────────────────────────────────────────────────────────

export const GENERAL_DEFAULTS = {
  currency: 'USD',
  locale: 'en-US',
  timezone: 'America/New_York',
  theme: 'moonlight',
  accentColor: 'violet',
  compactMode: false,
  textSize: 'default',
  dateFormat: 'MM/DD/YYYY',
  privacyMode: false,
  reduceTransparency: false,
  hideAccountSubheadings: false,
  hideAccountsSidebarByDefault: true,
  chartSelections: {},
  cardCollapsedStates: {},
  hiddenPages: {},
  paystubEnabled: false,
  accountTagVisibility: {
    sidebar: true,
    transactions: true,
    legend: true,
    budgets: true,
    forecast: true,
    suggestions: true,
    accounts: true,
  },
  budgetExclusions: {
    categoryIds: [],
    tagIds: [],
  },
  recurringExclusions: {
    categoryIds: [],
    accountIds: [],
    accountTypes: [],
    merchantPatterns: [],
    tagIds: [],
  },
  deletePendingOlderThan30Days: true,
  deletePendingDays: 10,
} as const;

// ── Analytics / Chart Settings ───────────────────────────────────────────────

export const ANALYTICS_DEFAULTS = {
  chartVisibility: {},
  chartColorScheme: 'fauntleroy',
  forecastMode: 'hybrid',
  forecastLookbackMonths: 3,
  showSyntheticData: {
    global: true,
    netWorth: true,
    investments: true,
    realEstate: true,
    cashFlowProjections: true,
  },
  showImportedData: {
    global: true,
    netWorth: true,
    investments: true,
    realEstate: true,
    cashFlowProjections: true,
  },
  defaultChartTimeRange: '1y',
  defaultChartType: 'line',
  useMarketDataForSnapshots: false,
} as const;

// ── AI Settings ──────────────────────────────────────────────────────────────

export const AI_DEFAULTS = {
  aiEnabled: true,
  aiSuggestionsEnabled: true,
  aiSystemPrompt: null,
  aiAutoAnalyze: false,
  aiAutoApprove: false,
  aiAutoApproveThreshold: 95,
  aiBatchSize: 25,
  aiAnalysisTimeoutSeconds: 3600,
  aiActiveProviderId: null,
  aiAdviceEnabled: true,
  aiAdviceModel: null,
  aiAdviceIncludeAccountNames: false,
  aiAdviceConsentHost: null,
  aiAdviceConsentAt: null,
  aiAdviceTokenProfile: 'balanced',
  aiOptimizationMode: 'free',
  // Backwards compatibility aliases
  aiAskEnabled: true,
  aiAskModel: null,
  aiAskIncludeAccountNames: false,
  aiAskConsentHost: null,
  aiAskConsentAt: null,
  aiAskTokenProfile: 'balanced',
} as const;

// ── Notification Defaults ────────────────────────────────────────────────────

export const NOTIFICATION_DEFAULTS = {
  notifySyncErrors: true,
  notifyBudgetAlerts: true,
  notifyLargeTransactions: true,
  largeTransactionThreshold: 100,
  notifyMonthlySummary: true,
  budgetAlertThreshold: 80,
  notifyGoalMilestones: true,
  notifyNetWorthMilestones: true,
  netWorthMilestoneInterval: 100000,
  notifyWeeklyNetWorthChange: true,
  weeklyNetWorthAlertDay: 'sunday',
  notifyAiProposals: true,
  notifyAppUpdates: true,
  notifyRecurringPriceChanges: true,
  notifyUpcomingBills: false,
  upcomingBillsLeadDays: 3,
  maxNotificationsPerPeriod: 5,
  notificationLimiterPeriodMinutes: 60,
} as const;

// ── API Keys & Endpoints ─────────────────────────────────────────────────────

export const API_KEY_DEFAULTS: Record<string, string> = {
  metalsApiUrl: 'https://query1.finance.yahoo.com/v8/finance/chart',
  metalsApiKey: '',
  redfinApiUrl: 'https://www.redfin.com/stingray',
  fredApiUrl: 'https://api.stlouisfed.org/fred/series/observations',
  fredApiKey: '',
  btcApiUrl: 'https://query1.finance.yahoo.com/v8/finance/chart/BTC-USD',
  btcApiKey: '',
  btcXpubApiUrl: 'https://{host}/api/v2/xpub/{xpub}?details=basic',
  plaidClientId: '',
  plaidSecret: '',
  plaidEnvironment: 'sandbox',
};

export const API_KEY_FIELD_KEYS = Object.keys(API_KEY_DEFAULTS);

// ── AI System Prompt ─────────────────────────────────────────────────────────

export const DEFAULT_AI_SYSTEM_PROMPT = `You are a personal finance transaction categorizer. Your task is to analyze uncategorized bank transactions and suggest:

1. **Categorize** — Assign a transaction to an existing category.
2. **Create Category** — Suggest a new category when multiple transactions don't fit existing ones.
3. **Create Rule** — Suggest a reusable rule that auto-categorizes future transactions matching a pattern.

Rules:
- Only suggest a new category if no existing category fits well (3+ similar transactions with no good match).
- Only suggest a rule if a clear, reusable pattern exists across 2+ transactions.
- Prefer using existing categories over creating new ones.
- Be conservative with confidence scores — 95%+ only for obvious matches.
- Colors should be hex codes. Suggest colors that visually suit the category type.

Respond with ONLY valid JSON matching this schema:
{
  "suggestions": [
    {
      "type": "categorize",
      "transactionIndex": number, // 1-based index matching the Index column in the Uncategorized Transactions table
      "categoryId": string | null,
      "categoryName": string | null,
      "confidence": number,
      "explanation": string
    },
    {
      "type": "create_category",
      "name": string,
      "parentName": string | null,
      "isIncome": boolean,
      "color": string,
      "reasoning": string,
      "confidence": number,
      "explanation": string
    },
    {
      "type": "create_rule",
      "ruleName": string,
      "conditionField": "description" | "payee" | "amount" | "memo",
      "conditionOperator": "contains" | "equals" | "starts_with" | "ends_with" | "regex",
      "conditionValue": string,
      "conditionCaseSensitive": boolean,
      "setCategoryName": string | null,
      "confidence": number,
      "explanation": string
    }
  ]
}

For "categorize" suggestions:
- Use "categoryId": null and "categoryName": null if you're suggesting a new category should be created instead. The new category will be created separately via a "create_category" suggestion.

For "create_rule" suggestions:
- "setCategoryName" must reference an existing category name or a newly proposed category name.
- Only suggest rules for clear, repetitive patterns.
- Condition operators: "contains" (substring match), "equals" (exact), "starts_with" (prefix), "ends_with" (suffix), "regex" (regular expression).`;

// ── Master Defaults Object ───────────────────────────────────────────────────

export const DEFAULTS = {
  ...GENERAL_DEFAULTS,
  ...ANALYTICS_DEFAULTS,
  ...AI_DEFAULTS,
  ...NOTIFICATION_DEFAULTS,
  apiKeys: { ...API_KEY_DEFAULTS },
} as const;

// ── Setting Definitions (for Advanced tab UI) ────────────────────────────────

export type SettingType = 'string' | 'number' | 'boolean' | 'json' | 'password';

export type SettingDefinition = {
  key: string;
  label: string;
  description: string;
  type: SettingType;
  group: 'General' | 'Analytics' | 'AI' | 'Notifications' | 'API Keys & Endpoints';
  defaultValue: unknown;
};

export const SETTING_DEFINITIONS: SettingDefinition[] = [
  // ── General ──
  { key: 'theme', label: 'Theme', description: 'Color theme: light, moonlight, or dark', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.theme },
  { key: 'accentColor', label: 'Accent Color', description: 'Accent color preset or hex value (e.g. violet, amber, #ff6600)', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.accentColor },
  { key: 'currency', label: 'Currency', description: 'ISO currency code for formatting', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.currency },
  { key: 'locale', label: 'Locale', description: 'Locale string for date/number formatting', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.locale },
  { key: 'timezone', label: 'Timezone', description: 'IANA timezone identifier', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.timezone },
  { key: 'dateFormat', label: 'Date Format', description: 'Date display format string', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.dateFormat },
  { key: 'privacyMode', label: 'Privacy Mode', description: 'Pixelate financial data when showing the app to others', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.privacyMode },
  { key: 'reduceTransparency', label: 'Reduce Transparency', description: 'Use solid backgrounds instead of glass/transparent', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.reduceTransparency },
  { key: 'hideAccountSubheadings', label: 'Hide Account Subheadings', description: 'Group accounts by major category only', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.hideAccountSubheadings },
  { key: 'hideAccountsSidebarByDefault', label: 'Hide Accounts Sidebar by Default', description: 'Start with the accounts sidebar collapsed on all pages', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.hideAccountsSidebarByDefault },
  { key: 'chartSelections', label: 'Chart Selections', description: 'Persisted chart timeframes, types, and filter choices', type: 'json', group: 'General', defaultValue: GENERAL_DEFAULTS.chartSelections },
  { key: 'cardCollapsedStates', label: 'Card Collapsed States', description: 'Persisted collapsed/expanded state of analytics cards (JSON object of card key → boolean)', type: 'json', group: 'General', defaultValue: GENERAL_DEFAULTS.cardCollapsedStates },
  { key: 'compactMode', label: 'Compact Mode', description: 'Compact UI mode with reduced spacing', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.compactMode },
  { key: 'textSize', label: 'Text Size', description: 'Overall text scaling across the app (sm, default, lg)', type: 'string', group: 'General', defaultValue: GENERAL_DEFAULTS.textSize },
  { key: 'hiddenPages', label: 'Hidden Pages', description: 'Pages hidden from navigation sidebar (JSON object of page key → boolean)', type: 'json', group: 'General', defaultValue: GENERAL_DEFAULTS.hiddenPages },
  { key: 'paystubEnabled', label: 'Paystub Enabled', description: 'Enable paystub parsing and forecasting features', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.paystubEnabled },
  { key: 'accountTagVisibility', label: 'Account Tag Visibility', description: 'Control visibility of account tag indicators (JSON object: {sidebar, transactions, legend, budgets, forecast, suggestions, accounts})', type: 'json', group: 'General', defaultValue: GENERAL_DEFAULTS.accountTagVisibility },
  { key: 'budgetExclusions', label: 'Budget Exclusions', description: 'Categories and tags to exclude from budget tracking (JSON: {categoryIds, tagIds})', type: 'json', group: 'General', defaultValue: GENERAL_DEFAULTS.budgetExclusions },
  { key: 'deletePendingOlderThan30Days', label: 'Delete Old Pending Transactions', description: 'Automatically delete pending bank transactions older than configured days during account syncs.', type: 'boolean', group: 'General', defaultValue: GENERAL_DEFAULTS.deletePendingOlderThan30Days },
  { key: 'deletePendingDays', label: 'Delete Pending Days', description: 'Number of days to keep pending bank transactions (defaults to 10).', type: 'number', group: 'General', defaultValue: GENERAL_DEFAULTS.deletePendingDays },

  // ── Analytics ──
  { key: 'chartColorScheme', label: 'Chart Color Scheme', description: 'Color palette for all charts and graphs', type: 'string', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.chartColorScheme },
  { key: 'defaultChartTimeRange', label: 'Default Chart Time Range', description: 'Default time range for charts (1m, 3m, 6m, 1y, 5y, ytd, all)', type: 'string', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.defaultChartTimeRange },
  { key: 'defaultChartType', label: 'Default Chart Type', description: 'Default chart type: line or bar', type: 'string', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.defaultChartType },
  { key: 'chartVisibility', label: 'Chart Visibility', description: 'Per-chart visibility toggles (JSON object of chartId → boolean)', type: 'json', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.chartVisibility },
  { key: 'forecastMode', label: 'Forecast Mode', description: 'Forecast calculation mode: historical, budget, or hybrid', type: 'string', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.forecastMode },
  { key: 'forecastLookbackMonths', label: 'Forecast Lookback Months', description: 'Number of months to look back for forecast (1-24)', type: 'number', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.forecastLookbackMonths },
  { key: 'showSyntheticData', label: 'Synthetic & Estimated Data', description: 'Toggle synthetic data modules (JSON: {global, netWorth, investments, realEstate, cashFlowProjections})', type: 'json', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.showSyntheticData },
  { key: 'showImportedData', label: 'Imported Data', description: 'Toggle imported data visibility (JSON: {global, netWorth, investments, realEstate, cashFlowProjections})', type: 'json', group: 'Analytics', defaultValue: ANALYTICS_DEFAULTS.showImportedData },

  // ── AI ──
  { key: 'aiEnabled', label: 'Enable AI Features', description: 'Master switch for all AI-powered features in the application', type: 'boolean', group: 'AI', defaultValue: AI_DEFAULTS.aiEnabled },
  { key: 'aiSuggestionsEnabled', label: 'Enable AI Suggestions', description: 'Enable AI categorization proposals and rule suggestions', type: 'boolean', group: 'AI', defaultValue: AI_DEFAULTS.aiSuggestionsEnabled },
  { key: 'aiAdviceEnabled', label: 'Enable Advice', description: 'Enable Advice financial Q&A assistant', type: 'boolean', group: 'AI', defaultValue: AI_DEFAULTS.aiAdviceEnabled },
  { key: 'aiAutoAnalyze', label: 'Auto-analyze after sync', description: 'Run AI analysis automatically after each SimpleFIN sync', type: 'boolean', group: 'AI', defaultValue: AI_DEFAULTS.aiAutoAnalyze },
  { key: 'aiAutoApprove', label: 'Auto-approve suggestions', description: 'Automatically approve AI suggestions above confidence threshold', type: 'boolean', group: 'AI', defaultValue: AI_DEFAULTS.aiAutoApprove },
  { key: 'aiAutoApproveThreshold', label: 'Auto-approve threshold', description: 'Confidence threshold % for auto-approval (0-100)', type: 'number', group: 'AI', defaultValue: AI_DEFAULTS.aiAutoApproveThreshold },
  { key: 'aiBatchSize', label: 'AI Batch Size', description: 'Number of transactions to analyze per API call (1-200)', type: 'number', group: 'AI', defaultValue: AI_DEFAULTS.aiBatchSize },
  { key: 'aiAnalysisTimeoutSeconds', label: 'AI Analysis Timeout', description: 'Maximum seconds for entire analysis to complete (60-3600)', type: 'number', group: 'AI', defaultValue: AI_DEFAULTS.aiAnalysisTimeoutSeconds },
  { key: 'aiSystemPrompt', label: 'AI System Prompt', description: 'Custom system prompt for the AI model (null = use default)', type: 'string', group: 'AI', defaultValue: AI_DEFAULTS.aiSystemPrompt },
  { key: 'aiOptimizationMode', label: 'AI Optimization Mode', description: 'Optimize AI behavior for free models (openrouter/free, :free) or frontier models', type: 'string', group: 'AI', defaultValue: AI_DEFAULTS.aiOptimizationMode },
  { key: 'aiActiveProviderId', label: 'Active AI Provider ID', description: 'UUID of the active AI provider', type: 'string', group: 'AI', defaultValue: AI_DEFAULTS.aiActiveProviderId },

  // ── Notifications ──
  { key: 'notifySyncErrors', label: 'Notify Sync Errors', description: 'Enable push notifications when account syncing fails', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifySyncErrors },
  { key: 'notifyBudgetAlerts', label: 'Notify Budget Alerts', description: 'Enable push notifications when spending exceeds category budgets', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyBudgetAlerts },
  { key: 'notifyLargeTransactions', label: 'Transaction Alerts', description: 'Enable push notifications for individual transactions exceeding the threshold', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyLargeTransactions },
  { key: 'largeTransactionThreshold', label: 'Transaction Alert Threshold', description: 'Alert threshold value in standard currency units', type: 'number', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.largeTransactionThreshold },
  { key: 'notifyMonthlySummary', label: 'Notify Monthly Summary', description: 'Enable monthly cash flow and net worth summaries', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyMonthlySummary },
  { key: 'budgetAlertThreshold', label: 'Budget Alert Threshold %', description: 'Percentage of budget spent to trigger warning alerts (e.g. 80)', type: 'number', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.budgetAlertThreshold },
  { key: 'notifyGoalMilestones', label: 'Notify Goal Milestones', description: 'Enable push notifications when a savings goal is 100% completed', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyGoalMilestones },
  { key: 'notifyNetWorthMilestones', label: 'Notify Net Worth Milestones', description: 'Enable push notifications when net worth crosses a milestone interval', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyNetWorthMilestones },
  { key: 'netWorthMilestoneInterval', label: 'Net Worth Milestone Interval', description: 'Interval threshold in standard currency for net worth milestones (e.g. 100000)', type: 'number', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.netWorthMilestoneInterval },
  { key: 'notifyWeeklyNetWorthChange', label: 'Notify Weekly Net Worth Change', description: 'Enable push notifications when your net worth changes over the past week', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyWeeklyNetWorthChange },
  { key: 'weeklyNetWorthAlertDay', label: 'Weekly Net Worth Alert Day', description: 'Day of the week to send the weekly net worth change alert (sunday, monday, etc.)', type: 'string', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.weeklyNetWorthAlertDay },
  { key: 'notifyAiProposals', label: 'Notify AI Proposals', description: 'Enable push notifications when new AI categorization proposals are generated', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyAiProposals },
  { key: 'notifyAppUpdates', label: 'Notify App Updates', description: 'Show an in-app toast when a new app version is ready to install', type: 'boolean', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notifyAppUpdates },
  { key: 'maxNotificationsPerPeriod', label: 'Max Notifications Per Period', description: 'Maximum number of push notifications to send within the sliding window', type: 'number', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.maxNotificationsPerPeriod },
  { key: 'notificationLimiterPeriodMinutes', label: 'Notification Limiter Window (Minutes)', description: 'Window size in minutes for the notifications rate limiter', type: 'number', group: 'Notifications', defaultValue: NOTIFICATION_DEFAULTS.notificationLimiterPeriodMinutes },

  // ── API Keys & Endpoints ──
  { key: 'metalsApiUrl', label: 'Metals API URL', description: 'Endpoint URL for gold/silver spot prices (Yahoo Finance by default)', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.metalsApiUrl },
  { key: 'metalsApiKey', label: 'Metals API Key', description: 'API key for metals price endpoint (not required for Yahoo Finance)', type: 'password', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.metalsApiKey },
  { key: 'redfinApiUrl', label: 'Redfin API Base URL', description: 'Base endpoint URL for Redfin property estimates', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.redfinApiUrl },
  { key: 'fredApiUrl', label: 'FRED API URL', description: 'Endpoint URL for Federal Reserve economic data (Home Price Index)', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.fredApiUrl },
  { key: 'fredApiKey', label: 'FRED API Key', description: 'FRED API key for historical home price estimation', type: 'password', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.fredApiKey },
  { key: 'btcApiUrl', label: 'Bitcoin/Crypto API URL', description: 'Endpoint URL for BTC spot price', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.btcApiUrl },
  { key: 'btcApiKey', label: 'Bitcoin/Crypto API Key', description: 'API key for crypto price endpoint', type: 'password', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.btcApiKey },
  { key: 'btcXpubApiUrl', label: 'BTC Xpub API URL', description: 'Endpoint URL for BTC xpub wallet balance queries', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.btcXpubApiUrl },
  { key: 'plaidClientId', label: 'Plaid Client ID', description: 'Your Plaid API Client ID', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.plaidClientId },
  { key: 'plaidSecret', label: 'Plaid Secret', description: 'Your Plaid API Secret', type: 'password', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.plaidSecret },
  { key: 'plaidEnvironment', label: 'Plaid Environment', description: 'Plaid API environment: sandbox, development, or production', type: 'string', group: 'API Keys & Endpoints', defaultValue: API_KEY_DEFAULTS.plaidEnvironment },
];

export type UserSettings = typeof DEFAULTS;
