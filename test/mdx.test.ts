import { expect } from "chai";
import {
  applyReplaceInstructions,
  calloutInstructions,
  commentInstructions,
  deriveExcerpt,
  escapeInstructions,
  findCodeRanges,
  jsonLdInstructions,
  jsonLdScript,
  safeFileName,
  slugify,
  toYamlFrontmatter,
} from "src/mdx";

const apply = (
  text: string,
  fn: (t: string, start: number, code: ReturnType<typeof findCodeRanges>) => any[],
) => applyReplaceInstructions(fn(text, 0, findCodeRanges(text)), text);

describe("MDX helpers", () => {
  describe("applyReplaceInstructions", () => {
    it("applies instructions in offset order regardless of input order", () => {
      expect(
        applyReplaceInstructions(
          [
            { from: 4, to: 5, replaceString: "B" },
            { from: 0, to: 1, replaceString: "A" },
          ],
          "a---b---",
        ),
      ).to.equal("A---B---");
    });

    it("drops instructions overlapping an earlier one, including same start offset", () => {
      expect(
        applyReplaceInstructions(
          [
            { from: 0, to: 3, replaceString: "" },
            { from: 0, to: 6, replaceString: "" },
            { from: 2, to: 4, replaceString: "X" },
          ],
          "abcdefgh",
        ),
      ).to.equal("gh");
    });
  });

  describe("findCodeRanges", () => {
    it("finds fenced blocks (``` and ~~~), including unclosed ones", () => {
      const text = "a\n```js\n{x}\n```\nb\n~~~\n<y>\n~~~\nc\n```\nopen {";
      const ranges = findCodeRanges(text);
      const covered = ranges.map((r) => text.substring(r.from, r.to));
      expect(covered).to.deep.equal([
        "```js\n{x}\n```",
        "~~~\n<y>\n~~~",
        "```\nopen {",
      ]);
    });

    it("finds inline code spans with matching backtick runs", () => {
      const text = "a `{x}` b ``c ` d`` e ` unmatched";
      const covered = findCodeRanges(text).map((r) => text.substring(r.from, r.to));
      expect(covered).to.deep.equal(["`{x}`", "``c ` d``"]);
    });
  });

  describe("escaping", () => {
    it("escapes braces and < outside code only", () => {
      const text = "Use {a} and x < y `{b} <c>`\n```\n{d} <e>\n```\nend }";
      const code = findCodeRanges(text);
      const result = applyReplaceInstructions(escapeInstructions(text, 0, code), text);
      expect(result).to.equal(
        "Use \\{a\\} and x &lt; y `{b} <c>`\n```\n{d} <e>\n```\nend \\}",
      );
    });

    it("leaves protected ranges alone", () => {
      const text = "{a}<b>";
      const result = applyReplaceInstructions(
        escapeInstructions(text, 0, [{ from: 3, to: 6 }]),
        text,
      );
      expect(result).to.equal("\\{a\\}<b>");
    });
  });

  describe("jsonLdInstructions", () => {
    const data = {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: [{ "@type": "Question", name: "Is it {a} > b? <x/>", acceptedAnswer: { text: "Yes } /> ${x} `y`" } }],
    };
    const json = JSON.stringify(data, null, 2);
    const jsx = `<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(${json}) }} />`;
    const element = `<script type="application/ld+json">\n${json}\n</script>`;
    const run = (text: string) => jsonLdInstructions(text, 0, findCodeRanges(text));

    it("rewrites the JSX and element forms to one script built from the parsed data", () => {
      for (const block of [jsx, element, element.replace(/"application/, "'application").replace(/json"/, "json'")]) {
        const text = `Intro {x}\n\n${block}\n\nAfter {y}`;
        const [i, ...rest] = run(text);
        expect(rest, block).to.deep.equal([]);
        expect(text.substring(i.from, i.to)).to.equal(block);
        expect(i.replaceString).to.equal(jsonLdScript(data));
      }
    });

    it("reads </script> inside a JSON string in the JSX form (the element form ends there, as HTML does)", () => {
      const tricky = { name: "a </script><script>alert(1)</script> b" };
      const text = `<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(${JSON.stringify(tricky)}) }} />`;
      expect(run(text).map((i) => i.replaceString)).to.deep.equal([jsonLdScript(tricky)]);
      expect(jsonLdScript(tricky)).to.not.match(/<\/script/i);
      expect(run(`<script type="application/ld+json">${JSON.stringify(tricky)}</script>`)).to.deep.equal([]);
    });

    it("emits a script whose only expression is a string literal that can't close the script", () => {
      const out = jsonLdScript(data);
      const m = /^<script type="application\/ld\+json" dangerouslySetInnerHTML=\{\{ __html: ("(?:[^"\\]|\\.)*") \}\} \/>$/.exec(out);
      expect(m, out).to.not.equal(null);
      const html: string = JSON.parse(m![1]);
      expect(html).to.not.match(/[<>&]/);
      expect(JSON.parse(html)).to.deep.equal(data);
    });

    it("keeps offsets right when text before or inside a block changes length when lowercased (U+0130)", () => {
      const dotted = { name: "\u0130stanbul \u0130" };
      for (const block of [jsx, element]) {
        const text = `# \u0130 title\n\n\u0130ntro \u0130\u0130\n\n${block}\n`;
        const [i, ...rest] = run(text);
        expect(rest).to.deep.equal([]);
        expect(text.substring(i.from, i.to)).to.equal(block);
      }
      const inside = `\u0130\u0130 <script type="application/ld+json">${JSON.stringify(dotted)}</script> after`;
      const [i] = run(inside);
      expect(inside.substring(i.from, i.to)).to.equal(inside.slice(3, -6));
      expect(i.replaceString).to.equal(jsonLdScript(dotted));
    });

    it("finds several blocks and skips code", () => {
      const text = ["```", jsx, "```", jsx, "", element].join("\n");
      expect(run(text).map((i) => i.from)).to.deep.equal([text.indexOf(jsx, 10), text.indexOf(element)]);
    });

    it("rejects every other shape", () => {
      const rejected = [
        '<script data-type="application/ld+json">{"a": 1}</script>',
        '<script type="application/ld+json" title={1 + 1}>{"a": 1}</script>',
        '<script title="x" type="application/ld+json">{"a": 1}</script>',
        '<script type="application/ld+json" type="text/javascript">{"a": 1}</script>',
        '<script type="application/ld+jsonx">{"a": 1}</script>',
        '<script type="application/ld+json" title={1 + 1} dangerouslySetInnerHTML={{ __html: JSON.stringify({"a": 1}) }} />',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({"a": 1}) }} title={x} />',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({a: 1}) }} />',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({"a": 1}, null, 2) }} />',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({"a": alert(1)}) }} />',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: "x" }} />',
        '<script type="application/ld+json"><script>{"a": 1}</script>',
        '<script type="application/ld+json">{"a": 1}<b>x</b></script>',
        '<script type="application/ld+json">{"a": {x}}</script>',
        '<script type="application/ld+json">"just a string"</script>',
        '<script type="text/javascript">{"a": 1}</script>',
        '<script type="application/ld+json">{"a": 1}',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({"a": 1}) }}',
      ];
      for (const block of rejected) {
        expect(run(`x\n\n${block}\n`), block).to.deep.equal([]);
      }
    });
  });

  describe("comments", () => {
    it("removes inline, multi-line and html comments", () => {
      expect(
        apply("a %%secret%% b\n%%\nmulti\nline\n%%\nc <!-- html --> d", commentInstructions),
      ).to.equal("a  b\n\nc  d");
    });

    it("removes whitespace before a comment at the end of a line", () => {
      expect(apply("text %%c%%\nnext", commentInstructions)).to.equal("text\nnext");
    });

    it("keeps %% inside code", () => {
      const text = "`%%not a comment%%` and\n```\n%%x%%\n```\nbut %%this%% is";
      expect(apply(text, commentInstructions)).to.equal(
        "`%%not a comment%%` and\n```\n%%x%%\n```\nbut  is",
      );
    });
  });

  describe("callouts", () => {
    it("converts a callout header to a bold blockquote line", () => {
      expect(apply("> [!warning] Be careful\n> Body text", calloutInstructions)).to.equal(
        "> **Be careful**\n> Body text",
      );
    });

    it("uses the callout type as title when none is given, and handles fold markers", () => {
      expect(apply("> [!NOTE]-\n> Body", calloutInstructions)).to.equal("> **Note**\n> Body");
      expect(apply("> [!tip]+ Tip {1}\n> Body", calloutInstructions)).to.equal(
        "> **Tip \\{1\\}**\n> Body",
      );
    });

    it("handles nested callouts", () => {
      expect(apply("> [!info] Outer\n> > [!todo] Inner\n> > x", calloutInstructions)).to.equal(
        "> **Outer**\n> > **Inner**\n> > x",
      );
    });

    it("ignores callout syntax in code", () => {
      const text = "```\n> [!note] x\n```";
      expect(apply(text, calloutInstructions)).to.equal(text);
    });
  });

  describe("names", () => {
    it("slugifies", () => {
      expect(slugify("Hello, Wörld! Iceberg 1.12")).to.equal("hello-world-iceberg-1-12");
    });

    it("creates safe file names", () => {
      expect(safeFileName("attachments/My Diagram (1).PNG")).to.equal("my-diagram-1.png");
      expect(safeFileName("???.png")).to.equal("image.png");
    });
  });

  describe("toYamlFrontmatter", () => {
    it("emits the site's frontmatter style", () => {
      expect(
        toYamlFrontmatter([
          ["title", 'Say "hi": a post'],
          ["date", "2026-11-23"],
          ["authors", ["scott-haines", "lisa-cao"]],
          ["tags", ["delta-lake", "Two words", "true"]],
          ["kind", "post"],
          ["readingTime", 5],
        ]),
      ).to.equal(
        [
          "---",
          'title: "Say \\"hi\\": a post"',
          "date: 2026-11-23",
          "authors: [scott-haines, lisa-cao]",
          'tags: [delta-lake, "Two words", "true"]',
          "kind: post",
          "readingTime: 5",
          "---",
        ].join("\n"),
      );
    });
  });

  describe("deriveExcerpt", () => {
    it("uses the first prose paragraph, stripped of markdown", () => {
      expect(
        deriveExcerpt('import a from "./a.png";\n\n## Heading\n\nSome **bold** [link](https://x) \\{x\\}.\n\nMore'),
      ).to.equal("Some bold link {x}.");
    });

    it("truncates long paragraphs at a word boundary", () => {
      const excerpt = deriveExcerpt("word ".repeat(100))!;
      expect(excerpt.length).to.be.at.most(160);
      expect(excerpt.endsWith("word…")).to.be.true;
    });
  });
});
