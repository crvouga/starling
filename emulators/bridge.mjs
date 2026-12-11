#!/usr/bin/env node
/**
 * Reach emulators.starling.codes from software that cannot send its headers.
 *
 *   EMULATOR_KEY=<your key> node bridge.mjs postgres=5432 redis=6379 stripe=4010
 *
 * Each <emulator>=<port> listens on 127.0.0.1 (HOST changes that). Postgres and Redis carry TCP;
 * anything else is an HTTP proxy. Node 22 or later, no dependencies.
 */
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const { EMULATOR_KEY: key, EMULATOR_ORIGIN: origin = "https://emulators.starling.codes", HOST: host = "127.0.0.1" } = process.env;
const TCP = new Set(["postgres", "redis"]);
/** Pause a client that sends faster than the network takes it. */
const HIGH_WATER_BYTES = 4 * 1024 * 1024;

const targets = process.argv.slice(2).map((arg) => arg.split("="));
if (!key || targets.length === 0 || targets.some(([name, port]) => !name || !/^\d+$/.test(port ?? ""))) {
  console.error("usage: EMULATOR_KEY=<your key> node bridge.mjs <emulator>=<port> ...");
  process.exit(1);
}

const identify = (name) => ({ "x-emulator": name, "x-emulator-key": key });

function tcp(name) {
  return createTcpServer((client) => {
    client.setNoDelay(true);
    const socket = new WebSocket(origin.replace(/^http/, "ws"), { headers: identify(name) });
    socket.binaryType = "arraybuffer";
    let waiting = [];
    const send = (bytes) => {
      socket.send(bytes);
      if (socket.bufferedAmount < HIGH_WATER_BYTES) return;
      client.pause();
      const timer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount >= HIGH_WATER_BYTES) return;
        clearInterval(timer);
        client.resume();
      }, 10);
    };
    client.on("data", (bytes) => (waiting ? waiting.push(bytes) : socket.readyState === WebSocket.OPEN && send(bytes)));
    client.on("error", () => {});
    client.on("close", () => socket.close());
    socket.onopen = () => {
      const early = waiting;
      waiting = undefined;
      for (const bytes of early) send(bytes);
      if (client.destroyed) socket.close();
    };
    socket.onmessage = ({ data }) => client.write(new Uint8Array(data));
    socket.onclose = () => client.end();
    socket.onerror = ({ message, error }) => {
      console.error(`${name}: ${message || error?.message || "could not connect"}`);
      client.destroy();
    };
  });
}

/** Headers that describe one hop, and the ones fetch works out for itself. */
const HOP = ["connection", "content-length", "expect", "host", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"];

function http(name) {
  return createHttpServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (!HOP.includes(req.rawHeaders[i].toLowerCase())) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
      }
      for (const [header, value] of Object.entries(identify(name))) headers.set(header, value);
      // Emulators print links to themselves; make them point here.
      headers.set("x-emulator-origin", `http://${req.headers.host ?? `${host}:${req.socket.localPort}`}`);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const answer = await fetch(origin + req.url, {
        method: req.method,
        headers,
        body: hasBody ? Readable.toWeb(req) : undefined,
        duplex: "half",
        redirect: "manual",
      });
      res.statusCode = answer.status;
      for (const [header, value] of answer.headers) {
        if (![...HOP, "content-encoding", "set-cookie", "content-security-policy"].includes(header)) res.setHeader(header, value);
      }
      const cookies = answer.headers.getSetCookie();
      if (cookies.length > 0) res.setHeader("set-cookie", cookies);
      if (answer.body) await pipeline(Readable.fromWeb(answer.body), res);
      else res.end();
    } catch (error) {
      console.error(`${name}: ${error.cause?.message ?? error.message}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  });
}

for (const [name, port] of targets) {
  const server = TCP.has(name) ? tcp(name) : http(name);
  server.on("error", (error) => {
    console.error(`${name}: ${error.message}`);
    process.exit(1);
  });
  server.listen(Number(port), host, () => console.log(`${name} on ${host}:${server.address().port}`));
}
