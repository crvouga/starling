import { readPackage } from "./office-document-zip.ts";

self.onmessage = async ({data}: MessageEvent<Blob>) => {
  try {
    const contents = readPackage(new Uint8Array(await data.arrayBuffer()));
    const entries = [];
    for (const [path, bytes] of contents) {
      if (path.endsWith("/") || path.startsWith("__MACOSX/")) continue;
      entries.push({path, file: new File([bytes.slice()], path.split("/").pop()!)});
    }
    self.postMessage({entries});
  } catch {
    self.postMessage({error: "This ZIP is damaged, encrypted, or exceeds the preview limits."});
  }
};
