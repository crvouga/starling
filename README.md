# Starling

A workspace for working with agents on documents, data, software and other tasks. Built on **Cloudflare Workers**, **Cloudflare Workers AI**, **SQLite Durable Objects** (`User`, `Thread`), **Local SQLite WASM (OPFS)** reactive sync, **Cloudflare Sandboxes or your own machines (OpenSandbox)**, **Cloudflare R2**, **Clerk + GitHub OAuth**, and **Mockingbird Emulators**.

> **Threads are where work happens. Resources are what work involves.**

---

## 3-Step Onboarding

1. **Sign in with GitHub** — Single sign-in via Clerk (`app_3NDv5ePG46m06SIFWzAEdUqx9oY`) authenticates your session and authorizes GitHub access (`repo`, `workflow`, `read:org`, `read:user`, `user:email`). Zero API keys to paste.
2. **Create a thread** with **+** or `⌘N` (`⌘⇧O` in a browser tab). Describe the work in the middle pane. Drop in a file, paste it, or use the paperclip. No repository is required.
3. **Work with resources** on the right. Choose **Add resource** to attach something to an existing thread without starting a run. In a new thread, attachments go into the first message. Open an item beside the conversation, resize the pane for more room, or use **Add to message** to reference it again.

At 1024 CSS pixels and wider, Threads and Resources stay visible beside Chat. Drag a divider to resize a pane. On smaller screens, use the buttons in Chat to open either drawer. Resource tabs live in Resources.

### Working across threads

- Drag a thread, resource or model into the composer. Review the labels before sending, or remove one with its × button. Use `@` to search by name from the keyboard. Select a thread reference in a sent message to open it.
- In **Thread actions**, choose **New child thread** to start a related conversation. Ask the agent to split independent work across child threads to run it in parallel. Open a child on the left to steer it. Results return to the parent.
- Ask the agent to read a referenced thread, organize threads under a parent, rename a resource or change its blocking role. Only idle threads without children can go to trash. Ask for the trash list to find and restore one. Removing a resource detaches it from the thread.
- Ask for available models, save a named model and effort preset, or apply a preset to a thread. Presets are personal. Changing a preset leaves previous thread selections unchanged.

### Working with files and services

- In an existing thread, choose **Add resource → New file** and enter a name ending in .xlsx, .csv, .tsv, .md, .txt or .json. Save edits as a separate resource and drag the copy into chat. The original stays available.
- Paste ranges, select cells for totals, sort or filter the view, and edit formulas in Excel workbooks. Arithmetic, percentages, SUM, COUNT, MIN, MAX, AVERAGE, PRODUCT, MEDIAN, ROUND, ABS, INT and SQRT recalculate locally on the current sheet. Other formulas may show cached values. CSV and TSV formulas are text. Partial sheets are read-only. The grid displays up to 500 rows and 64 columns, with up to 1,024 characters per cell.
- Edit text in DOCX, PPTX, ODT and ODP files. The text view omits graphics and page layout. Open Markdown, zoom images and PDFs, play audio or video, or extract individual ZIP entries into Resources.
- Ask the agent to analyze a larger workbook, verify totals, and publish a download that survives sandbox shutdown.
- Attach workspace folders, files, processes, repositories, pull requests, issues and links. The **Other resource** option saves a named reference. Use the search fields to find threads and resources.
- Service references such as `@service:postgres` and `@service:stripe` report the local emulator fleet. They do not authorize access to live accounts. Folder contents and process logs require an awake workspace.
- Inline references also work, including `@pr:owner/repo#42`, `@folder:"Weekly reports"`, `@file:notes.md` and `@process:dev`.

### Reviewing work and running Sheet scripts

Ask for evidence with the task. An agent can publish a diagram, screenshot, recording or report from the workspace with `publish_file`. Open the linked file beside the reply. Published copies remain available after the sandbox is destroyed. A file demonstrates what it contains, so ask the agent to include the outcome and how it was checked.

In the local simulator, try the following workflow with scripted replies and an in-memory Sheet.

1. Send “Render a PNG diagram of how a file moves from sandbox to Resources to chat”. Open the image from Chat, then return to the Resources list.
2. Choose **Add resource → Google Sheet → Attach Google Sheet**. Open the simulated sheet and choose **Inspect range**.
3. Send “Set West revenue to 28000 in the connected sheet”. Inspect the saved script and target. Choose **Approve and run**. Compare the before and current values, then reload to review history or approve another run.
4. Choose **Revoke access** to remove the stored credential. Revoke before deleting the thread.

