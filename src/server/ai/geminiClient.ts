import { GoogleGenAI } from '@google/genai';

export const GEMINI_MODELS = {
  SYNTHESIS: 'gemini-4-hydrogen',
  FAST_LITE: 'gemini-3.5-flash-lite',
  EMBEDDING: 'gemini-embedding-2',
  TRANSCRIBE: 'gemini-3.5-transcribe',
} as const;

export const MODEL_PRICING_PER_1M_USD: Record<
  string,
  {
    inputText: number;
    outputText: number;
    cachedInput: number;
    inputAudio: number;
    inputImage: number;
    inputVideo: number;
  }
> = {
  'gemini-4-hydrogen': {
    inputText: 0.3,
    outputText: 2.5,
    cachedInput: 0.03,
    inputAudio: 1.0,
    inputImage: 0.3,
    inputVideo: 0.3,
  },
  'gemini-3.5-flash-lite': {
    inputText: 0.1,
    outputText: 0.4,
    cachedInput: 0.01,
    inputAudio: 0.3,
    inputImage: 0.1,
    inputVideo: 0.1,
  },
  'gemini-embedding-2': {
    inputText: 0.15,
    outputText: 0,
    cachedInput: 0,
    inputAudio: 0,
    inputImage: 0,
    inputVideo: 0,
  },
  'gemini-3.5-transcribe': {
    inputText: 0.3,
    outputText: 1.0,
    cachedInput: 0,
    inputAudio: 0.3,
    inputImage: 0,
    inputVideo: 0,
  },
};

export interface ExtractedUsageMetrics {
  inputTokensTotal: number | null;
  outputTokensTotal: number | null;
  inputTextTokens: number | null;
  inputAudioTokens: number | null;
  inputImageTokens: number | null;
  inputVideoTokens: number | null;
  cachedInputTokens: number | null;
  outputCandidatesTokens: number | null;
  thinkingTokens: number | null;
  rawJson: Record<string, unknown> | null;
}

let cachedClient: GoogleGenAI | null = null;

export function getGeminiApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') return null;
  return key;
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw Object.assign(
      new Error('مفتاح GEMINI_API_KEY غير مضبوط على الخادم؛ لا يمكن تنفيذ عمليات الذكاء الاصطناعي السحابية حاليًا.'),
      { statusCode: 503, code: 'GEMINI_NOT_CONFIGURED', preCallFailure: true }
    );
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

/**
 * Extracts non-double-counted token totals + modality/thinking sub-breakdowns
 * from Gemini API `usageMetadata` responses.
 */
export function extractGeminiUsageMetadata(raw: unknown): ExtractedUsageMetrics {
  const meta = raw as
    | {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        cachedContentTokenCount?: number;
        totalTokenCount?: number;
        promptTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
      }
    | undefined
    | null;

  if (!meta || typeof meta !== 'object') {
    return {
      inputTokensTotal: null,
      outputTokensTotal: null,
      inputTextTokens: null,
      inputAudioTokens: null,
      inputImageTokens: null,
      inputVideoTokens: null,
      cachedInputTokens: null,
      outputCandidatesTokens: null,
      thinkingTokens: null,
      rawJson: null,
    };
  }

  const inputTotal =
    typeof meta.promptTokenCount === 'number' ? Math.max(0, meta.promptTokenCount) : null;
  const candidates =
    typeof meta.candidatesTokenCount === 'number' ? Math.max(0, meta.candidatesTokenCount) : null;
  const thinking =
    typeof meta.thoughtsTokenCount === 'number' ? Math.max(0, meta.thoughtsTokenCount) : null;

  // Output total = candidates + thinking (never double-counted with totalTokenCount)
  let outputTotal: number | null = null;
  if (candidates !== null || thinking !== null) {
    outputTotal = (candidates ?? 0) + (thinking ?? 0);
  } else if (typeof meta.totalTokenCount === 'number' && inputTotal !== null) {
    outputTotal = Math.max(0, meta.totalTokenCount - inputTotal);
  }

  let textTokens: number | null = null;
  let audioTokens: number | null = null;
  let imageTokens: number | null = null;
  let videoTokens: number | null = null;

  if (Array.isArray(meta.promptTokensDetails)) {
    for (const detail of meta.promptTokensDetails) {
      const count = typeof detail.tokenCount === 'number' ? Math.max(0, detail.tokenCount) : 0;
      const mod = String(detail.modality ?? '').toUpperCase();
      if (mod.includes('TEXT')) textTokens = (textTokens ?? 0) + count;
      else if (mod.includes('AUDIO')) audioTokens = (audioTokens ?? 0) + count;
      else if (mod.includes('IMAGE')) imageTokens = (imageTokens ?? 0) + count;
      else if (mod.includes('VIDEO')) videoTokens = (videoTokens ?? 0) + count;
    }
  }

  const cached =
    typeof meta.cachedContentTokenCount === 'number'
      ? Math.max(0, meta.cachedContentTokenCount)
      : null;

  return {
    inputTokensTotal: inputTotal,
    outputTokensTotal: outputTotal,
    inputTextTokens: textTokens,
    inputAudioTokens: audioTokens,
    inputImageTokens: imageTokens,
    inputVideoTokens: videoTokens,
    cachedInputTokens: cached,
    outputCandidatesTokens: candidates,
    thinkingTokens: thinking,
    rawJson: meta as Record<string, unknown>,
  };
}

/**
 * Computes cost strictly without double counting:
 * - Cached tokens are subtracted from billable regular input tokens before applying cached rate.
 * - Modality sub-breakdowns are used only as shares of `inputTokensTotal`, never added on top of it.
 * - `outputTokensTotal` already includes `thinkingTokens` and `outputCandidatesTokens`.
 */
export function calculateReferencePaidCostUsd(
  modelId: string,
  metrics: {
    inputTokensTotal: number;
    outputTokensTotal: number;
    inputAudioTokens?: number | null;
    inputImageTokens?: number | null;
    inputVideoTokens?: number | null;
    cachedInputTokens?: number | null;
  }
): number {
  const rates = MODEL_PRICING_PER_1M_USD[modelId] ?? MODEL_PRICING_PER_1M_USD['gemini-4-hydrogen'];
  const cached = Math.min(metrics.inputTokensTotal, Math.max(0, metrics.cachedInputTokens ?? 0));
  const audio = Math.max(0, metrics.inputAudioTokens ?? 0);
  const image = Math.max(0, metrics.inputImageTokens ?? 0);
  const video = Math.max(0, metrics.inputVideoTokens ?? 0);
  const nonTextModality = Math.min(metrics.inputTokensTotal - cached, audio + image + video);
  const regularText = Math.max(0, metrics.inputTokensTotal - cached - nonTextModality);

  const inputCost =
    (regularText * rates.inputText +
      cached * rates.cachedInput +
      Math.min(audio, nonTextModality) * rates.inputAudio +
      Math.min(image, Math.max(0, nonTextModality - audio)) * rates.inputImage +
      Math.min(video, Math.max(0, nonTextModality - audio - image)) * rates.inputVideo) /
    1_000_000;

  const outputCost = (metrics.outputTokensTotal * rates.outputText) / 1_000_000;
  return Number((inputCost + outputCost).toFixed(8));
}
