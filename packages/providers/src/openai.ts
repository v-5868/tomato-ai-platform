import { env } from "../../shared/src/env.js";
import {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ProviderAdapter,
  ProviderError,
  ProviderName,
  StreamChunk,
  TokenUsage,
} from "./types.js";

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function compatibleAdapter(
  name: ProviderName,
  baseUrl: string,
  apiKey: string,
): ProviderAdapter {
  return {
  name,

  async chat(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
  ): Promise<ChatCompletionResponse> {
    if (!apiKey) {
      throw new ProviderError(name, `${name} API key not configured`, 503, true);
    }

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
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
        name,
        `${name} error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        isRetryableStatus(res.status),
      );
    }

    const data = (await res.json()) as ChatCompletionResponse;
    return { ...data, provider: name };
  },

  async chatStream(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<{ usage?: TokenUsage; accumulatedText: string }> {
    if (!apiKey) {
      throw new ProviderError(name, `${name} API key not configured`, 503, true);
    }

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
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
        name,
        `${name} stream error ${res.status}: ${body.slice(0, 300)}`,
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
}

export const geminiAdapter = compatibleAdapter("gemini", env.GEMINI_BASE_URL, env.GEMINI_API_KEY);
export const groqAdapter = compatibleAdapter("groq", env.GROQ_BASE_URL, env.GROQ_API_KEY);
