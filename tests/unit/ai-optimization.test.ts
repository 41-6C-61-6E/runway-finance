import { describe, it, expect } from 'vitest';
import {
  getAiOptimizationProfile,
  getOpenRouterHeaders,
  isFreeModelId,
} from '@/lib/ai/optimization';

describe('AI optimization helpers', () => {
  describe('isFreeModelId', () => {
    it('matches :free suffix and openrouter/free case-insensitively', () => {
      expect(isFreeModelId('openrouter/free')).toBe(true);
      expect(isFreeModelId('OPENROUTER/FREE')).toBe(true);
      expect(isFreeModelId(' openrouter/free ')).toBe(true);
      expect(isFreeModelId('meta-llama/llama-3.3-70b-instruct:free')).toBe(true);
      expect(isFreeModelId('google/gemini-2.0-flash-exp:FREE')).toBe(true);
    });

    it('returns false for paid models and empty values', () => {
      expect(isFreeModelId('openai/gpt-4o-mini')).toBe(false);
      expect(isFreeModelId('anthropic/claude-3.5-sonnet')).toBe(false);
      expect(isFreeModelId('')).toBe(false);
      expect(isFreeModelId('   ')).toBe(false);
      expect(isFreeModelId(null)).toBe(false);
      expect(isFreeModelId(undefined)).toBe(false);
    });
  });

  describe('getAiOptimizationProfile', () => {
    it('returns free profile by default and for unknown modes', () => {
      const free = getAiOptimizationProfile('free');
      expect(free).toEqual(getAiOptimizationProfile(undefined));
      expect(free).toEqual(getAiOptimizationProfile(null));
      expect(free).toEqual(getAiOptimizationProfile('unknown'));
      expect(free.mode).toBe('free');
      expect(free.recommendedBatchSize).toBe(10);
      expect(free.interBatchDelayMs).toBe(2000);
      expect(free.preferJsonResponseFormat).toBe(false);
      expect(free.adviceReasoningEffort).toBe('low');
      expect(free.categorizerReasoningEffort).toBe('minimal');
      expect(free.adviceTokenProfile).toBe('balanced');
      expect(free.includePackCatalogMaxPacks).toBe(3);
      expect(free.requestTimeoutMs).toBe(45_000);
      expect(free.reasoningMaxTokensFloor).toBe(4096);
      expect(free.maxRulesInPrompt).toBe(40);
    });

    it('returns frontier profile when mode is frontier', () => {
      const frontier = getAiOptimizationProfile('frontier');
      expect(frontier.mode).toBe('frontier');
      expect(frontier.recommendedBatchSize).toBe(25);
      expect(frontier.interBatchDelayMs).toBe(0);
      expect(frontier.preferJsonResponseFormat).toBe(true);
      expect(frontier.adviceReasoningEffort).toBe('medium');
      expect(frontier.categorizerReasoningEffort).toBe('low');
      expect(frontier.adviceTokenProfile).toBe('frontier');
      expect(frontier.includePackCatalogMaxPacks).toBe(5);
      expect(frontier.requestTimeoutMs).toBe(60_000);
      expect(frontier.reasoningMaxTokensFloor).toBe(6144);
      expect(frontier.maxRulesInPrompt).toBe(100);
    });
  });

  describe('getOpenRouterHeaders', () => {
    it('returns Runway Finance attribution headers', () => {
      expect(getOpenRouterHeaders()).toEqual({
        'HTTP-Referer': 'https://runwayfinance.app',
        'X-Title': 'Runway Finance',
      });
    });
  });
});
