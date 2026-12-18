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
 * The instructions `applyReplaceInstructions` really applies, in order: sorted
 * by start offset, and an instruction that overlaps one already taken is
 * dropped. Only these may be trusted to replace their text (T-091).
 */
export const appliedInstructions = <T extends ReplaceInstruction>(instructions: T[]): T[] => {
  const sorted = [...instructions].sort(
    (a, b) => a.from - b.from || b.to - a.to,
  );
  const applied: T[] = [];
  let lastIndex = 0;
  for (const instruction of sorted) {
    if (instruction.from < lastIndex) {
      continue;
    }
    applied.push(instruction);
    lastIndex = instruction.to;
  }
  return applied;
};

/**
 * Applies a set of replace instructions to `contents`. Instructions are applied
 * in order of their start offset; an instruction that overlaps one already
 * applied (e.g. a link inside a removed comment) is dropped.
 */
export const applyReplaceInstructions = (
  instructions: ReplaceInstruction[],
  contents: string,
) => {
  const parts: string[] = [];
  let lastIndex = 0;
  for (const instruction of appliedInstructions(instructions)) {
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

/**
 * The script element a ```json-ld block becomes: the parsed data serialized again into one JS string literal, with
 * `<`, `>`, `&` and the line separators written as \u escapes, so the text can't close the script or open an
 * expression. Nothing from the note reaches the output except that data.
 */
export const jsonLdScript = (data: unknown) => {
  const json = JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${JSON.stringify(json)} }} />`;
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

export type CommentFreeText = {
  /** The text with every comment removed */
  text: string;
  /**
   * Maps `[from, to)` in the original text to the comment-free text, or
   * returns undefined if a removed comment overlaps it (the replacement it
   * belongs to must then be dropped).
   */
  mapRange: (from: number, to: number) => Range | undefined;
  /** Maps an offset in the original text to the comment-free text */
  mapOffset: (offset: number) => number;
  /** Maps an offset in the comment-free text back to the original text */
  originalOffset: (offset: number) => number;
  /** The removed comments, as ranges of the original text */
  removed: Range[];
};

/**
 * Removes `%%` and `<!-- -->` comments from `[start, …)` before anything else
 * looks at the note (T-091). Code ranges are found again after each pass,
 * because a removed comment can open or close a code block, and the passes
 * repeat until no comment is left outside code. Everything after this works on
 * the comment-free text, so a comment can never leave half of a code range
 * protected.
 */
export const removeComments = (text: string, start: number): CommentFreeText => {
  let current = text;
  // origin[i]: the offset in `text` of current[i]
  let origin = Array.from({ length: text.length }, (_, i) => i);
  for (;;) {
    const comments = commentInstructions(current, start, analyzeMarkdown(current, start).codeRanges);
    if (!comments.length) {
      break;
    }
    const nextOrigin: number[] = [];
    const parts: string[] = [];
    let last = 0;
    const keep = (from: number, to: number) => {
      parts.push(current.substring(from, to));
      for (let i = from; i < to; i++) {
        nextOrigin.push(origin[i]);
      }
    };
    for (const c of appliedInstructions(comments)) {
      keep(last, c.from);
      last = c.to;
    }
    keep(last, current.length);
    current = parts.join("");
    origin = nextOrigin;
  }
  // keptBefore[o]: how many characters before offset o of `text` were kept
  const keptBefore = new Array<number>(text.length + 1).fill(0);
  const kept = new Uint8Array(text.length);
  for (const o of origin) {
    kept[o] = 1;
  }
  const removed: Range[] = [];
  for (let o = 0; o < text.length; o++) {
    keptBefore[o + 1] = keptBefore[o] + kept[o];
    if (!kept[o]) {
      const prev = removed[removed.length - 1];
      if (prev && prev.to === o) {
        prev.to = o + 1;
      } else {
        removed.push({ from: o, to: o + 1 });
      }
    }
  }
  const clamp = (o: number) => Math.max(0, Math.min(text.length, o));
  const mapOffset = (offset: number) => keptBefore[clamp(offset)];
  const mapRange = (from: number, to: number) => {
    const [f, t] = [clamp(from), clamp(to)];
    const removedInside = t - keptBefore[t] - (f - keptBefore[f]);
    return removedInside > 0 ? undefined : { from: keptBefore[f], to: keptBefore[t] };
  };
  const originalOffset = (offset: number) =>
    offset >= 0 && offset < origin.length ? origin[offset] : offset < 0 ? 0 : text.length;
  return { text: current, mapRange, mapOffset, originalOffset, removed };
};

/** Number of backslashes right before `offset` that are not protected */
const escapingBackslashes = (text: string, offset: number, isProtected: Uint8Array) => {
  let n = 0;
  for (let i = offset - 1; i >= 0 && text[i] === "\\" && !isProtected[i]; i--) {
    n++;
  }
  return n;
};

/** The code, link destinations and other ranges MDX leaves alone, parsed with MDX's own rules */
const mdxProtected = (text: string) => {
  const analysis = analyzeMarkdown(text, 0, { mdx: true });
  const ranges = analysis.protectedRanges;
  const isProtected = new Uint8Array(text.length);
  for (const r of ranges) {
    isProtected.fill(1, r.from, r.to);
  }
  return { code: analysis.codeRanges, isProtected };
};

/** The `{`, `}` and `<` that MDX would read as an expression or JSX */
const proseEscapes = (text: string, isProtected: Uint8Array) => {
  const escapes: ReplaceInstruction[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (
      (c === "{" || c === "}" || c === "<") &&
      !isProtected[i] &&
      escapingBackslashes(text, i, isProtected) % 2 === 0
    ) {
      escapes.push({ from: i, to: i + 1, replaceString: escapeMdxText(c) });
    }
  }
  // A prose line that starts with `import` or `export` is ESM to MDX, and runs when the site builds (T-091 r2).
  // Its first letter becomes a character reference, which reads the same and is never ESM.
  const esm = /^(?:import|export)(?![\w$])/gm;
  for (let match; (match = esm.exec(text)); ) {
    if (!isProtected[match.index]) {
      escapes.push({ from: match.index, to: match.index + 1, replaceString: `&#x${text.charCodeAt(match.index).toString(16)};` });
    }
  }
  return escapes;
};

