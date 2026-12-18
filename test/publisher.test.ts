import { expect } from "chai";
import sinon, { match } from "sinon";
import { CachedMetadata } from "src/interfaces";
import Publisher, { PublishError } from "src/publisher";
import GitHubGateway, { parseRepo } from "src/github-gateway";
import {
  createGatewayStubWithDefaults,
  createPublisher,
  defaultPublishResult,
  fakeSha,
  FakeApp,
  FakeFile,
  FakeMetadataCache,
  GatewayStub,
} from "./fakes";
import { FakeGitHub } from "./fake-github";
import { compileMdx, foreignMdxNodes } from "./mdx-compile";
import { jsonLdScript } from "src/mdx";

const TARGET = "open-lakehouse/openlakehouse-io";

const frontmatterOf = (mdx: string) => mdx.substring(0, mdx.indexOf("\n---\n", 4) + 4);
const bodyOf = (mdx: string) => mdx.substring(mdx.indexOf("\n---\n", 4) + 5).trim();

describe("Publisher", () => {
  let app: FakeApp;
  let gateway: GatewayStub;
  let publisher: Publisher<FakeFile>;

  const note = (contents: string, frontmatter: FakeFile["frontmatter"] = {}, path?: string) =>
    app.fileManager.createFakeFile({ contents, frontmatter, ...(path && { path }) });

  const image = (path: string, bytes = [1, 2, 3]) =>
    app.fileManager.createFakeFile({ path, binary: new Uint8Array(bytes) });

  beforeEach(() => {
    app = new FakeApp();
    gateway = createGatewayStubWithDefaults();
    publisher = createPublisher(app, gateway);
  });

  describe("Title", () => {
    it("uses the first H1 and removes it (and any preamble) from the body", async () => {
      const file = note("Preamble\n\n# My Title\n\nBody text");
      const post = await publisher.generatePost(file);
      expect(post.title).to.equal("My Title");
      expect(bodyOf(post.mdx)).to.equal("Body text");
    });

    it("prefers frontmatter `title`, keeping a different H1 in the body", async () => {
      const contents = "---\ntitle: FM title\n---\n# Section\n\nBody";
      const file = note(contents, { title: "FM title" });
      const post = await publisher.generatePost(file);
      expect(post.title).to.equal("FM title");
      expect(bodyOf(post.mdx)).to.equal("# Section\n\nBody");
    });

    it("removes an H1 identical to the frontmatter title", async () => {
      const file = note("---\ntitle: Same\n---\n# Same\n\nBody", { title: "Same" });
      expect(bodyOf((await publisher.generatePost(file)).mdx)).to.equal("Body");
    });

    it("falls back to the file name", async () => {
      const file = note("Body", {}, "notes/My Note.md");
      expect((await publisher.generatePost(file)).title).to.equal("My Note");
    });
  });

  describe("Frontmatter generation", () => {
    it("generates the openlakehouse schema with defaults", async () => {
      const file = note("# Hello World\n\nFirst paragraph here.\n\nSecond.", {}, "Hello World.md");
      const post = await publisher.generatePost(file);
      expect(post.category).to.equal("iceberg");
      expect(post.slug).to.equal("hello-world");
      expect(post.directory).to.equal("src/content/posts/iceberg/hello-world");
      expect(frontmatterOf(post.mdx)).to.equal(
        [
          "---",
          'title: "Hello World"',
          "date: 2026-11-23",
          "authors: [scott-haines]",
          'excerpt: "First paragraph here."',
          "tags: []",
          "include: [blog]",
          "kind: post",
          "---",
        ].join("\n"),
      );
    });

    it("maps `ol-*` and plain keys, with `ol-*` taking precedence", async () => {
      const file = note("# T\n\nBody", {
        "ol-category": "Delta Lake",
        slug: "Custom Slug",
        "ol-subtitle": "A deck",
        date: "2026-01-02T10:00:00",
        "ol-authors": ["lisa-cao", "zheng-hu"],
        authors: ["ignored"],
        excerpt: "An excerpt",
        tags: ["#spark", "delta-lake"],
        "ol-include": ["blog", "learn"],
        kind: "tutorial",
        "ol-status": "preview",
        "ol-thumbnail": "https://cdn.example.com/og.png",
        readingTime: 7,
        originalUrl: "https://delta.io/blog/x",
        "ol-originalPublisher": "Delta Lake",
        // Obsidian-only keys are dropped
        aliases: ["foo"],
        cssclasses: ["wide"],
        publish: true,
      });
      const post = await publisher.generatePost(file);
      expect(post.category).to.equal("delta-lake");
      expect(post.slug).to.equal("custom-slug");
      expect(frontmatterOf(post.mdx)).to.equal(
        [
          "---",
          'title: "T"',
          'subtitle: "A deck"',
          "date: 2026-01-02",
          "authors: [lisa-cao, zheng-hu]",
          'excerpt: "An excerpt"',
          "tags: [spark, delta-lake]",
          "include: [blog, learn]",
          "kind: tutorial",
          "status: preview",
          'thumbnail: "https://cdn.example.com/og.png"',
          "readingTime: 7",
          'originalUrl: "https://delta.io/blog/x"',
          'originalPublisher: "Delta Lake"',
          "---",
        ].join("\n"),
      );
    });

    it("accepts a single `author` and comma separated tags", async () => {
      const file = note("Body", { author: "ben-fleis", tags: "a, b" });
      const fm = frontmatterOf((await publisher.generatePost(file)).mdx);
      expect(fm).to.contain("authors: [ben-fleis]");
      expect(fm).to.contain("tags: [a, b]");
    });

    it("keeps slug and category from `ol-path` on re-publish", async () => {
      const file = note("Body", {
        "ol-path": "src/content/posts/agentic/original-slug/index.mdx",
      }, "Renamed note.md");
      const post = await publisher.generatePost(file);
      expect(post.directory).to.equal("src/content/posts/agentic/original-slug");
    });

    it("rejects invalid enum values", async () => {
      await publisher.generatePost(note("Body", { kind: "essay" })).should.be.rejectedWith("Invalid kind");
      await publisher.generatePost(note("Body", { status: "live" })).should.be.rejectedWith("Invalid status");
      await publisher.generatePost(note("Body", { include: ["home"] })).should.be.rejectedWith("Invalid include");
    });

    it("requires a category and authors", async () => {
      const p = createPublisher(app, gateway, { defaultCategory: "", defaultAuthors: [] });
      await p.generatePost(note("Body", { "ol-authors": ["x"] })).should.be.rejectedWith("No category");
      await p.generatePost(note("Body", { "ol-category": "x" })).should.be.rejectedWith("No authors");
    });
  });

  describe("Links", () => {
    beforeEach(() => {
      // Simulates https://github.com/obsidianmd/obsidian-api/issues/166 (links reported twice)
      sinon.stub(app.metadataCache, "getFileCache").callsFake(function (this: FakeMetadataCache, file) {
        const result: CachedMetadata = FakeMetadataCache.prototype.getFileCache.bind(this)(file);
        return result.links ? { ...result, links: [...result.links, ...result.links] } : result;
      });
    });

    it("links notes that have been published to their site URL; others become plain text", async () => {
      const file = note("Line1: [[File1]]\nLine2: [[File2|alias]]\nLine3: [[File3#Heading]]");
      const published = note("", { "ol-path": "src/content/posts/iceberg/file-one/index.mdx" });
      const unpublished = note("");
      app.metadataCache.setLinkTarget("File1", file.path, published);
      app.metadataCache.setLinkTarget("File2", file.path, unpublished);
      app.metadataCache.setLinkTarget("File3", file.path, published);
      expect(await publisher.generateMarkdown(file)).to.equal(
        [
          "Line1: [File1](https://openlakehouse.io/blog/iceberg/file-one)",
          "Line2: alias",
          "Line3: [File3#Heading](https://openlakehouse.io/blog/iceberg/file-one)",
        ].join("\n"),
      );
    });

    it("plays nice with title replacement", async () => {
      const file = note("Line1: [[File1]]\n\n# Heading\n\nLine2: [[File2]]\nLine3: [[File3]]");
      expect(await publisher.generateMarkdown(file)).to.equal("Line2: File2\nLine3: File3");
    });

    it("uses the configured site URL", async () => {
      const p = createPublisher(app, gateway, { siteUrl: "https://preview.example.com/" });
      const file = note("[[A]]");
      app.metadataCache.setLinkTarget("A", file.path, note("", { "ol-path": "src/content/posts/x/a/index.mdx" }));
      expect(await p.generateMarkdown(file)).to.equal("[A](https://preview.example.com/blog/x/a)");
    });
  });

  describe("Images", () => {
    it("uploads wikilink and markdown embeds co-located and rewrites them to imports", async () => {
      const file = note(
        "A ![[Diagram 1.png]] and ![Alt text](assets/photo.JPG) and ![[Diagram 1.png|300]] and ![remote](https://x.com/a.png)",
      );
      const diagram = image("attachments/Diagram 1.png");
      const photo = image("assets/photo.JPG");
      app.metadataCache.setLinkTarget("Diagram 1.png", file.path, diagram);
      app.metadataCache.setLinkTarget("assets/photo.JPG", file.path, photo);

      const post = await publisher.generatePost(file);
      expect(post.assets.map((a) => [a.fileName, a.file])).to.deep.equal([
        ["diagram-1.png", diagram],
        ["photo.jpg", photo],
      ]);
      expect(bodyOf(post.mdx)).to.equal(
        [
          'import img0 from "./diagram-1.png";',
          'import img1 from "./photo.jpg";',
          "",
          'A <img src={img0} alt="Diagram 1" /> and <img src={img1} alt="Alt text" /> and <img src={img0} alt="Diagram 1" /> and ![remote](https://x.com/a.png)',
        ].join("\n"),
      );
    });

    it("decodes URL-encoded markdown image paths", async () => {
      const file = note("![x](my%20pic.png)");
      app.metadataCache.setLinkTarget("my pic.png", file.path, image("my pic.png"));
      const post = await publisher.generatePost(file);
      expect(post.assets[0].fileName).to.equal("my-pic.png");
    });

    it("de-duplicates file names and never shadows thumbnail.*", async () => {
      const file = note("![[a/pic.png]] ![[b/pic.png]] ![[thumbnail.png]]");
      app.metadataCache.setLinkTarget("a/pic.png", file.path, image("a/pic.png"));
      app.metadataCache.setLinkTarget("b/pic.png", file.path, image("b/pic.png"));
      app.metadataCache.setLinkTarget("thumbnail.png", file.path, image("thumbnail.png"));
      const post = await publisher.generatePost(file);
      expect(post.assets.map((a) => a.fileName)).to.deep.equal([
        "pic.png",
        "pic-2.png",
        "image-thumbnail.png",
      ]);
    });

    it("uploads a vault thumbnail as co-located thumbnail.<ext> without a frontmatter key", async () => {
      const file = note("Body", { "ol-thumbnail": "[[Cover.webp]]" });
      const cover = image("Cover.webp");
      app.metadataCache.setLinkTarget("Cover.webp", file.path, cover);
      const post = await publisher.generatePost(file);
      expect(post.assets).to.deep.equal([{ fileName: "thumbnail.webp", file: cover }]);
      expect(frontmatterOf(post.mdx)).not.to.contain("thumbnail");
    });

    it("escapes quotes in alt text", async () => {
      const file = note('![[x.png|Say "hi" {now}]]');
      app.metadataCache.setLinkTarget("x.png", file.path, image("x.png"));
      expect(bodyOf((await publisher.generatePost(file)).mdx)).to.contain(
        'alt={"Say \\"hi\\" {now}"}',
      );
    });

    it("fails if an embedded image is missing", async () => {
      await publisher.generatePost(note("![[missing.png]]")).should.be.rejectedWith(
        "Embedded image not found in vault: missing.png",
      );
    });

    it("turns non-image embeds into links", async () => {
      expect(await publisher.generateMarkdown(note("![[Other note]]"))).to.equal("Other note");
    });
  });

  describe("Body transformation", () => {
    describe("json-ld blocks", () => {
      const data = {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: [{ "@type": "Question", name: "Is {a} < b? </script><b>x</b> %%c%% `q`", acceptedAnswer: { text: "Yes ${x}" } }],
      };
      const fence = (d: unknown, raw?: string) => ["```json-ld", raw ?? JSON.stringify(d, null, 2), "```"].join("\n");
      const scriptOf = (out: string) => {
        const m = /<script type="application\/ld\+json" dangerouslySetInnerHTML=\{\{ __html: ("(?:[^"\\]|\\.)*") \}\} \/>/g;
        return [...out.matchAll(m)].map((x) => JSON.parse(JSON.parse(x[1])));
      };

      it("turns a valid block into one script with the parsed data, and the result compiles", async () => {
        const out = await publisher.generateMarkdown(note(["# Title", "", "Prose {a} < b", "", fence(data), "", "End {z}"].join("\n")));
        expect(out).to.equal(["Prose \\{a\\} &lt; b", "", jsonLdScript(data), "", "End \\{z\\}"].join("\n"));
        expect(out).to.not.match(/<\/script|<b>/);
        expect(scriptOf(out)).to.deep.equal([data]);
        await compileMdx(out);
      });

      it("fails the publish on invalid JSON", async () => {
        for (const raw of ['{"a": 1,}', "{a: 1}", "", '{"a": {x}}']) {
          await expect(publisher.generateMarkdown(note(["# Title", "", fence(null, raw)].join("\n"))), raw)
            .to.be.rejectedWith(PublishError, /Invalid JSON in the json-ld block on line 3/);
        }
      });

      it("fails the publish on a block inside a list, quote or callout", async () => {
        for (const wrap of ["- item\n\n  ", "> ", "> [!note]\n> "]) {
          const body = fence(data).split("\n").map((l, i) => (i === 0 ? wrap + l : wrap.split("\n").pop() + l)).join("\n");
          await expect(publisher.generateMarkdown(note(["# Title", "", body].join("\n"))), wrap)
            .to.be.rejectedWith(PublishError, /must be at the top level/);
        }
      });

      it("is untouched by %% comments and backticks next to it, and the prose stays escaped", async () => {
        const cases = [
          ["%% a comment before %%", fence(data), "%% and after %% {p}"],
          ["Text `q", fence(data), "then {7+7} and ` done"],
          ["<!-- html before", fence(data), "--> {p} <i>"],
        ];
        for (const parts of cases) {
          const out = await publisher.generateMarkdown(note(["# Title", "", ...parts.flatMap((x) => [x, ""])].join("\n")));
          expect(out, parts.join(" | ")).to.not.match(/(^|[^\\])\{(7\+7|p)\}/);
          expect(out, parts.join(" | ")).to.not.contain("<i>");
          await compileMdx(out);
        }
        // a backtick inside a comment must not pair with code after it and leak the comment (Q2 fence r1 B1)
        const tick = await publisher.generateMarkdown(note(["# Title", "", "a %% secret ` tick %% b `c` d"].join("\n")));
        expect(tick).to.not.contain("secret");
        expect(tick).to.contain("`c`");
        // a fence line inside a comment must not swallow the comment's end (Q2 fence r1 B1 S2)
        const half = await publisher.generateMarkdown(note(["# Title", "", "x %% draft", "```", "%%", "rest"].join("\n")));
        expect(half).to.not.contain("draft");
        expect(half).to.not.contain("```");
      });

      it("fails the publish when a comment crosses a block, and line numbers count the frontmatter (T-091)", async () => {
        // K3: the comment opens before the fence and closes inside it, so the fence is gone
        const crossed = ["# Title", "", "x %% c", "", "```json-ld", '{"a": "%% y {7+7}"}', "```", "", "{z}"].join("\n");
        await expect(publisher.generateMarkdown(note(crossed)))
          .to.be.rejectedWith(PublishError, /json-ld block on line 5: a %% or <!-- comment crosses it/);
        const withFrontmatter = ["---", "a: 1", "b: 2", "---", "# Title", "", fence(null, "{a: 1}")].join("\n");
        await expect(publisher.generateMarkdown(note(withFrontmatter, { a: 1, b: 2 })))
          .to.be.rejectedWith(PublishError, /Invalid JSON in the json-ld block on line 7/);
      });

      it("counts the lines of removed comments in json-ld errors (Q2 r1 #3)", async () => {
        const comment = ["%% one", "two", "three", "four", "five %%"];
        // the block starts on file line 9 (line 5 of the comment-free text)
        const invalid = ["# Title", "", ...comment, "", fence(null, "{bad")].join("\n");
        await expect(publisher.generateMarkdown(note(invalid)))
          .to.be.rejectedWith(PublishError, /Invalid JSON in the json-ld block on line 9:/);
        const nested = ["# Title", "", ...comment, "", "> " + fence(data).split("\n").join("\n> ")].join("\n");
        await expect(publisher.generateMarkdown(note(nested)))
          .to.be.rejectedWith(PublishError, /json-ld block on line 9 must be at the top level/);
        const withFrontmatter = ["---", "a: 1", "---", "# Title", "", ...comment, "", fence(null, "{bad")].join("\n");
        await expect(publisher.generateMarkdown(note(withFrontmatter, { a: 1 })))
          .to.be.rejectedWith(PublishError, /Invalid JSON in the json-ld block on line 12:/);
      });

      it("fails the publish on a block before the title heading, which the preamble removal would drop (T-091)", async () => {
        await expect(publisher.generateMarkdown(note([fence(data), "", "# Title", "", "Body"].join("\n"))))
          .to.be.rejectedWith(PublishError, /json-ld block on line 1 is not published/);
      });

      it("skips a block that a comment hides completely, even with invalid JSON (T-091)", async () => {
        for (const [open, close] of [["%%", "%%"], ["<!--", "-->"]]) {
          const out = await publisher.generateMarkdown(
            note(["# Title", "", "Before", "", open, fence(null, "{not json"), close, "", "After {a}"].join("\n")),
          );
          expect(out).to.equal("Before\n\nAfter \\{a\\}");
        }
      });

      it("keeps the script out of a paragraph and out of the excerpt when the fence has no blank lines around it", async () => {
        const file = note(["# Title", "", "Intro text", fence(data), "More text"].join("\n"));
        const out = await publisher.generateMarkdown(file);
        expect(out).to.equal(["Intro text", "", jsonLdScript(data), "", "More text"].join("\n"));
        await compileMdx(out);
        const post = await publisher.generatePost(file);
        const excerptLine = post.mdx.split("\n").find((l) => l.startsWith("excerpt:")) || "";
        expect(excerptLine).to.contain("Intro text");
        expect(excerptLine).to.not.contain("script");
      });

      it("handles two blocks, and other fences stay code", async () => {
        const other = { "@type": "HowTo", name: "b" };
        const out = await publisher.generateMarkdown(
          note(["# Title", "", fence(data), "", "Middle {m}", "", fence(other), "", "```json", '{"x": "{y}"}', "```"].join("\n")),
        );
        expect(scriptOf(out)).to.deep.equal([data, other]);
        expect(out).to.contain('```json\n{"x": "{y}"}\n```');
        await compileMdx(out);
      });
    });

    describe("note text never reaches MDX as an expression or JSX (T-091)", () => {
      // Each note puts braces and a tag where a comment, a dropped replacement or a changed parse could leave them
      // raw. The output must compile and hold no expression or JSX element the publisher did not make itself.
      const cases: [string, string[], string | null][] = [
        // A wikilink is replaced and the comment that starts inside it is dropped: now the comment wins
        ["wikilink crossing a comment", ["# T", "", "[[a %% b]] {7+7} <b>x</b> %% end"], "[[a  end"],
        // The preamble removal and a comment that crosses the H1
        ["comment crossing the title heading", ["pre %% x", "# T", "body {7+7} <b>y</b> %% end"], "end"],
        // A commented-out half fence: the code range of the original text must not protect `rest`
        ["comment that opens a fence (S2 with braces)", ["# T", "", "x %% draft", "```", "%%", "rest {7+7}"], "x\nrest \\{7+7\\}"],
        [
          "comment that closes inside a fence (K1)",
          ["# T", "", "x %% draft", "```", "%%", "{7+7}", "<script>alert(1)</script>"],
          "x\n\\{7+7\\}\n&lt;script>alert(1)&lt;/script>",
        ],
        [
          "comment that closes inside a plain sh fence (K1b)",
          ["# T", "", "x %% c", "", "```sh", "echo %% y {7+7}", "```", "", "z"],
          "x  y \\{7+7\\}\n```\n\nz",
        ],
        ["comment that closes inside inline code (K2)", ["# T", "", "a %% note `x %% {7+7}` b"], "a  \\{7+7\\}` b"],
        ["HTML comment that closes inside inline code", ["# T", "", "a <!-- c `x --> {7+7}` d"], "a  \\{7+7\\}` d"],
        // Escaping `<` removes the tag that held a backtick, so the backticks pair differently in MDX
        ["backtick inside an escaped tag", ["# T", "", '<b title="`">x `{7+7}`'], '&lt;b title="`">x `\\{7+7\\}`'],
        // The autolink label is prose in MDX
        ["autolink with braces", ["# T", "", "<https://x.com/{7+7}>"], "[https://x.com/\\{7+7\\}](https://x.com/{7+7})"],
        // A backslash the author wrote already escapes the character; adding one more would undo it
        ["backslash before a brace or tag", ["# T", "", "a \\{7+7} b \\\\{1+1} c \\<b>d</b>"], "a \\{7+7\\} b \\\\\\{1+1\\} c \\<b>d&lt;/b>"],
        ["backslash and an empty template literal", ["# T", "", "a \\{1+`` }`` b"], "a \\{1+`` }`` b"],
        // An indented line that a removed comment leaves after a paragraph: MDX reads it as prose
        ["indented line after a removed comment", ["# T", "", "para %% x", "%%", "    {7+7} <b>z</b>"], null],
        // A prose line that starts with import or export is ESM to MDX and runs when the site builds (T-091 r2)
        [
          "import and export lines",
          ["# T", "", "export const a = 1", "", "para", "import x from 'y'", "", "exports {e}", "", "```js", "export {z}", "```"],
          "&#x65;xport const a = 1\n\npara\n&#x69;mport x from 'y'\n\nexports \\{e\\}\n\n```js\nexport {z}\n```",
        ],
        // Escaping the `<` lets the GFM URL run on over `&lt;b>`; nothing may run and the publish must not fail
        ["www URL followed by a tag", ["# T", "", "see www.x.com/{7+7}<b>q</b> ok"], "see www.x.com/{7+7}&lt;b>q&lt;/b> ok"],
        // N2-D (known limit): Obsidian reads this fence as part of the HTML block, so no script is made; MDX reads it
        // as code, so it is shown as a code block and nothing in it runs
        [
          "json-ld fence right after an HTML line (N2-D)",
          ["# T", "", "<div>", "```json-ld", '{"a": "{7+7}"}', "```"],
          '&lt;div>\n```json-ld\n{"a": "{7+7}"}\n```',
        ],
        ["a comment that leaves an export line", ["# T", "", "%% x %%export default function () { return 1 }"], null],
      ];
      for (const [name, lines, expected] of cases) {
        it(name, async () => {
          const out = await publisher.generateMarkdown(note(lines.join("\n")));
          if (expected !== null) {
            expect(out).to.equal(expected);
          }
          expect(await foreignMdxNodes(out)).to.deep.equal([]);
          await compileMdx(out);
        });
      }

      it("keeps the publisher's own elements next to comments, links and images", async () => {
        const data = { "@type": "FAQPage", name: "{q}" };
        const file = note(
          [
            "# T",
            "",
            "![[pic.png]] %% hidden ![[pic.png]] {7+7} %% {a}",
            "",
            "```json-ld",
            JSON.stringify(data),
            "```",
            "",
            "<!-- x --> <img src={evil} /> `{code}`",
          ].join("\n"),
        );
        app.metadataCache.setLinkTarget("pic.png", file.path, image("pic.png"));
        const out = await publisher.generateMarkdown(file);
        expect(out).to.equal(
          [
            '<img src={img0} alt="pic" />  \\{a\\}',
            "",
            jsonLdScript(data),
            "",
            " &lt;img src=\\{evil\\} /> `{code}`",
          ].join("\n"),
        );
        expect(await foreignMdxNodes(out)).to.deep.equal([]);
        await compileMdx(out);
      });

      it("keeps private-use characters the note uses, and its placeholders do not collide with them (Q2 r1 #6)", async () => {
        const file = note("# T\n\na \uE0000\uE001 ![[pic.png]] \uE0020\uE003 {b}\n\n```\n\uE000\n```");
        app.metadataCache.setLinkTarget("pic.png", file.path, image("pic.png"));
        const out = await publisher.generateMarkdown(file);
        expect(out).to.equal('a \uE0000\uE001 <img src={img0} alt="pic" /> \uE0020\uE003 \\{b\\}\n\n```\n\uE000\n```');
        expect(await foreignMdxNodes(out)).to.deep.equal([]);
      });

      // Q2 r1 #1: MDX has no indented code, so a fence with any indent is a fence, and one indented 4+ spaces
      // interrupts a paragraph. Escaping must pair fences as MDX does, not as CommonMark does.
      for (const [name, opener] of [
        ["4-space backtick fence", "    ```"],
        ["5-space tilde fence", "     ~~~"],
        ["tab-indented fence", "\t```"],
      ]) {
        const closer = opener.trim()[0].repeat(3);
        for (const blank of [false, true]) {
          it(`${name} after a paragraph${blank ? " and a blank line" : ""} (Q2 r1 #1)`, async () => {
            const lines = ["# T", "", "para", ...(blank ? [""] : []), opener, "text", closer, "{7+7}", "<script>alert(1)</script>", closer];
            const out = await publisher.generateMarkdown(note(lines.join("\n")));
            if (!blank) {
              // MDX: the indented fence holds `text`, so the next two lines are prose and the last fence opens code
              const ws = opener.replace(/[`~]+$/, "");
              const f = opener.trim();
              expect(out).to.equal(`para\n${ws}${f}\ntext\n${f}\n\\{7+7\\}\n&lt;script>alert(1)&lt;/script>\n${f}`);
            }
            // With a blank line, Obsidian reads the indented fence as indented code, which is fenced first, so the
            // braces end up inside code; either way nothing may run.
            expect(await foreignMdxNodes(out)).to.deep.equal([]);
            await compileMdx(out);
          });
        }
      }

      // Q2 r1 #2: an HTML line before a fence is a paragraph in MDX, so the fence is code and keeps its braces
      for (const [name, lines, expected] of [
        ["fence right after a <div> line", ["# T", "", "<div>", "```js", "const a = {b: 1};", "```"], "&lt;div>\n```js\nconst a = {b: 1};\n```"],
        [
          "fence after <details> and <summary>",
          ["# T", "", "<details>", "<summary>Show {x}</summary>", "```sh", "echo ${HOME} <in", "```", "</details>"],
          "&lt;details>\n&lt;summary>Show \\{x\\}&lt;/summary>\n```sh\necho ${HOME} <in\n```\n&lt;/details>",
        ],
        // MDX has no HTML, so the backtick in the attribute opens a code span that holds `{a}`: it stays as written
        ["inline code after a tag holding a backtick", ["# T", "", '<b title="`">x {a} `y`'], '&lt;b title="`">x {a} `y`'],
      ] as [string, string[], string][]) {
        it(`${name} (Q2 r1 #2)`, async () => {
          const out = await publisher.generateMarkdown(note(lines.join("\n")));
          expect(out).to.equal(expected);
          expect(await foreignMdxNodes(out)).to.deep.equal([]);
          await compileMdx(out);
        });
      }

      it("escapes link text, embed text and callout titles once (Q2 r1 #4)", async () => {
        const file = note("# T\n\n> [!tip] a {b}\n> c {d}\n\n[[Other|x {e}]] and [[Other]]\n\n![[Doc {f}]]");
        const out = await publisher.generateMarkdown(file);
        expect(out).to.equal("> **a \\{b\\}**\n> c \\{d\\}\n\nx \\{e\\} and Other\n\nDoc \\{f\\}");
        expect(await foreignMdxNodes(out)).to.deep.equal([]);
        await compileMdx(out);
      });
    });

    it("strips comments, converts callouts, rewrites autolinks and escapes MDX", async () => {
      const file = note(
        [
          "---",
          "foo: {bar}",
          "---",
          "Intro {braces} and a < b %%hidden%%",
          "",
          "> [!note] Heads up",
          "> Inside <callout>",
          "",
          "See <https://openlakehouse.io>.",
          "",
          "Inline `{code} <x>` stays.",
          "",
          "```python",
          "d = {'a': 1}  # %%not a comment%%",
          "```",
        ].join("\n"),
        { foo: "{bar}" },
      );
      expect(await publisher.generateMarkdown(file)).to.equal(
        [
          "Intro \\{braces\\} and a &lt; b",
          "",
          "> **Heads up**",
          "> Inside &lt;callout>",
          "",
          "See [https://openlakehouse.io](https://openlakehouse.io).",
          "",
          "Inline `{code} <x>` stays.",
          "",
          "```python",
          "d = {'a': 1}  # %%not a comment%%",
          "```",
        ].join("\n"),
      );
    });
  });

  describe("publish()", () => {
    it("creates: sends index.mdx and images to the gateway and writes back frontmatter", async () => {
      const file = note("# Post\n\n![[pic.png]]", {}, "Post.md");
      app.metadataCache.setLinkTarget("pic.png", file.path, image("pic.png", [9, 8, 7]));
      gateway.publishPost.resolves(
        defaultPublishResult({
          branch: "obsidian/post",
          pullRequestNumber: 42,
          pullRequestUrl: `https://github.com/${TARGET}/pull/42`,
          fileShas: {
            "src/content/posts/iceberg/post/index.mdx": "1".repeat(40),
            "src/content/posts/iceberg/post/pic.png": "2".repeat(40),
          },
        }),
      );
      await publisher.publish(file);

      gateway.publishPost.should.have.been.calledOnceWith(
        match({
          branch: "obsidian/post",
          title: "Post",
          previousPullRequestNumber: undefined,
        }),
      );
      const { files } = gateway.publishPost.firstCall.args[0];
      expect(files.map((f) => f.path)).to.deep.equal([
        "src/content/posts/iceberg/post/index.mdx",
        "src/content/posts/iceberg/post/pic.png",
      ]);
      expect(typeof files[0].content).to.equal("string");
      expect([...new Uint8Array(files[1].content as ArrayBuffer)]).to.deep.equal([9, 8, 7]);

      expect(file.frontmatter).to.deep.equal({
        "ol-path": "src/content/posts/iceberg/post/index.mdx",
        "ol-branch": "obsidian/post",
        "ol-pr-url": `https://github.com/${TARGET}/pull/42`,
        "ol-pr-number": 42,
        "ol-files": [
          { path: "src/content/posts/iceberg/post/index.mdx", sha: "1".repeat(40) },
          { path: "src/content/posts/iceberg/post/pic.png", sha: "2".repeat(40) },
        ],
        "ol-date": "2026-11-23",
      });
      expect(gateway.publishPost.firstCall.args[0].deleteFiles).to.deep.equal([]);
    });

    describe("obsolete files", () => {
      const root = "src/content/posts/iceberg";
      const sha = (c: string) => c.repeat(40);

      it("passes obsolete files with their recorded sha to the gateway for deletion", async () => {
        const file = note("Body", {
          "ol-path": `${root}/post/index.mdx`,
          "ol-files": [
            { path: `${root}/post/index.mdx`, sha: sha("1") },
            { path: `${root}/post/old.png`, sha: sha("2") },
            { path: `${root}/post/thumbnail.png`, sha: sha("3") },
          ],
        }, "Post.md");
        const result = await publisher.publish(file);
        expect(gateway.publishPost.firstCall.args[0].deleteFiles).to.deep.equal([
          { path: `${root}/post/old.png`, sha: sha("2") },
          { path: `${root}/post/thumbnail.png`, sha: sha("3") },
        ]);
        expect(result.deletesSkipped).to.be.empty;
        expect(file.frontmatter["ol-files"]).to.deep.equal([
          { path: `${root}/post/index.mdx`, sha: fakeSha(`${root}/post/index.mdx`) },
        ]);
      });

      it("never deletes legacy entries without provenance (plain strings, ol-path only) and reports them", async () => {
        const file = note("Body", {
          "ol-path": `${root}/old-slug/index.mdx`,
          "ol-category": "delta-lake",
          slug: "new-slug",
          "ol-files": [`${root}/old-slug/index.mdx`, `${root}/old-slug/pic.png`],
        });
        const result = await publisher.publish(file);
        const args = gateway.publishPost.firstCall.args[0];
        expect(args.files.map((f) => f.path)).to.deep.equal([
          "src/content/posts/delta-lake/new-slug/index.mdx",
        ]);
        expect(args.deleteFiles).to.deep.equal([]);
        expect(result.deletesSkipped).to.deep.equal([
          `${root}/old-slug/index.mdx`,
          `${root}/old-slug/pic.png`,
        ]);
        // Migrated to the new format for the files of this publish
        expect(file.frontmatter["ol-files"]).to.deep.equal([
          {
            path: "src/content/posts/delta-lake/new-slug/index.mdx",
            sha: fakeSha("src/content/posts/delta-lake/new-slug/index.mdx"),
          },
        ]);
      });

      it("treats entries with a missing or malformed sha as unowned", async () => {
        const file = note("Body", {
          "ol-path": `${root}/post/index.mdx`,
          "ol-files": [
            { path: `${root}/post/a.png` },
            { path: `${root}/post/b.png`, sha: "not-a-sha" },
            { path: `${root}/post/c.png`, sha: 12 },
          ],
        }, "Post.md");
        const result = await publisher.publish(file);
        expect(gateway.publishPost.firstCall.args[0].deleteFiles).to.deep.equal([]);
        expect(result.deletesSkipped).to.deep.equal([
          `${root}/post/a.png`,
          `${root}/post/b.png`,
          `${root}/post/c.png`,
        ]);
      });

      it("includes files the gateway refused to delete in deletesSkipped", async () => {
        gateway.publishPost.resolves(defaultPublishResult({ deletesSkipped: [`${root}/post/edited.png`] }));
        const file = note("Body", {
          "ol-path": `${root}/post/index.mdx`,
          "ol-files": [{ path: `${root}/post/edited.png`, sha: sha("4") }, `${root}/post/legacy.png`],
        }, "Post.md");
        const result = await publisher.publish(file);
        expect(result.deletesSkipped).to.deep.equal([`${root}/post/edited.png`, `${root}/post/legacy.png`]);
      });

      it("ignores recorded paths outside the posts directory or with traversal", async () => {
        const file = note("Body", {
          "ol-path": `${root}/post/index.mdx`,
          "ol-files": [
            { path: "README.md", sha: sha("5") },
            { path: "src/content/authors/me.mdx", sha: sha("6") },
            { path: `${root}/post/../../../../../package.json`, sha: sha("7") },
            { path: `${root}//x.png`, sha: sha("8") },
            42,
            { path: `${root}/post/real.png`, sha: sha("9") },
          ],
        }, "Post.md");
        const result = await publisher.publish(file);
        expect(gateway.publishPost.firstCall.args[0].deleteFiles).to.deep.equal([
          { path: `${root}/post/real.png`, sha: sha("9") },
        ]);
        expect(result.deletesSkipped).to.be.empty;
      });
    });

    it("updates: reuses the stored branch and PR number and keeps the pinned date", async () => {
      const file = note("Body", {
        "ol-path": "src/content/posts/iceberg/post/index.mdx",
        "ol-branch": "obsidian/post",
        "ol-pr-number": 42,
        "ol-date": "2026-10-01",
      });
      await publisher.publish(file);
      gateway.publishPost.should.have.been.calledOnceWith(
        match({ branch: "obsidian/post", previousPullRequestNumber: 42 }),
      );
      const mdx = gateway.publishPost.firstCall.args[0].files[0].content as string;
      expect(mdx).to.contain("date: 2026-10-01");
      expect(file.frontmatter["ol-date"]).to.equal("2026-10-01");
    });

    it("does not write back frontmatter when publishing fails", async () => {
      const file = note("Body");
      gateway.publishPost.rejects(new Error("boom"));
      await publisher.publish(file).should.be.rejectedWith("boom");
      expect(file.frontmatter).to.deep.equal({});
    });
  });

  describe("End-to-end against a fake GitHub", () => {
    it("creates the branch + PR on first run and updates the same branch/PR on re-run", async () => {
      const github = new FakeGitHub();
      github.addRepo(TARGET);
      const gw = new GitHubGateway(
        { token: github.token, targetRepo: parseRepo(TARGET)!, baseBranch: "main" },
        github.requestUrl,
      );
      const p = createPublisher(app, gw);
      const file = note("# E2E\n\nVersion 1 ![[pic.png]]", {}, "E2E.md");
      app.metadataCache.setLinkTarget("pic.png", file.path, image("pic.png"));

      await p.publish(file);
      const prUrl = file.frontmatter["ol-pr-url"];
      expect(file.frontmatter["ol-branch"]).to.equal("obsidian/e2e");
      expect(github.fileText(TARGET, "obsidian/e2e", "src/content/posts/iceberg/e2e/index.mdx")).to.contain("Version 1");
      expect(github.file(TARGET, "obsidian/e2e", "src/content/posts/iceberg/e2e/pic.png")).to.exist;

      file.contents = "# E2E\n\nVersion 2 ![[pic.png]]";
      github.requests = [];
      await p.publish(file);
      expect(file.frontmatter["ol-pr-url"]).to.equal(prUrl);
      expect(github.pulls[TARGET]).to.have.length(1);
      expect(github.fileText(TARGET, "obsidian/e2e", "src/content/posts/iceberg/e2e/index.mdx")).to.contain("Version 2");
      // Only the changed index.mdx is written; the unchanged image is skipped
      expect(github.requestsMatching("PUT", `/repos/${TARGET}/contents/`)).to.have.length(1);
      expect(github.requestsMatching("POST", `/repos/${TARGET}/git/refs`)).to.be.empty;
    });

    it("finishes publishing when an obsolete file disappears during deletion", async () => {
      const github = new FakeGitHub();
      github.addRepo(TARGET);
      const gw = new GitHubGateway(
        { token: github.token, targetRepo: parseRepo(TARGET)!, baseBranch: "main" },
        github.requestUrl,
      );
      const p = createPublisher(app, gw);
      const file = note("# Race\n\n![[gone.png]]", {}, "Race.md");
      app.metadataCache.setLinkTarget("gone.png", file.path, image("gone.png"));
      await p.publish(file);

      const path = "src/content/posts/iceberg/race/gone.png";
      const previousPrUrl = file.frontmatter["ol-pr-url"];
      file.contents = "# Race\n\nUpdated";
      github.pulls[TARGET][0].state = "closed";
      github.nextDeleteResponse = {
        status: 404,
        message: "Not Found",
        mutate: (files, deletePath) => {
          delete files[deletePath];
        },
      };

      const result = await p.publish(file);

      expect(github.nextDeleteResponse).to.be.undefined;
      expect(result.filesDeleted).to.be.empty;
      expect(result.deletesSkipped).to.be.empty;
      expect(github.file(TARGET, "obsidian/race", path)).to.be.undefined;
      expect(github.pulls[TARGET]).to.have.length(2);
      expect(file.frontmatter["ol-pr-url"]).to.not.equal(previousPrUrl);
      expect(file.frontmatter["ol-pr-number"]).to.equal(101);
      expect(file.frontmatter["ol-files"]).to.deep.equal([
        {
          path: "src/content/posts/iceberg/race/index.mdx",
          sha: github.file(TARGET, "obsidian/race", "src/content/posts/iceberg/race/index.mdx")!.sha,
        },
      ]);
    });

    it("after merge + branch recreation, deletes only files still byte-identical to the plugin's upload", async () => {
      const github = new FakeGitHub();
      const repo = github.addRepo(TARGET);
      const gw = new GitHubGateway(
        { token: github.token, targetRepo: parseRepo(TARGET)!, baseBranch: "main" },
        github.requestUrl,
      );
      const p = createPublisher(app, gw);
      const file = note("# Merged\n\n![[a.png]] ![[b.png]]", {}, "Merged.md");
      app.metadataCache.setLinkTarget("a.png", file.path, image("a.png", [1]));
      app.metadataCache.setLinkTarget("b.png", file.path, image("b.png", [2]));
      await p.publish(file);

      const dir = "src/content/posts/iceberg/merged";
      const other = "src/content/posts/iceberg/someone-elses-post/index.mdx";
      // The PR is merged, its branch deleted and the PR closed
      repo.files.main = { ...repo.files.main, ...repo.files["obsidian/merged"] };
      repo.branches.main = "9".repeat(40);
      delete repo.branches["obsidian/merged"];
      delete repo.files["obsidian/merged"];
      github.pulls[TARGET][0].state = "closed";
      // A maintainer then edits b.png on main, and another post exists
      repo.files.main[`${dir}/b.png`] = { sha: "e".repeat(40), content: "bWFpbnRhaW5lcg==" };
      repo.files.main[other] = { sha: "d".repeat(40), content: "" };
      // ... and ol-files is hand-edited to name the other post
      (file.frontmatter["ol-files"] as any[]).push({ path: other, sha: "a".repeat(40) });

      // Both images are removed from the note
      file.contents = "# Merged\n\nNo images any more";
      const result = await p.publish(file);

      const branchFiles = repo.files["obsidian/merged"];
      expect(result.branchCreated).to.be.true;
      expect(branchFiles[`${dir}/a.png`]).to.be.undefined; // unchanged plugin upload: deleted
      expect(branchFiles[`${dir}/b.png`].sha).to.equal("e".repeat(40)); // maintainer edit: kept
      expect(branchFiles[other]).to.exist; // sha mismatch: kept
      expect(result.filesDeleted).to.deep.equal([`${dir}/a.png`]);
      expect(result.deletesSkipped).to.deep.equal([`${dir}/b.png`, other]);
      expect(file.frontmatter["ol-files"]).to.deep.equal([
        { path: `${dir}/index.mdx`, sha: branchFiles[`${dir}/index.mdx`].sha },
      ]);
    });

    it("removes images, thumbnails and old directories on republish, but nothing it didn't upload", async () => {
      const github = new FakeGitHub();
      github.addRepo(TARGET);
      const gw = new GitHubGateway(
        { token: github.token, targetRepo: parseRepo(TARGET)!, baseBranch: "main" },
        github.requestUrl,
      );
      const p = createPublisher(app, gw);
      const file = note("# Moving\n\n![[a.png]] ![[b.png]]", { "ol-thumbnail": "[[cover.jpg]]" }, "Moving.md");
      app.metadataCache.setLinkTarget("a.png", file.path, image("a.png"));
      app.metadataCache.setLinkTarget("b.png", file.path, image("b.png"));
      app.metadataCache.setLinkTarget("cover.jpg", file.path, image("cover.jpg"));
      await p.publish(file);

      const branch = "obsidian/moving";
      const oldDir = "src/content/posts/iceberg/moving";
      // A maintainer adds a file to the post directory on the branch
      github.repo(TARGET).files[branch][`${oldDir}/maintainer.png`] = { sha: "m".repeat(40), content: "" };
      expect(Object.keys(github.repo(TARGET).files[branch]).sort()).to.deep.equal(
        [`${oldDir}/a.png`, `${oldDir}/b.png`, `${oldDir}/index.mdx`, `${oldDir}/maintainer.png`, `${oldDir}/thumbnail.jpg`],
      );

      // Drop image b and the thumbnail, and move the post to another category
      file.contents = "# Moving\n\n![[a.png]]";
      delete file.frontmatter["ol-thumbnail"];
      file.frontmatter["ol-category"] = "agentic";
      await p.publish(file);

      const newDir = "src/content/posts/agentic/moving";
      expect(Object.keys(github.repo(TARGET).files[branch]).sort()).to.deep.equal(
        [`${newDir}/a.png`, `${newDir}/index.mdx`, `${oldDir}/maintainer.png`],
      );
      const branchFiles = github.repo(TARGET).files[branch];
      expect(file.frontmatter["ol-files"]).to.deep.equal([
        { path: `${newDir}/index.mdx`, sha: branchFiles[`${newDir}/index.mdx`].sha },
        { path: `${newDir}/a.png`, sha: branchFiles[`${newDir}/a.png`].sha },
      ]);
      expect(github.pulls[TARGET]).to.have.length(1);
    });
  });

  describe("Generated MDX compiles with @mdx-js/mdx", () => {
    it("compiles a note using every supported Obsidian feature", async () => {
      const file = note(
        [
          "---",
          'title: "Kitchen sink: {all} <the> things"',
          "tags: [a, b]",
          "aliases: [x]",
          "---",
          "# Ignored H1? no - different from title",
          "",
          "Text with {braces}, a < b, x > y, 5 <= 6 and an <unclosed tag.",
          "Comment %%hidden {x}%% here. <!-- html comment -->",
          "Link to [[Published]] and [[Unpublished|alias {x}]] and <https://example.com>.",
          "",
          "> [!warning]- Careful {x}",
          "> Inside a callout with <html>",
          "> > [!note]",
          "> > nested",
          "",
          "![[pic one.png|An image]]",
          "![md image](pic%20one.png)",
          "![remote](https://example.com/a.png)",
          "",
          "| a | b |",
          "|---|---|",
          "| {1} | <2> |",
          "",
          "- [ ] task {x}",
          "- [x] done",
          "",
          "Inline `const x = {a: 1} <T>` code.",
          "",
          "```tsx",
          "const Comp = () => <div>{value}</div>;",
          "```",
          "",
          "    indented {not code in MDX}",
          "",
          "$$",
          "x^{2}",
          "$$",
          "",
          "Final line with $inline {math}$ and a trailing {",
        ].join("\n"),
        { title: "Kitchen sink: {all} <the> things", tags: ["a", "b"], aliases: ["x"] },
      );
      app.metadataCache.setLinkTarget(
        "Published",
        file.path,
        note("", { "ol-path": "src/content/posts/iceberg/published/index.mdx" }),
      );
      app.metadataCache.setLinkTarget("pic one.png", file.path, image("pic one.png"));

      const post = await publisher.generatePost(file);
      expect(post.mdx).to.contain('title: "Kitchen sink: {all} <the> things"');
      expect(post.mdx).not.to.contain("aliases");
      expect(post.mdx).not.to.contain("hidden");
      const compiled = await compileMdx(post.mdx);
      expect(await foreignMdxNodes(post.mdx)).to.deep.equal([]);
      expect(compiled).to.contain('import img0 from "./pic-one.png"');
      expect(compiled).to.contain("https://openlakehouse.io/blog/iceberg/published");
    });

    it("would fail to compile the raw note (sanity check of the compile helper)", async () => {
      await compileMdx("Text with {unbalanced and <unclosed tag.").should.be.rejected;
    });
  });
});
