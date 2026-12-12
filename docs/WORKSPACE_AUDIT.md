# Agentic workspace audit

Reviewed December 11, 2026. Scope: product navigation, conversation and agent controls, resource actions, sync and recovery, GitHub tools, execution and persistence, authorization boundaries, and verification/deployment coverage.

Threads form a tree on the left. Chat shows the selected thread’s events in the center. Resources and their tabs open on the right. Desktop keeps all three visible and small screens use drawers.

A resource has an identity and relationships. The workspace query projects addressable items from existing stores, including threads, messages, models, files and services. Actions validate input and authority at execution. The feed derives events from loaded thread records and live progress. Views expose actions through shared controls, A2UI and specialized editors. Parallel agents work in related child threads.

## Gaps closed in this change

| Gap | Result |
| --- | --- |
| Opening a resource displaced the conversation. | The Resources pane owns the tab strip, viewers and editors. Desktop resizing reserves room for Chat. Mobile viewers have a return to Chat control. |
| Published results could be hard to find after a run. | Chat links saved uploads to the producing reply and Resources keeps the files after compute shuts down. |
| Sheet edits required sharing credentials with scripts. | A broker holds the encrypted grant, enforces the range and verifies approved saved scripts. The local walkthrough uses a simulated sheet. |
| Internal resource views only showed raw metadata. | Attached text files now show their contents; workspace views show the last 20 saved command results, including while compute is asleep. Reads are bounded, escaped, and confined to the owning workspace. |
| No searchable resource index in the main workspace. | A permanent Resources tab filters the thread's resources. Resource actions return to the conversation or prefill its composer. |
| Unavailable thread links looked like a new conversation. | Missing/inaccessible threads show an explicit state and cannot accept messages. |
| Refresh and native browser navigation lost the selected thread/view. | Thread and resource addresses restore the selected view. Native Back/Forward works; thread menus offer Copy thread link. Existing per-thread resource tab persistence is retained. |
| Reload discarded unfinished messages. | Drafts persist on the current device under the signed-in user's key. A storage failure is surfaced. Messages still use the durable SQLite mutation queue. |
| Sending could race replica startup. | Submission is disabled until sync is ready and the selected thread is loaded; keyboard and form submission share the guard. |
| Offline first-open could leave a conversation permanently unsynced. | Reconnection initializes its snapshot, including an empty revision-zero thread, and clears the stale error. A property test covers populated and empty threads. |
| Network/bootstrap errors were unclear or unhandled. | Startup failures expose Reconnect. The workspace reports offline/reconnecting state and queued changes; conversation sync failures are visible. |
| Failed/stopped work had no direct continuation action. | Continue work submits a fresh instruction to inspect the workspace and last error, preserve completed work, and verify existing external changes before trying again. |
| Resource action failures could become unhandled rejections. | Action menus and fallback views report failures; direct resource mutations are awaited. |
| Issue inspection only searched the latest issue-list page. | The agent retrieves the requested issue directly by number, rejects invalid numbers, and identifies PRs requested as issues. |
| Browser behavior was not part of the required CI gate. | CI installs Chromium and runs the desktop/mobile browser suite, retaining failure artifacts. |

## Existing capabilities checked

These are existing implementations, not new features claimed by this change. The audit reviewed their integration and ran the repository's relevant tests.

