import { getDb } from '@/lib/db';
import { aiProviders } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { decryptField } from '@/lib/crypto';
import { logger } from '@/lib/logger';
import { fetchSecure } from '@/lib/utils/ssrf';
import {
  normalizeEndpoint,
  buildChatUrl,
  isOpenRouterEndpoint,
  parseStoredFallbacks,
  buildModelParams,
} from '@/lib/ai/endpoints';
import { extractStreamChunk, createThinkStripper, stripSafetyTags } from '@/lib/ai/stream';
import {
  getAiOptimizationProfile,
  getOpenRouterHeaders,
  type AiOptimizationMode,
} from '@/lib/ai/optimization';

export type ResolvedProvider = {
  providerId: string;
  endpoint: string;          // normalized
  model: string;             // primary
  fallbacks: string[];       // parseStoredFallbacks
  apiKey: string;            // decrypted, never logged
  host: string;              // URL hostname, for disclosure UI
  isOpenRouter: boolean;
};

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'meta'; servedModel?: string }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number };

export class AiClientError extends Error {
  code:
    | 'provider_rate_limited'
    | 'provider_auth'
    | 'provider_not_found'
    | 'provider_error'
    | 'timeout'
    | 'empty_response';
  status?: number;
  detail?: string;

  constructor(
    code: AiClientError['code'],
    message: string,
    options?: { status?: number; detail?: string; cause?: unknown }
  ) {
    super(message, { cause: options?.cause });
    this.name = 'AiClientError';
    this.code = code;
    this.status = options?.status;
    this.detail = options?.detail;
  }
}

/**
 * Resolves the active AI provider for a user.
 * Runs seedUserAiProviders first to enforce deployment-wide env providers.
 */
export async function resolveAiProvider(userId: string, dek: Uint8Array): Promise<ResolvedProvider | null> {
  const db = getDb();

  // Enforce deployment-wide provider (env vars win over saved settings)
  try {
    const { seedUserAiProviders } = await import('@/lib/db/seed-ai-providers');
    await seedUserAiProviders(userId, dek);
  } catch (err) {
    logger.warn('[ai-client] Failed to enforce env AI provider', { userId, error: String(err) });
  }

  const pickProvider = (rows: typeof aiProviders.$inferSelect[]) =>
    rows.find((r) => r.isActive) ?? rows[0];

  const ownProviderRows = await db
    .select()
    .from(aiProviders)
    .where(eq(aiProviders.userId, userId))
    .limit(10);

  const activeProvider = pickProvider(ownProviderRows);

  if (!activeProvider) {
    return null;
  }

  const endpoint = normalizeEndpoint(activeProvider.endpoint);
  let host = '';
  try {
    host = new URL(endpoint.startsWith('http') ? endpoint : `https://${endpoint}`).hostname;
  } catch {
    host = endpoint;
  }

  let apiKey = '';
  if (activeProvider.apiKeyEncrypted) {
    try {
      apiKey = await decryptField(activeProvider.apiKeyEncrypted, dek);
    } catch (err) {
      logger.error('[ai-client] Failed to decrypt provider API key', { providerId: activeProvider.id, error: String(err) });
    }
  }

  return {
    providerId: activeProvider.id,
    endpoint,
    model: activeProvider.model,
    fallbacks: parseStoredFallbacks(activeProvider.fallbackModels),
    apiKey,
    host,
    isOpenRouter: isOpenRouterEndpoint(endpoint),
  };
}

const REASONING_MODEL_PATTERN =
  /\b(r1|o1|o3|o4|gpt-5|qwq)\b|reasoning|deepseek|thinking|think|qwen3|nemotron|gemini-2\.5|gemini-3|glm-4\.[5-9]|glm-5|step-3|trinity|minimax|kimi|openrouter\/(free|auto)/i;

function isLikelyReasoningModel(model: string): boolean {
  return REASONING_MODEL_PATTERN.test(model);
}

function redactDetail(raw: string): string {
  return raw.replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]').slice(0, 300);
}

