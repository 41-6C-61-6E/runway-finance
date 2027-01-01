'use client';

import { useState, useRef, useCallback } from 'react';
import type { SourceItem } from './advice-sources';

export interface AdviceMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: SourceItem[];
  model?: string;
  servedModel?: string;
  isStreaming?: boolean;
  isStopped?: boolean;
  error?: {
    code: string;
    message: string;
  };
}

export type AskMessage = AdviceMessage;

export type AdvicePhase = 'idle' | 'gathering' | 'thinking' | 'fetching_more' | 'answering';
export type AskPhase = AdvicePhase;

export interface SendAdviceOptions {
  page?: { path: string; planId?: string; month?: string };
  packs?: Array<{ id: string; params?: unknown }>;
  initialModel?: string;
}

export interface UseAdviceStreamResult {
  messages: AdviceMessage[];
  status: AdvicePhase;
  isStreaming: boolean;
  sendMessage: (content: string, options?: SendAdviceOptions) => Promise<void>;
  stopStream: () => void;
  clearMessages: () => void;
  retryLastMessage: () => Promise<void>;
}

export type UseAskStreamResult = UseAdviceStreamResult;

const MAX_HISTORY_CONTENT_CHARS = 12000;

function buildPayloadMessages(
  history: AdviceMessage[],
  currentUserText: string
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const clean: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  for (const m of history) {
    const trimmed = m.content.trim();
    if (m.role === 'assistant' && (m.error || !trimmed)) {
      if (clean.length > 0 && clean[clean.length - 1].role === 'user') {
        clean.pop();
      }
      continue;
    }
    if (!trimmed) {
      continue;
    }
    clean.push({
      role: m.role,
      content: trimmed.slice(0, MAX_HISTORY_CONTENT_CHARS),
    });
  }

  clean.push({
    role: 'user',
    content: currentUserText.slice(0, MAX_HISTORY_CONTENT_CHARS),
  });

  return clean.slice(-20);
}

