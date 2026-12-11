import { DurableObject } from "cloudflare:workers";
import { openEngine, type ByteStreams, type Engine, type State } from "./engines.ts";
import { guardOutbound } from "./outbound.ts";
import { problem, type Env } from "./worker.ts";

guardOutbound();

const LEASE_MS = 10 * 60_000;
const SOCKET_IDLE_MS = 30 * 60_000;
const SOCKET_SWEEP_MS = 60_000;
const MAX_SOCKETS = 64;
/** Longest an emulator may take to start answering, whatever latency it was told to simulate. */
const ANSWER_MS = 60_000;
/** Compressed; about what a 128 MB isolate can hold open. */
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const SAVE_AFTER_MS = 1_000;
const HOUR_MS = 3_600_000;

interface Client {
  readonly socket: WebSocket;
  usedAt: number;
}

/** One emulator belonging to one key. Runs in memory; saves itself to SQLite shortly after use. */
export class Emulator extends DurableObject<Env> {
  #engine: Promise<Engine> | undefined;
  #clients = new Set<Client>();
  #caller = "";
  #sweep: ReturnType<typeof setInterval> | undefined;
  #usedAt = 0;
  #expiryMovedAt = 0;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #saving: Promise<void> = Promise.resolve();
  #saveCostMs = 0;
  #savedDigest = "";
  #full = false;

  override async fetch(incoming: Request): Promise<Response> {
    const name = incoming.headers.get("x-emulator") ?? "";
    this.#caller = incoming.headers.get("x-emulator-caller") ?? "";
    if (!(await this.#leased())) {
      return problem(429, "The free daily allowance is used up. It resets at midnight UTC.", { "retry-after": "3600" });
    }
    await this.#used();

    let engine: Engine;
    try {
      engine = await (this.#engine ??= this.#open(name));
    } catch (error) {
      this.#engine = undefined;
      console.error(`could not open ${name}`, error);
      return problem(500, `The ${name} emulator did not start.`);
    }

    const request = asEmulatorSees(incoming);
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return this.#connect(name, engine);
    const { pathname } = new URL(request.url);
    if (this.#full && !pathname.startsWith("/__admin/")) return this.#tooLarge();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<Response>((resolve) => {
        timer = setTimeout(() => resolve(problem(504, "The emulator did not answer within 60 seconds.")), ANSWER_MS);
      });
      return await Promise.race([engine.fetch(request), late]);
    } catch (error) {
      // How an emulator asked to drop the connection does it in process.
      return problem(502, `The emulator dropped the connection: ${error instanceof Error ? error.message : error}`);
    } finally {
      // A timer left running would keep the object awake, and billed.
      clearTimeout(timer);
      this.#saveSoon();
    }
  }

  override async alarm(): Promise<void> {
    if (Date.now() - this.#usedAt < this.#idleMs() || this.#clients.size > 0) return this.#used();
    await this.ctx.storage.deleteAll();
    this.ctx.abort("expired");
  }

  #idleMs(): number {
    return Number(this.env.IDLE_DAYS) * 24 * HOUR_MS;
  }

