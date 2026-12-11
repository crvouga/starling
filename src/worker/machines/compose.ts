/**
 * Generates the per-machine Docker Compose file served once from `/enroll/:token`.
 *
 * Fail closed: every image must be digest-pinned, every secret must have a safe alphabet (so no
 * YAML/TOML escaping is ever needed), and resource limits must be explicit. The file contains
 * exactly two secrets: the tunnel token (cloudflared env) and the OpenSandbox API key (server
 * config). It never contains Cloudflare account credentials, GitHub tokens or storage credentials.
 */

export interface MachineImageRefs {
  /** `repo@sha256:<digest>` of the pinned `cloudflare/cloudflared` image. */
  readonly cloudflared: string;
  /** `repo@sha256:<digest>` of the pinned `opensandbox/server` image (umbrella releases are unsigned: the digest is the control). */
  readonly opensandbox: string;
  /** Pinned OpenSandbox execution daemon, injected into each sandbox by the server. */
  readonly execd: string;
  /** `repo@sha256:<digest>` of the cosign-signed Starling runtime image used for sandboxes. */
  readonly runtime: string;
}

export interface ServiceLimits {
  readonly cpus: number;
  /** Compose byte string, e.g. `256m`. */
  readonly memory: string;
  readonly pids: number;
}

export interface MachineLimits {
  readonly cloudflared: ServiceLimits;
  readonly opensandbox: ServiceLimits;
}

export const DEFAULT_MACHINE_LIMITS: MachineLimits = {
  cloudflared: { cpus: 0.5, memory: "256m", pids: 128 },
  opensandbox: { cpus: 1, memory: "1g", pids: 512 },
};

export class MachineComposeError extends Error {
  override readonly name = "MachineComposeError";
}

const DIGEST_REF = /^[a-z0-9][a-z0-9._\/:-]{0,200}@sha256:[0-9a-f]{64}$/;
const TUNNEL_TOKEN = /^[A-Za-z0-9_=+/.-]{20,4096}$/;
const API_KEY = /^[A-Za-z0-9_-]{32,256}$/;
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MEMORY = /^[1-9][0-9]*[mg]$/;

export function isDigestPinnedRef(ref: unknown): ref is string {
  return typeof ref === "string" && DIGEST_REF.test(ref);
}

export function assertImageRefs(refs: MachineImageRefs): void {
  for (const key of ["cloudflared", "opensandbox", "execd", "runtime"] as const) {
    if (!isDigestPinnedRef(refs[key])) {
      throw new MachineComposeError(
        `Refusing to generate machine config: ${key} image must be pinned as repo@sha256:<64 hex>.`,
      );
    }
  }
}

function assertLimits(name: string, l: ServiceLimits): void {
  if (!(l.cpus > 0 && l.cpus <= 64) || !MEMORY.test(l.memory) || !Number.isInteger(l.pids) || l.pids < 1) {
    throw new MachineComposeError(`Refusing to generate machine config: invalid resource limits for ${name}.`);
  }
}

const q = (value: string | number): string => JSON.stringify(value);

export interface MachineComposeInput {
  readonly tunnelToken: string;
  readonly apiKey: string;
  readonly endpointHostname: string;
  readonly imageRefs: MachineImageRefs;
  readonly limits?: MachineLimits;
}

