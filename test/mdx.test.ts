import { expect } from "chai";
import { foreignMdxNodes } from "./mdx-compile";
import {
  appliedInstructions,
  applyReplaceInstructions,
  calloutInstructions,
  commentInstructions,
  deriveExcerpt,
  escapeInstructions,
  escapeMdxProse,
  findCodeRanges,
  removeComments,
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

  describe("appliedInstructions", () => {
    it("returns what applyReplaceInstructions applies, in order, without the overlapping ones", () => {
        const a = { from: 0, to: 5, replaceString: "A" };
        const inside = { from: 2, to: 3, replaceString: "x" };
        const crossing = { from: 4, to: 8, replaceString: "y" };
        const b = { from: 8, to: 9, replaceString: "B" };
        expect(appliedInstructions([b, crossing, inside, a])).to.deep.equal([a, b]);
        expect(applyReplaceInstructions([b, crossing, inside, a], "0123456789")).to.equal("A567B9");
    });
  });

  describe("removeComments (T-091)", () => {
    it("removes comments and maps ranges and offsets to the comment-free text", () => {
      const text = "ab %%c%% de <!--f--> g";
      const r = removeComments(text, 0);
      expect(r.text).to.equal("ab  de  g");
      expect(r.removed).to.deep.equal([{ from: 3, to: 8 }, { from: 12, to: 20 }]);
      const de = text.indexOf("de");
      expect(r.mapRange(de, de + 2)).to.deep.equal({ from: 4, to: 6 });
      expect(r.text.substring(4, 6)).to.equal("de");
      // a range a comment overlaps has no image in the new text
      expect(r.mapRange(0, 5)).to.equal(undefined);
      expect(r.mapRange(text.indexOf("<!--"), text.length)).to.equal(undefined);
      // an offset inside a comment maps to where the comment was
      expect(r.mapOffset(5)).to.equal(3);
      expect(r.mapOffset(text.length)).to.equal(r.text.length);
    });

    it("finds code again after a comment that opens or closes a fence", () => {
      // `%%b%%` is inside the fence at first. The first comment closes inside the fence and takes its opener
      // with it, so on the second pass `%%b%%` is prose and a comment too.
      const r = removeComments("%%\n```\n%%\n%%b%% y\n```", 0);
      expect(r.text).to.equal("\n y\n```");
    });

    it("keeps comments inside code and text before start", () => {
      const text = "%%fm%%\n`%%a%%` %%b%%\n```\n%%c%%\n```";
      expect(removeComments(text, 7).text).to.equal("%%fm%%\n`%%a%%`\n```\n%%c%%\n```");
    });
  });

  describe("escapeMdxProse (T-091)", () => {
    it("escapes prose by the parse of the text itself, and leaves code and destinations alone", () => {
      expect(escapeMdxProse("a {b} <c> `{d} <e>` [f](https://x/{g})\n\n```\n{h}\n```")).to.equal(
        "a \\{b\\} &lt;c> `{d} <e>` [f](https://x/{g})\n\n```\n{h}\n```",
      );
    });

    it("treats indented code as prose, as MDX does", () => {
      expect(escapeMdxProse("# T\n\n    {x} <y>")).to.equal("# T\n\n    \\{x\\} &lt;y>");
    });

    it("leaves a character after an odd number of backslashes, and escapes after an even number", () => {
      expect(escapeMdxProse("\\{a\\} \\\\{b\\\\} \\<c")).to.equal("\\{a\\} \\\\\\{b\\\\\\} \\<c");
      // a backslash inside code does not escape the brace after it
      expect(escapeMdxProse("`a\\`{b}")).to.equal("`a\\`\\{b\\}");
    });

    it("pairs backticks as MDX does, where a tag never holds one", () => {
      expect(escapeMdxProse('<b title="`">x `{7+7}`')).to.equal('&lt;b title="`">x `\\{7+7\\}`');
      expect(escapeMdxProse('<b title="`">x {a} `y`')).to.equal('&lt;b title="`">x {a} `y`');
    });

    it("pairs fences as MDX does: any indent, and an indented fence interrupts a paragraph (Q2 r1 #1)", () => {
      for (const sep of ["\n", "\n\n"]) {
        for (const [open, close] of [["    ```", "```"], ["     ~~~", "~~~"], ["\t```", "```"]]) {
          const t = `para${sep}${open}\ntext\n${close}\n{7+7}\n<script>alert(1)</script>\n${close}`;
          expect(escapeMdxProse(t), JSON.stringify(t)).to.equal(
            `para${sep}${open}\ntext\n${close}\n\\{7+7\\}\n&lt;script>alert(1)&lt;/script>\n${close}`,
          );
        }
      }
    });

    it("reads an HTML line as prose, so the code after it stays as written (Q2 r1 #2)", async () => {
      expect(escapeMdxProse("<div>\n```js\nconst a = {b: 1};\n```")).to.equal("&lt;div>\n```js\nconst a = {b: 1};\n```");
      // No autolinks in MDX: `<` is prose, and the GFM literal URL after it (braces included) is left as it is
      const out = escapeMdxProse("<https://x/{y}>");
      expect(out).to.equal("&lt;https://x/{y}>");
      expect(await foreignMdxNodes(out)).to.deep.equal([]);
    });

    it("escapes import and export at the start of a line, where MDX reads ESM (T-091 r2)", async () => {
      const out = escapeMdxProse("export const a = 1\n\nimport x from 'y'\n  export b\n`export c`\nexports");
      expect(out).to.equal("&#x65;xport const a = 1\n\n&#x69;mport x from 'y'\n  export b\n`export c`\nexports");
      expect(await foreignMdxNodes(out)).to.deep.equal([]);
      expect(deriveExcerpt(out)).to.equal("export const a = 1");
    });

    it("is stable: escaping its own output changes nothing", () => {
      for (const t of ["a {b} <c>", '<b title="`">x `{7+7}`', "\\{a} \\\\{b}", "    {x}"]) {
        const once = escapeMdxProse(t);
        expect(escapeMdxProse(once), t).to.equal(once);
      }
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
        "> **Tip {1}**\n> Body",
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
