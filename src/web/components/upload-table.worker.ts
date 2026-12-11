import { delimited, workbook } from "./upload-table.ts";

let book: ReturnType<typeof workbook> | undefined;
self.onmessage = ({ data: { bytes, kind, index } }) => {
  try {
    if (kind === "xlsx") book = workbook(bytes);
    const sheet = book ? book.read(index) : delimited(bytes, kind === "csv" ? "," : "\t");
    self.postMessage({ names: book?.names ?? [], index, sheet });
  } catch {
    self.postMessage(null);
  }
};
