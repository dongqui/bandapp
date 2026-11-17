import { extname } from "node:path";
import { Logger, type Provider } from "@nestjs/common";
import { GoogleGenAI, Type, createPartFromUri, createUserContent } from "@google/genai";
import type { TakeCandidate } from "@bandapp/types";

const MIME_BY_EXT: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mp3",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
};

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

export function audioMimeType(filePath: string): string {
  const mime = MIME_BY_EXT[extname(filePath).toLowerCase()];
  if (!mime) {
    throw new Error(`unsupported audio extension: ${filePath}`);
  }
  return mime;
}

const TAKE_TYPES = new Set(["PERFORMANCE", "PARTIAL_PRACTICE"]);

export function parseTakes(text: string): TakeCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`gemini response is not valid JSON: ${text.slice(0, 200)}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("gemini response has no takes array");
  }
  const takes = (parsed as { takes?: unknown }).takes;
  if (!Array.isArray(takes)) {
    throw new Error("gemini response has no takes array");
  }
  return takes.map((take, i) => {
    const t = take as Record<string, unknown>;
    if (
      typeof t.startMs !== "number" ||
      typeof t.endMs !== "number" ||
      t.startMs >= t.endMs ||
      typeof t.confidence !== "number" ||
      typeof t.type !== "string" ||
      !TAKE_TYPES.has(t.type)
    ) {
      throw new Error(`invalid take candidate at index ${i}: ${JSON.stringify(take)}`);
    }
    return {
      startMs: t.startMs,
      endMs: t.endMs,
      type: t.type as TakeCandidate["type"],
      confidence: t.confidence,
    };
  });
}

/** Gemini 호출 한 번의 토큰 사용량 — 원가 측정용 (2026-11-18 스펙). */
export interface GeminiUsage {
  /** 입력 토큰 전체 (프롬프트 텍스트 + 오디오) */
  inputTokens: number;
  /** 그중 오디오 토큰 — 오디오 입력은 텍스트와 단가가 다르다 */
  audioInputTokens: number;
  /** 응답 토큰 */
  outputTokens: number;
  /** 사고(thinking) 토큰 — 출력 단가로 과금된다 */
  thoughtsTokens: number;
}

interface RawUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  promptTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
}

/** 빠진 필드는 0으로 본다 — 사용량이 아예 없으면 undefined. */
export function parseUsage(raw: RawUsageMetadata | undefined): GeminiUsage | undefined {
  if (!raw) return undefined;
  const audio = (raw.promptTokensDetails ?? []).filter((d) => d.modality === "AUDIO").reduce((n, d) => n + (d.tokenCount ?? 0), 0);
  return {
    inputTokens: raw.promptTokenCount ?? 0,
    audioInputTokens: audio,
    outputTokens: raw.candidatesTokenCount ?? 0,
    thoughtsTokens: raw.thoughtsTokenCount ?? 0,
  };
}

// 테스트에서 mock으로 대체하는 최소 SDK 표면.
export interface GenAiClient {
  files: {
    upload(params: { file: string; config?: { mimeType?: string } }): Promise<{
      name?: string;
      uri?: string;
      mimeType?: string;
      state?: string;
    }>;
    get(params: { name: string }): Promise<{ state?: string; uri?: string; mimeType?: string }>;
    delete(params: { name: string }): Promise<unknown>;
  };
  models: {
    generateContent(params: unknown): Promise<{ text?: string; usageMetadata?: RawUsageMetadata }>;
  };
}

function defaultClientFactory(): GenAiClient {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set");
  }
  return new GoogleGenAI({ apiKey }) as unknown as GenAiClient;
}

const TAKES_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    takes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          startMs: { type: Type.NUMBER },
          endMs: { type: Type.NUMBER },
          type: { type: Type.STRING, enum: ["PERFORMANCE", "PARTIAL_PRACTICE"] },
          confidence: { type: Type.NUMBER },
        },
        required: ["startMs", "endMs", "type", "confidence"],
      },
    },
  },
  required: ["takes"],
};

const ANALYSIS_PROMPT = `
Analyze this band rehearsal recording.

