import crypto from "node:crypto";
import { env } from "../../shared/src/env.js";
import {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ProviderAdapter,
  ProviderError,
  StreamChunk,
  TokenUsage,
  ToolCall,
} from "./types.js";

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function toAnthropicPayload(req: ChatCompletionRequest, model: string, stream: boolean) {
  const systemParts: string[] = [];
  const messages: Array<Record<string, unknown>> = [];

  for (const msg of req.messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }

    if (msg.role === "tool") {
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.tool_call_id ?? "tool_call",
            content: msg.content ?? "",
          },
        ],
      });
      continue;
    }

    if (msg.role === "assistant" && msg.tool_calls?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content) blocks.push({ type: "text", text: msg.content });
      for (const tc of msg.tool_calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || "{}");
        } catch {
          parsedArgs = {};
        }
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: parsedArgs,
        });
      }
      messages.push({ role: "assistant", content: blocks });
      continue;
    }

    messages.push({
      role: msg.role,
      content: msg.content ?? "",
    });
  }

  const body: Record<string, unknown> = {
    model,
    max_tokens: req.max_tokens ?? 1024,
    messages,
    stream,
  };

  if (systemParts.length) {
    body.system = systemParts.join("\n\n");
  }
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description ?? "",
      input_schema: t.function.parameters ?? { type: "object", properties: {} },
    }));
  }

  return body;
}

export const anthropicAdapter: ProviderAdapter = {
  name: "anthropic",

  async chat(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
  ): Promise<ChatCompletionResponse> {
    if (!env.ANTHROPIC_API_KEY) {
      throw new ProviderError(
        "anthropic",
        "ANTHROPIC_API_KEY not configured",
        503,
        true,
      );
    }

    const res = await fetch(`${env.ANTHROPIC_BASE_URL}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(toAnthropicPayload(req, model, false)),
      signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ProviderError(
        "anthropic",
        `Anthropic error ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        isRetryableStatus(res.status),
      );
    }

    const data = (await res.json()) as {
      id?: string;
      model?: string;
      stop_reason?: string;
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) textParts.push(block.text);
      if (block.type === "tool_use" && block.name) {
        toolCalls.push({
          id: block.id ?? `call_${crypto.randomUUID().slice(0, 8)}`,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }

    const promptTokens = data.usage?.input_tokens ?? 0;
    const completionTokens = data.usage?.output_tokens ?? 0;

    return {
      id: data.id ?? `chatcmpl_${crypto.randomUUID().slice(0, 12)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: data.model ?? model,
      provider: "anthropic",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: textParts.length ? textParts.join("") : null,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: toolCalls.length
            ? "tool_calls"
            : data.stop_reason === "max_tokens"
              ? "length"
              : "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  },

  async chatStream(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<{ usage?: TokenUsage; accumulatedText: string }> {
    if (!env.ANTHROPIC_API_KEY) {
      throw new ProviderError(
        "anthropic",
        "ANTHROPIC_API_KEY not configured",
        503,
        true,
      );
    }

    const res = await fetch(`${env.ANTHROPIC_BASE_URL}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(toAnthropicPayload(req, model, true)),
      signal,
    });

    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => "");
      throw new ProviderError(
        "anthropic",
        `Anthropic stream error ${res.status}: ${body.slice(0, 300)}`,
        res.status || 502,
        isRetryableStatus(res.status || 502),
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const streamId = `chatcmpl_${crypto.randomUUID().slice(0, 12)}`;
    const created = Math.floor(Date.now() / 1000);
    let buffer = "";
    let accumulatedText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let toolIndex = -1;

    onChunk({
      id: streamId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });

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
        if (!payload) continue;

        let evt: Record<string, any>;
        try {
          evt = JSON.parse(payload);
        } catch {
          continue;
        }

        if (evt.type === "message_start" && evt.message?.usage?.input_tokens) {
          inputTokens = evt.message.usage.input_tokens;
        } else if (
          evt.type === "content_block_start" &&
          evt.content_block?.type === "tool_use"
        ) {
          toolIndex += 1;
          onChunk({
            id: streamId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: toolIndex,
                      id: evt.content_block.id,
                      type: "function",
                      function: { name: evt.content_block.name, arguments: "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
        } else if (evt.type === "content_block_delta") {
          if (evt.delta?.type === "text_delta" && evt.delta.text) {
            accumulatedText += evt.delta.text;
            onChunk({
              id: streamId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { content: evt.delta.text },
                  finish_reason: null,
                },
              ],
            });
          } else if (
            evt.delta?.type === "input_json_delta" &&
            evt.delta.partial_json
          ) {
            onChunk({
              id: streamId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: Math.max(0, toolIndex),
                        function: { arguments: evt.delta.partial_json },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
          }
        } else if (evt.type === "message_delta") {
          if (evt.usage?.output_tokens) outputTokens = evt.usage.output_tokens;
          const finishReason =
            evt.delta?.stop_reason === "tool_use" ? "tool_calls" : "stop";
          onChunk({
            id: streamId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          });
        }
      }
    }

    return {
      accumulatedText,
      usage:
        inputTokens || outputTokens
          ? {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            }
          : undefined,
    };
  },
};
