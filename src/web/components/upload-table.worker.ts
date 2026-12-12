import { delimited, workbook } from "./upload-table.ts";
import { saveCopy } from "./upload-table-save.ts";

let book: ReturnType<typeof workbook> | undefined;
let source: Uint8Array;
let format: "xlsx" | "csv" | "tsv";
self.onmessage = ({ data: { bytes, kind, index, changes } }) => {
  try {
    if (changes) {
      const result = saveCopy(source, format, changes);
      self.postMessage({ result }, { transfer: [result.buffer] });
      return;
    }
    if (bytes) {
      source = bytes;
      format = kind;
      if (kind === "xlsx") book = workbook(bytes);
    }
    const sheet = book ? book.read(index) : delimited(bytes, kind === "csv" ? "," : "\t");
    self.postMessage({ names: book?.names ?? [], index, sheet });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Unable to read spreadsheet" });
  }
};
