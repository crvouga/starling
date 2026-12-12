import { officeDocument, type OfficeKind } from "./office-document.ts";

let doc: ReturnType<typeof officeDocument> | undefined;
self.onmessage = ({ data }: MessageEvent<{ bytes: Uint8Array; kind: OfficeKind } | { edits: Map<number, string> }>) => {
  try {
    if ("bytes" in data) {
      doc = officeDocument(data.bytes, data.kind);
      self.postMessage({ pages: doc.pages, editable: doc.editable });
    } else if (doc) {
      const bytes = doc.save(data.edits);
      self.postMessage({ bytes }, { transfer: [bytes.buffer] });
    }
  } catch {
    self.postMessage({ error: true });
  }
};
