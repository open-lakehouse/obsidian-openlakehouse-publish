type LiveNode = { type: string; name: string | null; value: string | null; attributes: string[] };
type CompileModule = {
  compileMdx: (s: string) => Promise<string>;
  mdxLiveNodes: (s: string) => LiveNode[];
};

/**
 * Loads the ESM-only MDX compiler through a native dynamic import, so the
 * CommonJS-transpiling test runner doesn't try to `require` it.
 */
const load = (): Promise<CompileModule> => import("./mdx-compile.mjs");

export const compileMdx = async (source: string): Promise<string> =>
  (await load()).compileMdx(source);

/**
 * The MDX expressions and JSX elements in `source` that the plugin did not
 * generate itself (anything but its imports, `<img src={imgN} … />` and the
 * json-ld script). A safe body returns [].
 */
export const foreignMdxNodes = async (source: string): Promise<LiveNode[]> =>
  (await load()).mdxLiveNodes(source).filter(
    (n) =>
      !(
        n.type === "mdxjsEsm" &&
        (n.value ?? "").split("\n").every((line) => /^import img\d+ from "\.\/[^"]+";?$/.test(line))
      ) &&
      !(
        /^mdxJsx(Text|Flow)Element$/.test(n.type) &&
        n.name === "img" &&
        n.attributes.length === 2 &&
        /^src=\{img\d+\}$/.test(n.attributes[0]) &&
        /^alt="/.test(n.attributes[1])
      ) &&
      !(
        n.type === "mdxJsxFlowElement" &&
        n.name === "script" &&
        n.attributes.length === 2 &&
        n.attributes[0] === 'type="application/ld+json"' &&
        /^dangerouslySetInnerHTML=\{\{ __html: "(?:[^"\\]|\\.)*" \}\}$/.test(n.attributes[1])
      ),
  );