For live Sheets, configure the Worker secret `STARLING_VAULT_KEY` with 32 cryptographically random bytes encoded as base64. Keep the key stable. Enter a short-lived Google OAuth access token only in the connection form. Grant the least access needed. The broker enforces the thread, spreadsheet and tab-qualified range (up to 1,000 cells). Google may grant broader permissions to the token itself. Revocation in Starling removes its encrypted copy. Revoke at Google separately if needed.

The agent can inspect the connected range and publish a reusable `.sheet.json` resource. Each write requires human approval of a saved script. For example, `{"version":1,"steps":[{"action":"set","cell":"B2","value":28000}]}` sets one cell. The broker accepts up to 100 distinct cell assignments, sends raw values and reads back the result. Scripts cannot evaluate code, issue network requests or access the credential. A failed verification can follow a successful write. Inspect the range before retrying. History shows the last 100 operations without tokens or cell contents.


---

## Quickstart (Localhost)

Requires **Node.js `>= 22.12`** (verified on Node 24 and 26) and **Docker**.

`npm run Localhost` runs the **production Worker against real development resources**: workerd via `wrangler dev` (User/Thread Durable Objects, sync, the agent loop), **Clerk** sign-in with GitHub (development instance), the real **GitHub API** with your token, **Cloudflare Workers AI** on your account, and sandboxes as **Cloudflare Containers in local Docker**. State persists in `.wrangler/real-dev/state` (`--fresh` wipes it).

```bash
npm run Localhost                      # http://localhost:8787
```

