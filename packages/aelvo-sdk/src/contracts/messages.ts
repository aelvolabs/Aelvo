export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface MediaBinarySource {
  readonly kind: "bytes";
  readonly data: Uint8Array;
  readonly mimeType: string;
}

export interface MediaBase64Source {
  readonly kind: "base64";
  readonly data: string;
  readonly mimeType: string;
}

export interface MediaUriSource {
  readonly kind: "uri";
  readonly uri: string;
  readonly mimeType?: string;
}

export interface MediaFileReferenceSource {
  readonly kind: "file_id";
  readonly fileId: string;
  readonly mimeType?: string;
}

export type MediaSource =
  | MediaBinarySource
  | MediaBase64Source
  | MediaUriSource
  | MediaFileReferenceSource;

export interface TextPart {
  readonly type: "text";
  readonly text: string;
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface ImagePart {
  readonly type: "image";
  readonly source: MediaSource;
  readonly detail?: "auto" | "low" | "high";
}

export interface AudioPart {
  readonly type: "audio";
  readonly source: MediaSource;
  readonly durationMs?: number;
}

export interface VideoPart {
  readonly type: "video";
  readonly source: MediaSource;
  readonly durationMs?: number;
}

export interface FilePart {
  readonly type: "file";
  readonly source: MediaSource;
  readonly filename?: string;
}

export interface BinaryPart {
  readonly type: "binary";
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly label?: string;
}

export interface ThinkingPart {
  readonly type: "thinking";
  readonly text: string;
  readonly signature?: string;
  readonly redacted?: boolean;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly rawArguments?: string;
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface ToolResponse {
  readonly callId: string;
  readonly name: string;
  readonly content: string | Record<string, unknown> | readonly MessagePart[];
  readonly isError?: boolean;
}

export interface ToolCallPart {
  readonly type: "tool_call";
  readonly call: ToolCall;
}

export interface ToolResultPart {
  readonly type: "tool_result";
  readonly response: ToolResponse;
}

export type MessagePart =
  | TextPart
  | ImagePart
  | AudioPart
  | VideoPart
  | FilePart
  | BinaryPart
  | ThinkingPart
  | ToolCallPart
  | ToolResultPart;

export interface Message {
  readonly role: MessageRole;
  readonly content: readonly MessagePart[];
  readonly name?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly strict?: boolean;
}
