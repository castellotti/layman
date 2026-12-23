import { AnalysisCache } from './cache.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { LiteLLMProvider } from './providers/litellm.js';
import { OpenAICompatProvider } from './providers/openai-compat.js';
import {
  ANALYSIS_SYSTEM_PROMPT,
  INVESTIGATION_SYSTEM_PROMPT,
  SESSION_SUMMARY_SYSTEM_PROMPT,
  buildLaymansSystemPrompt,
  formatAnalysisUserMessage,
  formatInvestigationUserMessage,
  formatSessionSummaryUserMessage,
} from './prompt.js';
import type { AnalysisResult, AnalysisRequest, AnalysisConfig, InvestigationContext, LaymansResult, SessionSummaryResult } from './types.js';

const DEFAULT_CONFIG: AnalysisConfig = {
  provider: 'anthropic',
  model: 'sonnet',
  maxTokens: 400,
  temperature: 0.1,
};

export interface ModelState {
  configured: boolean;
  /** `<model> (<provider>)`, or empty when none is configured. */
  name: string;
}

/**
 * Whether the Models section names a model Layman can call: a model, and the key (Anthropic,
 * OpenAI; from Settings or the environment variables the providers read) or the endpoint its
 * provider needs. The one rule for "a model is configured" (the Knowledge pipeline and the
 * Silica section use it).
 */
export function modelState(
  analysis: Pick<AnalysisConfig, 'provider' | 'model' | 'apiKey' | 'endpoint'>,
  env: NodeJS.ProcessEnv = process.env,
): ModelState {
  const model = analysis.model.trim();
  const key = (name: string) => Boolean(analysis.apiKey?.trim() || env[name]?.trim() || env.LAYMAN_API_KEY?.trim());
  const reachable =
    analysis.provider === 'anthropic' ? key('ANTHROPIC_API_KEY')
    : analysis.provider === 'openai' ? key('OPENAI_API_KEY')
    : Boolean(analysis.endpoint?.trim());
  const configured = model !== '' && reachable;
  return { configured, name: configured ? `${model} (${analysis.provider})` : '' };
}

export interface Completion {
  text: string;
  tokens: { input: number; output: number };
  latencyMs: number;
  model: string;
}

// Allow 2 concurrent requests (Layman's Terms + Analysis in parallel)
const MAX_CONCURRENT = 2;

// Minimum gap between proxy requests (ms) to stagger concurrent requests slightly
const MIN_REQUEST_GAP_MS = 1000;

/** What an analysis is cached on: the action, plus the context it was judged in when there is any. */
function cacheInputFor(request: AnalysisRequest): unknown {
  const { recentEvents, conversation, sessionSummary } = request;
  if (!recentEvents?.length && !conversation?.length && !sessionSummary) return request.toolInput;
  return { input: request.toolInput, recentEvents, conversation, sessionSummary };
}

export class AnalysisEngine {
  private config: AnalysisConfig;
  private cache = new AnalysisCache();
  private anthropicProvider = new AnthropicProvider();
  private litellmProvider = new LiteLLMProvider();
  private openaiProvider = new OpenAICompatProvider();
  private activeRequests = 0;
  private queue: Array<() => void> = [];
  private lastRequestTime = 0;