function mapStatusToAiError(status: number | undefined, rawDetail: string): AiClientError {
  const detail = redactDetail(rawDetail);
  if (status === 429) {
    return new AiClientError('provider_rate_limited', 'AI provider rate limit reached', {
      status: 429,
      detail,
    });
  }
  if (status === 401 || status === 403) {
    return new AiClientError('provider_auth', 'AI provider authentication failed', {
      status,
      detail,
    });
  }
  if (status === 404) {
    return new AiClientError('provider_not_found', 'AI provider model or endpoint not found', {
      status: 404,
      detail,
    });
  }
  return new AiClientError(
    'provider_error',
    status ? `AI provider error (${status})` : 'AI provider error',
    { status, detail }
  );
}

function parseInStreamError(chunk: Record<string, unknown>): AiClientError | null {
  if (!chunk.error) return null;
  const errVal = chunk.error;
  if (typeof errVal === 'string') {
    return mapStatusToAiError(undefined, errVal);
  }
  if (typeof errVal === 'object' && errVal !== null) {
    const errObj = errVal as Record<string, unknown>;
    const rawCode = errObj.code ?? errObj.status;
    const numericStatus =
      typeof rawCode === 'number'
        ? rawCode
        : typeof rawCode === 'string' && /^\d{3}$/.test(rawCode)
          ? Number(rawCode)
          : undefined;
    const rawMessage =
      typeof errObj.message === 'string'
        ? errObj.message
        : JSON.stringify(errObj);
    return mapStatusToAiError(numericStatus, rawMessage);
  }
  return mapStatusToAiError(undefined, String(errVal));
}

function getFinishReason(chunk: Record<string, unknown>): string | undefined {
  const choices = Array.isArray(chunk.choices) ? chunk.choices : undefined;
  const first = choices?.[0];
  if (first && typeof first === 'object') {
    const reason = (first as Record<string, unknown>).finish_reason;
    if (typeof reason === 'string') return reason;
  }
  return undefined;
}

/**
 * Streaming chat completion. Yields answer text only (reasoning removed).
 */
