// Plain ESM on purpose: @mdx-js/mdx and its dependencies are ESM-only, and
// must not be transpiled to CommonJS by the test runner.
import { compile, createProcessor } from "@mdx-js/mdx";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";

const remarkPlugins = [remarkGfm, remarkFrontmatter];

/**
 * Compiles MDX with the same remark setup as openlakehouse.io's vite config
 * (remark-gfm + remark-frontmatter). Rejects if the MDX is invalid.
 */
export const compileMdx = async (source) =>
  String(
    await compile(source, {
      jsxRuntime: "automatic",
      remarkPlugins,
    }),
  );

/**
 * Every MDX expression, JSX element and ESM node that MDX parses out of
 * `source` (same remark setup), as `{ type, name, value, attributes }`. Notes must never
 * produce one: only the plugin's own imports, `<img src={imgN} … />` and
 * the json-ld `<script … />` may appear.
 */
export const mdxLiveNodes = (source) => {
  const tree = createProcessor({ remarkPlugins }).parse(source);
  const found = [];
  const visit = (node) => {
    if (/^mdx/.test(node.type)) {
      const attributes = (node.attributes ?? []).map((a) =>
        a.type === "mdxJsxAttribute"
          ? `${a.name}=${typeof a.value === "string" ? JSON.stringify(a.value) : a.value === null || a.value === undefined ? "" : `{${a.value.value}}`}`
          : `{${a.value}}`,
      );
      found.push({ type: node.type, name: node.name ?? null, value: node.value ?? null, attributes });
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return found;
};
