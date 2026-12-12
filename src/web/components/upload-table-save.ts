import { DOMParser, XMLSerializer, type Element } from "@xmldom/xmldom";
import { strToU8, zipSync } from "fflate";
import Papa from "papaparse";
import { archive, delimited, MAX_COLUMNS, workbook, type Sheet } from "./upload-table.ts";
import { address, evaluate, id, isNumber, materialize, row, validate, type Changes, type Edits } from "./upload-table-model.ts";

function children(parent: Element, name: string) {
  return Array.from(parent.childNodes).filter((node): node is Element =>
    node.nodeType === 1 && (node as Element).localName === name);
}

function append(parent: Element, name: string, before: Element | null = null) {
  const node = parent.ownerDocument!.createElementNS(parent.namespaceURI, parent.prefix ? parent.prefix + ":" + name : name);
  parent.insertBefore(node, before);
  return node;
}

function patch(root: Element, sheet: Sheet, edits: Edits) {
  validate(sheet, edits);
  const { results, unsupported } = evaluate(sheet, edits);
  for (const key of unsupported) {
    if (edits.has(key)) throw new Error("Unsupported or invalid formula at " + address(key));
  }

  const data = children(root, "sheetData")[0] ?? root;
  const rows = new Map<number, Element>();
  const cells = new Map<number, Element>();
  let r = -1;
  for (const line of children(data, "row")) {
    r = line.hasAttribute("r") ? Number(line.getAttribute("r")) - 1 : r + 1;
    rows.set(r, line);
    let c = -1;
    for (const cell of children(line, "c")) {
      const letters = cell.getAttribute("r")?.match(/^[A-Z]+/)?.[0];
      c = letters ? [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : c + 1;
      cells.set(id(r, c), cell);
    }
  }
  // Insert sparse rows and cells in document order, retaining styles and unrelated child nodes.
  let nextRow: Element | null = null;
  for (let y = Math.max(sheet.rows.length, ...Array.from(edits.keys(), row)); y >= 0; y--) {
    let line = rows.get(y);
    let nextCell = line ? children(line, "extLst")[0] ?? null : null;
    for (let x = MAX_COLUMNS - 1; x >= 0; x--) {
      const key = id(y, x);
      let cell = cells.get(key);
      if (edits.has(key) || results.has(key)) {
        if (!line) {
          line = append(data, "row", nextRow);
          line.setAttribute("r", String(y + 1));
        }
        line.removeAttribute("spans");
        cell ??= append(line, "c", nextCell);
        cell.setAttribute("r", address(key));
        for (const tag of edits.has(key) ? ["f", "is", "v"] : ["v"]) {
          for (const child of children(cell, tag)) cell.removeChild(child);
        }
        const ext = children(cell, "extLst")[0] ?? null;
        const value = edits.get(key);
        cell.removeAttribute("t");
        if (results.has(key)) {
          if (value) append(cell, "f", ext).textContent = value.slice(1);
          append(cell, "v", ext).textContent = results.get(key)!;
        } else if (value && isNumber(value)) {
          append(cell, "v", ext).textContent = value;
        } else if (value) {
          cell.setAttribute("t", "inlineStr");
          const text = append(append(cell, "is", ext), "t");
          text.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
          text.textContent = value;
        }
      }
      if (cell) nextCell = cell;
    }
    if (line) nextRow = line;
  }
  // Dimension is optional. A stale bound can hide newly populated cells in streaming readers.
  for (const dimension of children(root, "dimension")) root.removeChild(dimension);
}

export function saveCopy(bytes: Uint8Array, kind: "xlsx" | "csv" | "tsv", changes: Changes) {
  if (kind !== "xlsx") {
    const delimiter = kind === "csv" ? "," : "\t";
    const sheet = delimited(bytes, delimiter);
    const edits = changes.get(0) ?? new Map();
    validate(sheet, edits);
    const source = new TextDecoder().decode(bytes);
    const newline = sheet.newline ?? "\n";
    const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
    const content = Papa.unparse(materialize(sheet, edits), { delimiter, newline, header: false });
    return strToU8((bom ? "\uFEFF" : "") + content + (source.endsWith(newline) ? newline : ""));
  }
  const book = workbook(bytes);
  const files = archive(bytes, true);
  function update(path: string, edit: (root: Element) => void) {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(files.get(path));
    if (/<!DOCTYPE/i.test(xml)) throw new Error("Unsupported XML");
    const doc = new DOMParser({ xmlns: { r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships" }, onError: () => { throw new Error("Invalid workbook XML"); } }).parseFromString(xml, "application/xml");
    edit(doc.documentElement!);
    files.set(path, strToU8(new XMLSerializer().serializeToString(doc)));
  }
  for (const [index, edits] of changes) {
    if (edits.size) update(book.paths[index]!, root => patch(root, book.read(index), edits));
  }
  update("xl/workbook.xml", root => {
    const calc = children(root, "calcPr")[0] ?? append(root, "calcPr", children(root, "extLst")[0] ?? null);
    calc.setAttribute("fullCalcOnLoad", "1");
  });
  // Excel rebuilds the optional dependency chain after formulas change.
  if (files.delete("xl/calcChain.xml")) {
    update("xl/_rels/workbook.xml.rels", root => {
      for (const rel of children(root, "Relationship")) if (rel.getAttribute("Type")?.endsWith("/calcChain")) root.removeChild(rel);
    });
    update("[Content_Types].xml", root => {
      for (const part of children(root, "Override")) if (part.getAttribute("PartName") === "/xl/calcChain.xml") root.removeChild(part);
    });
  }
  return zipSync(Object.fromEntries(files), { level: 4 });
}
