/**
 * Pure helpers for turning Obsidian-flavoured markdown into MDX that the
 * openlakehouse.io site (MDX 3 + remark-gfm + remark-frontmatter) can compile.
 *
 * Everything here works on plain strings and character offsets, so it plugs
 * into the replace-instruction engine in `publisher.ts`.
 */

import { analyzeMarkdown } from "./markdown-ast";

export type ReplaceInstruction = {
  from: number;
  to: number;
  replaceString: string;
};

export type Range = { from: number; to: number };

export const inRanges = (ranges: Range[], offset: number) =>
  ranges.some((r) => offset >= r.from && offset < r.to);

/**
 * Applies a set of replace instructions to `contents`. Instructions are applied
 * in order of their start offset; an instruction that overlaps one already
 * applied (e.g. a link inside a removed comment) is dropped.
 */
export const applyReplaceInstructions = (
  instructions: ReplaceInstruction[],
  contents: string,
) => {
  const sorted = [...instructions].sort(
    (a, b) => a.from - b.from || b.to - a.to,
  );
  const parts: string[] = [];
  let lastIndex = 0;
  for (const instruction of sorted) {
    if (instruction.from < lastIndex) {
      continue;
    }
    parts.push(contents.substring(lastIndex, instruction.from));
    parts.push(instruction.replaceString);
    lastIndex = instruction.to;
  }
  parts.push(contents.substring(lastIndex));
  return parts.join("");
};

/**
 * Code ranges (fenced, indented and inline code), found by actually parsing
 * the markdown, starting at `start`. Content in these ranges must not be
 * touched by text-level rewrites (comments, callouts, escaping).
 */
export const findCodeRanges = (text: string, start = 0): Range[] =>
  analyzeMarkdown(text, start).codeRanges;

