import { AelvoError } from "../../shared/errors/index.js";
import { tagUntrustedData } from "../../security/untrusted.js";
import { truncateUtf8Safe } from "../filesystem/tools.js";
import type { ExtractedLink, ExtractedWebContent, HttpResponseData } from "./types.js";

const DEFAULT_EXTRACTED_MAX_BYTES = 48_000;
const MAX_LINKS = 25;
const MAX_HEADINGS = 30;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    if (entity.startsWith("#")) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? `&${entity};`;
  });
}

function collapseWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripAttrsMap(tagBody: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const rx = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(tagBody)) !== null) {
    const name = m[1]!.toLowerCase();
    const val = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? "");
    attrs[name] = val;
  }
  return attrs;
}

/** Strict domain-suffix credibility heuristic adapted cleanly from legacy research rules. */
export function assessSourceCredibility(urlStr: string): { tier: 1 | 2 | 3 | 4; reason: string } {
  let host = "";
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return { tier: 4, reason: "Malformed or unverified URL origin" };
  }

  const exactOrSub = (domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

  if (
    host.endsWith(".gov") ||
    host.endsWith(".edu") ||
    exactOrSub("ietf.org") ||
    exactOrSub("rfc-editor.org") ||
    exactOrSub("w3.org") ||
    exactOrSub("arxiv.org") ||
    exactOrSub("iso.org")
  ) {
    return { tier: 1, reason: "Standards body, academic institution, or public registry domain" };
  }

  if (
    host.startsWith("docs.") ||
    host.startsWith("developer.") ||
    exactOrSub("mozilla.org") ||
    exactOrSub("python.org") ||
    exactOrSub("nodejs.org") ||
    exactOrSub("rust-lang.org") ||
    exactOrSub("microsoft.com") ||
    exactOrSub("google.dev") ||
    exactOrSub("ai.google.dev")
  ) {
    return { tier: 2, reason: "Primary official platform or technical documentation domain" };
  }

  if (
    exactOrSub("wikipedia.org") ||
    exactOrSub("github.com") ||
    exactOrSub("stackoverflow.com")
  ) {
    return { tier: 3, reason: "Established collaborative reference or code platform" };
  }

  return { tier: 4, reason: "General public web source; verify claims independently" };
}

/**
 * Deterministic, script-free HTML content and provenance extractor.
 * Never executes JS, loads subresources, or spawns a browser engine.
 */
