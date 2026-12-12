import { SaxesParser } from "saxes";
import { readPackage, writePackage } from "./office-document-zip.ts";

export type OfficeKind = "docx" | "pptx" | "odt" | "odp";
export type OfficeRun = { text: string; id?: number };
type Paragraph = { heading: boolean; runs: OfficeRun[] };
export type OfficePage = { paragraphs: Paragraph[] };
type Span = { start: number; end: number; id: number; word: boolean };
type Edits = Map<number, string>;

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Unsupported document");
}

export function officeDocument(bytes: Uint8Array, kind: OfficeKind) {
  const files = readPackage(bytes);
  const odf = kind === "odt" || kind === "odp";
  const pages: OfficePage[] = [];
  const parts = new Map<string, { xml: string; spans: Span[] }>();
  let editable = ![...files.keys()].some(path => /^(?:_xmlsignatures\/|META-INF\/.*signatures\.xml|.*\/vbaProject\.bin)/i.test(path));
  let elements = 0, chars = 0, runs = 0, ids = 0, xmlBytes = 0;
  function parse(path: string, open: (name: string, attrs: Record<string, string>) => void,
    close?: (name: string) => void, text?: (value: string, start: number, end: number) => void) {
    const data = files.get(path);
    check(data && (xmlBytes += data.length) <= 12 * 1024 * 1024);
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const parser = new SaxesParser();
    let depth = 0, start = 0;
    parser.on("doctype", () => { throw new Error("Unsupported XML"); });
    parser.on("xmldecl", decl => check(!decl.encoding || /^utf-?8$/i.test(decl.encoding)));
    parser.on("opentag", tag => {
      check(++depth <= 128 && ++elements <= 200_000);
      open(tag.name, tag.attributes);
      start = parser.position;
    });
    parser.on("closetag", tag => {
      depth--;
      close?.(tag.name);
      start = parser.position;
    });
    // Saxes consumes the opening '<' of the next token before emitting text.
    // Keep source offsets so the original markup never needs reserialization.
    parser.on("text", value => text?.(value, start, parser.position - 1));
    parser.on("comment", () => { start = -1; });
    parser.on("processinginstruction", () => { start = -1; });
    parser.on("cdata", value => { text?.(value, -1, -1); start = -1; });
    parser.write(xml).close();
    return xml;
  }

  function slides() {
    const targets = new Map<string, string>();
    parse("ppt/_rels/presentation.xml.rels", (name, attrs) => {
      if (name.split(":").pop() !== "Relationship" || !attrs.Id || attrs.TargetMode === "External") return;
      const target = attrs.Target ?? "";
      const path = target.startsWith("/") ? target.slice(1) : "ppt/" + target;
      if (/^ppt\/slides\/[^/]+\.xml$/.test(path)) targets.set(attrs.Id, path);
    });
    const paths: string[] = [];
    parse("ppt/presentation.xml", (name, attrs) => {
      if (name !== "p:sldId") return;
      const path = targets.get(attrs["r:id"] ?? "");
      check(path && paths.length < 300 && !paths.includes(path));
      paths.push(path);
    });
    return paths;
  }

  function newPage() {
    check(pages.length < 300);
    const page: OfficePage = { paragraphs: [] };
    pages.push(page);
    return page;
  }

  const paths = kind === "pptx" ? slides() : [odf ? "content.xml" : "word/document.xml"];
  if (kind === "docx" && files.has("word/settings.xml")) {
    parse("word/settings.xml", name => { if (name === "w:documentProtection" || name === "w:trackRevisions") editable = false; });
  }
  for (const path of paths) {
    let page = kind === "odp" ? undefined : newPage();
    const spans: Span[] = [];
    const paragraphs: Paragraph[] = [];
    let paragraph: Paragraph | undefined;
    let parent = "";
    const stack: string[] = [];
    const isParagraph = (name: string) => odf ? name === "text:p" || name === "text:h" : name === "w:p" || name === "a:p";
    let fields = 0;
    function append(value: string, start = -1, end = -1) {
      if (!paragraph || !value) return;
      check(++runs <= 15_000 && (chars += value.length) <= 512_000);
      const run: OfficeRun = { text: value };
      if (editable && start >= 0 && !/[\t\r\n]/.test(value) && !fields && !stack.some(n => ["w:fldSimple", "w:sdt", "a:fld", "w:del"].includes(n))
        && (!odf || isParagraph(parent) || parent === "text:span" || parent === "text:a")) {
        run.id = ids++;
        spans.push({ start, end, id: run.id, word: parent === "w:t" });
      }
      paragraph.runs.push(run);
    }
    const xml = parse(path, (name, attrs) => {
      if (odf && (attrs["text:protected"] === "true" || attrs["table:protected"] === "true"
        || attrs["text:protection-key"] || name === "text:tracked-changes")) editable = false;
      stack.push(name);
      parent = name;
      if (kind === "odp" && name === "draw:page") page = newPage();
      if (!page || (odf && !stack.includes("office:body")) || stack.includes("presentation:notes")) return;
      if (isParagraph(name)) {
        paragraph = { heading: name === "text:h", runs: [] };
        check(page.paragraphs.length < 5000);
        page.paragraphs.push(paragraph);
        paragraphs.push(paragraph);
      }
      if (name === "w:pStyle" && /^(heading|title)/i.test(attrs["w:val"] ?? "") && paragraph) paragraph.heading = true;
      if (name === "w:fldChar") {
        if (attrs["w:fldCharType"] === "begin") fields++;
        if (attrs["w:fldCharType"] === "end") fields = Math.max(0, fields - 1);
      }
      if (name === "text:s") {
        const count = Number(attrs["text:c"] ?? 1);
        check(Number.isInteger(count) && count > 0 && count <= 4096);
        append(" ".repeat(count));
      }
      if (["w:tab", "text:tab"].includes(name)) append("\t");
      if (["w:br", "w:cr", "a:br", "text:line-break"].includes(name)) append("\n");
    }, name => {
      stack.pop();
      parent = stack.at(-1) ?? "";
      if (isParagraph(name) && !stack.includes("presentation:notes")) {
        paragraphs.pop();
        paragraph = paragraphs.at(-1);
      }
      if (kind === "odp" && name === "draw:page") page = undefined;
    }, (value, start, end) => {
      if (odf || parent === "w:t" || parent === "a:t") append(value, start, end);
    });
    parts.set(path, { xml, spans });
  }
  check(pages.length);
  if (!editable) {
    for (const page of pages) for (const p of page.paragraphs) for (const run of p.runs) delete run.id;
    ids = 0;
  }
  return {
    pages,
    editable: ids > 0,
    save(edits: Edits) {
      check(edits.size && [...edits.keys()].every(id => Number.isInteger(id) && id >= 0 && id < ids));
      const output = new Map(files);
      let length = 0;
      for (const [path, { xml, spans }] of parts) {
        let pos = 0;
        const chunks: string[] = [];
        for (const { start, end, id, word } of spans) {
          const value = edits.get(id);
          if (value === undefined) continue;
          check((length += value.length) <= 512_000 && !/[\x00-\x1f\uFFFE\uFFFF\uD800-\uDFFF]/u.test(value));
          let escaped = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
          if (odf) {
            escaped = escaped.replace(/^ +| {2,}| +$/g, spaces => {
              check(spaces.length <= 4096);
              return '<text:s text:c="' + spaces.length + '"/>';
            });
          }
          if (word && /^ | $/.test(value)) {
            const tagStart = xml.lastIndexOf("<", start - 1);
            const tag = xml.slice(tagStart, start);
            check(tagStart >= pos && /^<w:t[\s>]/.test(tag));
            const preserve = /\sxml:space\s*=\s*["'](?:default|preserve)["']/;
            chunks.push(xml.slice(pos, tagStart), preserve.test(tag)
              ? tag.replace(preserve, ' xml:space="preserve"') : tag.slice(0, -1) + ' xml:space="preserve">');
            pos = start;
          }
          chunks.push(xml.slice(pos, start), escaped);
          pos = end;
        }
        if (pos) output.set(path, new TextEncoder().encode(chunks.join("") + xml.slice(pos)));
      }
      return writePackage(output);
    },
  };
}