export async function* streamChat(args: {
  provider: ResolvedProvider;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  optimizationMode?: AiOptimizationMode;
  signal?: AbortSignal;
}): AsyncGenerator<StreamEvent> {
  const { provider, messages, temperature = 0.3, maxTokens = 1200, optimizationMode, signal } = args;
  const profile = getAiOptimizationProfile(optimizationMode);
  const url = buildChatUrl(provider.endpoint);

  const candidateModels: string[] = [
    provider.model,
    ...provider.fallbacks.filter((m) => m && m.trim() !== provider.model.trim()),
  ];

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(provider.isOpenRouter ? getOpenRouterHeaders() : {}),
  };
  if (provider.apiKey) {
    headers['Authorization'] = `Bearer ${provider.apiKey}`;
  }

  const MAX_RETRIES = 2;
  const EMPTY_RESPONSE_RETRIES = 1;
  let lastEmittedModel: string | undefined;

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const activeModel = candidateModels[mIdx];
    const remainingFallbacks = candidateModels.slice(mIdx + 1);
    const hasNextFallback = remainingFallbacks.length > 0;
    const modelParams = buildModelParams(provider.endpoint, activeModel, remainingFallbacks);

    const hasReasoningCandidate =
      isLikelyReasoningModel(activeModel) ||
      (provider.isOpenRouter && remainingFallbacks.some(isLikelyReasoningModel));
    const effectiveMaxTokens = hasReasoningCandidate
      ? Math.max(maxTokens, profile.reasoningMaxTokensFloor)
      : maxTokens;

    const body: Record<string, unknown> = {
      ...modelParams,
      messages,
      temperature,
      max_tokens: effectiveMaxTokens,
      stream: true,
      ...(provider.isOpenRouter
        ? { reasoning: { effort: profile.adviceReasoningEffort, exclude: true } }
        : { enable_thinking: false }),
    };

    if (activeModel && activeModel !== lastEmittedModel) {
      lastEmittedModel = activeModel;
      yield { type: 'meta', servedModel: activeModel };
    }

    let failedOver = false;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      let response: Response;
      try {
        response = await fetchSecure(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          timeoutMs: profile.requestTimeoutMs,
          signal,
        });
      } catch (err) {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (err instanceof AiClientError) {
          if (err.code === 'provider_rate_limited' && hasNextFallback) {
            logger.warn('[ai-client] Model rate-limited (429), failing over to fallback model', {
              providerId: provider.providerId,
              fromModel: activeModel,
              toModel: candidateModels[mIdx + 1],
            });
            failedOver = true;
            break;
          }
          throw err;
        }

        const isTimeout =
          (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) ||
          (err instanceof Error && /timeout|abort/i.test(err.name));

        if (isTimeout && hasNextFallback) {
          logger.warn('[ai-client] Request timed out, failing over to fallback model', {
            providerId: provider.providerId,
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
          });
          failedOver = true;
          break;
        }

        if (attempt < MAX_RETRIES) {
          const delay = Math.pow(2, attempt) * 1000;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        if (hasNextFallback) {
          logger.warn('[ai-client] Network error, failing over to fallback model', {
            providerId: provider.providerId,
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
          });
          failedOver = true;
          break;
        }

        if (isTimeout) {
          throw new AiClientError('timeout', 'AI request timed out', { cause: err });
        }
        throw new AiClientError('provider_error', `AI network error: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }

      if (!response.ok) {
        const text = await response.text();

        if (response.status === 401 || response.status === 403) {
          throw mapStatusToAiError(response.status, text);
        }

        if ((response.status === 429 || response.status === 404) && hasNextFallback) {
          logger.warn('[ai-client] Model request failed, failing over to fallback model', {
            providerId: provider.providerId,
            status: response.status,
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
          });
          failedOver = true;
          break;
        }

        const isRetryable = response.status === 429 || response.status >= 500;
        if (isRetryable && attempt < MAX_RETRIES && !signal?.aborted) {
          let delay = Math.pow(2, attempt) * 1000;
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter) {
            const sec = parseInt(retryAfter, 10);
            if (!isNaN(sec) && sec > 0 && sec <= 10) {
              delay = sec * 1000;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        if (hasNextFallback && isRetryable) {
          logger.warn('[ai-client] Retries exhausted, failing over to fallback model', {
            providerId: provider.providerId,
            status: response.status,
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
          });
          failedOver = true;
          break;
        }

        throw mapStatusToAiError(response.status, text);
      }

      const contentType = response.headers.get('content-type') ?? '';

      // Non-streaming JSON response fallback
      if (contentType.includes('application/json')) {
        const data = (await response.json()) as Record<string, unknown>;
        if (typeof data?.model === 'string' && data.model && data.model !== lastEmittedModel) {
          lastEmittedModel = data.model;
          yield { type: 'meta', servedModel: data.model };
        }
        const usage = data?.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (usage) {
          yield {
            type: 'usage',
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
          };
        }

        const extracted = extractStreamChunk(data);
        const direct = extracted.text || extracted.completedText || '';

        const stripper = createThinkStripper();
        let stripped = stripper.process(direct) + stripper.flush();
        stripped = stripSafetyTags(stripped).trim();

        if (stripped) {
          yield { type: 'text', text: stripped };
          return;
        }

        const emptyErr = new AiClientError('empty_response', 'AI provider returned an empty response');
        if (hasNextFallback) {
          logger.warn('[ai-client] Empty JSON response, failing over to fallback model', {
            providerId: provider.providerId,
            fromModel: activeModel,
            toModel: candidateModels[mIdx + 1],
          });
          failedOver = true;
          break;
        }
        if (attempt < EMPTY_RESPONSE_RETRIES && !signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        throw emptyErr;
      }

      // SSE streaming response
      const reader = response.body?.getReader();
      if (!reader) {
        if (hasNextFallback) {
          failedOver = true;
          break;
        }
        throw new AiClientError('provider_error', 'Response body is not readable');
      }

      const decoder = new TextDecoder();
      const stripper = createThinkStripper();
      let buffer = '';
      let hasYieldedText = false;
      let completedSnapshot = '';
      let sawReasoning = false;
      let finishReason: string | undefined;
      let inStreamError: AiClientError | null = null;

      const processLine = (rawLine: string): StreamEvent[] => {
        const events: StreamEvent[] = [];
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith('data:')) return events;

        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') return events;

        let parsed: unknown;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          return events;
        }
        if (!parsed || typeof parsed !== 'object') return events;
        const chunk = parsed as Record<string, unknown>;

        const streamErr = parseInStreamError(chunk);
        if (streamErr) {
          inStreamError = streamErr;
          return events;
        }

        if (typeof chunk.model === 'string' && chunk.model && chunk.model !== lastEmittedModel) {
          lastEmittedModel = chunk.model;
          events.push({ type: 'meta', servedModel: chunk.model });
        }

        const usage = chunk.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (usage) {
          events.push({
            type: 'usage',
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
          });
        }

        const reason = getFinishReason(chunk);
        if (reason) {
          finishReason = reason;
          if (reason === 'error' && !inStreamError) {
            inStreamError = new AiClientError('provider_error', 'AI provider returned a stream error');
            return events;
          }
        }

        const { text, reasoning, completedText } = extractStreamChunk(chunk);
        if (reasoning) {
          sawReasoning = true;
        }
        if (completedText) {
          completedSnapshot = completedText;
        }

        if (text) {
          let cleanText = stripper.process(text);
          if (!hasYieldedText && cleanText) {
            cleanText = stripSafetyTags(cleanText).trimStart();
          }
          if (cleanText) {
            hasYieldedText = true;
            events.push({ type: 'text', text: cleanText });
          }
        }
        return events;
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const emitted = processLine(line);
            for (const ev of emitted) {
              yield ev;
            }
            if (inStreamError) break;
          }
          if (inStreamError) break;
        }

        if (!inStreamError) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            const emitted = processLine(buffer);
            for (const ev of emitted) {
              yield ev;
            }
            buffer = '';
          }
        }

        if (!inStreamError) {
          let finalClean = stripper.flush();
          if (!hasYieldedText && finalClean) {
            finalClean = stripSafetyTags(finalClean).trimStart();
          }
          if (finalClean) {
            hasYieldedText = true;
            yield { type: 'text', text: finalClean };
          }
        }

        if (!inStreamError && !hasYieldedText && completedSnapshot) {
          const snapshotStripper = createThinkStripper();
          let snapshotClean = snapshotStripper.process(completedSnapshot) + snapshotStripper.flush();
          snapshotClean = stripSafetyTags(snapshotClean).trimStart();
          if (snapshotClean) {
            hasYieldedText = true;
            yield { type: 'text', text: snapshotClean };
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (hasYieldedText) {
        if (inStreamError) {
          logger.warn('[ai-client] Stream errored after yielding text', {
            providerId: provider.providerId,
            model: activeModel,
            code: (inStreamError as AiClientError).code,
          });
        }
        return;
      }

      const hitReasoningLimit =
        !inStreamError && (stripper.isInThink() || sawReasoning || finishReason === 'length');
      const failureErr: AiClientError =
        inStreamError ??
        (hitReasoningLimit
          ? new AiClientError(
              'empty_response',
              'AI model reached its token limit while reasoning. Consider switching to the "Frontier" profile in Settings or selecting a non-reasoning chat model.'
            )
          : new AiClientError('empty_response', 'AI provider returned an empty response'));

      if (failureErr.code === 'provider_auth') {
        throw failureErr;
      }

      if (hasNextFallback) {
        logger.warn('[ai-client] Empty or errored stream, failing over to fallback model', {
          providerId: provider.providerId,
          fromModel: activeModel,
          toModel: candidateModels[mIdx + 1],
          code: failureErr.code,
        });
        failedOver = true;
        break;
      }

      if (!inStreamError && !hitReasoningLimit && attempt < EMPTY_RESPONSE_RETRIES && !signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }

      const isRetryableInStream =
        inStreamError !== null &&
        (inStreamError.code === 'provider_rate_limited' ||
          (inStreamError.status !== undefined && inStreamError.status >= 500));
      if (isRetryableInStream && attempt < MAX_RETRIES && !signal?.aborted) {
        const delay = Math.pow(2, attempt) * 1000;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      throw failureErr;
    }

    if (failedOver && mIdx < candidateModels.length - 1) {
      continue;
    }
  }

  throw new AiClientError('provider_error', 'AI request failed');
}