export function generateMachineCompose(input: MachineComposeInput): string {
  const limits = input.limits ?? DEFAULT_MACHINE_LIMITS;
  assertImageRefs(input.imageRefs);
  assertLimits("cloudflared", limits.cloudflared);
  assertLimits("opensandbox", limits.opensandbox);
  if (!TUNNEL_TOKEN.test(input.tunnelToken)) throw new MachineComposeError("Invalid tunnel token format.");
  if (!API_KEY.test(input.apiKey)) throw new MachineComposeError("Invalid OpenSandbox API key format.");
  if (!HOSTNAME.test(input.endpointHostname)) throw new MachineComposeError("Invalid endpoint hostname.");
  const { cloudflared, opensandbox, execd, runtime } = input.imageRefs;
  const sandboxNetwork = `starling-${input.endpointHostname.split(".")[0]}-sandboxes`;
  const cf = limits.cloudflared;
  const os = limits.opensandbox;

  return `# Starling machine ${input.endpointHostname}
# Generated once for this machine. Contains two secrets (tunnel token, OpenSandbox API key):
# do not share or commit this file. Stop everything with: docker compose -p starling-machine down
# Requires Docker Compose >= 2.23.1 (inline \`configs.content\`).
name: starling-machine

services:
  # Outbound-only connector. It reaches the OpenSandbox server over the internal network and
  # has NO access to the Docker socket. Nothing is published on any host port.
  cloudflared:
    image: ${q(cloudflared)}
    command: ["tunnel", "--no-autoupdate", "run"]
    environment:
      TUNNEL_TOKEN: ${q(input.tunnelToken)}
    labels:
      io.starling.endpoint: ${q(input.endpointHostname)}
    read_only: true
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    cpus: ${cf.cpus}
    mem_limit: ${q(cf.memory)}
    pids_limit: ${cf.pids}
    restart: unless-stopped
    networks: [edge, backend]

  # Sandbox control plane. SECURITY: mounting the Docker socket gives this container
  # root-equivalent control of the host (a ":ro" socket mount does not restrict the Docker API,
  # so it is omitted). Mitigate with rootless Docker and/or a gVisor/Kata runtime; see docs/MACHINES.md.
  opensandbox:
    image: ${q(opensandbox)}
    depends_on:
      execd-image:
        condition: service_completed_successfully
      runtime-image:
        condition: service_completed_successfully
    environment:
      SANDBOX_CONFIG_PATH: "/etc/opensandbox/config.toml"
    configs:
      - source: opensandbox_config
        target: /etc/opensandbox/config.toml
    volumes:
      - opensandbox-state:/var/lib/opensandbox
      - /var/run/docker.sock:/var/run/docker.sock
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    cpus: ${os.cpus}
    mem_limit: ${q(os.memory)}
    pids_limit: ${os.pids}
    restart: unless-stopped
    networks: [backend, sandboxes]

  # One-shot: makes \`docker compose up\` pull the digest-pinned, cosign-signed runtime image so
  # the first sandbox does not wait on a download. Exits immediately.
  runtime-image:
    image: ${q(runtime)}
    entrypoint: ["/bin/true"]
    network_mode: none
    read_only: true
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    cpus: 1
    mem_limit: "64m"
    pids_limit: 32
    restart: "no"

  # OpenSandbox requires this separate image to inject its execution daemon into each sandbox.
  execd-image:
    image: ${q(execd)}
    entrypoint: ["/bin/true"]
    network_mode: none
    read_only: true
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    cpus: 1
    mem_limit: "64m"
    pids_limit: 32
    restart: "no"

networks:
  edge: {}
  backend:
    internal: true
  # The lifecycle server proxies directly to sibling sandbox IPs on this network.
  # A per-machine name avoids collisions between multiple Compose projects on one host.
  sandboxes:
    name: ${q(sandboxNetwork)}

volumes:
  opensandbox-state: {}

configs:
  opensandbox_config:
    content: |
      # Exposed only through the Cloudflare Tunnel (ingress -> http://opensandbox:8080).
      [server]
      host = "0.0.0.0"
      port = 8080
      api_key = ${q(input.apiKey)}

      [runtime]
      type = "docker"
      execd_image = ${q(execd)}

      # Sandbox containers are siblings on the host Docker daemon. Defaults enforced here;
      # per-sandbox cpu/memory/disk come from Starling's environment spec on each create.
      [docker]
      network_mode = ${q(sandboxNetwork)}
      drop_capabilities = ["AUDIT_WRITE", "MKNOD", "NET_ADMIN", "NET_RAW", "SYS_ADMIN", "SYS_MODULE", "SYS_PTRACE", "SYS_TIME", "SYS_TTY_CONFIG"]
      no_new_privileges = true
      pids_limit = 512
      # Published sandbox ports must stay on loopback; they are never exposed through the tunnel.
      publish_host = "127.0.0.1"

      [proxy]
      resolve_internal = true

      [ingress]
      mode = "direct"

      # Default sandbox image (signed, digest-pinned): ${runtime}
`;
}
