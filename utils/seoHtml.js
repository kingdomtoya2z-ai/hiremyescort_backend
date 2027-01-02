/**
 * Normalisation helpers for admin-authored SEO fields.
 *
 * Admins often paste rich HTML that has been copied through a JSON payload,
 * an HTML-escaped preview, or a word processor. That turns
 *
 *   <a href="/call-girls/vijayawada/">Vijayawada Call Girls</a>
 *
 * into escaped or backslash-quoted text, which the browser renders as visible
 * markup instead of a clickable link. Repair those common shapes and strip
 * unsafe markup (scripts, event handlers, javascript: URLs) before storing or
 * returning SEO data.
 */

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function decodeEntities(value) {
  return String(value || "").replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, code) => {
      if (code[0] === "#") {
        const hex = code[1]?.toLowerCase() === "x";
        const cp = parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return match;
        try {
          return String.fromCodePoint(cp);
        } catch {
          return match;
        }
      }
      const key = code.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key)
        ? NAMED_ENTITIES[key]
        : match;
    },
  );
}

/** Repair entity-escaped tags, backslash-escaped quotes and smart quotes. */
function repairEscapedMarkup(input) {
  let html = String(input || "");

  // &lt;a href=&quot;/x&quot;&gt;Label&lt;/a&gt; -> <a href="/x">Label</a>
  html = html.replace(
    /&lt;(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:(?!&gt;)[\s\S])*?)&gt;/gi,
    (_, slash, name, attrs) =>
      `<${slash}${name}${decodeEntities(attrs)}>`,
  );

  // Only touch quotes/escapes inside tags; text content stays unchanged.
  html = html.replace(/<[^>]*>/g, (tag) =>
    tag
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\\//g, "/")
      .replace(/\\(&quot;|&#34;|&#x22;)/gi, '"')
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'"),
  );

  return html;
}

const BLOCKED_TAGS = [
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "noscript",
  "template",
];

function stripDangerousMarkup(input) {
  let html = String(input || "");

  html = html.replace(/<!--[\s\S]*?-->/g, "");

  for (const tag of BLOCKED_TAGS) {
    html = html.replace(
      new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"),
      "",
    );
    html = html.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }

  // Event handlers and attributes that can execute/embed markup.
  html = html.replace(
    /\s+on[a-z0-9_:-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    "",
  );
  html = html.replace(
    /\s+(?:srcdoc|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    "",
  );

  // Disallow javascript:/vbscript:/html-data URLs in link/image attributes.
  html = html.replace(
    /(\s(?:href|src|xlink:href|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
    (match, prefix, dq, sq, uq) => {
      const raw = dq ?? sq ?? uq ?? "";
      const value = decodeEntities(raw).trim();
      if (/^(?:javascript|vbscript|data:text\/html)/i.test(value)) {
        return `${prefix}"#"`;
      }
      return match;
    },
  );

  // Remove script-capable CSS from inline styles.
  html = html.replace(
    /(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, prefix, dq, sq, uq) => {
      const raw = dq ?? sq ?? uq ?? "";
      const cleaned = decodeEntities(raw)
        .replace(/expression\s*\([^)]*\)/gi, "")
        .replace(/javascript\s*:/gi, "");
      if (!cleaned.trim()) return "";
      return `${prefix}"${cleaned.replace(/"/g, "&quot;")}"`;
    },
  );

  return html;
}

export function normalizeSeoText(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/** Repair + sanitize admin rich HTML for safe rendering. */
export function normalizeSeoHtml(value) {
  if (value === undefined || value === null) return "";
  return stripDangerousMarkup(repairEscapedMarkup(value)).trim();
}

/**
 * Keep only valid <meta>/<link> head tags from admin input, repaired and
 * sanitized. System-owned canonical links are dropped because the app emits
 * its own canonical.
 */
export function normalizeSeoLinkTags(value) {
  if (value === undefined || value === null) return "";
  const repaired = stripDangerousMarkup(repairEscapedMarkup(value));
  const tags = repaired.match(/<(?:meta|link)\b[^>]*>/gi) || [];
  return tags
    .map((tag) => tag.trim())
    .filter(
      (tag) =>
        !/^<link\b[^>]*\brel\s*=\s*["']?canonical["']?[^>]*>/i.test(tag),
    )
    .join("\n");
}

/** Normalise the full public/admin SEO payload. */
export function normalizeSeoFields(seo) {
  const source = seo || {};
  return {
    title: normalizeSeoText(source.title),
    description: normalizeSeoText(source.description),
    keywords: normalizeSeoText(source.keywords),
    htmlSnippet: normalizeSeoHtml(source.htmlSnippet),
    linkTag: normalizeSeoLinkTags(source.linkTag),
  };
}
