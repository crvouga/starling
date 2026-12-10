import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, StreamMarkdown } from "@heroui-pro/react/markdown";

/**
 * Agent replies are untrusted (prompt injection can put anything in them) and are rendered with
 * HeroUI Pro's Markdown / StreamMarkdown. Neither may turn them into script-capable HTML.
 */
const HOSTILE = [
  "[click me](javascript:alert(1))",
  "[data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(1)">',
  '<a href="javascript:alert(1)">raw</a>',
  '<iframe src="https://evil.example"></iframe>',
  "[ok](https://example.com/docs)",
].join("\n\n");

const renderers = [
  ["Markdown", () => createElement(Markdown, { children: HOSTILE })],
  ["StreamMarkdown (finished)", () => createElement(StreamMarkdown, { children: HOSTILE })],
  ["StreamMarkdown (streaming)", () => createElement(StreamMarkdown, { children: HOSTILE, isStreaming: true })],
] as const;

describe("agent markdown rendering", () => {
  for (const [name, render] of renderers) {
    it(`${name} drops script URLs and raw HTML but keeps normal links`, () => {
      const html = renderToStaticMarkup(render());
      expect(html).not.toMatch(/href="\s*javascript:/i);
      expect(html).not.toMatch(/href="\s*data:/i);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<iframe/i);
      // Raw HTML may appear as escaped text (&lt;img …&gt;) but never as a real tag with handlers.
      expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
      expect(html).toContain('href="https://example.com/docs"');
    });
  }
});