Find meaningful band performance takes.

Ignore:
- casual conversation
- tuning
- isolated instrument checking
- short accidental playing

Return performance regions with start and end timestamps in milliseconds.
Use type PERFORMANCE for full takes and PARTIAL_PRACTICE for partial run-throughs.
`.trim();

// 주의: 생성자 파라미터(함수/숫자)는 Nest가 주입할 수 없으므로 @Injectable을 붙이지 않고
// 모듈에서는 아래 geminiServiceProvider(useFactory)로 등록한다.
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);

  constructor(
    private readonly createClient: () => GenAiClient = defaultClientFactory,
    private readonly pollIntervalMs = 2000,
  ) {}

  /**
   * onUsage는 Gemini가 응답을 돌려준 호출마다 한 번 불린다 — 응답이 비었거나 파싱에 실패해도 불린다
   * (토큰은 이미 쓰였다). 업로드 실패·타임아웃처럼 응답이 없으면 불리지 않는다.
   */
  async analyzeFile(filePath: string, onUsage?: (usage: GeminiUsage) => void): Promise<TakeCandidate[]> {
    const timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS ?? 300000);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`gemini analysis timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([this.doAnalyze(filePath, Date.now() + timeoutMs, onUsage), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async doAnalyze(filePath: string, deadline: number, onUsage?: (usage: GeminiUsage) => void): Promise<TakeCandidate[]> {
    const client = this.createClient();
    const model = process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;

    const uploaded = await client.files.upload({ file: filePath, config: { mimeType: audioMimeType(filePath) } });
    try {
      const active = await this.waitForActive(client, uploaded, deadline);
      this.logger.log(`analyzing ${filePath} with ${model}`);
      const response = await client.models.generateContent({
        model,
        contents: createUserContent([ANALYSIS_PROMPT, createPartFromUri(active.uri as string, active.mimeType as string)]),
        config: { responseMimeType: "application/json", responseSchema: TAKES_SCHEMA },
      });
      const usage = parseUsage(response.usageMetadata);
      if (usage) {
        this.logger.log(
          `usage ${filePath}: input ${usage.inputTokens} (audio ${usage.audioInputTokens}), output ${usage.outputTokens}, thoughts ${usage.thoughtsTokens}`,
        );
        onUsage?.(usage);
      }
      if (!response.text) throw new Error("gemini returned an empty response");
      return parseTakes(response.text);
    } finally {
      if (uploaded.name) {
        // Files API 저장소는 48시간 뒤 자동 삭제되지만, 청크마다 하나씩 남기면 한도(20GB)를 먹는다
        await client.files.delete({ name: uploaded.name }).catch((err: unknown) => {
          this.logger.warn(`failed to delete gemini file ${uploaded.name}: ${String(err)}`);
        });
      }
    }
  }

  private async waitForActive(
    client: GenAiClient,
    uploaded: { name?: string; uri?: string; mimeType?: string; state?: string },
    deadline: number,
  ): Promise<{ uri?: string; mimeType?: string }> {
    let file: { state?: string; uri?: string; mimeType?: string } = uploaded;
    while (file.state === "PROCESSING") {
      if (Date.now() > deadline) {
        throw new Error("timed out waiting for gemini file to become ACTIVE");
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      file = await client.files.get({ name: uploaded.name as string });
    }
    if (file.state === "FAILED") {
      throw new Error("gemini file processing failed");
    }
    return file;
  }
}

/** 모듈 등록용 provider — Nest가 생성자 파라미터를 주입하려 들지 않게 useFactory로 감싼다. */
export const geminiServiceProvider: Provider = {
  provide: GeminiService,
  useFactory: () => new GeminiService(),
};