| Workflow | Implementation and coverage |
| --- | --- |
| Start, observe, and steer work | Streaming conversation, tool timeline, queue/steer/stop controls, approval cards, A2UI responses, generated titles and title regeneration. `conversation.spec.ts`, `thread-titles.spec.ts`, `workers-ai-agent.test.ts`, `a2ui.test.ts`. |
| Delegate and return results | Child threads, parent navigation, results delivered to the parent, concurrency enforcement. `sub-agents.test.ts`, `scheduling.property.test.ts`. |
| Execute and preserve work | Lazy isolated sandboxes, managed/own-machine compute, lease fencing, file and command tools, checkpoints including uncommitted Git work, recovery after interrupted runs. `compute-checkpoint.test.ts`, `compute-host.test.ts`, `compute-opensandbox.test.ts`, `recovery.test.ts`. |
| Work with repositories and PRs | Repository/branch/issue/PR resources; create, inspect, resolve, merge and monitoring instructions; webhook-driven resource state and lifecycle updates. `agent-tools.test.ts`, `resource-actions.test.ts`, `pr-merge.test.ts`, `github-issue-inspect.test.ts`. |
| Inspect deliverables | One sandboxed resource viewer, explicit fallback for sites that refuse framing, authenticated artifacts, isolated signed previews, emulator resources. `resource-viewer.test.ts`, `viewer-tabs.test.ts`, `workspace-files.test.ts`, `previews.test.ts`, `viewer.spec.ts`. |
| Keep work across disconnects | SQLite replica, durable optimistic mutation queue, idempotent commands, per-source snapshots/revisions, cross-object outbox and reconnect recovery. `sync-engine.test.ts`, `optimistic-sync.property.test.ts`, `recovery.test.ts`, `workspace-session.spec.ts`. |
| Bound access and spend | Tenant ownership, webhook signatures/replay protection, CSRF checks, preview ticket scope, secret redaction, GitHub authorization, inference/compute budgets. `security.test.ts`, `github-broker.test.ts`, `cost-limits.test.ts`. |
| Operate without extra chrome | Command palette, keyboard catalog, contextual actions, four derived thread statuses, snooze/settle/reactivate, responsive drawers. `keymap.test.ts`, `lifecycle.test.ts`, `keyboard.spec.ts`, `app.spec.ts`. |

## Validation and remaining boundaries

The current local suite covers architecture, TypeScript, unit tests, a production build, desktop Chromium and a touch-enabled mobile viewport. The review walkthrough uses scripted replies and a simulated Sheet. It verifies an uploaded diagram after reload, approval of a saved script, readback, a second run after reload and revocation. No live Google access was tested.

Workspace discovery loads up to 500 threads and 1,000 associations. Chat history reflects loaded records. References never grant access. The Sheets broker handles one scoped range per credential and requires a separate approval for every run. Other providers need their own access controls.

