import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export interface WebSocketPeer {
  send(text: string): void;
  close(code?: number): void;
}

export interface WebSocketHandlers {
  onMessage(text: string): void;
  onClose(): void;
}

/**
 * Minimal RFC 6455 server endpoint (text frames only): enough for the sync protocol in local
 * development, without a dependency. Handles fragmentation, ping/pong, close, 16/64-bit lengths.
 */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  makeHandlers: (peer: WebSocketPeer) => WebSocketHandlers,
): void {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"),
  );

  let closed = false;
  const frame = (opcode: number, payload: Buffer): Buffer => {
    const n = payload.length;
    const header = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65_536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : (() => {
      const h = Buffer.alloc(10);
      h[0] = 0x80 | opcode;
      h[1] = 127;
      h.writeBigUInt64BE(BigInt(n), 2);
      return h;
    })();
    return Buffer.concat([header, payload]);
  };
  const peer: WebSocketPeer = {
    send: (text) => {
      if (!closed) socket.write(frame(0x1, Buffer.from(text)));
    },
    close: (code = 1000) => {
      if (closed) return;
      closed = true;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code);
      socket.end(frame(0x8, payload));
    },
  };
  const handlers = makeHandlers(peer);
  let notified = false;
  const finish = () => {
    closed = true;
    if (notified) return;
    notified = true;
    handlers.onClose();
  };

  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;

  const drain = () => {
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0]! & 0x80) !== 0;
      const opcode = buffer[0]! & 0x0f;
      const masked = (buffer[1]! & 0x80) !== 0;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return peer.close(1009);
        length = Number(big);
        offset = 10;
      }
      if (!masked) return peer.close(1002); // clients MUST mask
      if (length > MAX_MESSAGE_BYTES) return peer.close(1009);
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      buffer = buffer.subarray(offset + 4 + length);

      if (opcode === 0x8) return peer.close(1000);
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
      } else if (opcode === 0x1 || opcode === 0x0) {
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_MESSAGE_BYTES) return peer.close(1009);
        if (fin) {
          const text = Buffer.concat(fragments).toString("utf8");
          fragments = [];
          fragmentBytes = 0;
          handlers.onMessage(text);
        }
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.on("close", finish);
  socket.on("error", () => socket.destroy());
  if (buffer.length > 0) drain();
}
