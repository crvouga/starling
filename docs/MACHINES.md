# Own machines (Settings -> Compute)

Run sandboxes on your own computer or server instead of managed cloud compute. Any host with Docker and Docker Compose works (Linux, macOS, Windows with WSL2; amd64 or arm64). There is nothing to install except what the command pulls.

## Connect a machine

1. Settings -> Compute -> **Connect Machine**, give it a name.
2. Copy the generated command and run it on the machine:

   ```bash
   curl -fsSL --proto '=https' --tlsv1.2 'https://starling.codes/enroll/<token>' | docker compose -f - up -d
   ```

3. Wait for the machine to show **Online** (usually under a minute).

The command is valid for 15 minutes and works once. If it fails or expires, generate a new one. Requires Docker Compose 2.23.1 or newer.

## What runs on the machine

Four containers in the Compose project `starling-machine`, all with explicit CPU/memory/process limits, dropped capabilities and `no-new-privileges`:

- `cloudflared`: an outbound-only Cloudflare Tunnel connector. No inbound ports are opened and nothing is published on the host.
- `opensandbox`: the OpenSandbox server that creates and manages sandbox containers, protected by a per-machine API key. Only this server is reachable through the tunnel, and only by Starling (Cloudflare Access service-token authentication plus the API key).
- `runtime-image`: exits immediately; it pre-pulls the signed, digest-pinned Starling runtime image.
- `execd-image`: exits immediately; it pre-pulls the pinned OpenSandbox execution daemon required to start sandboxes. The server starts after both image checks complete.

All images are pinned by digest. Sandboxes run as sibling containers on your Docker daemon, with published ports bound to `127.0.0.1` only. The lifecycle server and sandbox containers share a per-machine Docker network for direct proxying. Only you (the owning user) can have work scheduled on your machine.

## What is never on the machine

- GitHub tokens (they stay with the control plane; repository access is brokered server-side through the `github_*` tools. Managed Cloudflare sandboxes additionally get the user's credential injected on outbound GitHub HTTPS so plain `git` and `gh` work; own machines have no such egress proxy, so `git`/`gh` cannot authenticate there and the `github_*` tools remain the way to reach GitHub)
- Cloudflare account credentials (the tunnel token can only run that one tunnel)
- Storage (R2) credentials; checkpoints are moved through the control plane
- Other users' data or workloads

The machine holds exactly two secrets, both in the generated file/containers: its tunnel token and its OpenSandbox API key. Do not share or commit that file.

## Stop or revoke

- Locally: `docker compose -p starling-machine down` (add `-v` to also delete OpenSandbox state). The machine shows **Offline** and work moves back to cloud compute if your preference allows it.
- In Starling: Settings -> Compute -> machine -> **Revoke**. This disconnects the tunnel, deletes the tunnel and its DNS record, deletes the machine's secrets in Starling, and stops any running work there. A revoked machine cannot be re-enrolled; connect a new one.

## Important: the Docker socket

OpenSandbox needs the Docker socket to create sandboxes, which is **root-equivalent access to the host**. Treat the machine as dedicated to Starling sandboxes, and harden it:

- Use **rootless Docker** so a compromise is limited to an unprivileged user.
- Use a stronger sandbox runtime such as **gVisor** or **Kata Containers** (OpenSandbox `[secure_runtime]`). Note gVisor conflicts with OpenSandbox network policies.
- Keep the host patched and do not run other sensitive workloads on the same Docker daemon.

## Validate an image update

With a running machine, set `OPENSANDBOX_ENDPOINT`, `OPENSANDBOX_API_KEY`, `RUNTIME_IMAGE_REF`, and (when behind Access) `MACHINES_ACCESS_CLIENT_ID` / `MACHINES_ACCESS_CLIENT_SECRET` in your environment, then run:

```sh
node scripts/validate-opensandbox.ts
```

This opt-in check uses real temporary sandboxes to verify startup, command arguments, file transfers, process and HTTP proxy behavior, and checkpoint recovery onto a fresh sandbox. It destroys its sandboxes on exit and bounds their lifetime to ten minutes. Its checkpoint object store is in memory; deployed R2 must be validated separately. See the [live validation record](WORKSPACE_AUDIT.md#live-service-validation) for the tested digests and remaining infrastructure blockers.
