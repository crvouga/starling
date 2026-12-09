import type { ExecutionTarget, MachineAccess } from "../domain/compute.ts";
import type { ComputeHost } from "../worker/compute-host.ts";
import { CloudflareRawPort } from "./cloudflare.ts";
import { createExecutionPort } from "./execution-port.ts";
import { OpenSandboxRawPort } from "./opensandbox.ts";
import { ComputeUnavailableError, type ExecutionPort } from "./port.ts";

/** The narrow slice of the Worker environment compute connection needs. */
export interface ComputeEnv {
  /** Container-backed host Durable Object (managed Cloudflare Sandboxes). */
  readonly COMPUTE: DurableObjectNamespace<ComputeHost>;
  /** Cloudflare Access service token that lets the Worker through machine tunnels. */
  readonly MACHINES_ACCESS_CLIENT_ID?: string;
  readonly MACHINES_ACCESS_CLIENT_SECRET?: string;
  /** Digest-pinned runtime image that user machines pull; required to use own machines. */
  readonly RUNTIME_IMAGE_REF?: string;
}

/** Returns the one canonical execution interface for whichever backend the lease targets. */
export function connectCompute(env: ComputeEnv, target: ExecutionTarget, access: MachineAccess | null): ExecutionPort {
  if (target.backend === "cloudflare") {
    return createExecutionPort(new CloudflareRawPort(env.COMPUTE.getByName(target.environmentId)));
  }
  if (!access) {
    throw new ComputeUnavailableError("No access credentials for the target machine", "UNAUTHORIZED");
  }
  if (!env.RUNTIME_IMAGE_REF) throw new Error("RUNTIME_IMAGE_REF is not configured");
  return createExecutionPort(
    new OpenSandboxRawPort({
      endpoint: access.endpoint,
      apiKey: access.apiKey,
      accessClientId: env.MACHINES_ACCESS_CLIENT_ID,
      accessClientSecret: env.MACHINES_ACCESS_CLIENT_SECRET,
      environmentId: target.environmentId,
      image: env.RUNTIME_IMAGE_REF,
    }),
  );
}
