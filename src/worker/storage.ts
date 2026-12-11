/**
 * Storage & R2 ports shared identically by Cloudflare SQLite Durable Objects,
 * Node `node:sqlite` local runtime (`npm run Localhost`), and deterministic tests.
 */

export interface SqlCursor<T = Record<string, unknown>> {
  toArray(): T[];
  one(): T;
}

export interface SqlStoragePort {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
}

export interface R2ObjectBodyLike {
  readonly key: string;
  readonly size: number;
  readonly customMetadata?: Record<string, string>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ObjectStorePort {
  put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    options?: { customMetadata?: Record<string, string>; httpMetadata?: { contentType?: string } },
  ): Promise<{ key: string; size: number }>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<{ key: string; size: number; customMetadata?: Record<string, string> } | null>;
  delete(key: string | string[]): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; uploadedMs: number }>;
  }>;
}

/**
 * Wraps Cloudflare Durable Object `ctx.storage.sql` into `SqlStoragePort`.
 */
export function wrapCloudflareSql(sql: SqlStorage): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const cursor = sql.exec(query, ...bindings);
      return {
        toArray: () => cursor.toArray() as unknown as T[],
        one: () => cursor.one() as unknown as T,
      };
    },
  };
}

/**
 * Wraps Cloudflare `R2Bucket` into `ObjectStorePort`.
 */
export function wrapCloudflareR2(bucket: R2Bucket): ObjectStorePort {
  return {
    async put(key, value, options) {
      const obj = await bucket.put(key, value, {
        customMetadata: options?.customMetadata,
        httpMetadata: options?.httpMetadata,
      });
      return { key, size: obj?.size ?? byteLength(value) };
    },
    async get(key) {
      const obj = await bucket.get(key);
      if (!obj) return null;
      return {
        key: obj.key,
        size: obj.size,
        customMetadata: obj.customMetadata,
        text: () => obj.text(),
        arrayBuffer: () => obj.arrayBuffer(),
      };
    },
    async head(key) {
      const obj = await bucket.head(key);
      if (!obj) return null;
      return { key: obj.key, size: obj.size, customMetadata: obj.customMetadata };
    },
    async delete(key) {
      await bucket.delete(key);
    },
    async list(options) {
      const res = await bucket.list({ prefix: options?.prefix, limit: options?.limit });
      return {
        objects: res.objects.map((o) => ({
          key: o.key,
          size: o.size,
          uploadedMs: o.uploaded.getTime(),
        })),
      };
    },
  };
}

/**
 * Deterministic in-memory ObjectStorePort for tests and local runtime.
 */
export class InMemoryObjectStore implements ObjectStorePort {
  readonly #store = new Map<
    string,
    { bytes: Uint8Array; customMetadata?: Record<string, string>; uploadedMs: number }
  >();
  #failNextPutReason: string | null = null;

  failNextPut(reason: string): void {
    this.#failNextPutReason = reason;
  }

  async put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    options?: { customMetadata?: Record<string, string> },
  ): Promise<{ key: string; size: number }> {
    if (this.#failNextPutReason !== null) {
      const reason = this.#failNextPutReason;
      this.#failNextPutReason = null;
      throw new Error(reason);
    }
    const bytes = toUint8Array(value);
    this.#store.set(key, {
      bytes,
      customMetadata: options?.customMetadata,
      uploadedMs: Date.now(),
    });
    return { key, size: bytes.byteLength };
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.#store.get(key);
    if (!entry) return null;
    const copy = entry.bytes.slice();
    return {
      key,
      size: copy.byteLength,
      customMetadata: entry.customMetadata,
      text: async () => new TextDecoder().decode(copy),
      arrayBuffer: async () => copy.buffer,
    };
  }

  async head(key: string) {
    const entry = this.#store.get(key);
    if (!entry) return null;
    return { key, size: entry.bytes.byteLength, customMetadata: entry.customMetadata };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      this.#store.delete(key);
    }
  }

  async list(options?: { prefix?: string; limit?: number }) {
    const prefix = options?.prefix ?? "";
    const results: Array<{ key: string; size: number; uploadedMs: number }> = [];
    for (const [key, entry] of this.#store.entries()) {
      if (key.startsWith(prefix)) {
        results.push({ key, size: entry.bytes.byteLength, uploadedMs: entry.uploadedMs });
      }
    }
    results.sort((a, b) => a.key.localeCompare(b.key));
    return {
      objects: options?.limit ? results.slice(0, options.limit) : results,
    };
  }
}

function toUint8Array(value: string | ArrayBuffer | Uint8Array): Uint8Array {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value.slice();
  return new Uint8Array(value.slice(0));
}

function byteLength(value: string | ArrayBuffer | Uint8Array): number {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  return value.byteLength;
}
