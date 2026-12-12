import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { delimited, workbook } from "../src/web/components/upload-table.ts";
import { evaluate, id, address, type Changes } from "../src/web/components/upload-table-model.ts";
import { saveCopy } from "../src/web/components/upload-table-save.ts";

function fixture(body = '<row r="1"><c r="A1" s="2"><v>3</v></c><c r="C1"><f>SUM(A1:B1)</f><v>3</v></c></row>') {
  return zipSync({
    "xl/workbook.xml": strToU8(
      '<workbook xmlns:r="urn:rels"><sheets><sheet name="One" r:id="a"/><sheet name="Two" r:id="b"/><sheet name="Private" r:id="h" state="hidden"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/><Relationship Id="h" Target="worksheets/h.xml"/></Relationships>',
    ),
    "xl/worksheets/a.xml": strToU8(
      '<worksheet xmlns="urn:sheet"><dimension ref="A1:C1"/><sheetData>' +
        body +
        '</sheetData><drawing id="d"/></worksheet>',
    ),
    "xl/worksheets/b.xml": strToU8("<worksheet><sheetData/></worksheet>"),
    "xl/worksheets/h.xml": strToU8("<worksheet><sheetData><row><c><v>77</v></c></row></sheetData></worksheet>"),
    "xl/media/image1.png": new Uint8Array([0, 222, 222, 255]),
  });
}

const changes = (...entries: [number, string][]): Changes => new Map([[0, new Map(entries)]]);

describe("spreadsheet editor", () => {
  it("reopens sparse multi-sheet copies with styles, formulas, drawings, media and hidden sheets intact", () => {
    const bytes = fixture();
    const edits = changes([0, "4"], [1, "5"], [id(5, 26), " 007<& "], [id(3, 0), "=C1*2"]);
    edits.set(1, new Map([[id(1, 1), "002"]]));
    const copy = saveCopy(bytes, "xlsx", edits);
    const book = workbook(copy);
    expect(book.names).toEqual(["One", "Two"]);
    expect(book.read(0).rows[0]).toEqual(["4", "5", "9"]);
    expect(book.read(0).rows[5]?.[26]).toBe(" 007<& ");
    expect(book.read(0).rows[3]?.[0]).toBe("18");
    expect(book.read(0).formulas?.get(2)).toBe("=SUM(A1:B1)");
    expect(book.read(1).rows[1]?.[1]).toBe("002");
    const files = unzipSync(copy);
    expect(strFromU8(files["xl/worksheets/a.xml"]!)).toContain('s="2"');
    expect(strFromU8(files["xl/worksheets/a.xml"]!)).toContain('<drawing id="d"/>');
    for (const name of ["xl/worksheets/h.xml", "xl/media/image1.png"])
      expect(files[name]).toEqual(unzipSync(bytes)[name]);
    expect(workbook(bytes).read(0).rows[0]?.[0]).toBe("3");
  });

  it("evaluates bounded numeric expressions and refuses cycles, external references and code", () => {
    const sheet = workbook(fixture()).read(0);
    const { results, unsupported } = evaluate(
      sheet,
      new Map([
        [1, "5"],
        [3, "=average($A$1:B1)+2*(3-1)"],
        [4, "=COUNT(A1:C1)+MIN(1,2)+MAX(1,2)"],
        [5, "=G1"],
        [6, "=F1"],
        [7, "=1/0"],
        [8, "=1;alert()"],
        [9, "=WEBSERVICE(A1)"],
        [10, "=Other!A1"],
        [11, "=SUM(A1:XFD1048576)"],
      ]),
    );
    expect([...results]).toEqual([
      [2, "8"],
      [3, "8"],
      [4, "6"],
    ]);
    expect([...unsupported].sort((a, b) => a - b)).toEqual([5, 6, 7, 8, 9, 10, 11]);
    expect(() => saveCopy(fixture(), "xlsx", changes([0, "=WEBSERVICE(A2)"]))).toThrow(/formula/);
    expect(address(id(499, 63))).toBe("BL500");
  });

  it("preserves unsupported cached formulas and blocks partial or protected saves", () => {
    const bytes = fixture("<row><c><f>Other!B1</f><v>17</v></c></row>");
    expect(workbook(saveCopy(bytes, "xlsx", changes([1, "7"]))).read(0).rows[0]).toEqual(["17", "7"]);
    for (const body of [
      '<row r="501"><c><v>1</v></c></row>',
      "<sheetProtection/>",
      '<row><c><f t="array">A1</f></c></row>',
    ]) {
      expect(() => saveCopy(fixture(body), "xlsx", changes([0, "value"]))).toThrow(/read-only/);
    }
    expect(() => saveCopy(strToU8("1\n".repeat(501)), "csv", changes([0, "value"]))).toThrow(/read-only/);
    expect(() => saveCopy(strToU8("a"), "tsv", changes([0, "x".repeat(1025)]))).toThrow();
  });

  it.each(["csv", "tsv"] as const)(
    "round trips ragged %s with BOM, multiline values, blank rows and literal formulas",
    (kind) => {
      const d = kind === "csv" ? "," : "\t";
      const bytes = strToU8("\uFEFF001" + d + '"line\n2"\r\n\r\n=1\r\n');
      const copy = saveCopy(bytes, kind, changes([id(2, 2), 'quoted "' + d + "text"]));
      expect(delimited(copy, d).rows).toEqual([["001", "line\n2"], [""], ["=1", "", 'quoted "' + d + "text"]]);
      expect(strFromU8(copy).endsWith("\r\n")).toBe(true);
      expect(copy[0]).toBe(239);
    },
  );
});

it("recalculates rates, rounding and summary formulas in saved workbooks", () => {
  const copy = saveCopy(fixture(), "xlsx", changes(
    [1, "5"], [3, "=ROUND(C1*8.25%,2)"], [4, "=ROUND(-1.005,2)"],
    [5, "=MEDIAN(A1:B1)"], [6, "=PRODUCT(A1:B1)"], [7, "=SQRT(ABS(INT(-8.9)))"],
  ));
  expect(workbook(copy).read(0).rows[0]).toEqual(["3","5","8","0.66","-1.01","4","15","3"]);
  expect(() => saveCopy(fixture(), "xlsx", changes([1, "=ROUND(1/0,2)"]))).toThrow(/formula/);
});
