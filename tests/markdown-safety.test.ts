import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageMarkdown } from "../src/web/components/MessageMarkdown.tsx";

// Agent replies are untrusted, including while a message is still streaming.
const HOSTILE = [
  "[click me](javascript:alert(1))",
  "[data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(1)">',
  '<a href="javascript:alert(1)">raw</a>',
  '<iframe src="https://evil.example"></iframe>',
  "[ok](https://example.com/docs)",
].join("\n\n");

describe("agent markdown rendering", () => {
  it.each([["complete", HOSTILE], ["partial", HOSTILE + "\n\n[unfinished](javascript:"]])(
    "drops script URLs and raw HTML but keeps normal links in a %s reply",
    (_, text) => {
      const html = renderToStaticMarkup(createElement(MessageMarkdown, { text }));
      expect(html).not.toMatch(/href="\s*javascript:/i);
      expect(html).not.toMatch(/href="\s*data:/i);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<iframe/i);
      // Raw HTML may appear as escaped text (&lt;img …&gt;) but never as a real tag with handlers.
      expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
      expect(html).toContain('href="https://example.com/docs"');
    },
  );
});
