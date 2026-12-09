/** Default bound for captured stdout/stderr, enforced by every adapter. */
export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

/** Collects at most `maxBytes` of a byte stream and remembers whether anything was dropped. */
export class CappedOutput {
  readonly #chunks: Uint8Array[] = [];
  #bytes = 0;
  truncated = false;

  readonly maxBytes: number;
  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Uint8Array): void {
    const room = this.maxBytes - this.#bytes;
    if (chunk.byteLength > room) this.truncated = true;
    if (room <= 0) return;
    const kept = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    this.#chunks.push(kept);
    this.#bytes += kept.byteLength;
  }

  text(): string {
    const all = new Uint8Array(this.#bytes);
    let offset = 0;
    for (const chunk of this.#chunks) {
      all.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(all);
  }
}

/** Reads a whole byte stream, failing (rather than truncating) once it exceeds `maxBytes`. */
export async function readBounded(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(`Transfer exceeds the ${maxBytes} byte limit`);
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
