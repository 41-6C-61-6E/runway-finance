import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runAdviceOrchestrator } from '@/lib/advice/orchestrator';
import type { FinanceContext } from '@/lib/finance/context';
import type { ResolvedProvider } from '@/lib/ai/client';

const mockStreamChat = vi.fn();

vi.mock('@/lib/ai/client', () => ({
  streamChat: (args: any) => mockStreamChat(args),
}));

vi.mock('@/lib/advice/snapshot', () => ({
  getAdviceSnapshot: vi.fn().mockResolvedValue('## Snapshot\nNet Worth: $500,000'),
}));

vi.mock('@/lib/finance/categories', () => ({
  getCategorySpending: vi.fn().mockResolvedValue([
    { name: 'Dining', amount: 500, transactionCount: 10 },
  ]),
}));

describe('Advice Orchestrator', () => {
  const dummyCtx = {
    userId: 'u1',
    dek: new Uint8Array(32),
    settings: {} as any,
    now: new Date('2026-10-15T12:00:00Z'),
    getAccounts: vi.fn().mockResolvedValue([]),
  } as unknown as FinanceContext;

  const dummyProvider: ResolvedProvider = {
    providerId: 'p1',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.3-70b-instruct:free',
    fallbacks: [],
    apiKey: 'secret',
    host: 'openrouter.ai',
    isOpenRouter: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function collectEvents(generator: AsyncGenerator<any>) {
    const events: any[] = [];
    for await (const ev of generator) {
      events.push(ev);
    }
    return events;
  }

  it('runs a normal 1-call stream when model provides direct answer', async () => {
    mockStreamChat.mockImplementation(async function* () {
      yield { type: 'text', text: 'You have a healthy savings rate ' };
      yield { type: 'text', text: 'of 25% this year.' };
    });

    const stream = runAdviceOrchestrator({
      ctx: dummyCtx,
      provider: dummyProvider,
      messages: [{ role: 'user', content: 'What is my savings rate?' }],
    });

    const events = await collectEvents(stream);

    expect(mockStreamChat).toHaveBeenCalledTimes(1);

    const tokenTexts = events.filter((e) => e.type === 'token').map((e) => e.text).join('');
    expect(tokenTexts).toBe('You have a healthy savings rate of 25% this year.');

    const doneEvent = events.find((e) => e.type === 'done');
    expect(doneEvent).toBeDefined();
    expect(doneEvent.providerCalls).toBe(1);
  });

  it('buffers @@NEED on call #1, fetches extra pack, and makes call #2 without leaking @@NEED', async () => {
    let callIndex = 0;
    mockStreamChat.mockImplementation(async function* () {
      callIndex++;
      if (callIndex === 1) {
        // Call #1 requests extra data pack
        yield { type: 'text', text: '@@NEED ' };
        yield { type: 'text', text: '{"packs":[{"id":"category_spending"}]}' };
      } else {
        // Call #2 answers with the extra data
        yield { type: 'text', text: 'Based on your category spending data, ' };
        yield { type: 'text', text: 'dining was your largest expense.' };
      }
    });

    const stream = runAdviceOrchestrator({
      ctx: dummyCtx,
      provider: dummyProvider,
      messages: [{ role: 'user', content: 'Break down my dining spending' }],
    });

    const events = await collectEvents(stream);

    // Assert exactly 2 provider calls were made
    expect(mockStreamChat).toHaveBeenCalledTimes(2);

    // Assert call #2 received the gathered pack
    const call2Messages = mockStreamChat.mock.calls[1][0].messages;
    const call2System = call2Messages.find((m: any) => m.role === 'system')?.content ?? '';
    expect(call2System).toContain('Category Spending');

    // Assert @@NEED was NOT yielded to the client
    const tokenTexts = events.filter((e) => e.type === 'token').map((e) => e.text).join('');
    expect(tokenTexts).not.toContain('@@NEED');
    expect(tokenTexts).toBe('Based on your category spending data, dining was your largest expense.');

    // Assert status transition included fetching_more
    expect(events.some((e) => e.type === 'status' && e.phase === 'fetching_more')).toBe(true);

    const doneEvent = events.find((e) => e.type === 'done');
    expect(doneEvent.providerCalls).toBe(2);
  });

  it('falls back gracefully if call #2 still returns @@NEED without looping', async () => {
    mockStreamChat.mockImplementation(async function* () {
      yield { type: 'text', text: '@@NEED {"packs":[{"id":"category_spending"}]}' };
    });

    const stream = runAdviceOrchestrator({
      ctx: dummyCtx,
      provider: dummyProvider,
      messages: [{ role: 'user', content: 'What is my budget?' }],
    });

    const events = await collectEvents(stream);

    // Guaranteed max 2 provider calls
    expect(mockStreamChat).toHaveBeenCalledTimes(2);

    const tokenTexts = events.filter((e) => e.type === 'token').map((e) => e.text).join('');
    expect(tokenTexts).toContain("I couldn't get the data needed for that question.");
    expect(tokenTexts).not.toContain('@@NEED');
  });

  it('handles invalid @@NEED JSON on call #1 and makes call #2 with fallback prompt', async () => {
    let callIndex = 0;
    mockStreamChat.mockImplementation(async function* () {
      callIndex++;
      if (callIndex === 1) {
        yield { type: 'text', text: '@@NEED { malformed json syntax ' };
      } else {
        yield { type: 'text', text: 'Answering with available snapshot data.' };
      }
    });

    const stream = runAdviceOrchestrator({
      ctx: dummyCtx,
      provider: dummyProvider,
      messages: [{ role: 'user', content: 'Show my flows' }],
    });

    const events = await collectEvents(stream);

    expect(mockStreamChat).toHaveBeenCalledTimes(2);
    const tokenTexts = events.filter((e) => e.type === 'token').map((e) => e.text).join('');
    expect(tokenTexts).toBe('Answering with available snapshot data.');
  });

  it('emits initial meta event and forwards live deduplicated servedModel updates', async () => {
    mockStreamChat.mockImplementation(async function* () {
      yield { type: 'meta', servedModel: 'meta-llama/llama-3.3-70b-instruct:free' };
      yield { type: 'meta', servedModel: 'meta-llama/llama-3.3-70b-instruct:free' };
      yield { type: 'text', text: 'Here is your financial summary.' };
      yield { type: 'meta', servedModel: 'google/gemini-2.5-flash' };
    });

    const stream = runAdviceOrchestrator({
      ctx: dummyCtx,
      provider: dummyProvider,
      messages: [{ role: 'user', content: 'Summarize my finances' }],
    });

    const events = await collectEvents(stream);
    const metaEvents = events.filter((e) => e.type === 'meta');
    expect(metaEvents).toEqual([
      { type: 'meta', model: 'meta-llama/llama-3.3-70b-instruct:free' },
      {
        type: 'meta',
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        servedModel: 'meta-llama/llama-3.3-70b-instruct:free',
      },
      {
        type: 'meta',
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        servedModel: 'google/gemini-2.5-flash',
      },
    ]);

    const doneEvent = events.find((e) => e.type === 'done');
    expect(doneEvent.servedModel).toBe('google/gemini-2.5-flash');
  });

  it('intercepts markdown-fenced @@NEED directives without leaking them', async () => {
    let callIndex = 0;
    mockStreamChat.mockImplementation(async function* () {
      callIndex++;
      if (callIndex === 1) {
        yield { type: 'text', text: '```json\n@@NEED {"packs":[{"id":"category_spending"}]}\n```' };
      } else {
        yield { type: 'text', text: 'Here is your category spending breakdown.' };
      }
    });

    const stream = runAdviceOrchestrator({
      ctx: dummyCtx,
      provider: dummyProvider,
      messages: [{ role: 'user', content: 'Show dining totals' }],
    });

    const events = await collectEvents(stream);
    expect(mockStreamChat).toHaveBeenCalledTimes(2);
    const tokenTexts = events.filter((e) => e.type === 'token').map((e) => e.text).join('');
    expect(tokenTexts).toBe('Here is your category spending breakdown.');
    expect(tokenTexts).not.toContain('@@NEED');
  });

  it('omits pack_catalog in free mode when 3+ packs are loaded, keeps it in frontier mode', async () => {
    const { getPack } = await import('@/lib/advice/packs');
    const buildSpies = ['goals', 'budgets', 'investments'].map((id) =>
      vi.spyOn(getPack(id)!, 'build').mockResolvedValue({ text: `Summary for ${id}` })
    );

    mockStreamChat.mockImplementation(async function* () {
      yield { type: 'text', text: 'Direct answer with loaded packs.' };
    });

    try {
      const freeCtx = {
        ...dummyCtx,
        settings: { aiOptimizationMode: 'free' } as any,
      } as unknown as FinanceContext;

      const frontierCtx = {
        ...dummyCtx,
        settings: { aiOptimizationMode: 'frontier' } as any,
      } as unknown as FinanceContext;

      const explicitPacks = [
        { id: 'goals' },
        { id: 'budgets' },
        { id: 'investments' },
      ];

      await collectEvents(
        runAdviceOrchestrator({
          ctx: freeCtx,
          provider: dummyProvider,
          messages: [{ role: 'user', content: 'Overview please' }],
          explicitPacks,
        })
      );
      const freeSystem = mockStreamChat.mock.calls[0][0].messages.find((m: any) => m.role === 'system')?.content ?? '';
      expect(freeSystem).not.toContain('</pack_catalog>');
      expect(freeSystem).not.toContain('- id="cash_flow_monthly"');

      mockStreamChat.mockClear();
      mockStreamChat.mockImplementation(async function* () {
        yield { type: 'text', text: 'Frontier answer with catalog.' };
      });

      await collectEvents(
        runAdviceOrchestrator({
          ctx: frontierCtx,
          provider: dummyProvider,
          messages: [{ role: 'user', content: 'Overview please' }],
          explicitPacks,
        })
      );
      const frontierSystem = mockStreamChat.mock.calls[0][0].messages.find((m: any) => m.role === 'system')?.content ?? '';
      expect(frontierSystem).toContain('</pack_catalog>');
      expect(frontierSystem).toContain('- id="cash_flow_monthly"');
    } finally {
      for (const spy of buildSpies) {
        spy.mockRestore();
      }
    }
  });
});
