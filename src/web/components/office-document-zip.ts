import { Inflate, zipSync, type Zippable } from "fflate";
import { MAX_UPLOAD_BYTES } from "../../domain/uploads.ts";

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function check(valid: boolean) {
  if (!valid) throw new Error("Invalid or unsupported Office archive");
}

// Read the central directory so a truncated upload or a skipped member can never
// silently become a partial copy. Only ordinary single-disk ZIPs are supported.
export function readPackage(bytes: Uint8Array) {
  check(bytes.length <= MAX_UPLOAD_BYTES);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let end = bytes.length - 22;
  while (end >= 0 && u32(end) !== 0x06054b50) end--;
  check(end >= 0 && end + 22 + u16(end + 20) === bytes.length && u32(end + 4) === 0);
  const count = u16(end + 10);
  const directory = u32(end + 16);
  check(count <= 2048 && count === u16(end + 8) && directory + u32(end + 12) === end);
  const files = new Map<string, Uint8Array>();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let cursor = directory;
  let remaining = 48 * 1024 * 1024;
  let compressed = 0;
  for (let i = 0; i < count; i++) {
    check(u32(cursor) === 0x02014b50);
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const length = u32(cursor + 20);
    const size = u32(cursor + 24);
    const namesize = u16(cursor + 28);
    const local = u32(cursor + 42);
    remaining -= size;
    compressed += length;
    check(remaining >= 0 && compressed <= directory && namesize <= 1024 && (flags & ~0x80e) === 0);
    check(u32(local) === 0x04034b50 && flags === u16(local + 6) && method === u16(local + 8)
      && (method === 0 || method === 8) && namesize === u16(local + 26));
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + namesize));
    check(!!name && !files.has(name) && !/^\/|\\|:|[\x00-\x1f]|(?:^|\/)\.{1,2}(?:\/|$)/.test(name)
      && name === decoder.decode(bytes.subarray(local + 30, local + 30 + namesize)));
    const start = local + 30 + namesize + u16(local + 28);
    check(start + length <= directory);
    const data = bytes.subarray(start, start + length);
    let result = data;
    if (method === 8) {
      // Bound actual output even when the declared size is forged.
      result = new Uint8Array(size);
      let written = 0;
      const stream = new Inflate(chunk => {
        check(written + chunk.length <= size);
        result.set(chunk, written);
        written += chunk.length;
      });
      for (let j = 0; j < length; j += 4096) stream.push(data.subarray(j, j + 4096), j + 4096 >= length);
      check(written === size && length > 0);
    } else check(length === size);
    let crc = -1;
    for (const byte of result) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
    check((~crc >>> 0) === u32(cursor + 16));
    files.set(name, result);
    cursor += 46 + namesize + u16(cursor + 30) + u16(cursor + 32);
  }
  check(cursor === end);
  return files;
}

export function writePackage(files: Map<string, Uint8Array>) {
  const entries: Zippable = Object.create(null);
  // ODF requires mimetype first and stored without compression.
  const mime = files.get("mimetype");
  if (mime) entries.mimetype = [mime, { level: 0 }];
  for (const [path, data] of files) if (path !== "mimetype") entries[path] = data;
  const bytes = zipSync(entries, { level: 1 });
  check(bytes.length <= MAX_UPLOAD_BYTES);
  return bytes;
}