// Exactly the two supported openers: a script tag whose only attribute is type="application/ld+json".
const JSON_LD_ELEMENT_OPEN = /^<script\s+type\s*=\s*(["'])application\/ld\+json\1\s*>/i;
const JSON_LD_JSX_OPEN =
  /^<script\s+type\s*=\s*(["'])application\/ld\+json\1\s+dangerouslySetInnerHTML\s*=\s*\{\{\s*__html\s*:\s*JSON\.stringify\(\s*/;
const JSON_LD_JSX_CLOSE = /^\s*\)\s*\}\}\s*\/>/;

/** End (exclusive) of the JSON object or array starting at `from`, by brackets and double-quoted strings, or -1. */
const jsonValueEnd = (text: string, from: number) => {
  if (text[from] !== "{" && text[from] !== "[") {
    return -1;
  }
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") {
          i++;
        }
      }
    } else if (c === "{" || c === "[") {
      depth++;
    } else if (c === "}" || c === "]") {
      if (--depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
};

const parseJson = (source: string): unknown => {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
};

/**
 * The one JSON-LD form the publisher emits: the data re-serialized from parsed JSON into a single JS string literal,
 * with `<`, `>`, `&` and line separators escaped so the text can't close the script or the MDX expression. No
 * note-supplied JSX or expression reaches the output.
 */
export const jsonLdScript = (data: unknown) => {
  const json = JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${JSON.stringify(json)} }} />`;
};

/**
 * `<script type="application/ld+json">` blocks in prose (structured data such as FAQPage), from `start` and outside
 * `codeRanges`, rewritten to `jsonLdScript`. Accepted sources, and nothing else:
 * - the element `<script type="application/ld+json">JSON</script>`;
 * - the JSX `<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON) }} />`;
 * where `type` is the only attribute and JSON is strict JSON (an object or array). The data is parsed, never
 * evaluated. Anything else (other attributes, expressions, child elements, JS object syntax, unterminated blocks)
 * is not matched and gets escaped as prose, which is safe.
 */
export const jsonLdInstructions = (text: string, start: number, codeRanges: Range[]): ReplaceInstruction[] => {
  const result: ReplaceInstruction[] = [];
  // Case-insensitive regexes on the original text, never offsets from toLowerCase(): lowercasing can change the
  // length of a string (U+0130 becomes two code points), which would shift every offset after it.
  const opener = /<script/gi;
  opener.lastIndex = start;
  for (let m = opener.exec(text); m; m = opener.exec(text)) {
    const from = m.index;
    if (inRanges(codeRanges, from)) {
      continue;
    }
    const rest = text.substring(from);
    let source: string | undefined;
    let to = -1;
    const jsx = JSON_LD_JSX_OPEN.exec(rest);
    const element = jsx ? null : JSON_LD_ELEMENT_OPEN.exec(rest);
    if (jsx) {
      const valueFrom = from + jsx[0].length;
      const valueTo = jsonValueEnd(text, valueFrom);
      const close = valueTo < 0 ? null : JSON_LD_JSX_CLOSE.exec(text.substring(valueTo));
      if (close) {
        source = text.substring(valueFrom, valueTo);
        to = valueTo + close[0].length;
      }
    } else if (element) {
      const bodyFrom = from + element[0].length;
      const closer = /<\/script>/gi;
      closer.lastIndex = bodyFrom;
      const close = closer.exec(text);
      if (close) {
        source = text.substring(bodyFrom, close.index).trim();
        to = close.index + close[0].length;
      }
    }
    const data = source === undefined || !/^[[{]/.test(source) ? undefined : parseJson(source);
    if (data === undefined) {
      continue;
    }
    result.push({ from, to, replaceString: jsonLdScript(data) });
    opener.lastIndex = to;
  }
  return result;
};

/** Escapes characters that MDX would treat as JSX/expression syntax. */
export const escapeMdxText = (text: string) =>
  text.replace(/[{}<]/g, (c) => (c === "<" ? "&lt;" : `\\${c}`));

/**
 * Replace instructions escaping `{`, `}` and `<` in prose, i.e. in
 * [start, end) but not in any of the `protectedRanges`.
 */
export const escapeInstructions = (
  text: string,
  start: number,
  protectedRanges: Range[],
): ReplaceInstruction[] => {
  const result: ReplaceInstruction[] = [];
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if ((c === "{" || c === "}" || c === "<") && !inRanges(protectedRanges, i)) {
      result.push({ from: i, to: i + 1, replaceString: escapeMdxText(c) });
    }
  }
  return result;
};

/** `%%obsidian comments%%` and `<!-- html comments -->` are removed. */
export const commentInstructions = (
  text: string,
  start: number,
  codeRanges: Range[],
): ReplaceInstruction[] => {
  const result: ReplaceInstruction[] = [];
  const re = /%%[\s\S]*?%%|<!--[\s\S]*?-->/g;
  re.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (inRanges(codeRanges, match.index)) {
      // Restart just after the opening marker so that a real comment after
      // the code span is still found.
      re.lastIndex = match.index + 2;
      continue;
    }
    const to = match.index + match[0].length;
    let from = match.index;
    if (to === text.length || text[to] === "\n") {
      // Don't leave trailing whitespace (it could become a hard line break)
      while (from > start && (text[from - 1] === " " || text[from - 1] === "\t")) {
        from--;
      }
    }
    result.push({ from, to, replaceString: "" });
  }
  return result;
};

const capitalize = (s: string) =>
  s.length ? s[0].toUpperCase() + s.substring(1).toLowerCase() : s;

/**
 * Converts the header line of an Obsidian callout (`> [!note]+ Title`) into a
 * bold first line of a plain blockquote (`> **Title**`). The rest of the
 * callout is already a valid blockquote.
 */
export const calloutInstructions = (
  text: string,
  start: number,
  codeRanges: Range[],
): ReplaceInstruction[] => {
  const result: ReplaceInstruction[] = [];
  const re = /^((?:[ \t]*>[ \t]?)+)\[!([\w-]+)\][+-]?[ \t]*(.*)$/gm;
  re.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (match.index < start || inRanges(codeRanges, match.index)) {
      continue;
    }
    const [whole, prefix, type, title] = match;
    const heading = title.trim() ? escapeMdxText(title.trim()) : capitalize(type);
    result.push({
      from: match.index,
      to: match.index + whole.length,
      replaceString: `${prefix}**${heading}**`,
    });
  }
  return result;
};

/** kebab-case slug suitable for a URL segment / directory name. */
export const slugify = (input: string) =>
  input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** A safe, lower-case file name for an image co-located with a post. */
export const safeFileName = (name: string) => {
  const base = name.split("/").pop() || name;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.substring(0, dot) : base;
  const ext = dot > 0 ? base.substring(dot + 1).toLowerCase() : "";
  const safeStem = slugify(stem) || "image";
  return ext ? `${safeStem}.${ext}` : safeStem;
};

// --- YAML frontmatter emitter -------------------------------------------

export type FrontmatterValue = string | number | boolean | string[];
export type FrontmatterEntry = [string, FrontmatterValue];

const BARE_SCALAR = /^[a-z0-9][a-z0-9._-]*$/i;
const YAML_RESERVED = /^(true|false|yes|no|on|off|null|~|y|n)$/i;

const yamlString = (value: string, allowBare: boolean) =>
  allowBare && BARE_SCALAR.test(value) && !YAML_RESERVED.test(value) && !/^[\d.]+$/.test(value)
    ? value
    : JSON.stringify(value);

const yamlValue = (key: string, value: FrontmatterValue) => {
  if (Array.isArray(value)) {
    return `[${value.map((v) => yamlString(v, true)).join(", ")}]`;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (key === "date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  // Keyword-like values (kind, status) are emitted bare, like the existing
  // posts on the site; prose is always double quoted (JSON strings are valid
  // YAML double-quoted scalars).
  return yamlString(value, key === "kind" || key === "status");
};

export const toYamlFrontmatter = (entries: FrontmatterEntry[]) =>
  ["---", ...entries.map(([k, v]) => `${k}: ${yamlValue(k, v)}`), "---"].join(
    "\n",
  );

/** Derives a ~160 character plain-text excerpt from the first prose paragraph. */
export const deriveExcerpt = (mdxBody: string, maxLength = 160) => {
  const paragraphs = mdxBody.split(/\n\s*\n/);
  const paragraph = paragraphs
    .map((p) => p.trim())
    .find(
      (p) =>
        p && !/^(#|>|<|import |export |```|~~~|[-*+] |\d+\. |\||!\[|---)/.test(p),
    );
  if (!paragraph) {
    return undefined;
  }
  const text = paragraph
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\\([{}])/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLength) {
    return text;
  }
  const cut = text.substring(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLength / 2 ? cut.substring(0, lastSpace) : cut).replace(/[\s,.;:]+$/, "")}…`;
};
