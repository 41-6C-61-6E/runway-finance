import { describe, it, expect } from 'vitest';
import {
  extractJsonObject,
  isJsonFormatRejection,
  shouldProposeCategory,
  shouldProposeRule,
  parseAiContent,
  buildPayload,
} from '@/lib/services/ai-categorizer';

describe('extractJsonObject', () => {
  it('extracts the first balanced JSON object from text', () => {
    const text = 'Some prose before { "key": "value" } some prose after';
    const result = extractJsonObject(text);
    expect(result).toBe('{ "key": "value" }');
  });

  it('returns null when no JSON object found', () => {
    const text = 'Just some text without JSON';
    const result = extractJsonObject(text);
    expect(result).toBeNull();
  });

  it('handles nested JSON objects', () => {
    const text = 'Before { "outer": { "inner": "value" } } after';
    const result = extractJsonObject(text);
    expect(result).toBe('{ "outer": { "inner": "value" } }');
  });
});

describe('isJsonFormatRejection', () => {
  it('detects response_format rejection', () => {
    expect(isJsonFormatRejection('response_format rejected')).toBe(true);
  });

  it('detects json_object rejection', () => {
    expect(isJsonFormatRejection('json_object not supported')).toBe(true);
  });

  it('detects response format rejection', () => {
    expect(isJsonFormatRejection('response format error')).toBe(true);
  });

  it('detects grammar rejection', () => {
    expect(isJsonFormatRejection('grammar error')).toBe(true);
  });

  it('detects OpenRouter 404 endpoint/parameter and structured_outputs rejections', () => {
    expect(
      isJsonFormatRejection('No endpoints found that can handle the requested parameters')
    ).toBe(true);
    expect(isJsonFormatRejection('structured_outputs is not supported')).toBe(true);
  });

  it('returns false for non-rejection messages', () => {
    expect(isJsonFormatRejection('success')).toBe(false);
    expect(isJsonFormatRejection('network error')).toBe(false);
  });
});

describe('shouldProposeCategory (frequency gate)', () => {
  const existingCategories = [
    { name: 'Groceries' },
    { name: 'Dining Out' },
    { name: 'Utilities' },
  ];

  it('rejects if the category already exists (case-insensitive)', () => {
    const suggestions = [
      { type: 'categorize', categoryName: 'groceries' },
      { type: 'categorize', categoryName: 'Groceries' },
    ];
    expect(shouldProposeCategory('Groceries', existingCategories, suggestions)).toBe(false);
    expect(shouldProposeCategory('groceries', existingCategories, suggestions)).toBe(false);
  });

  it('rejects if fewer than 2 transactions in the batch are assigned to it (Issue 2 gate)', () => {
    const suggestions = [
      { type: 'categorize', categoryName: 'Pet Care' },
      { type: 'categorize', categoryName: 'Dining Out' },
    ];
    // Only 1 transaction mapped to 'Pet Care' -> reject
    expect(shouldProposeCategory('Pet Care', existingCategories, suggestions)).toBe(false);
  });

  it('accepts when at least 2 transactions in the batch are assigned to the new category', () => {
    const suggestions = [
      { type: 'categorize', categoryName: 'Pet Care' },
      { type: 'categorize', categoryName: 'Pet Care' },
      { type: 'categorize', categoryName: 'Pet Care' },
    ];
    expect(shouldProposeCategory('Pet Care', existingCategories, suggestions)).toBe(true);
  });
});