export function extractWebContent(
  response: HttpResponseData,
  maxBytes = DEFAULT_EXTRACTED_MAX_BYTES,
): ExtractedWebContent {
  const ct = response.contentType.toLowerCase();
  const credibility = assessSourceCredibility(response.finalUrl);
  const rawText = response.bodyBuffer.toString("utf8");

  if (ct === "application/json" || ct === "application/ld+json") {
    let formatted = rawText;
    try {
      formatted = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      // Keep raw JSON text cleanly bounded.
    }
    const bounded = truncateUtf8Safe(formatted, maxBytes);
    const tagged = tagUntrustedData(bounded.text, "web", response.finalUrl);
    return {
      url: response.requestedUrl,
      finalUrl: response.finalUrl,
      title: new URL(response.finalUrl).hostname,
      description: `JSON payload (${response.decompressedBytes} bytes)`,
      headings: [],
      content: bounded.text,
      links: [],
      contentType: ct,
      contentLength: Buffer.byteLength(bounded.text, "utf8"),
      truncated: bounded.truncated || response.truncated,
      retrievedAt: response.retrievedAt,
      extractionStatus: "json_text",
      sourceOrigin: new URL(response.finalUrl).origin,
      credibilityTier: credibility.tier,
      credibilityReason: credibility.reason,
      trustLevel: "untrusted",
      flaggedSignals: tagged.provenance.flaggedSignals,
    };
  }

  if (ct.startsWith("text/") && ct !== "text/html") {
    const clean = collapseWhitespace(rawText);
    const bounded = truncateUtf8Safe(clean, maxBytes);
    const tagged = tagUntrustedData(bounded.text, "web", response.finalUrl);
    return {
      url: response.requestedUrl,
      finalUrl: response.finalUrl,
      title: new URL(response.finalUrl).hostname,
      description: `${ct} document`,
      headings: [],
      content: bounded.text,
      links: [],
      contentType: ct,
      contentLength: Buffer.byteLength(bounded.text, "utf8"),
      truncated: bounded.truncated || response.truncated,
      retrievedAt: response.retrievedAt,
      extractionStatus: "plain_text",
      sourceOrigin: new URL(response.finalUrl).origin,
      credibilityTier: credibility.tier,
      credibilityReason: credibility.reason,
      trustLevel: "untrusted",
      flaggedSignals: tagged.provenance.flaggedSignals,
    };
  }

  if (ct !== "text/html" && ct !== "application/xhtml+xml" && ct !== "application/xml" && ct !== "text/xml") {
    throw new AelvoError("TOOL_DENIED", `Unsupported content format for webpage extraction: "${ct}"`);
  }

  // Extract metadata before stripping non-content blocks.
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(rawText);
  const title = collapseWhitespace(decodeHtmlEntities(titleMatch?.[1] ?? "")) || new URL(response.finalUrl).hostname;

  let description = "";
  let author: string | undefined;
  let publishedAt: string | undefined;
  let canonicalUrl: string | undefined;

  const metaRx = /<meta\b([^>]*)>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRx.exec(rawText)) !== null) {
    const attrs = stripAttrsMap(metaMatch[1] ?? "");
    const name = (attrs["name"] ?? attrs["property"] ?? "").toLowerCase();
    const content = collapseWhitespace(attrs["content"] ?? "");
    if (!content) continue;
    if ((name === "description" || name === "og:description" || name === "twitter:description") && !description) {
      description = content.slice(0, 500);
    } else if ((name === "author" || name === "article:author") && author === undefined) {
      author = content.slice(0, 200);
    } else if (
      (name === "article:published_time" || name === "pubdate" || name === "date" || name === "dc.date") &&
      publishedAt === undefined
    ) {
      publishedAt = content.slice(0, 100);
    }
  }

  if (publishedAt === undefined) {
    const timeMatch = /<time\b([^>]*)>/i.exec(rawText);
    if (timeMatch !== null) {
      const attrs = stripAttrsMap(timeMatch[1] ?? "");
      if (attrs["datetime"]) publishedAt = attrs["datetime"].slice(0, 100);
    }
  }

  const linkTagRx = /<link\b([^>]*)>/gi;
  let linkTagMatch: RegExpExecArray | null;
  while ((linkTagMatch = linkTagRx.exec(rawText)) !== null) {
    const attrs = stripAttrsMap(linkTagMatch[1] ?? "");
    if ((attrs["rel"] ?? "").toLowerCase().split(/\s+/).includes("canonical") && attrs["href"]) {
      try {
        const resolved = new URL(attrs["href"], response.finalUrl);
        if (resolved.protocol === "https:" || resolved.protocol === "http:") {
          canonicalUrl = resolved.href;
          break;
        }
      } catch {
        // Ignore invalid canonical URLs cleanly.
      }
    }
  }

  // Strip executable / styling / boilerplate containers cleanly.
  let cleanedHtml = rawText
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|iframe|svg|canvas)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  // Extract structured headings before collapsing remaining tags.
  const headings: string[] = [];
  const headingRx = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRx.exec(cleanedHtml)) !== null && headings.length < MAX_HEADINGS) {
    const hText = collapseWhitespace(decodeHtmlEntities((hMatch[2] ?? "").replace(/<[^>]+>/g, " ")));
    if (hText.length > 0) headings.push(hText.slice(0, 240));
  }

  // Extract safe HTTP(S) links.
  const links: ExtractedLink[] = [];
  const seenUrls = new Set<string>();
  const anchorRx = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let aMatch: RegExpExecArray | null;
  while ((aMatch = anchorRx.exec(cleanedHtml)) !== null && links.length < MAX_LINKS) {
    const attrs = stripAttrsMap(aMatch[1] ?? "");
    const href = attrs["href"]?.trim();
    if (!href) continue;
    try {
      const target = new URL(href, response.finalUrl);
      if (target.protocol !== "https:" && target.protocol !== "http:") continue;
      target.hash = "";
      if (seenUrls.has(target.href)) continue;
      const anchorText = collapseWhitespace(decodeHtmlEntities((aMatch[2] ?? "").replace(/<[^>]+>/g, " "))).slice(0, 140);
      if (anchorText.length === 0) continue;
      seenUrls.add(target.href);
      links.push({ text: anchorText, url: target.href });
    } catch {
      // Ignore malformed anchors cleanly.
    }
  }

  // Prefer `<main>` or `<article>` when non-trivial, preserving fallback to full body.
  const mainMatch = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(cleanedHtml);
  const candidateBody =
    mainMatch !== null && collapseWhitespace(mainMatch[2]!.replace(/<[^>]+>/g, " ")).length > 160
      ? mainMatch[2]!
      : cleanedHtml;

  const withBreaks = candidateBody
    .replace(/<\/?(?:p|div|section|article|main|li|tr|h[1-6]|blockquote|pre|br|hr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const extractedText = collapseWhitespace(decodeHtmlEntities(withBreaks));
  const bounded = truncateUtf8Safe(extractedText, maxBytes);
  const tagged = tagUntrustedData(
    `${title}\n${description}\n${bounded.text}`,
    "web",
    response.finalUrl,
  );

  return {
    url: response.requestedUrl,
    finalUrl: response.finalUrl,
    ...(canonicalUrl === undefined ? {} : { canonicalUrl }),
    title,
    description: description || bounded.text.slice(0, 200),
    ...(author === undefined ? {} : { author }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
    headings,
    content: bounded.text,
    links,
    contentType: ct,
    contentLength: Buffer.byteLength(bounded.text, "utf8"),
    truncated: bounded.truncated || response.truncated,
    retrievedAt: response.retrievedAt,
    extractionStatus: bounded.text.length > 0 ? "extracted" : "metadata_only",
    sourceOrigin: new URL(response.finalUrl).origin,
    credibilityTier: credibility.tier,
    credibilityReason: credibility.reason,
    trustLevel: "untrusted",
    flaggedSignals: tagged.provenance.flaggedSignals,
  };
}
