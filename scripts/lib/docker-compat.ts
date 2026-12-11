/**
 * A Docker API socket in front of the real one, so Wrangler's local containers can start on hosts
 * that set `net.ipv4.conf.all.src_valid_mark=1` (Tailscale and WireGuard's wg-quick both do).
 *
 * workerd runs every container behind an egress sidecar (`cloudflare/proxy-everything`) that
 * TPROXYs traffic and routes packets marked 0x1 through a `local default dev lo` table. Docker gives
 * new network namespaces the host's `conf.all` IPv4 settings, so the sidecar inherits
 * `src_valid_mark=1`; reverse-path filtering then looks up the source of each marked inbound packet
 * in that table, finds a local route and drops the packet as martian. The sidecar's ingress never
 * completes a TCP handshake (sockets sit in SYN-RECV), workerd's `PUT /egress` times out ten times
 * ("overloaded: operation timed out"), and the agent sees "Sandbox container did not become ready".
 *
 * This forwards everything to the real Docker socket untouched, except that creating a sidecar
 * also sets `src_valid_mark=0` in its namespace (the application container joins that namespace).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";

const CREATE = /^\/(?:v[\d.]+\/)?containers\/create(?:\?|$)/;
const SIDECAR_IMAGE = "cloudflare/proxy-everything";
const SYSCTL = "net.ipv4.conf.all.src_valid_mark";

/** The Docker socket the CLI uses (honours DOCKER_HOST and the current context). Null if it is not a unix socket. */
export function dockerSocketPath(): string | null {
  const host =
    process.env.DOCKER_HOST ??
    spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8" }).stdout.trim();
  if (!host) return "/var/run/docker.sock";
  return host.startsWith("unix://") ? host.slice("unix://".length) : null;
}

/** True when this host's IPv4 settings would leave workerd's egress sidecar dropping its own traffic. */
export function needsDockerCompat(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return readFileSync(`/proc/sys/${SYSCTL.replaceAll(".", "/")}`, "utf8").trim() === "1";
  } catch {
    return false;
  }
}

/** A container-create body with the sidecar's namespace fix added; anything else comes back unchanged. */
export function withSidecarSysctls(body: unknown): unknown {
  if (typeof body !== "object" || body === null) return body;
  const create = body as { Image?: unknown; HostConfig?: { Sysctls?: Record<string, string> } };
  if (typeof create.Image !== "string" || !create.Image.startsWith(SIDECAR_IMAGE)) return body;
  const hostConfig = create.HostConfig ?? {};
  return { ...create, HostConfig: { ...hostConfig, Sysctls: { ...hostConfig.Sysctls, [SYSCTL]: "0" } } };
}

export interface DockerCompatSocket {
  readonly path: string;
  close(): void;
}

/** Serves the compatibility socket at `path`, forwarding to the Docker socket at `upstream`. */
export function startDockerCompat(path: string, upstream: string): Promise<DockerCompatSocket> {
  rmSync(path, { force: true });
  const server = http.createServer((req, res) => {
    const send = (body?: Buffer) => {
      const headers = { ...req.headers };
      if (body) {
        delete headers["transfer-encoding"];
        headers["content-length"] = String(body.length);
      }
      const forward = http.request({ socketPath: upstream, method: req.method, path: req.url, headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
        answer.pipe(res);
      });
      forward.on("error", (error) => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: `Docker compatibility socket: ${error.message}` }));
      });
      if (body) forward.end(body);
      else req.pipe(forward);
    };

    if (req.method !== "POST" || !CREATE.test(req.url ?? "")) {
      send();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      try {
        body = Buffer.from(JSON.stringify(withSidecarSysctls(JSON.parse(body.toString("utf8")))));
      } catch {
        // Not JSON after all: hand it on as it came.
      }
      send(body);
    });
  });

  // `exec` / `attach` switch the connection to a raw stream: pass the bytes through both ways.
  server.on("upgrade", (req, client: net.Socket, head: Buffer) => {
    const docker = net.connect(upstream);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    docker.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) docker.write(head);
    docker.pipe(client);
    // Newer Node parses the request's own body (exec start's JSON) into `req` rather than `head`;
    // it has to reach Docker before the stream that follows it.
    const bodyPending = head.length === 0 && Number(req.headers["content-length"] ?? 0) > 0;
    if (bodyPending) {
      req.on("data", (chunk: Buffer) => docker.write(chunk));
      req.once("end", () => client.pipe(docker));
    } else {
      client.pipe(docker);
    }
    const end = () => {
      docker.destroy();
      client.destroy();
    };
    docker.on("error", end);
    client.on("error", end);
  });
  server.keepAliveTimeout = 0;
  server.headersTimeout = 0;
  server.requestTimeout = 0;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () =>
      resolve({
        path,
        close: () => {
          server.close();
          server.closeAllConnections();
          rmSync(path, { force: true });
        },
      }),
    );
  });
}
