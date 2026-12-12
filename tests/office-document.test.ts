import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { officeDocument } from "../src/web/components/office-document.ts";

const word = (body: string) => strToU8('<w:document><w:body><w:p><w:r><w:t>' + body + '</w:t></w:r></w:p></w:body></w:document>');
const slide = (text: string) => strToU8('<p:sld><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></p:sld>');
const media = new Uint8Array([0, 255, 254, 1]);
const docx = zipSync({ "word/document.xml": word("😅 &amp; &lt;b&gt;"), "word/media/a.png": media });

describe("Office text preview and copies", () => {
  it("patches only Word text, retaining run markup, entity escaping and binary parts", () => {
    const doc = officeDocument(docx, "docx");
    expect(doc.pages[0]?.paragraphs[0]?.runs).toEqual([{ id: 0, text: "😅 & <b>" }]);
    const files = unzipSync(doc.save(new Map([[0, "A </w:t> & B"]])));
    expect(files["word/document.xml"]).toEqual(word("A &lt;/w:t&gt; &amp; B"));
    expect(files["word/media/a.png"]).toEqual(media);
    expect(() => doc.save(new Map([[0, "bad\0"]]))).toThrow();
    expect(() => doc.save(new Map([[1, "bad"]]))).toThrow();
  });

  it("retains whitespace and formatting across multiple Word runs", () => {
    const xml = '<w:p><w:r><w:t>Hi</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>there</w:t></w:r></w:p>';
    const doc = officeDocument(zipSync({ "word/document.xml": strToU8(xml) }), "docx");
    const copy = doc.save(new Map([[0, "Hello "], [1, "World"]]));
    expect(strFromU8(unzipSync(copy)["word/document.xml"]!))
      .toBe(xml.replace("<w:t>Hi", '<w:t xml:space="preserve">Hello ').replace("there", "World"));
  });

  it("uses PowerPoint relationship order and only changes the selected slide", () => {
    const files = {
      "ppt/presentation.xml": strToU8('<p:presentation><p:sldIdLst><p:sldId r:id="b"/><p:sldId r:id="a"/></p:sldIdLst></p:presentation>'),
      "ppt/_rels/presentation.xml.rels": strToU8('<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="/ppt/slides/slide2.xml"/></Relationships>'),
      "ppt/slides/slide1.xml": slide("One"),
      "ppt/slides/slide2.xml": slide("Two"),
    };
    const doc = officeDocument(zipSync(files), "pptx");
    expect(doc.pages.map(page => page.paragraphs[0]?.runs[0]?.text)).toEqual(["Two", "One"]);
    expect(unzipSync(doc.save(new Map([[0, "Changed"]])))).toEqual({ ...files, "ppt/slides/slide2.xml": slide("Changed") });
    files["ppt/_rels/presentation.xml.rels"] = strToU8('<Relationships><Relationship Id="b" Target="slides/slide2.xml" TargetMode="External"/></Relationships>');
    expect(() => officeDocument(zipSync(files), "pptx")).toThrow();
  });

  it.each(["odt", "odp"] as const)("preserves %s spans, spaces and an uncompressed first mimetype", kind => {
    const p = '<text:h>Hello<text:s text:c="2"/><text:span>World</text:span></text:h>';
    const body = kind === "odp" ? '<draw:page>' + p + '</draw:page><draw:page/>' : p;
    const xml = '<office:document-content><office:body>' + body + '</office:body></office:document-content>';
    const doc = officeDocument(zipSync({ "content.xml": strToU8(xml), mimetype: strToU8("mime") }), kind);
    expect(doc.pages).toHaveLength(kind === "odp" ? 2 : 1);
    expect(doc.pages[0]?.paragraphs[0]?.runs.map(r => r.text).join("")).toBe("Hello  World");
    const copy = doc.save(new Map([[0, "Hi"], [1, "&"]]));
    expect(copy[8]).toBe(0);
    expect(strFromU8(copy.slice(30, 38))).toBe("mimetype");
    expect(strFromU8(unzipSync(copy)["content.xml"]!)).toBe(xml.replace("Hello", "Hi").replace("World", "&amp;"));
  });

  it("keeps signed documents and generated fields read-only", () => {
    for (const bytes of [
      zipSync({ "word/document.xml": word("signed"), "_xmlsignatures/sig1.xml": media }),
      zipSync({ "word/document.xml": strToU8("<w:p><w:fldSimple><w:r><w:t>Generated</w:t></w:r></w:fldSimple></w:p>") }),
    ]) {
      const doc = officeDocument(bytes, "docx");
      expect(doc.editable).toBe(false);
      expect(() => doc.save(new Map([[0, "x"]]))).toThrow();
    }
  });

  it("rejects truncation, unsafe paths, DTDs, oversized expansion and forged ZIP metadata", () => {
    const forged = docx.slice();
    const view = new DataView(forged.buffer);
    view.setUint32(view.getUint32(forged.length - 6, true) + 24, 1, true);
    const corrupt = docx.slice();
    corrupt[50] = corrupt[50]! ^ 1;
    for (const bytes of [
      forged, corrupt, docx.slice(0, -1),
      zipSync({ "word/document.xml": word("x"), "../escape": media }),
      zipSync({ "word/document.xml": strToU8("<!DOCTYPE root><root/>") }),
      zipSync({ "word/document.xml": word("x".repeat(512_001)) }),
    ]) expect(() => officeDocument(bytes, "docx")).toThrow();
  });
});