That is the whole setup. On every run the script installs dependencies when `package-lock.json` changed, checks Docker (starting Docker Desktop if it is stopped), logs you in to Cloudflare if needed (`wrangler login` opens your browser; Workers AI runs and bills on your account), and fetches the Clerk **development** keys into the gitignored `.dev.vars` if they are missing (`clerk env pull`, after `clerk auth login` in your browser if needed). It refuses production Clerk keys. It also makes sure the Clerk development instance signs in to GitHub with its own OAuth app (Clerk's shared dev credentials never release a GitHub token): if not, it opens GitHub's prefilled *New OAuth App* page and saves the Client ID and secret you paste. Browser logins work from a remote dev machine too: paste the `http://localhost:…` address the browser lands on into the terminal. Starting Localhost takes its port: if something still listens on it (usually an earlier Localhost from another checkout), the script names it, stops it, and carries on.

Not available locally: GitHub webhooks (GitHub cannot reach localhost, so PR/CI auto-settlement needs a deployed environment) and own-machine enrollment. The first sandbox builds `container/Dockerfile`, which takes a few minutes.

`npm run Localhost:sim` is the in-process **simulation** used by the e2e tests: production `UserRuntime`/`ThreadRuntime` over `node:sqlite` with a scripted AI, temp-directory sandboxes, a fake GitHub and Localhost Dev Mode sign-in. It needs no accounts. The simulated agent understands `/exec <cmd>`, `/pr owner/repo#N`, `/delegate <task>` (spawns a sub-agent), `/ui` (renders an A2UI surface) and `/fail` (a failed run, shown inline).

- **Built-in AI**: Starling runs exclusively on Cloudflare Workers AI—no third-party AI SDKs or user-supplied API keys are required.

---

## Desktop app

Open [starling.codes](https://starling.codes) in a desktop browser and it offers the installer for your system (or [pick one from the latest release](https://github.com/crvouga/starling/releases/latest): `.deb` for Ubuntu and Debian, `.AppImage` for other Linux, `.exe` for Windows, `.dmg` for macOS). *Continue in the browser instead* keeps the workspace in the tab; phones and tablets always get it there. It is the live Starling workspace in its own window, with no browser keys in the way: `⌘N`, `⌘T`, `⌘W`, `⌘R` and `Ctrl+Tab` all reach Starling.

It is always in sync with `main` with nothing to install by hand: the window loads the live deploy (an open window moves to a new deploy the next time it is in the background or idle), and the shell around it updates itself from the release published on every `main` change to [`desktop/`](desktop/). Details in [docs/DESKTOP.md](docs/DESKTOP.md).

## Keyboard shortcuts

Every workspace action is reachable without a mouse, with the shortcuts you already know from desktop IDEs (VS Code, Cursor, Zed; Slack for switching conversations). They take precedence over the browser's use of the same keys. A few keys never reach a web page in a browser tab (`⌘N`, `⌘T`, `⌘W`, `Ctrl+Tab`; VS Code for the Web has the same limits). Actions on those keys also get an alternate, and that's what hints and menus show in a tab. The [desktop app](#desktop-app) gets every key. Single keys and `G` sequences are extra aliases that only fire when you are not typing.

- **Hold `⌘` (macOS) / `Ctrl` (Windows, Linux) or `Alt` for ~⅓ s**: shortcut badges appear on top of every control. Release (or press any key) to hide them. Run *Always show shortcut hints* from `⌘K` to pin them on permanently.
- **`⌘/` or `?`**: full cheat sheet, generated from the same catalog ([`src/web/keyboard/catalog.ts`](src/web/keyboard/catalog.ts)) that drives the key dispatcher, so it cannot drift.
- **Right-click / `M` / Menu key / `Shift+F10`**: context menus on threads, resources, sections, messages and the conversation background. Menus support arrow keys, `→`/`←` for submenus, single-key hotkeys, and `Esc`.

| Keys | Action |
| --- | --- |
| `⌘K` / `⌘⇧P` / `F1` · `⌘P` | Command palette · quick open a thread |
| `⌘⇧E` / `⌘L` / `⌘⇧R` | Focus Threads / composer / Resources |
| `⌥↑` `⌥↓` (or `[` `]`) · `⌥⇧↓` | Previous / next thread · next thread needing Attention |
| `⌘N` (`⌘⇧O` in a browser tab) | New thread |
| `⌘⇧D` · `⌘⇧H` | Settle or reopen · snooze or wake |
| `⌘.` · `⌘⇧↵` / `⌘⇧⌫` | Stop run · approve / deny the pending request |
| `⌘,` · `⌘⇧U` · `⌘⇧L` | Settings · Usage · light/dark theme |
| `Enter` / `⌘Enter` / `Esc` (composer) | Send or queue · steer · leave composer for the conversation |
| `↑↓` / `J K`, `Home` `End`, `Enter`, `Space`, `E`, `S`, `R`, `A`, `M` | Inside the Threads and Resources lists (`Enter` opens a resource in a tab, `⌘Enter` in a new tab) |
| `V`, `F`, `B`, `S`, `P`, `I`, `C` (on a resource) | Its quick actions: view, fix or resolve, babysit, stack PR, new PR, new issue, copy link |
| `⌘T` · `⌘W` · `⌘⇧T` (`⌥T` · `⌥W` · `⌥⇧T` in a browser tab) | Workspace: searchable resource index · close view tab · reopen closed tab |
| `⌘⇧]` / `⌘⇧[` (or `Ctrl+Tab`) · `⌘1`…`⌘9` | Resource views: next / previous tab · tab by position (`⌘1` is the list, `⌘9` the last) |
| `⌘[` · `⌘]` · `⌘R` | Resource tab: back · forward · reload |

On macOS `⌘` and `⌥` are shown; elsewhere they are `Ctrl` and `Alt`. Single-key aliases (`C` new, `E` settle, `S` snooze, `T` quick open, `G T` / `G R` focus, `[` `]`, `?`) only fire when you are not typing in a text field and no dialog or menu is open. Only one row per list is in the Tab order, so `Tab` hops between panes instead of walking every thread.

---

## Architecture Summary

- **Two app-owned Durable Objects** (`src/worker/`): `User` is the per-user relational database (threads, hierarchy, status, resources, sandboxes, machines, leases, checkpoint refs, preferences, usage and spend limits, automation credentials). `Thread` is one conversation (messages, tool calls, agent context, streaming, queues, run history, recovery) and runs the agent loop. They talk through narrow, idempotent, durably delivered ops and commands. No D1, KV, Queues or other databases. `ComputeHost` is only the container host for managed sandboxes.
- **One browser database** (`src/sync/`, `src/web/`): React 19 + HeroUI v3 SPA over a single reactive SQLite WASM (OPFS) replica per user. The user source syncs at startup; a thread's source is fetched on demand, each with its own revision. Typed `defineQuery`/`defineMutation`, optimistic transactions, a durable pending queue and rebase.
- **Logical sandboxes, two compute backends** (`src/compute/`): a sandbox exists only when a thread first needs execution and is independent of where it runs: managed Cloudflare Sandboxes or the user's own OpenSandbox machine (Settings -> Compute -> Connect Machine, one `curl | docker compose` command, no daemon). The `User` Durable Object schedules and fences leases; portable R2 checkpoints move work between any two backends.
- **Zero idle compute**: no polling or heartbeats; alarms only for concrete deadlines; sandboxes checkpoint and release when idle; spend limits are enforced by the `User` Durable Object before inference or placement.
- **Workers AI only** (`src/integrations/workers-ai/agent.ts`): default `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, hard step/token/budget caps.
- **Browser continuity**: thread and resource URLs support native Back/Forward and sharing; refresh restores the selected view, resource tabs, and per-user drafts. Offline changes remain queued, and failed runs offer Continue work.
- **Resource views** open beside the conversation on desktop or in a full tab on smaller screens. The viewer uses authenticated file reads, isolated previews, and quick actions for sites that block framing. Each thread retains its own tabs and navigation history.
- **Files in the chat input**: drop, paste or pick any file (up to 25 MB) on the composer. It is stored in the shared R2 bucket under the signed-in user's own prefix (`tenants/<user>/uploads/<id>`; the key is built from the authenticated user, never from the request, so another tenant's id simply does not exist for you), referenced in the message as `@upload:<id>/<name>`, and listed as a File resource. Downloads are always attachments with a sandboxing CSP. The agent copies an upload into its workspace with `upload_to_sandbox`.
- **Committing code**: the agent's documented path is `github_clone` → edit and test in the workspace → `github_push` to a new branch → `github_pr_create` (base defaults to the repository's default branch). Each tool call is bounded: a command's own timeout plus a minute, five minutes for anything else, and Stop interrupts a call that is hung.
- **Quick actions on every resource**: a pull request has Merge, Resolve, Babysit, Stack PR and View; a repository has New PR, New issue and View; an issue has Fix and Close. Each one opens the page or sends an instruction into the thread, so there is no second place where work happens. They are on the resource's page in its tab, in its menu and in the Command Palette.
- **Credential isolation**: GitHub tokens are fetched from Clerk server-side only; Git is brokered by the Worker, so neither sandboxes nor user machines ever hold GitHub, Cloudflare or R2 credentials.

Details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), including the explicit decisions and limitations.

---

## Canonical Vocabulary

Starling uses a 3-pane mental model (**Threads**, **Thread**, **Resources**) and four deterministically derived thread statuses (`deriveThreadLifecycle` in [`src/domain/lifecycle.ts`](src/domain/lifecycle.ts)):

- **Attention** — Needs human attention now (approval, clarification, failure, review, or stale resource).
- **Working** — Autonomous work in progress (active agent run, queued commands, pending CI/auto-merge).
- **Snoozed** — Deferred until a scheduled time or external webhook event.
- **Settled** — All blocking obligations resolved (auto-settled) or explicitly acknowledged (manually settled); reactivates automatically if a blocking resource reopens.

See [`docs/GLOSSARY.md`](docs/GLOSSARY.md) for the complete canonical vocabulary.

---

## Verification

```bash
npm run arch:check    # Static architecture checks: import cycles, domain purity, DO budget, wrangler bindings, host-agnostic runtimes, vocabulary
npm run check         # Strict TypeScript typecheck (tsc --noEmit)
npm test              # Vitest: unit, sync, simulation (src/local/World) and property tests (fast-check, 50 runs by default)
npm run test:nightly  # Same suite with FAST_CHECK_NUM_RUNS=5000
npm run build         # Vite production bundle build
npm run verify        # arch:check + check + test + build
npm run test:e2e      # Playwright desktop (1440x900) and mobile (390x844)
npm run bench         # Benchmarks (only locally measurable figures are reported; the rest are "not measured")
npm run provision     # Idempotent Cloudflare provisioning (used by CI; see docs/DEPLOYMENT.md)
```

**What this verifies, and what it does not.** The simulation (`src/local/world.ts`) runs the *production* `UserRuntime` and `ThreadRuntime` over `node:sqlite`, in-memory R2, per-environment temp directories, a scripted AI and a virtual clock, with fault injection (lost messages, crashed objects, unreachable machines). Tests and property tests cover isolation, relational integrity, independent thread revisions, optimistic sync, cross-object recovery, auto-settlement, concurrent scheduling, lease/fencing correctness, machine revocation, portable restore (including uncommitted changes), preview routing, credential revocation, spend limits and zero unnecessary allocation. They do **not** exercise real Cloudflare (Workers, Durable Objects, Containers, R2, Tunnel, Access), OpenSandbox, GitHub Actions or a browser; those paths are covered only by unit tests of their adapters against fakes. CI budgets: PR 1-2 min, `main` 5-10 min, nightly 45-60 min (`.github/workflows`).

---

## Documentation

- [Canonical Product Glossary](docs/GLOSSARY.md)
- [System Architecture](docs/ARCHITECTURE.md)
- [Security Model & Threat Boundaries](docs/SECURITY.md)
- [Deployment, Clerk Setup, Secrets & Rollback](docs/DEPLOYMENT.md)
- [Desktop app: updates, releases & signing](docs/DESKTOP.md)
- [Connecting your own machines](docs/MACHINES.md)

The [workspace audit](docs/WORKSPACE_AUDIT.md) records the implemented workflow gaps, test coverage, and remaining live-deployment validation.
