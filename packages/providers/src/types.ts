export type ProviderName = "openai" | "anthropic";

export const CANONICAL_PROVIDERS: ProviderName[] = ["openai", "anthropic"];

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  tools?: ToolDefinition[];
  tool_choice?: "auto" | "none" | { type: "function"; function: { name: string } };
  response_format?: {
    type: "text" | "json_object" | "json_schema";
    json_schema?: { name?: string; schema: Record<string, unknown> };
  };
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated?: boolean;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  provider?: ProviderName;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: "stop" | "tool_calls" | "length" | string;
  }>;
  usage: TokenUsage;
}

export interface StreamChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: "assistant";
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: TokenUsage;
}

export class ProviderError extends Error {
  status: number;
  retryable: boolean;
  provider: ProviderName;

  constructor(
    provider: ProviderName,
    message: string,
    status: number,
    retryable: boolean,
  ) {
    super(message);
    this.name = "ProviderError";
    this.provider = provider;
    this.status = status;
    this.retryable = retryable;
  }
}

export interface ProviderAttempt {
  provider: ProviderName;
  model: string;
  status: number;
  latency_ms: number;
  error?: string;
  chaos?: boolean;
}

export interface ProviderAdapter {
  name: ProviderName;
  chat(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
  ): Promise<ChatCompletionResponse>;
  chatStream(
    req: ChatCompletionRequest,
    model: string,
    signal: AbortSignal,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<{ usage?: TokenUsage; accumulatedText: string }>;
}