export function useAdviceStream(): UseAdviceStreamResult {
  const [messages, setMessages] = useState<AdviceMessage[]>([]);
  const [status, setStatus] = useState<AdvicePhase>('idle');
  const messagesRef = useRef<AdviceMessage[]>([]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const lastRequestOptionsRef = useRef<(SendAdviceOptions & { content: string }) | null>(null);

  const setMessagesSynced = useCallback(
    (updater: (prev: AdviceMessage[]) => AdviceMessage[]) => {
      setMessages((prev) => {
        const next = updater(prev);
        messagesRef.current = next;
        return next;
      });
    },
    []
  );

  const clearMessages = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setMessagesSynced(() => []);
    setStatus('idle');
  }, [setMessagesSynced]);

  const stopStream = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setStatus('idle');
    setMessagesSynced((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.role === 'assistant' && last.isStreaming) {
        return [
          ...prev.slice(0, -1),
          {
            ...last,
            isStreaming: false,
            isStopped: true,
            content: last.content ? `${last.content} (stopped)` : '(stopped)',
          },
        ];
      }
      return prev;
    });
  }, [setMessagesSynced]);

  const executeSend = useCallback(
    async (baseMessages: AdviceMessage[], content: string, options?: SendAdviceOptions) => {
      const trimmed = content.trim();
      if (!trimmed) return;

      lastRequestOptionsRef.current = { content: trimmed, ...options };

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const ts = Date.now();
      const userMessageId = `u-${ts}`;
      const assistantMessageId = `a-${ts}`;

      const userMsg: AskMessage = {
        id: userMessageId,
        role: 'user',
        content: trimmed,
      };

      const assistantMsg: AskMessage = {
        id: assistantMessageId,
        role: 'assistant',
        content: '',
        model: options?.initialModel,
        isStreaming: true,
      };

      setMessagesSynced(() => [...baseMessages, userMsg, assistantMsg]);
      setStatus('gathering');

      try {
        const payloadMessages = buildPayloadMessages(baseMessages, trimmed);

        // Extract recently loaded data packs from prior assistant messages for multi-turn memory
        const sessionPacksMap = new Map<string, { id: string }>();
        for (const m of baseMessages) {
          if (m.role === 'assistant' && m.sources && m.sources.length > 0) {
            for (const s of m.sources) {
              if (s.packId && !sessionPacksMap.has(s.packId)) {
                sessionPacksMap.set(s.packId, { id: s.packId });
              }
            }
          }
        }
        const sessionPacks = Array.from(sessionPacksMap.values()).slice(-4);

        const response = await fetch('/api/ai/advice', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: payloadMessages,
            page: options?.page,
            packs: options?.packs,
            sessionPacks: sessionPacks.length > 0 ? sessionPacks : undefined,
          }),
          signal: abortController.signal,
        });

        if (!response.ok) {
          let errCode = 'provider_error';
          let errMsg = `Request failed (${response.status})`;
          try {
            const text = await response.text();
            try {
              const json = JSON.parse(text) as { error?: string; message?: string };
              if (json.error) errCode = json.error;
              if (json.message) errMsg = json.message;
            } catch {
              const sseMatch = text.match(/data:\s*(\{.*\})/);
              if (sseMatch) {
                const sseJson = JSON.parse(sseMatch[1]) as { code?: string; message?: string };
                if (sseJson.code) errCode = sseJson.code;
                if (sseJson.message) errMsg = sseJson.message;
              }
            }
          } catch {
            // Ignore parse errors
          }

          setMessagesSynced((prev) =>
            prev.map((m) =>
              m.id === assistantMessageId
                ? {
                    ...m,
                    isStreaming: false,
                    error: { code: errCode, message: errMsg },
                  }
                : m
            )
          );
          setStatus('idle');
          return;
        }

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error('No response stream body');
        }

        const decoder = new TextDecoder();
        let sseBuffer = '';
        let receivedTerminal = false;

        const processSseEvent = (ev: string) => {
          const lines = ev.split('\n');
          let eventName = 'message';
          let dataStr = '';

          for (const l of lines) {
            if (l.startsWith('event: ')) {
              eventName = l.substring(7).trim();
            } else if (l.startsWith('data: ')) {
              dataStr = l.substring(6).trim();
            }
          }

          if (!dataStr) return;

          try {
            const data = JSON.parse(dataStr) as {
              phase?: AdvicePhase;
              items?: SourceItem[];
              text?: string;
              code?: string;
              message?: string;
              model?: string;
              servedModel?: string;
            };

            if (eventName === 'status') {
              setStatus(data.phase || 'thinking');
            } else if (eventName === 'meta') {
              setMessagesSynced((prev) =>
                prev.map((m) =>
                  m.id === assistantMessageId
                    ? {
                        ...m,
                        ...(typeof data.model === 'string' && data.model ? { model: data.model } : {}),
                        ...(typeof data.servedModel === 'string' && data.servedModel
                          ? { servedModel: data.servedModel }
                          : {}),
                      }
                    : m
                )
              );
            } else if (eventName === 'sources') {
              setMessagesSynced((prev) =>
                prev.map((m) =>
                  m.id === assistantMessageId
                    ? { ...m, sources: data.items }
                    : m
                )
              );
            } else if (eventName === 'token') {
              setStatus('answering');
              setMessagesSynced((prev) =>
                prev.map((m) =>
                  m.id === assistantMessageId
                    ? { ...m, content: m.content + (data.text ?? '') }
                    : m
                )
              );
            } else if (eventName === 'done') {
              receivedTerminal = true;
              setMessagesSynced((prev) =>
                prev.map((m) =>
                  m.id === assistantMessageId
                    ? {
                        ...m,
                        isStreaming: false,
                        ...(typeof data.model === 'string' && data.model ? { model: data.model } : {}),
                        ...(typeof data.servedModel === 'string' && data.servedModel
                          ? { servedModel: data.servedModel }
                          : {}),
                      }
                    : m
                )
              );
            } else if (eventName === 'error') {
              receivedTerminal = true;
              setMessagesSynced((prev) =>
                prev.map((m) =>
                  m.id === assistantMessageId
                    ? {
                        ...m,
                        isStreaming: false,
                        error: {
                          code: data.code || 'provider_error',
                          message: data.message || 'An unexpected error occurred.',
                        },
                      }
                    : m
                )
              );
            }
          } catch {
            // Ignore individual malformed SSE line
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          sseBuffer += decoder.decode(value, { stream: true });
          const events = sseBuffer.split('\n\n');
          sseBuffer = events.pop() || '';

          for (const ev of events) {
            processSseEvent(ev);
          }
        }

        sseBuffer += decoder.decode();
        if (sseBuffer.trim()) {
          processSseEvent(sseBuffer);
        }

        if (!receivedTerminal && !abortController.signal.aborted) {
          setMessagesSynced((prev) =>
            prev.map((m) =>
              m.id === assistantMessageId
                ? {
                    ...m,
                    isStreaming: false,
                    ...(m.content
                      ? {}
                      : {
                          error: {
                            code: 'empty_response',
                            message: 'The response stream ended unexpectedly. Please try again.',
                          },
                        }),
                  }
                : m
            )
          );
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        setMessagesSynced((prev) =>
          prev.map((m) =>
            m.id === assistantMessageId
              ? {
                  ...m,
                  isStreaming: false,
                  error: {
                    code: 'network_error',
                    message: err instanceof Error ? err.message : String(err),
                  },
                }
              : m
          )
        );
      } finally {
        setStatus('idle');
        abortControllerRef.current = null;
      }
    },
    [setMessagesSynced]
  );

  const sendMessage = useCallback(
    async (content: string, options?: SendAdviceOptions) => {
      await executeSend(messagesRef.current, content, options);
    },
    [executeSend]
  );

  const retryLastMessage = useCallback(async () => {
    if (!lastRequestOptionsRef.current) return;
    const { content, ...opts } = lastRequestOptionsRef.current;
    const base = [...messagesRef.current];
    if (base.length > 0 && base[base.length - 1].role === 'assistant') {
      base.pop();
    }
    if (base.length > 0 && base[base.length - 1].role === 'user') {
      base.pop();
    }
    await executeSend(base, content, opts);
  }, [executeSend]);

  return {
    messages,
    status,
    isStreaming: status !== 'idle',
    sendMessage,
    stopStream,
    clearMessages,
    retryLastMessage,
  };
}

export const useAskStream = useAdviceStream;