describe('shouldProposeRule (frequency gate)', () => {
  const batchTxns = [
    { id: '1', description: 'Netflix monthly', payee: 'Netflix', amount: '-15.99', memo: null, categoryId: null },
    { id: '2', description: 'Netflix subscription', payee: 'Netflix', amount: '-15.99', memo: null, categoryId: null },
    { id: '3', description: 'Exo Travel Tour', payee: 'Exo Travel', amount: '-240.00', memo: null, categoryId: null },
  ];

  it('rejects a rule when fewer than 2 transactions match in the batch (Issue 2 gate)', () => {
    const ruleForOneOff = {
      conditionField: 'payee',
      conditionOperator: 'contains',
      conditionValue: 'Exo Travel',
    };
    // Only 1 transaction matches 'Exo Travel' -> dropped!
    expect(shouldProposeRule(ruleForOneOff, batchTxns)).toBe(false);
  });

  it('accepts a rule when 2 or more transactions match in the batch', () => {
    const ruleForRecurring = {
      conditionField: 'payee',
      conditionOperator: 'contains',
      conditionValue: 'Netflix',
    };
    // 2 transactions match 'Netflix' -> kept!
    expect(shouldProposeRule(ruleForRecurring, batchTxns)).toBe(true);
  });

  it('rejects if rule fields are missing', () => {
    expect(shouldProposeRule({ conditionField: '', conditionOperator: '', conditionValue: '' }, batchTxns)).toBe(false);
  });

  it('differentiates user abort from batch timeout so no timeout error is added', async () => {
    const abortController = new AbortController();
    abortController.abort();

    // Call analyzeUncategorized with an already aborted controller
    const { analyzeUncategorized } = await import('@/lib/services/ai-categorizer');
    const logs: string[] = [];
    const result = await analyzeUncategorized(
      'user_test_cancel',
      undefined,
      (msg) => logs.push(msg),
      abortController
    );

    // Errors should not contain "timed out"
    expect(result.errors.some((e) => e.includes('timed out'))).toBe(false);
  });
});

describe('parseAiContent (per-item tolerance)', () => {
  it('coerces numeric strings, clamps confidence, and skips invalid items without losing valid ones', () => {
    const raw = JSON.stringify({
      suggestions: [
        {
          type: 'categorize',
          transactionIndex: '1',
          categoryId: '2',
          categoryName: 'Dining',
          confidence: '92',
          explanation: 'Restaurant charge',
        },
        {
          type: 'unknown_type',
          confidence: 0.9,
        },
        {
          type: 'categorize',
          transactionIndex: 'not-a-number',
          categoryId: '1',
          confidence: 0.8,
        },
        {
          type: 'categorize',
          transactionIndex: 2,
          categoryId: '1',
          categoryName: 'Groceries',
          confidence: '0.88',
        },
      ],
    });

    const parsed = parseAiContent(raw);
    expect(parsed.suggestions).toHaveLength(2);
    expect(parsed.suggestions[0]).toMatchObject({
      type: 'categorize',
      transactionIndex: 1,
      categoryId: '2',
      categoryName: 'Dining',
      confidence: 0.92,
      explanation: 'Restaurant charge',
    });
    expect(parsed.suggestions[1]).toMatchObject({
      type: 'categorize',
      transactionIndex: 2,
      categoryId: '1',
      categoryName: 'Groceries',
      confidence: 0.88,
      explanation: '',
    });
  });
});

describe('buildPayload (compact category ID resolution)', () => {
  const txns = [
    { index: 1, id: 'tx-1', description: 'Whole Foods', payee: 'Whole Foods', memo: null, amount: '-84.20', date: '2026-10-01', accountType: 'checking' },
  ];
  const categories = [
    { id: 'uuid-groceries', name: 'Groceries', parentName: null, parentId: null, color: '#10b981', isIncome: false },
    { id: 'uuid-dining', name: 'Dining', parentName: null, parentId: null, color: '#f59e0b', isIncome: false },
  ];

  it('resolves compact 1-based category index and populates category name when omitted', () => {
    const payload = buildPayload(
      {
        type: 'categorize',
        transactionIndex: 1,
        categoryId: '2',
        categoryName: null,
        confidence: 0.9,
        explanation: 'Lunch',
      },
      txns,
      categories,
    );
    expect(payload).toEqual({
      type: 'categorize',
      transactionId: 'tx-1',
      transactionDescription: 'Whole Foods',
      proposedCategoryId: 'uuid-dining',
      proposedCategoryName: 'Dining',
    });
  });

  it('keeps exact UUID matching and falls back to case-insensitive name matching', () => {
    const byUuid = buildPayload(
      {
        type: 'categorize',
        transactionIndex: 1,
        categoryId: 'uuid-groceries',
        categoryName: 'Groceries',
        confidence: 0.95,
        explanation: 'Market',
      },
      txns,
      categories,
    );
    expect(byUuid?.proposedCategoryId).toBe('uuid-groceries');

    const byName = buildPayload(
      {
        type: 'categorize',
        transactionIndex: 1,
        categoryId: 'bad-id',
        categoryName: 'dining',
        confidence: 0.85,
        explanation: 'Cafe',
      },
      txns,
      categories,
    );
    expect(byName?.proposedCategoryId).toBe('uuid-dining');
  });
});