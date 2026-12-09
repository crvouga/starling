import type { ReactNode } from "react";

interface MarkdownViewProps {
  readonly text: string;
  readonly className?: string;
}

type Block =
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3; readonly content: string }
  | { readonly kind: "ul"; readonly items: readonly string[] }
  | { readonly kind: "ol"; readonly items: readonly string[] }
  | { readonly kind: "blockquote"; readonly lines: readonly string[] }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly lines: readonly string[] };

const SAFE_LINK_PROTOCOL = /^(?:https?:|mailto:|\/)/i;

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim();
  return trimmed.length > 0 && SAFE_LINK_PROTOCOL.test(trimmed);
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const language = fenceMatch[2] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i] ?? "";
        const closeMatch = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).exec(candidate);
        if (closeMatch) {
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3;
      blocks.push({ kind: "heading", level, content: headingMatch[2]! });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ol", items });
      continue;
    }

    // Paragraph (coalesce contiguous plain lines until blank or next block token)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = lines[i] ?? "";
      const currTrim = curr.trim();
      if (
        currTrim.length === 0 ||
        /^(`{3,}|~{3,})/.test(currTrim) ||
        /^#{1,3}\s+/.test(currTrim) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(currTrim) ||
        /^>\s?/.test(currTrim) ||
        /^\s*[-*]\s+/.test(curr) ||
        /^\s*\d+\.\s+/.test(curr)
      ) {
        break;
      }
      paraLines.push(curr);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", lines: paraLines });
    } else {
      i += 1;
    }
  }

  return blocks;
}

/**
 * Parses inline markdown tokens (`code`, **bold**, *italic*, [label](url)) safely
 * into React nodes without ever using dangerouslySetInnerHTML.
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Order matters: inline code first, then links, then bold, then italic.
  const tokenRegex =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIdx++}`;
    if (match[1]) {
      const code = match[1].slice(1, -1);
      nodes.push(
        <code
          key={key}
          className="rounded-md bg-surface-secondary px-1.5 py-0.5 font-mono text-[0.85em] text-foreground border border-border/60"
        >
          {code}
        </code>,
      );
    } else if (match[2] && match[3] && match[4]) {
      const label = match[3];
      const href = match[4];
      if (isSafeUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target={href.startsWith("/") ? undefined : "_blank"}
            rel={href.startsWith("/") ? undefined : "noreferrer"}
            className="font-medium text-foreground underline decoration-foreground/30 underline-offset-2 transition-colors hover:decoration-foreground"
          >
            {renderInline(label, `${key}-l`)}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    } else if (match[5] && match[6]) {
      nodes.push(
        <strong key={key} className="font-semibold text-foreground">
          {renderInline(match[6], `${key}-b`)}
        </strong>,
      );
    } else if (match[7] && match[8]) {
      nodes.push(
        <em key={key} className="italic text-foreground/95">
          {renderInline(match[8], `${key}-i`)}
        </em>,
      );
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderLines(lines: readonly string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  lines.forEach((line, idx) => {
    if (idx > 0) out.push(<br key={`${keyPrefix}-br-${idx}`} />);
    out.push(...renderInline(line, `${keyPrefix}-ln-${idx}`));
  });
  return out;
}

export function MarkdownView({ text, className }: MarkdownViewProps) {
  const blocks = parseBlocks(text);

  return (
    <div className={`space-y-3 text-base leading-relaxed text-foreground break-words md:space-y-2.5 md:text-sm ${className ?? ""}`}>
      {blocks.map((block, idx) => {
        const key = `b-${idx}`;
        switch (block.kind) {
          case "heading": {
            const headingClasses =
              block.level === 1
                ? "text-lg font-semibold tracking-tight text-foreground pt-1 md:text-base"
                : block.level === 2
                  ? "text-base font-semibold tracking-tight text-foreground pt-1 md:text-sm"
                  : "text-base font-semibold text-foreground pt-0.5 md:text-[0.8125rem]";
            if (block.level === 1) {
              return (
                <h1 key={key} className={headingClasses}>
                  {renderInline(block.content, key)}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={key} className={headingClasses}>
                  {renderInline(block.content, key)}
                </h2>
              );
            }
            return (
              <h3 key={key} className={headingClasses}>
                {renderInline(block.content, key)}
              </h3>
            );
          }

          case "code":
            return (
              <div
                key={key}
                className="overflow-hidden rounded-lg border border-border bg-surface-secondary"
              >
                {block.language && (
                  <div className="border-b border-border/70 px-3 py-1 font-mono text-xs text-muted">
                    {block.language}
                  </div>
                )}
                <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground">
                  <code>{block.code}</code>
                </pre>
              </div>
            );

          case "ul":
            return (
              <ul key={key} className="list-disc space-y-1 pl-5 text-base text-foreground/95 md:text-sm marker:text-muted">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-${itemIdx}`} className="leading-relaxed">
                    {renderInline(item, `${key}-${itemIdx}`)}
                  </li>
                ))}
              </ul>
            );

          case "ol":
            return (
              <ol key={key} className="list-decimal space-y-1 pl-5 text-base text-foreground/95 md:text-sm marker:text-muted">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-${itemIdx}`} className="leading-relaxed">
                    {renderInline(item, `${key}-${itemIdx}`)}
                  </li>
                ))}
              </ol>
            );

          case "blockquote":
            return (
              <blockquote
                key={key}
                className="border-l-2 border-border pl-3 text-base text-muted italic md:text-sm"
              >
                {renderLines(block.lines, key)}
              </blockquote>
            );

          case "hr":
            return <hr key={key} className="border-border" />;

          case "paragraph":
            return (
              <p key={key} className="leading-relaxed text-foreground/95">
                {renderLines(block.lines, key)}
              </p>
            );
        }
      })}
    </div>
  );
}
