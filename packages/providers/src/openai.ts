import { env } from "../../shared/src/env.js";
import {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ProviderAdapter,
  ProviderError,
  StreamChunk,
  TokenUsage,
} from "./types.js";

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export const openaiAdapter: ProviderAdapter = {
  name: "openai",

  async chat(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
  ): Promise<ChatCompletionResponse> {
    if (!env.OPENAI_API_KEY) {
      throw new ProviderError("openai", "OPENAI_API_KEY not configured", 503, true);
    }

    const res = await fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        ...req,
        model,
        stream: false,
      }),
      signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ProviderError(
        "openai",
        `OpenAI error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        isRetryableStatus(res.status),
      );
    }

    const data = (await res.json()) as ChatCompletionResponse;
    return { ...data, provider: "openai" };
  },

  async chatStream(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<{ usage?: TokenUsage; accumulatedText: string }> {
    if (!env.OPENAI_API_KEY) {
      throw new ProviderError("openai", "OPENAI_API_KEY not configured", 503, true);
    }

    const res = await fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        ...req,
        model,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal,
    });

    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => "");
      throw new ProviderError(
        "openai",
        `OpenAI stream error ${res.status}: ${body.slice(0, 300)}`,
        res.status || 502,
        isRetryableStatus(res.status || 502),
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let usage: TokenUsage | undefined;
    let accumulatedText = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload) as StreamChunk;
          if (parsed.usage) usage = parsed.usage;
          const deltaText = parsed.choices?.[0]?.delta?.content;
          if (deltaText) accumulatedText += deltaText;
          onChunk(parsed);
        } catch {
          // Ignore malformed keepalive lines
        }
      }
    }

    return { usage, accumulatedText };
  },
};
