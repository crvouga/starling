import { strToU8, zipSync } from "fflate";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { delimited, workbook } from "../src/web/components/upload-table.ts";
import { uploadFormat, uploadUrl } from "../src/domain/views.ts";
import { UploadPreview } from "../src/web/components/UploadPreview.tsx";
import type { ResourceAssociation } from "../src/domain/resources.ts";

function spreadsheet(first = '<row r="2"><c r="B2" t="s"><v>0</v></c><c r="D2"><f>2+2</f><v>4</v></c></row>') {
  return zipSync({
    "xl/workbook.xml": strToU8(`<workbook><sheets>
      <sheet name="Summary &amp; more" r:id="two"/><sheet name="Hidden" state="hidden" r:id="one"/>
      <sheet name="Expenses" r:id="one"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<Relationships>
      <Relationship Id="one" Target="worksheets/sheet1.xml"/>
      <Relationship Id="two" Target="/xl/worksheets/sheet2.xml"/></Relationships>`),
    "xl/sharedStrings.xml": strToU8("<sst><si><r><t>Cost</t></r><r><t> &amp; tax</t></r></si></sst>"),
    "xl/worksheets/sheet2.xml": strToU8(`<worksheet><sheetData>${first}</sheetData></worksheet>`),
    "xl/worksheets/sheet1.xml": strToU8('<worksheet><row><c t="inlineStr"><is><t>&lt;script&gt;</t></is></c><c t="b"><v>1</v></c></row></worksheet>'),
  });
}

describe("upload previews", () => {
  it("switches visible Excel sheets in workbook order and preserves sparse coordinates and cached values", () => {
    const book = workbook(spreadsheet());
    expect(book.names).toEqual(["Summary & more", "Expenses"]);
    expect(book.read(0).rows).toEqual([[], [undefined, "Cost & tax", undefined, "4"]]);
    expect(book.read(1).rows).toEqual([["<script>", "TRUE"]]);
  });

  it("bounds sparse rows and columns, rejects non-workbooks and malformed XML", () => {
    const book = workbook(spreadsheet('<row r="1048576"><c r="XFD1048576"><v>8</v></c></row>'));
    expect(book.read(0)).toEqual({ rows: [], columns: 0, truncated: true });
    expect(() => workbook(strToU8("invalid"))).toThrow();
    expect(() => workbook(spreadsheet("<row>")).read(0)).toThrow();
  });

  it("preserves quotes, multiline cells, delimiters, leading zeroes and literal formulas", () => {
    expect(delimited(strToU8('\uFEFF001,"a,b","a""b"\r\n=1,"two\nlines",'), ",").rows)
      .toEqual([["001", "a,b", 'a"b'], ["=1", "two\nlines", ""]]);
    expect(delimited(strToU8("one\ttwo,three\r\n"), "\t").rows).toEqual([["one", "two,three"]]);
    expect(delimited(strToU8("a,b\n".repeat(600)), ",").rows).toHaveLength(500);
    expect(delimited(strToU8("x,".repeat(99)), ",").columns).toBe(64);
    expect(() => delimited(strToU8("a\0b"), ",")).toThrow();
  });

  it("limits previews to known types and keeps markup inert", () => {
    expect(uploadFormat("Budget.XLSX", "")).toEqual({ kind: "spreadsheet", format: "xlsx" });
    expect(uploadFormat("doc", "application/pdf").kind).toBe("pdf");
    expect(uploadFormat("photo", "image/webp")).toEqual({ kind: "media", format: "image" });
    expect(uploadFormat("data", "text/csv; charset=utf-8")).toEqual({ kind: "spreadsheet", format: "csv" });
    expect(uploadFormat("unsafe.svg", "image/svg+xml").kind).toBe("text");
    expect(uploadFormat("x.html", "text/html").kind).toBe("text");
    expect(uploadFormat("x.exe", "application/octet-stream").kind).toBe("unknown");
  });

  it("derives downloads exclusively from valid upload ids and escapes filenames", () => {
    const id = "upl_" + "a".repeat(24);
    const resource = (key: string) => ({ type: "artifact", metadata: { artifactKey: key } }) as ResourceAssociation;
    expect(uploadUrl(resource("upload:../admin"))).toBeNull();
    const url = uploadUrl(resource("upload:" + id))!;
    expect(url).toBe("/api/uploads/" + id);
    const html = renderToStaticMarkup(createElement(UploadPreview, { url, name: "<script>.pdf", format: { kind: "pdf" } }));
    expect(html).toContain('download="&lt;script&gt;.pdf"');
    expect(html).not.toContain("<script>");
  });
});