  /** Put off expiry. Once an hour is precise enough, and a write costs money. */
  async #used(): Promise<void> {
    this.#usedAt = Date.now();
    if (this.#usedAt - this.#expiryMovedAt < HOUR_MS) return;
    this.#expiryMovedAt = this.#usedAt;
    await this.ctx.storage.setAlarm(this.#usedAt + this.#idleMs());
  }

  async #leased(): Promise<boolean> {
    if ((this.ctx.storage.kv.get<number>("leasedUntil") ?? 0) > Date.now()) return true;
    if (!(await this.env.BUDGET.getByName("budget").lease(this.#caller))) return false;
    this.ctx.storage.kv.put("leasedUntil", Date.now() + LEASE_MS);
    return true;
  }

  // --- Wire protocols -------------------------------------------------------

  #connect(name: string, engine: Engine): Response {
    if (!engine.accept) return problem(400, `${name} is an HTTP emulator; it does not take WebSockets.`);
    if (this.#full) return this.#tooLarge();
    if (this.#clients.size >= MAX_SOCKETS) return problem(429, `At most ${MAX_SOCKETS} connections at once.`);
    const { 0: theirs, 1: ours } = new WebSocketPair();
    ours.accept();
    ours.binaryType = "arraybuffer";
    const client: Client = { socket: ours, usedAt: Date.now() };
    this.#clients.add(client);
    this.#sweep ??= setInterval(() => this.ctx.waitUntil(this.#sweepClients()), SOCKET_SWEEP_MS);

    const served = engine.accept(
      streams(ours, () => {
        client.usedAt = this.#usedAt = Date.now();
        this.#saveSoon();
      }),
    );
    void served
      .catch((error: unknown) => console.error(`${name} connection failed`, error))
      .finally(() => {
        this.#clients.delete(client);
        close(ours, 1000, "");
        this.#saveSoon();
        if (this.#clients.size > 0) return;
        clearInterval(this.#sweep);
        this.#sweep = undefined;
      });
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /** An open socket is billed for as long as it stays open. */
  async #sweepClients(): Promise<void> {
    const leased = await this.#leased();
    for (const { socket, usedAt } of this.#clients) {
      if (!leased) close(socket, 1013, "the free daily allowance is used up");
      else if (Date.now() - usedAt > SOCKET_IDLE_MS) close(socket, 1001, "idle");
    }
  }

  // --- State ----------------------------------------------------------------

  async #open(name: string): Promise<Engine> {
    const saved = await this.#load();
    try {
      return await openEngine(name, saved);
    } catch (error) {
      if (saved.size === 0) throw error;
      // Usually a newer emulator that cannot read what an older one saved. Better empty than stuck.
      console.error(`could not restore ${name}; starting it empty`, error);
      return openEngine(name, new Map());
    }
  }

  /** Saving rewrites everything, so a large emulator does it less often: about 5% of its time. */
  #saveSoon(): void {
    this.#saveTimer ??= setTimeout(
      () => {
        this.#saveTimer = undefined;
        this.#saving = this.#saving.then(() => this.#save()).catch((error: unknown) => console.error("save failed", error));
        this.ctx.waitUntil(this.#saving);
      },
      Math.max(SAVE_AFTER_MS, this.#saveCostMs * 20),
    );
  }

  async #save(): Promise<void> {
    const engine = await this.#engine;
    if (!engine) return;
    const startedAt = Date.now();
    const state = engine.save();
    const packed: [name: string, bytes: Uint8Array][] = [];
    for (const [name, bytes] of state) packed.push([name, await gzip(bytes)]);
    this.#saveCostMs = Date.now() - startedAt;

    const total = packed.reduce((sum, [, bytes]) => sum + bytes.length, 0);
    this.#full = total > MAX_STATE_BYTES;
    if (this.#full) {
      for (const { socket } of this.#clients) close(socket, 1009, "the emulator holds too much state");
      return;
    }
    const digest = JSON.stringify(await Promise.all(packed.map(async ([name, bytes]) => [name, await sha256(bytes)])));
    if (digest === this.#savedDigest) return;
    this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      sql.exec("CREATE TABLE IF NOT EXISTS state (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))");
      sql.exec("DELETE FROM state");
      for (const [name, bytes] of packed) {
        for (let part = 0; part * CHUNK_BYTES < bytes.length; part++) {
          const chunk = bytes.slice(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES);
          sql.exec("INSERT INTO state VALUES (?, ?, ?)", name, part, chunk.buffer);
        }
      }
    });
    this.#savedDigest = digest;
  }

  async #load(): Promise<State> {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS state (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))");
    const parts = new Map<string, ArrayBuffer[]>();
    for (const row of sql.exec<{ name: string; bytes: ArrayBuffer }>("SELECT name, bytes FROM state ORDER BY name, part")) {
      parts.set(row.name, [...(parts.get(row.name) ?? []), row.bytes]);
    }
    const state: State = new Map();
    for (const [name, chunks] of parts) state.set(name, await gunzip(chunks));
    return state;
  }

  #tooLarge(): Response {
    return problem(
      507,
      `This emulator holds more than ${MAX_STATE_BYTES / 1024 / 1024} MB of compressed state. POST /__admin/reset to empty it.`,
    );
  }
}

/** Drop what the service added, and let a proxy such as bridge.mjs say where it is being reached. */
function asEmulatorSees(incoming: Request): Request {
  const url = new URL(incoming.url);
  const headers = new Headers(incoming.headers);
  const origin = headers.get("x-emulator-origin");
  if (origin && URL.canParse(origin)) {
    const { protocol, host } = new URL(origin);
    if (protocol === "http:" || protocol === "https:") {
      url.protocol = protocol;
      url.host = host;
      if (!new URL(origin).port) url.port = "";
    }
  }
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-emulator") || name.startsWith("cf-") || name.startsWith("x-forwarded-") || name === "x-real-ip") {
      headers.delete(name);
    }
  }
  headers.set("host", url.host);
  return new Request(url, new Request(incoming, { headers, redirect: "manual" }));
}

function streams(socket: WebSocket, onBytes: () => void): ByteStreams {
  let open = true;
  return {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        const end = () => {
          if (open) controller.close();
          open = false;
        };
        socket.addEventListener("message", ({ data }) => {
          if (!open) return;
          onBytes();
          controller.enqueue(typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer));
        });
        socket.addEventListener("close", end);
        socket.addEventListener("error", end);
      },
      cancel() {
        open = false;
        close(socket, 1000, "");
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write: (bytes) => socket.send(bytes),
      close: () => close(socket, 1000, ""),
      abort: () => close(socket, 1011, "the emulator closed the connection"),
    }),
  };
}

function close(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)).toHex();
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

async function gunzip(chunks: ArrayBuffer[]): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob(chunks).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}
