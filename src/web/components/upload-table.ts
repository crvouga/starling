import { Unzip, UnzipInflate, type UnzipFile } from "fflate";
import Papa from "papaparse";
import { SaxesParser } from "saxes";

export interface Sheet {
  rows: string[][];
  columns: number;
  truncated: boolean;
  formulas?: Map<number, string>;
  readOnly?: string;
  newline?: string;
  textCells?: Set<number>;
  errors?: Set<number>;
}

export const MAX_ROWS = 500;
export const MAX_COLUMNS = 64;
export const MAX_CELL = 1024;

function put(sheet: Sheet, row: number, column: number, value: string) {
  if (row >= MAX_ROWS || column >= MAX_COLUMNS) {
    sheet.truncated = true;
    return;
  }
  if (value.length > MAX_CELL) sheet.truncated = true;
  while (sheet.rows.length <= row) sheet.rows.push([]);
  sheet.rows[row]![column] = value.slice(0, MAX_CELL);
  sheet.columns = Math.max(sheet.columns, column + 1);
}

export function delimited(bytes: Uint8Array, delimiter: string): Sheet {
  const limit = 512 * 1024;
  const sheet: Sheet = { rows: [], columns: 0, truncated: bytes.length > limit };
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, limit), { stream: bytes.length > limit });
  if (text.includes("\0")) throw new Error("Binary data");
  // A final record separator terminates the last row. Preserve internal blank rows.
  Papa.parse<string[]>(text.replace(/(?:\r\n|\n|\r)$/, ""), {
    delimiter,
    step({ data, errors, meta }, parser) {
      sheet.newline = meta.linebreak;
      if (errors.length) sheet.readOnly = "Malformed delimited data";
      const row = sheet.rows.length;
      if (row >= MAX_ROWS) {
        sheet.truncated = true;
        parser.abort();
        return;
      }
      data.slice(0, MAX_COLUMNS).forEach((value, column) => put(sheet, row, column, value));
      if (data.length > MAX_COLUMNS) sheet.truncated = true;
    },
  });
  return sheet;
}

// Stream only workbook data. Count actual inflated bytes, never trust ZIP size declarations.
export function archive(bytes: Uint8Array, all = false) {
  const files = new Map<string, Uint8Array>();
  const names = new Set<string>();
  let total = 0;
  const unzip = new Unzip((file: UnzipFile) => {
    if (!all && !/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(file.name)) return;
    if (names.size >= (all ? 4096 : 256) || names.has(file.name) || file.name === "__proto__") throw new Error("Invalid workbook archive");
    names.add(file.name);
    const chunks: Uint8Array[] = [];
    let size = 0;
    file.ondata = (error, chunk, final) => {
      if (error) throw error;
      total += chunk.length;
      if (total > (all ? 64 : 32) * 1024 * 1024) throw new Error("Workbook too large");
      chunks.push(chunk);
      size += chunk.length;
      if (final) {
        const data = new Uint8Array(size);
        let offset = 0;
        for (const part of chunks) { data.set(part, offset); offset += part.length; }
        files.set(file.name, data);
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 4096) {
    unzip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length);
  }
  if (names.size !== files.size) throw new Error("Incomplete workbook");
  return files;
}

function parseXml(xml: string | undefined, open: (name: string, attrs: Record<string, string>) => void,
  close?: (name: string) => void, text?: (value: string) => void) {
  if (!xml) throw new Error("Missing workbook data");
  const parser = new SaxesParser();
  parser.on("doctype", () => { throw new Error("Unsupported XML"); });
  parser.on("opentag", tag => open(tag.name.split(":").pop()!, tag.attributes));
  if (close) parser.on("closetag", tag => close(tag.name.split(":").pop()!));
  if (text) {
    parser.on("text", text);
    parser.on("cdata", text);
  }
  parser.write(xml).close();
}

export function workbook(bytes: Uint8Array) {
  const files = new Map<string, string>();
  for (const [name, data] of archive(bytes)) files.set(name, new TextDecoder("utf-8", { fatal: true }).decode(data));
  const targets = new Map<string, string>();
  parseXml(files.get("xl/_rels/workbook.xml.rels"), (name, attrs) => {
    if (name === "Relationship" && attrs.Id && attrs.Target && attrs.TargetMode !== "External") {
      targets.set(attrs.Id, attrs.Target.startsWith("/") ? attrs.Target.slice(1) : "xl/" + attrs.Target);
    }
  });
  const sheets: { name: string; path: string }[] = [];
  parseXml(files.get("xl/workbook.xml"), (name, attrs) => {
    if (name !== "sheet" || (attrs.state && attrs.state !== "visible")) return;
    const path = targets.get(attrs["r:id"] ?? "");
    if (path?.startsWith("xl/worksheets/") && files.has(path)) sheets.push({ name: attrs.name ?? "Sheet", path });
    if (sheets.length > 256) throw new Error("Too many sheets");
  });
  if (!sheets.length) throw new Error("No visible worksheet");
  const strings: string[] = [];
  if (files.has("xl/sharedStrings.xml")) {
    let reading = false;
    let value = "";
    parseXml(files.get("xl/sharedStrings.xml"), name => {
      if (name === "si") value = "";
      reading = name === "t";
    }, name => {
      reading = false;
      if (name === "si") strings.push(value);
    }, chunk => { if (reading) value += chunk; });
  }
  return {
    paths: sheets.map(s => s.path),
    names: sheets.map(s => s.name),
    read(index: number) {
      const sheet: Sheet = { rows: [], columns: 0, truncated: false };
      let row = -1, column = -1;
      let type = "", value = "", formula = "", reading = false, inFormula = false;
      parseXml(files.get(sheets[index]!.path), (name, attrs) => {
        if (name === "sheetProtection" || (name === "f" && attrs.t && attrs.t !== "normal")) {
          sheet.readOnly = "Protected sheet or special formula";
        }
        if (name === "row") {
          row = attrs.r ? Number(attrs.r) - 1 : row + 1;
          if (!Number.isSafeInteger(row) || row < 0) throw new Error("Invalid row");
          column = -1;
        }
        if (name === "c") {
          const letters = attrs.r?.match(/^[A-Z]+/)?.[0];
          column = letters ? [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : column + 1;
          type = attrs.t ?? "";
          formula = "";
          value = "";
        }
        if (name === "f") {
          inFormula = true;
          formula = "=";
        }
        reading = name === "v" || (type === "inlineStr" && name === "t");
      }, name => {
        reading = false;
        if (name === "f") inFormula = false;
        if (name !== "c" || row < 0) return;
        if (type === "s") value = strings[Number(value)] ?? "";
        if (type === "b") value = value === "1" ? "TRUE" : "FALSE";
        put(sheet, row, column, value);
        if (row >= MAX_ROWS || column >= MAX_COLUMNS) return;
        const id = row * MAX_COLUMNS + column;
        if (type === "e") (sheet.errors ??= new Set()).add(id);
        if (formula) {
          if (formula.length > MAX_CELL) sheet.truncated = true;
          (sheet.formulas ??= new Map()).set(id, formula.slice(0, MAX_CELL));
        } else if (type && type !== "n") (sheet.textCells ??= new Set()).add(id);
      }, chunk => {
        if (reading) value += chunk;
        if (inFormula) formula += chunk;
      });
      return sheet;
    },
  };
}
