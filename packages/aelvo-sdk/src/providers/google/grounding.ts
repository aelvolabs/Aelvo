import type { GeminiGroundingMetadata } from "./protocol.js";

export interface NormalizedGroundingSource {
  readonly uri: string;
  readonly title?: string;
  readonly domain?: string;
}

export interface NormalizedGroundingSupport {
  readonly text?: string;
  readonly startIndex?: number;
  readonly endIndex?: number;
  readonly sourceIndices: readonly number[];
}

export interface NormalizedGroundingMetadata {
  readonly webSearchQueries: readonly string[];
  readonly sources: readonly NormalizedGroundingSource[];
  readonly supports: readonly NormalizedGroundingSupport[];
  readonly searchEntryPointHtml?: string;
}

function domainOf(uri: string): string | undefined {
  try {
    return new URL(uri).hostname;
  } catch {
    return undefined;
  }
}

export function extractGoogleGroundingMetadata(
  raw: GeminiGroundingMetadata | undefined,
): NormalizedGroundingMetadata | undefined {
  if (raw === undefined) return undefined;

  const webSearchQueries = Array.isArray(raw.webSearchQueries)
    ? raw.webSearchQueries.filter((q): q is string => typeof q === "string" && q.length > 0)
    : [];

  const sources: NormalizedGroundingSource[] = [];
  if (Array.isArray(raw.groundingChunks)) {
    for (const chunk of raw.groundingChunks) {
      const uri = chunk.web?.uri;
      if (typeof uri === "string" && uri.length > 0) {
        const domain = domainOf(uri);
        sources.push({
          uri,
          ...(chunk.web?.title === undefined ? {} : { title: chunk.web.title }),
          ...(domain === undefined ? {} : { domain }),
        });
      }
    }
  }

  const supports: NormalizedGroundingSupport[] = [];
  if (Array.isArray(raw.groundingSupports)) {
    for (const sup of raw.groundingSupports) {
      const indices = Array.isArray(sup.groundingChunkIndices)
        ? sup.groundingChunkIndices.filter((n): n is number => typeof n === "number")
        : [];
      supports.push({
        ...(sup.segment?.text === undefined ? {} : { text: sup.segment.text }),
        ...(sup.segment?.startIndex === undefined ? {} : { startIndex: sup.segment.startIndex }),
        ...(sup.segment?.endIndex === undefined ? {} : { endIndex: sup.segment.endIndex }),
        sourceIndices: indices,
      });
    }
  }

  if (
    webSearchQueries.length === 0 &&
    sources.length === 0 &&
    supports.length === 0 &&
    raw.searchEntryPoint?.renderedContent === undefined
  ) {
    return undefined;
  }

  return {
    webSearchQueries,
    sources,
    supports,
    ...(raw.searchEntryPoint?.renderedContent === undefined
      ? {}
      : { searchEntryPointHtml: raw.searchEntryPoint.renderedContent }),
  };
}
