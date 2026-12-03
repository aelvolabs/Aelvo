export type StreamFilterMode = "sniff" | "live" | "suppressed";

/**
 * 3-state stream filter (adapted and fixed from `archive/core/orchestration/stream_filter.py`).
 * Suppresses raw fallback JSON tool-call payloads (`{...}`, `[...]`, ```` ```json ````)
 * without falsely suppressing Markdown headings (`# Heading`) or ordinary prose code blocks.
 */
export class TokenStreamFilter {
  private mode: StreamFilterMode = "sniff";
  private buffer = "";
  private streamed = false;
  private readonly maxSniffChars: number;

  constructor(
    private readonly sink: (chunk: string) => void,
    maxSniffChars = 256,
  ) {
    this.maxSniffChars = Math.max(16, maxSniffChars);
  }

  get currentMode(): StreamFilterMode {
    return this.mode;
  }

  get hasStreamed(): boolean {
    return this.streamed;
  }

  push(token: string): void {
    if (this.mode === "live") {
      this.sink(token);
      this.streamed = true;
      return;
    }
    if (this.mode === "suppressed") {
      return;
    }

    this.buffer += token;
    const stripped = this.buffer.trimStart();
    if (stripped.length === 0) return;

    if (stripped.startsWith("{") || stripped.startsWith("[")) {
      this.mode = "suppressed";
      return;
    }

    if (stripped.startsWith("```")) {
      // Wait until the fence language tag is known before deciding
      const firstNewline = stripped.indexOf("\n");
      if (firstNewline === -1 && stripped.length < 16) {
        return;
      }
      const header = (firstNewline === -1 ? stripped : stripped.slice(0, firstNewline)).toLowerCase();
      if (header === "```json" || header === "```tool_call") {
        this.mode = "suppressed";
        return;
      }
      this.mode = "live";
      this.streamed = true;
      this.sink(this.buffer);
      this.buffer = "";
      return;
    }

    if (stripped.length >= this.maxSniffChars || (!stripped.startsWith("`") && stripped.length >= 16)) {
      this.mode = "live";
      this.streamed = true;
      this.sink(this.buffer);
      this.buffer = "";
    }
  }

  flush(): void {
    if (this.mode === "sniff" && this.buffer.length > 0) {
      this.mode = "live";
      this.streamed = true;
      this.sink(this.buffer);
      this.buffer = "";
    }
  }
}
