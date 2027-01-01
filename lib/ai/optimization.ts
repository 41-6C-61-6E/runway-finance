/**
 * Pure, dependency-free AI optimization profiles for free vs. frontier models.
 */

export type AiOptimizationMode = 'free' | 'frontier';

export interface AiOptimizationProfile {
  mode: AiOptimizationMode;
  recommendedBatchSize: number;
  interBatchDelayMs: number;
  preferJsonResponseFormat: boolean;
  adviceReasoningEffort: 'low' | 'medium';
  categorizerReasoningEffort: 'minimal' | 'low';
  adviceTokenProfile: 'balanced' | 'frontier';
  includePackCatalogMaxPacks: number;
  requestTimeoutMs: number;
  reasoningMaxTokensFloor: number;
  maxRulesInPrompt: number;
}

const FREE_PROFILE: AiOptimizationProfile = {
  mode: 'free',
  recommendedBatchSize: 10,
  interBatchDelayMs: 2000,
  preferJsonResponseFormat: false,
  adviceReasoningEffort: 'low',
  categorizerReasoningEffort: 'minimal',
  adviceTokenProfile: 'balanced',
  includePackCatalogMaxPacks: 3,
  requestTimeoutMs: 45_000,
  reasoningMaxTokensFloor: 4096,
  maxRulesInPrompt: 40,
};

const FRONTIER_PROFILE: AiOptimizationProfile = {
  mode: 'frontier',
  recommendedBatchSize: 25,
  interBatchDelayMs: 0,
  preferJsonResponseFormat: true,
  adviceReasoningEffort: 'medium',
  categorizerReasoningEffort: 'low',
  adviceTokenProfile: 'frontier',
  includePackCatalogMaxPacks: 5,
  requestTimeoutMs: 60_000,
  reasoningMaxTokensFloor: 6144,
  maxRulesInPrompt: 100,
};

export function getAiOptimizationProfile(mode?: string | null): AiOptimizationProfile {
  return mode === 'frontier' ? FRONTIER_PROFILE : FREE_PROFILE;
}

export function isFreeModelId(model?: string | null): boolean {
  if (!model) return false;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  return normalized.endsWith(':free') || normalized === 'openrouter/free';
}

export function getOpenRouterHeaders(): Record<string, string> {
  return {
    'HTTP-Referer': 'https://runwayfinance.app',
    'X-Title': 'Runway Finance',
  };
}