  constructor(config?: Partial<AnalysisConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  configure(config: Partial<AnalysisConfig>): void {
    this.config = { ...this.config, ...config };
  }

  private async withConcurrencyLimit<T>(fn: () => Promise<T>, priority: 'high' | 'normal' = 'normal'): Promise<T> {
    if (this.activeRequests >= MAX_CONCURRENT) {
      await new Promise<void>((resolve) => {
        // High-priority requests (user-initiated) jump to the front of the queue
        if (priority === 'high') {
          this.queue.unshift(resolve);
        } else {
          this.queue.push(resolve);
        }
      });
    }

    this.activeRequests++;
    try {
      // Enforce minimum gap between requests to avoid overwhelming rate-limited proxies.
      // Note: this gap applies even after a high-priority queue jump, so a user request
      // may still wait up to MIN_REQUEST_GAP_MS if a background request just fired.
      const elapsed = Date.now() - this.lastRequestTime;
      if (elapsed < MIN_REQUEST_GAP_MS) {
        await new Promise((r) => setTimeout(r, MIN_REQUEST_GAP_MS - elapsed));
      }
      this.lastRequestTime = Date.now();
      return await fn();
    } finally {
      this.activeRequests--;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  async analyze(request: AnalysisRequest, priority: 'high' | 'normal' = 'normal'): Promise<AnalysisResult> {
    // Check cache first (model overrides bypass the cache — they're explicit user choices)
    // The answer depends on the context sent with the action (context.ts), not only the
    // action: the same "yes" or `npm test` means something else in another conversation.
    const cacheInput = cacheInputFor(request);
    if (!request.modelOverride) {
      const cached = this.cache.get(request.toolName, cacheInput, request.depth);
      if (cached) return cached;
    }

    const effectiveConfig = {
      ...this.config,
      ...(request.modelOverride ? { model: request.modelOverride } : {}),
      maxTokens: request.depth === 'detailed' ? 1200 : 400,
    };

    const result = await this.withConcurrencyLimit(async () => {
      const startTime = Date.now();
      const userMessage = formatAnalysisUserMessage(request);

      const raw = await this.callProvider(ANALYSIS_SYSTEM_PROMPT, userMessage, effectiveConfig);
      const latencyMs = Date.now() - startTime;

      const parsed = this.parseAnalysisResponse(raw.text, effectiveConfig.model, latencyMs, raw);
      return parsed;
    }, priority);

    if (!request.modelOverride) {
      this.cache.set(request.toolName, cacheInput, request.depth, result);
    }
    return result;
  }

  async ask(
    question: string,
    context: InvestigationContext,
    priority: 'high' | 'normal' = 'normal'
  ): Promise<{ text: string; tokens: { input: number; output: number }; latencyMs: number; model: string }> {
    const userMessage = formatInvestigationUserMessage(
      question,
      context.toolName,
      context.toolInput,
      context.toolOutput,
      context.previousAnalysis,
      context.laymansTerms,
      context.failureReason,
      context.previousQuestions,
      context.recentSessionEvents,
      context.sessionSummary,
      context.conversation,
    );

    return this.callRaw(INVESTIGATION_SYSTEM_PROMPT, userMessage, {
      ...(context.modelOverride ? { model: context.modelOverride } : {}),
      maxTokens: 400,
    }, priority);
  }

  /**
   * A plain completion with the caller's prompts and length, through the same providers, queue
   * and concurrency limit as everything else (the Knowledge pipeline's plan and answer steps).
   * `model` overrides Settings' model for this call (as `ask()`'s `modelOverride`); empty is the default.
   */
  async complete(
    system: string,
    user: string,
    options: { maxTokens: number; temperature?: number; model?: string },
    priority: 'high' | 'normal' = 'normal',
  ): Promise<Completion> {
    return this.callRaw(system, user, {
      ...(options.model ? { model: options.model } : {}),
      maxTokens: options.maxTokens,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    }, priority);
  }

  async summarizeSession(
    events: Array<{ type: string; summary: string; toolName?: string }>,
    cwd: string,
    modelOverride?: string,
    priority: 'high' | 'normal' = 'normal'
  ): Promise<SessionSummaryResult> {
    const userMessage = formatSessionSummaryUserMessage(events, cwd);
    const raw = await this.callRaw(SESSION_SUMMARY_SYSTEM_PROMPT, userMessage, {
      ...(modelOverride ? { model: modelOverride } : {}),
      maxTokens: 400,
    }, priority);
    return { summary: raw.text, model: raw.model, latencyMs: raw.latencyMs, tokens: raw.tokens };
  }

  /**
   * Run a drift detection assessment with custom prompts.
   * Uses the configured analysis model (or an override) via the shared concurrency limiter.
   */
  async assessDrift(
    systemPrompt: string,
    userMessage: string,
    modelOverride?: string
  ): Promise<{ text: string; tokens: { input: number; output: number }; latencyMs: number; model: string }> {
    return this.callRaw(systemPrompt, userMessage, {
      ...(modelOverride ? { model: modelOverride } : {}),
      maxTokens: 500,
      temperature: 0.1,
    });
  }

  async laymans(
    request: AnalysisRequest,
    prompt: string,
    priority: 'high' | 'normal' = 'normal'
  ): Promise<LaymansResult> {
    const systemPrompt = buildLaymansSystemPrompt(prompt, request.depth);
    const userMessage = formatAnalysisUserMessage(request);
    const raw = await this.callRaw(systemPrompt, userMessage, {
      ...(request.modelOverride ? { model: request.modelOverride } : {}),
      maxTokens: request.depth === 'detailed' ? 800 : 300,
    }, priority);
    return { explanation: raw.text, model: raw.model, latencyMs: raw.latencyMs, tokens: raw.tokens };
  }

  private async callRaw(
    systemPrompt: string,
    userMessage: string,
    configOverrides?: Partial<AnalysisConfig>,
    priority: 'high' | 'normal' = 'normal'
  ): Promise<{ text: string; tokens: { input: number; output: number }; latencyMs: number; model: string }> {
    const effectiveConfig = { ...this.config, ...configOverrides };
    return this.withConcurrencyLimit(async () => {
      const startTime = Date.now();
      const raw = await this.callProvider(systemPrompt, userMessage, effectiveConfig);
      // Strip <think>...</think> blocks emitted by reasoning models (Qwen3, DeepSeek-R1, etc.)
      // If content after stripping is empty, fall back to last paragraph inside the thinking block.
      let responseText = raw.text.trim();
      const thinkBlockMatch = /<think>([\s\S]*?)<\/think>/i.exec(responseText);
      if (thinkBlockMatch) {
        const afterThink = responseText.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
        responseText = afterThink || thinkBlockMatch[1].trim().split('\n').filter(Boolean).pop() || responseText;
      }
      return {
        text: responseText,
        tokens: {
          input: raw.usage.input_tokens ?? raw.usage.prompt_tokens ?? 0,
          output: raw.usage.output_tokens ?? raw.usage.completion_tokens ?? 0,
        },
        latencyMs: Date.now() - startTime,
        model: effectiveConfig.model,
      };
    }, priority);
  }

  private async callProvider(
    systemPrompt: string,
    userMessage: string,
    config: AnalysisConfig
  ) {
    if (config.provider === 'anthropic') {
      return this.anthropicProvider.analyze(systemPrompt, userMessage, config);
    }
    if (config.provider === 'litellm') {
      return this.litellmProvider.analyze(systemPrompt, userMessage, config);
    }
    // openai and openai-compatible use the basic OpenAI-compatible provider
    const effectiveConfig = config.provider === 'openai'
      ? { ...config, endpoint: config.endpoint || 'https://api.openai.com/v1' }
      : config;
    return this.openaiProvider.analyze(systemPrompt, userMessage, effectiveConfig);
  }

  private parseAnalysisResponse(
    text: string,
    model: string,
    latencyMs: number,
    raw: { usage: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number } }
  ): AnalysisResult {
    let parsed: Partial<AnalysisResult>;
    try {
      // Strip potential markdown code fences
      const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      parsed = JSON.parse(cleaned) as Partial<AnalysisResult>;
    } catch {
      // Fallback if JSON parsing fails
      parsed = {
        meaning: text.slice(0, 200),
        goal: 'Unable to parse analysis response.',
        safety: { level: 'caution', summary: 'Analysis parsing failed.' },
        security: { level: 'caution', summary: 'Analysis parsing failed.' },
        risk: { level: 'medium', summary: 'Unable to determine risk level.' },
      };
    }

    const inputTokens =
      raw.usage.input_tokens ?? raw.usage.prompt_tokens ?? 0;
    const outputTokens =
      raw.usage.output_tokens ?? raw.usage.completion_tokens ?? 0;

    return {
      meaning: (parsed.meaning as string) ?? 'No analysis available.',
      goal: (parsed.goal as string) ?? 'Unknown goal.',
      safety: {
        level: (parsed.safety as { level: string })?.level as 'safe' | 'caution' | 'danger' ?? 'caution',
        summary: (parsed.safety as { summary: string })?.summary ?? 'Unknown.',
        details: (parsed.safety as { details?: string[] })?.details,
      },
      security: {
        level: (parsed.security as { level: string })?.level as 'safe' | 'caution' | 'danger' ?? 'caution',
        summary: (parsed.security as { summary: string })?.summary ?? 'Unknown.',
        details: (parsed.security as { details?: string[] })?.details,
      },
      risk: {
        level: (parsed.risk as { level: string })?.level as 'low' | 'medium' | 'high' ?? 'medium',
        summary: (parsed.risk as { summary: string })?.summary ?? 'Unknown.',
      },
      model,
      latencyMs,
      tokens: { input: inputTokens, output: outputTokens },
    };
  }

  clearCache(): void {
    this.cache.clear();
  }

  get cacheSize(): number {
    return this.cache.size;
  }
}