The live service follow-up below exercised Clerk, the existing GitHub OAuth grants, Workers AI, managed containers, R2 checkpoints, and a real Docker/OpenSandbox machine behind Cloudflare Access. The hostname follow-up below removes the preview TLS blocker using the existing Universal certificate. See [deployment limitations](DEPLOYMENT.md#7-limitations-read-before-enabling-own-machine-compute) for the remaining boundaries.

Browser-reserved shortcuts cannot all be intercepted by a web app. The shortcut catalog provides Alt alternatives for new/close/reopen tabs, and the visible controls remain available. Cross-origin frames handle their own keys. Sites that disallow framing open through an explicit external link and retain contextual resource actions.

Active sandbox file paths show up to 256 KiB of text. Publish files for persistent, specialized views including spreadsheets, Office text, PDFs and media. Sleeping file views explain how to resume work, while saved command output remains available without compute. Files are served as escaped text with a restrictive CSP and no-store caching, and are never executed as page content.

The build still reports its existing large-chunk and CSS sourcemap warnings. The browser suite also reports the existing HeroUI/React Aria PressResponder warning. These do not fail verification, but bundle splitting and that dependency warning remain polish opportunities.


## Earlier live service validation

Run December 11, 2026 (Phoenix; December 11 UTC). Staging was absent: its custom domain returned 522 and its workers.dev URL returned 404. Created the staging R2 bucket and deployed this checkout to `https://staging.starling.codes`, with its workers.dev fallback included in the allowed app origins. Production application code was not deployed over the existing main build.

| Check | Live result |
| --- | --- |
| Clerk authentication | Origin-bound Frontend API session tokens authenticate to production and staging; unauthenticated requests stay unauthenticated. Temporary sign-in-ticket sessions exercised the real Clerk service. Interactive GitHub consent was not repeated. |
| GitHub OAuth integration | Both environments retrieve the user's existing GitHub grant with all required scopes and list 30 repositories. |
| Durable sync | Authenticated user/thread snapshots, mutations, title regeneration, and the deployed user WebSocket connection succeed. |
| Workers AI and titles | The configured DeepSeek model completes real tool runs and generates “Live workspace validation and preview server”; regeneration produces “Live workspace validation and HTTP server.” |
| Managed compute | File write/read, shell execution, Node/git versions, background HTTP process, and curl verification succeed in deployed Cloudflare Containers. |
| Resource view | The authenticated file resource route renders the exact sandbox file contents. Starting a process with a port creates a preview resource; a real Clerk browser session opens it from the resource list, receives HTTP and WebSocket content in its workspace tab, and restores the view after reload. |
| R2 recovery | Explicit sleep writes a checkpoint. Resume restores the Git commit, tracked file, untracked `uncommitted.txt`, and process configuration on fresh compute. |
| Cold-restart cleanup | After a Durable Object code update, sleeping existing test workspaces releases their persisted leases. Preview requests while asleep return 503 without allocating compute. Validation threads are settled and final usage reports zero active cloud and own-machine sandboxes. |
| GitHub HTTPS egress | Node fetch, curl, git, and gh all pass with interception and credential injection through `host:443` after the environment fix. The other interception address spelling is not claimed as validated. Arbitrary non-GitHub HTTPS is not filtered by this interception configuration. |
| Machine enrollment | A temporary production machine creates a tunnel and DNS record, serves its one-use Compose configuration, and rejects a repeat fetch. After the Compose fixes, the deployed Worker's Verify call succeeds through the tunnel. Revocation reports `infraCleanup: complete`. |
| OpenSandbox runtime | On Docker 29.1.3 / Compose 2.40.3, the final generated configuration starts. Real lifecycle, multipart binary/empty file transfers, literal argv, environment values, nonzero exits, background processes, HTTP proxying, and checkpoint restore onto a separate sandbox pass. |
| Public WebSockets | Both own-machine (Worker → Access → Tunnel → OpenSandbox) and managed compute upgrade through the public signed preview hostname. Chromium receives the expected WebSocket message in a direct page and inside the IDE preview frame. Earlier checks also covered the direct OpenSandbox proxy and an authenticated probe Worker. |
| Public preview TLS | Single-level staging preview and machine hostnames complete TLS using the existing Universal certificate. Missing tickets return 401, signed URLs exchange for a host-only Secure/HttpOnly cookie, the ticket disappears from the URL, and a ticket used on another port returns 401. |
| Access bootstrap | After the token permissions were updated, staging service-token/application/policy creation succeeded. Repeat provisioning reused the token and saved secret and reconciled the existing policy. Production already has its own service token and matching Service Auth policy. Credentials are installed in staging, whose health endpoint reports `machines.ready: true`. |
| Protected machine execution | A real staging agent writes/reads a file, runs Node, and starts HTTP/WebSocket servers on the enrolled machine. Usage confirms own-machine execution with zero active cloud sandboxes. HTTP returns the expected body through the protected tunnel. |
| Own-machine R2 recovery | Explicit sleep checkpoints the Access-protected machine to R2 and releases its lease. A second run restores the file and HTTP/WebSocket process specifications. The hostname follow-up moves the workspace from the temporary own machine onto managed compute and verifies HTTP and WebSockets through the exact same public preview URL. |
| Machine authentication boundaries | Missing or incorrect Access service credentials return 403. Valid Access credentials without the OpenSandbox API key return 401. Both credentials together return 200. The temporary validation Worker also rejects requests without its independent validation credential. |

### Runtime fixes from live failures

- Add the required, digest-pinned `OPENSANDBOX_EXECD_IMAGE_REF` throughout setup, CI, Worker configuration, and Compose. Pre-pull both execution and runtime images before starting OpenSandbox. The repository variable is set for subsequent CI deployments.
- Put the server and sandbox siblings on a per-machine Docker network, allowing direct proxying while host-published sandbox ports remain on loopback.
- Upload OpenSandbox metadata as a multipart file part; its live daemon rejected a plain text field with `INVALID_FILE_METADATA`. The fake server now enforces the real contract.
- Wait for execd's read-only `/ping` after Docker reports Running. A fresh-container checkpoint restore previously raced startup and failed with HTTP 502. Commands themselves are never retried by this readiness check.
- Pass the public GitHub CLI placeholder explicitly for managed execution, since the image's environment was absent in the live command environment. A fresh deployed thread confirms the placeholder and successfully runs `gh api user`. Real credentials remain in the egress broker.
- Persist newly issued Access secrets before application/policy creation, and preserve a matching saved credential on retry. Failure tests cover recovery without issuing a second token.
- Release clean workspaces after a Thread Durable Object restart. Sleep previously forgot the persisted session when its in-memory port was absent, leaving compute and its lease active. Cleanup now resolves only the recorded generation, destroys it without acquiring compute, and durably releases the lease. Regression tests cover clean/expired leases and protecting a newer generation.

- Flatten preview and machine hostnames into one subdomain label. Update URL generation, DNS, suffix-specific Worker routes, and Access provisioning together; preserve legacy machine Access applications during migration.
- Run the Worker before assets so preview roots and assets reach ticket authorization and proxying instead of the IDE's static shell.
- Associate preview links automatically for port-bearing `process_start` calls, mint tickets only when opening the link, and update the link's state on `process_stop`. Fix local supervisor cwd translation so the simulator exercises the same flow.
- Use the ComputeHost HTTP `fetch` transport for managed previews. Live WebSocket testing found `DataCloneError: Could not serialize object of type "WebSocket"` when an upgrade response crossed RPC; the HTTP transport preserves the upgrade. Target-port metadata is overwritten by the trusted adapter and removed before forwarding.
- Keep sync status out of document flow. Repeated mobile testing found that the pending-change banner could disappear between pointer-down and pointer-up, moving a tab and losing the click. The regression test holds a tab press across a delayed mutation acknowledgement on desktop and mobile.

The repeatable runtime check is `node scripts/validate-opensandbox.ts` (configuration in [MACHINES.md](MACHINES.md#validate-an-image-update)). It creates and destroys temporary sandboxes and tests checkpoint transfer through an in-memory object store; the R2 check above was a separate deployed test.

Pinned images used for the Docker validation:

- Server: `docker.io/opensandbox/server@sha256:07f9b39adb8cadf68357dd1b86367068210e960fc4cb50e11b75176387557ea7`
- Execd: `docker.io/opensandbox/execd@sha256:3a788ef6c8d685e4c13a4775f6ff51d2b8fa583ee86b66032f04e0cbd1dcd0c1`
- Runtime: `ghcr.io/crvouga/starling/runtime@sha256:543d1671adda96ee4967dca1055f8fd03511dc62fc897a8c7b722244f9295b8c`

### Hostname migration and validation boundaries

Machine Access configuration is complete. The provisioning token is saved as `MACHINES_CF_API_TOKEN` in the staging Worker and GitHub staging environment, and staging's Access client ID/secret are installed. The production Access application and its matching service-token policy were inspected without rotating production credentials. Earlier empty Access listings came from insufficiently scoped credentials and did not establish that the account lacked those resources.

The user chose to change the hostname design. Resource identities now share the first DNS label with their namespace: `<sandboxId>-<port>-preview.starling.codes` and `<machineId>-machines.starling.codes`, with `preview-staging` / `machines-staging` suffixes in staging. Live certificate inspection confirms one active Universal certificate covering `starling.codes` and `*.starling.codes`. No certificate subscription or billing change was made. The shared proxied zone wildcard and new staging Access application are configured; legacy machine Access applications remain to protect existing enrollments. See the [migration procedure](DEPLOYMENT.md#2-what-the-pipeline-creates-and-manages). Production application code remains on its existing deployment; the production configuration changes are in this checkout for its normal rollout.

Interactive OAuth consent, GitHub write actions, service-token rotation, and container-version rollback are not claimed as validated by this run.

The final staging Worker version is `d79db56a-e84b-4146-bf7c-d64c90f83e94`. It includes the single-level hostname design, automatic preview resources, managed WebSocket transport fix, and stable sync notification. Earlier live checks found that existing objects retained old behavior during Cloudflare's deferred code update window, so validation deployments used immediate Durable Object updates only after their runs finished and workspaces were saved. The original GitHub validation thread then successfully ran `gh api user`. Normal deployment policy remains deferred.

Validation cleanup is complete: temporary Clerk sessions are revoked, temporary machine tunnels and DNS records are removed, local validation containers and their networks are gone, the authenticated probe Worker is deleted, and temporary authentication files are deleted. Final usage reports zero active cloud and own-machine leases. Staging remains deployed with its service credentials stored in the ignored, permission-restricted deployment directory. The settled staging threads retain the validation history.