/**
 * Escapes `{`, `}` and `<` wherever MDX would read them as an expression or
 * JSX, judged by parsing the text that is actually emitted (T-091).
 *
 * - The parse uses MDX's rules, not Obsidian's (T-091 r2): no indented code,
 *   no HTML, no autolinks, and a fence can have any indent. So code is
 *   protected exactly where MDX reads code, and nowhere else.
 * - Code and link destinations are left alone.
 * - A character after an odd number of backslashes is already escaped.
 * - With HTML off, `<` opens nothing in the parse, so escaping cannot change
 *   the code (a GFM `www.` URL can grow over an escape; that is harmless).
 *   The result is parsed again to prove it: if its code is not the same code,
 *   or anything is left to escape, the publish fails.
 */
export const escapeMdxProse = (text: string): string => {
  const before = mdxProtected(text);
  const escaped = applyReplaceInstructions(proseEscapes(text, before.isProtected), text);
  const after = mdxProtected(escaped);
  const same =
    after.code.length === before.code.length &&
    after.code.every(
      (r, i) => escaped.substring(r.from, r.to) === text.substring(before.code[i].from, before.code[i].to),
    );
  if (!same || proseEscapes(escaped, after.isProtected).length) {
    throw new Error("MDX escaping changed how the text parses; the note cannot be published safely");
  }
  return escaped;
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
    // Not escaped here: escapeMdxProse escapes the emitted text once (T-091 r2)
    const heading = title.trim() ? title.trim() : capitalize(type);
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
    .replace(/&#x(69|65);/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLength) {
    return text;
  }
  const cut = text.substring(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLength / 2 ? cut.substring(0, lastSpace) : cut).replace(/[\s,.;:]+$/, "")}…`;
};
