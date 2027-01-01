// @vitest-environment jsdom
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom';
import { AdviceSheet } from '@/components/features/advice/advice-sheet';
import { AdviceProvider, useAdvice } from '@/components/features/advice/advice-provider';

vi.mock('@/components/privacy-mode-provider', () => ({
  usePrivacyMode: () => ({ privacyMode: false }),
}));

const defaultStatusFetch = async (url: string) => {
  if (url.includes('/api/ai/advice/status')) {
    return new Response(
      JSON.stringify({
        available: true,
        providerHost: 'openrouter.ai',
        model: 'test-model',
        isOpenRouter: true,
        isFreeModel: true,
        consentRequired: false,
        readOnly: true,
        includeAccountNames: false,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return new Response(JSON.stringify({}), { status: 200 });
};

global.fetch = vi.fn().mockImplementation(defaultStatusFetch);

function TestHarness() {
  const { openAdvice } = useAdvice();
  return (
    <div>
      <button onClick={() => openAdvice()}>Open Sheet</button>
      <AdviceSheet />
    </div>
  );
}

describe('AdviceSheet Component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn().mockImplementation(defaultStatusFetch);
  });

  it('renders Advice panel header and empty state disclosures without read-only notices', async () => {
    render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    // Click open
    fireEvent.click(screen.getByText('Open Sheet'));

    // 1. Header title renders
    expect(await screen.findByRole('heading', { name: 'Advice' })).not.toBeNull();

    // 2. Read-only badge and footer notice should not be present
    expect(screen.queryByText('Read-only')).toBeNull();
    expect(
      screen.queryByText(/Read-only · Not saved · Summaries only, no individual transactions./i)
    ).toBeNull();

    // 3. Empty state copy
    expect(screen.getByText(/Advice is/i)).not.toBeNull();
    expect(screen.getByText(/Conversations are not saved/i)).not.toBeNull();
  });

  it('does not persist conversation state on unmount / remount (memory-only state)', async () => {
    const { unmount } = render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    unmount();

    // Remounting a fresh provider has clean state with 0 messages
    render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    act(() => {
      fireEvent.click(screen.getByText('Open Sheet'));
    });

    expect(await screen.findByPlaceholderText(/Ask for advice about your spending/i)).not.toBeNull();
  });

  it('renders unconfigured state with Button asChild without slotting error', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/ai/advice/status')) {
        return new Response(
          JSON.stringify({
            available: false,
            reason: 'not_configured',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    act(() => {
      fireEvent.click(screen.getByText('Open Sheet'));
    });

    expect(await screen.findByText(/AI Provider Required/i)).not.toBeNull();
    const link = screen.getByRole('link', { name: /Set up an AI provider/i });
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('href', '/settings');
  });

  it('shows active model while generating, updates live on meta event, and persists after done', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();

    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/ai/advice/status')) {
        return new Response(
          JSON.stringify({
            available: true,
            providerHost: 'openrouter.ai',
            model: 'openrouter/free',
            isOpenRouter: true,
            isFreeModel: true,
            consentRequired: false,
            readOnly: true,
            includeAccountNames: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/ai/advice') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    await act(async () => {
      fireEvent.click(screen.getByText('Open Sheet'));
    });

    const input = await screen.findByPlaceholderText(/Ask for advice about your spending/i);
    fireEvent.change(input, { target: { value: 'How is my savings rate?' } });
    fireEvent.click(screen.getByLabelText('Send question'));

    // Pre-token phase shows initial configured model
    const initialModel = await screen.findByTestId('advice-generating-model');
    expect(initialModel).toHaveTextContent('openrouter/free');

    // Live meta update + first token updates model while still generating
    await act(async () => {
      streamController?.enqueue(
        encoder.encode('event: meta\ndata: {"model":"openrouter/free","servedModel":"google/gemini-2.5-flash"}\n\n')
      );
      streamController?.enqueue(
        encoder.encode('event: token\ndata: {"text":"Your savings rate is 22%."}\n\n')
      );
    });

    const liveModel = await screen.findByTestId('advice-generating-model');
    expect(liveModel).toHaveTextContent('Generating with');
    expect(liveModel).toHaveTextContent('google/gemini-2.5-flash');

    // Stream completes; persisted caption remains with servedModel
    await act(async () => {
      streamController?.enqueue(
        encoder.encode('event: done\ndata: {"model":"openrouter/free","servedModel":"google/gemini-2.5-flash","providerCalls":1}\n\n')
      );
      streamController?.close();
    });

    const persistedModel = await screen.findByTestId('advice-message-model');
    expect(persistedModel).toHaveTextContent('google/gemini-2.5-flash');
    expect(screen.queryByTestId('advice-generating-model')).toBeNull();
  });

  it('retries cleanly after empty_response without sending empty assistant or duplicate user messages', async () => {
    const adviceBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    let attempt = 0;

    global.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/ai/advice/status')) {
        return new Response(
          JSON.stringify({
            available: true,
            providerHost: 'openrouter.ai',
            model: 'test-model',
            isOpenRouter: true,
            isFreeModel: true,
            consentRequired: false,
            readOnly: true,
            includeAccountNames: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/ai/advice') {
        attempt++;
        if (init?.body) {
          adviceBodies.push(JSON.parse(init.body as string));
        }
        if (attempt === 1) {
          return new Response(
            'event: error\ndata: {"code":"empty_response","message":"AI provider returned an empty response"}\n\n',
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          );
        }
        return new Response(
          [
            'event: meta\ndata: {"model":"test-model","servedModel":"fallback-model"}\n\n',
            'event: token\ndata: {"text":"Retried answer succeeded."}\n\n',
            'event: done\ndata: {"model":"test-model","servedModel":"fallback-model","providerCalls":1}\n\n',
          ].join(''),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    await act(async () => {
      fireEvent.click(screen.getByText('Open Sheet'));
    });

    const input = await screen.findByPlaceholderText(/Ask for advice about your spending/i);
    fireEvent.change(input, { target: { value: 'What is my net worth?' } });
    fireEvent.click(screen.getByLabelText('Send question'));

    const retryButton = await screen.findByRole('button', { name: /Retry/i });
    expect(screen.getByText(/AI provider returned an empty response/i)).toBeInTheDocument();

    fireEvent.click(retryButton);

    expect(await screen.findByText(/Retried answer succeeded\./i)).toBeInTheDocument();
    expect(adviceBodies).toHaveLength(2);
    expect(adviceBodies[1].messages).toEqual([
      { role: 'user', content: 'What is my net worth?' },
    ]);
    expect(screen.getByTestId('advice-message-model')).toHaveTextContent('fallback-model');
  });

  it('strips failed turn empty assistant and unanswered user prompt on subsequent follow-up', async () => {
    const adviceBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    let attempt = 0;

    global.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/ai/advice/status')) {
        return new Response(
          JSON.stringify({
            available: true,
            providerHost: 'openrouter.ai',
            model: 'test-model',
            isOpenRouter: true,
            isFreeModel: true,
            consentRequired: false,
            readOnly: true,
            includeAccountNames: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/ai/advice') {
        attempt++;
        if (init?.body) {
          adviceBodies.push(JSON.parse(init.body as string));
        }
        if (attempt === 1) {
          return new Response(
            'event: error\ndata: {"code":"empty_response","message":"AI provider returned an empty response"}\n\n',
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          );
        }
        return new Response(
          [
            'event: token\ndata: {"text":"Follow-up answer."}\n\n',
            'event: done\ndata: {"model":"test-model","providerCalls":1}\n\n',
          ].join(''),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(
      <AdviceProvider>
        <TestHarness />
      </AdviceProvider>
    );

    await act(async () => {
      fireEvent.click(screen.getByText('Open Sheet'));
    });

    const input = await screen.findByPlaceholderText(/Ask for advice about your spending/i);
    fireEvent.change(input, { target: { value: 'First failed question' } });
    fireEvent.click(screen.getByLabelText('Send question'));

    await screen.findByRole('button', { name: /Retry/i });

    fireEvent.change(input, { target: { value: 'New follow-up question' } });
    fireEvent.click(screen.getByLabelText('Send question'));

    expect(await screen.findByText(/Follow-up answer\./i)).toBeInTheDocument();
    expect(adviceBodies).toHaveLength(2);
    expect(adviceBodies[1].messages).toEqual([
      { role: 'user', content: 'New follow-up question' },
    ]);
  });
});
