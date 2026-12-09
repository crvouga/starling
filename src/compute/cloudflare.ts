import { ComputeUnavailableError, type EnvironmentSpec, type ExecOptions, type ExecResult, type RawExecutionPort } from "./port.ts";

export { ComputeHost, Outbound } from "../worker/compute-host.ts";

/** The RPC surface of the container-host Durable Object (`ComputeHost`). */
export interface ComputeHostStub {
  start(spec: EnvironmentSpec): Promise<void>;
  destroy(): Promise<void>;
  isRunning(): Promise<boolean>;
  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: Uint8Array): Promise<void>;
  fetchPort(port: number, request: Request): Promise<Response>;
}

/** Managed Cloudflare Sandbox backend: every primitive is one RPC to the container-host object. */
export class CloudflareRawPort implements RawExecutionPort {
  readonly backend = "cloudflare" as const;

  constructor(private readonly stub: ComputeHostStub) {}

  create(spec: EnvironmentSpec): Promise<void> {
    return this.#rpc(() => this.stub.start(spec));
  }

  destroy(): Promise<void> {
    return this.#rpc(() => this.stub.destroy());
  }

  isRunning(): Promise<boolean> {
    return this.#rpc(() => this.stub.isRunning());
  }

  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    return this.#rpc(() => this.stub.exec(argv, options));
  }

  readFile(path: string): Promise<Uint8Array> {
    return this.#rpc(() => this.stub.readFile(path));
  }

  writeFile(path: string, content: Uint8Array | string): Promise<void> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    return this.#rpc(() => this.stub.writeFile(path, bytes));
  }

  fetchPort(port: number, request: Request): Promise<Response> {
    return this.#rpc(() => this.stub.fetchPort(port, request));
  }

  /** Error subclasses lose their identity across Durable Object RPC; the name survives. */
  async #rpc<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof Error && error.name === "ComputeUnavailableError" && !(error instanceof ComputeUnavailableError)) {
        throw new ComputeUnavailableError(error.message, "ENVIRONMENT_GONE");
      }
      throw error;
    }
  }
}
