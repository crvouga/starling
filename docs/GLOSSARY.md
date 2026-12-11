# Starling Canonical Product Glossary

Starling follows a strict, single-vocabulary model across UI copy, API contracts, domain code, and documentation:

> **Threads are where work happens. Resources are what work involves.**

All product surfaces and code modules must use the canonical terms defined below. Do not introduce synonyms (such as "Inbox", "Workspace Tree", "Archived", or "Done") in UI chrome or domain types.

---

## 3-Pane Mental Model

Starling has exactly three primary panes (displayed as resizable side-by-side columns on desktop and adaptive drawers on tablet/mobile):

| Pane | Canonical Name | Responsibility |
| --- | --- | --- |
| **Pane 1 (Left)** | **Threads** | Minimal, flat, four-section list of all user threads (`Attention` on top with its count; `Working`, `Snoozed`, `Settled` collapsed at the bottom; all neutral) plus the New Thread action (`⌘N`, or `⌘⇧O` in a browser tab). Account, usage, settings and theme are icon buttons in the pane's bottom-left corner — connection and pending-change notices appear only when needed. Search and workspace actions live in the `⌘K` Command Palette (`is:thread`, `is:attention`, etc.). The whole list is keyboard-navigable (`↑↓`/`J K`, `Enter`, `E`, `S`, `M`) with a right-click context menu per thread. |
| **Pane 2 (Center)** | **Workspace** | Browser-style tabs: the **Thread** conversation, a searchable **Resources** index, and views into resource URLs. The conversation holds messages, agent steps, sub-agent results, approvals, A2UI surfaces, and errors, followed by the mention composer with Send, Steer, Queue, and Stop. Views use the available center width and have Back, Forward, Reload, and action controls. |
| **Pane 3 (Right, toggleable)** | **Resources** | A compact list of resource links, state icons, and action menus. A link opens a view in the central workspace. This sidebar stays simple and keeps its width; on mobile it is a drawer. |

### Keyboard-First Navigation

The entire IDE is operable from the keyboard (see the **Keyboard-First IDE** section of the README). Shortcuts follow desktop IDE conventions (`⌘K`/`⌘⇧P` palette, `⌘P` quick open, `⌘B`/`⌘⌥B` sidebars, `⌘,` settings). Holding the command modifier (`⌘` / `Ctrl`) reveals each control's shortcut on screen; `⌘/` or `?` opens the full cheat sheet. Focus moves between the **Threads**, **Thread**, and **Resources** panes with `⌘⇧E` / `⌘L` / `⌘⇧R`, and every thread and resource row exposes a context menu (right-click, `M`, or the Menu key). Shortcut definitions live in one catalog (`src/web/keyboard/catalog.ts`) shared by the dispatcher, hint overlay, cheat sheet, and Command Palette.

### URL Resource Model (One Resource Viewer, No Bespoke Viewers)

Every **Resource** is a URL: its canonical destination. Starling does not build bespoke code editors or PR diff viewers. Clicking a resource opens that URL in a central workspace tab: the **Resource Viewer** (`src/web/components/ResourceViewer.tsx`), a sandboxed `<iframe>`.

The workspace's resource tabs work like a browser's, so there is nothing to learn (`src/domain/viewer-tabs.ts` is the whole model):

- **Resources sidebar.** A compact list of links, state icons, and action menus. Opening a resource never widens or replaces this list.
- **Workspace tabs.** The central workspace has a permanent **Thread** tab, a searchable **Resources** index, and resource view tabs. The conversation remains subscribed while a view is in front. On mobile, selecting a link closes the sidebar drawer and opens the full-width workspace view.
- **Links and history.** Plain clicks navigate the active resource tab; Ctrl/Command-click and middle-click open background tabs. Shift opens a foreground tab. Existing resources reuse their open tab. Each resource tab keeps Back/Forward history. Its toolbar exposes Back, Forward, Reload, the address, Open in browser tab, and actions. Close, close others, and reopen are also available from tab menus.
- **Browser addresses.** `?thread=<id>` opens a conversation; adding `resource=<id>` opens an associated resource; `view=resources` opens the index. Native Back/Forward restores those locations. `?new=1` starts a fresh conversation. Copy thread link is available in thread menus. Links grant no additional access.
- **Session continuity.** Resource tabs persist per thread. Drafts persist on the current device per signed-in user. A pending message stays in the existing durable sync queue when the network drops; the UI shows reconnection and pending changes. Failed or stopped runs offer **Continue work**, which sends a new instruction to inspect existing state before continuing.
- **Keys.** Command/Ctrl+T opens the index; +W closes the resource tab; +Shift+T reopens a closed tab; +Shift+] / +Shift+[ (or Ctrl+Tab) switches resource tabs; +1…+9 selects by position (+1 is the resource index). Browsers reserve some shortcuts for their own tabs, so Alt+T, Alt+W and Alt+Shift+T provide in-page alternatives. Keys inside cross-origin frames belong to the framed page. The Thread tab returns to the conversation; Command/Ctrl+L focuses its composer.
- **Pages that refuse framing** show resource details and quick actions, with an explicit link to the real site. GitHub is handled this way. Authenticated workspace pages and signed previews retain their existing origin and sandbox protections.


**Quick Actions** are what you can do to a resource without leaving the thread (`resourceQuickActions` in `src/domain/resource-actions.ts`; one list feeds the resource's page in its tab, its menu in the list and on its tab with a hotkey per action, and the Command Palette). They add no concept: an action either opens the resource's page in a browser tab (**View**) or sends an instruction into the thread, where the work happens. Actions ending in `…` put the instruction in the composer for you to finish.

| Resource | Quick Actions |
| --- | --- |
| **Pull Request** (open) | Merge, Resolve, Babysit, Stack PR…, View on GitHub |
| **Repository** | New PR, New issue…, View on GitHub |
| **Branch** | New PR, View on GitHub |
| **Issue** (open) | Fix, Close issue, View on GitHub |
| **Sandbox** (running) | Checkpoint & sleep |
| Any resource | Copy link, mark required or informational, Remove from thread |

Destinations:

- **GitHub resources** (`Repository`, `Branch`, `Pull Request`, `Issue`, `Deployment`) open directly on `github.com`.
- **Previews** open on their isolated subdomain origin (`<sandboxId>-<port>-preview.starling.codes`) with a short-lived signed preview ticket.
- **Emulators** open their Mockingbird dashboard URL.
- **Files, Artifacts, and Sandbox logs** open on a standalone, CSP-hardened authenticated route (`/resources/:threadId/:resourceId`).

### Execution Directives vs. Resources

Typed `@` prefixes in the composer fall into two distinct categories ([`src/domain/mentions.ts`](../src/domain/mentions.ts)):

- **Execution directives (NOT stateful resources)**: `@model:` (e.g., `@model:deepseek-v4-flash`) and `@effort:` (`low`, `medium`, `high`, `xhigh`) configure the Cloudflare Workers AI inference parameters for a turn. They never create entries in the `resources` table or appear in the **Resources** pane.
- **Stateful resources**: `@repo:`, `@pr:`, `@issue:`, `@file:`, `@emulator:`, and `@url:` associate persistent, observable entities with the thread.

---

## Core Concepts

- **Thread**: The top-level durable unit of work. Its relational record (title, hierarchy, status, snooze rule, resource associations) lives in the user's authoritative `User` Durable Object; its conversation (messages, timeline/tool calls, runs, approvals, queued commands) lives in its own `Thread` Durable Object. Both are replicated on demand into the browser's single local SQLite WASM replica, each with an independent revision.
- **Resource**: Any stateful external or runtime entity relevant to a thread's work (e.g., a GitHub Repository, Pull Request, Preview, Emulator fleet, Sandbox, File, or URL). Identified by a canonical ID (`canonicalResourceId`), opened in a workspace tab at the URL from `resolveResourceDestinationUrl`, and acted on through its **Quick Actions**.
- **Association**: The typed link (`ResourceAssociation`) connecting a **Thread** and a **Resource**. Tracks current state, resolution (`unresolved`, `in_progress`, `resolved`, `failed`, `unknown`, `stale`), role (`blocking` vs `informational`), source (`user`, `agent_tool`, `webhook`, `system`), monotonic `version`, and webhook `lastDeliveryId`.
- **Agent**: Starling's built-in coding assistant powered exclusively by **Cloudflare Workers AI** (default `@cf/deepseek-ai/deepseek-v4.1-flash-1017`). Runs in the privileged `Thread` Durable Object—never inside untrusted sandboxes and never in the `User` Durable Object—and invokes Zod-validated, tenant-authorized tools across execution, threads, resources, GitHub, and emulators.
- **Message**: A human, assistant, or system entry in a thread's conversation timeline (`ThreadMessage`), optionally carrying attachments and inline resource links. Submissions are idempotent via `mutationId` / `commandId`.
- **Run**: A single execution turn initiated by the **Agent** (`AgentRunSummary`), transitioning through `queued`, `running`, `waiting_approval`, `waiting_input`, `completed`, `failed`, or `cancelled`.
- **Sandbox**: The logical, per-thread execution environment (`sbx-…`). It is created lazily the first time a thread needs execution (a thread that only reasons never has one), and its identity is independent of any machine, container or IP. It appears in threads, resources and preview URLs; the physical environment behind it changes over time.
- **Compute backend**: Where a sandbox physically runs. Exactly two exist: managed **Cloudflare** Sandboxes, or the user's own **OpenSandbox** machine reached through a Cloudflare Tunnel. Agents cannot tell them apart.
- **Machine**: A user-owned computer registered under Settings -> Compute with a generated Docker Compose command. Statuses: `pending`, `online`, `offline`, `revoked`.
- **Lease**: The User DO's grant of one physical environment to one logical sandbox. Exactly one valid lease exists per sandbox; it carries a fencing **generation** and expires unless renewed. An expired lease is not proof that compute stopped.
- **Compute preference**: `automatic`, `cloud_only`, or `own_machines_only`.
- **Checkpoint**: A portable, versioned, provider-independent snapshot in R2 (a JSON manifest plus content-addressed layers): repository (including uncommitted changes), workspace files, Mockingbird state and startup configuration. It excludes OS files, image contents, reconstructible dependencies, caches, temp files and process memory, and it is what lets a sandbox move between any two backends.
- **Emulator**: A local, hermetic emulation of an external infrastructure dependency—powered by **Mockingbird** (Postgres, Redis, AWS, Stripe, Resend)—that exposes stable URLs for development, previews, and deterministic automated tests without touching production services.

---

## External & Runtime Resources

Resources associated with a thread fall into the following canonical categories:

- **Repository**: A GitHub source code repository (`github_repo`), discovered via Clerk-brokered GitHub OAuth or attached via `@repo:owner/name`.
- **Branch**: A Git branch (`github_branch`) where changes are authored and pushed.
- **Pull Request**: A GitHub Pull Request (`github_pr`), tracking mergeability, review decision, CI check rollup, auto-merge state, and superseding PR chains.
- **Issue**: A GitHub Issue (`github_issue`), tracking open/closed state and state reason (`completed`, `not_planned`, `reopened`). Untrusted issue bodies are always wrapped in `<untrusted_input>` envelopes.
- **Deployment**: A release, deployment status, or workflow check (`github_release` / `github_check`), tracking CI runs, workflow conclusions, and published release tags.
- **Emulator**: An emulated dependency fleet (`mockingbird_fleet`) exposing stable URLs for services such as Postgres, Redis, AWS S3/SQS/STS, Stripe, or Resend, with reset, virtual clock, fault injection, and archive export/import controls.
- **File**: A workspace file or captured build/test artifact (`artifact`), addressable on a standalone browser-tab route.
- **URL**: An external web reference (`url`) attached directly via `@url:https://...` or linked from an external resource.
- **Preview**: A live HTTP (and WebSocket) preview of an application port running inside a **Sandbox** (`preview`), served on an isolated origin (`<sandboxId>-<port>-preview.starling.codes`) that names the logical sandbox, so the URL stays the same when the sandbox moves between machines. Opened in the Resource Viewer (or a browser tab) with a short-lived signed preview ticket.

---

## Thread Statuses

Every thread belongs to **strictly one** of four canonical sidebar sections (`ThreadSection` in [`src/domain/lifecycle.ts`](../src/domain/lifecycle.ts)), derived deterministically from authoritative thread and resource state without an LLM:

| Status | Meaning | Typical Triggers |
| --- | --- | --- |
| **Attention** | Human attention is needed now (shown first in the sidebar, with its count). | Pending approval, clarification request, provider/quota/auth failure, execution or CI failure, failed/stale/unreviewed blocking resource, or completed work awaiting human feedback. |
| **Working** | Autonomous work is actively progressing. | Active or queued agent **Run**, queued user commands, pending CI checks, auto-merge waiting on checks, or an in-progress deliverable. |
| **Snoozed** | Temporarily deferred while unresolved obligations remain. | Snoozed until a scheduled timestamp (`until_time`) or until a specific event (`until_event`, e.g., CI finishes, PR reviewed/merged, resource reopened). Wakes automatically via a `User` alarm or GitHub webhook. |
| **Settled** | All obligations are resolved or explicitly acknowledged. | Auto-settled when all blocking resources, deliverables, and runs are resolved; or manually settled after explicitly acknowledging each remaining obligation. Automatically reactivates to **Attention** if a blocking resource reopens or fails. |

---

## UI Principles

- **Color is reserved for what needs the user.** Everything is neutral — including every sidebar section — except approvals (warning) and genuine failures (danger).
- **No persona.** The agent has no name, avatar, or byline in the conversation; its text is the message.
- **Icons over words.** One semantic glyph per concept (`src/web/ui/icons.tsx`): Attention `Bell`, Working spinner, Snoozed `AlarmClock`, Settled `CircleCheck`. Words are domain terms only.
- **Never an ✕ to close a pane.** Panes and drawers close with a chevron pointing the way they slide away (Threads `‹`, Resources and Settings `›`); sheets dismiss with `⌄`. Resource tabs have an ✕ to close them, following browser conventions.
- **Touch first.** Icon-only buttons are 44px on touch (40px on desktop), body text is 16px on mobile, form controls never drop below 16px, and the viewport cannot zoom.

---

## Vocabulary Drift Rules (Enforced by `npm run arch:check`)

- Sidebar section labels must remain strictly **Attention**, **Working**, **Snoozed**, **Settled** — never "Inbox", "Ready", "Active", "Archived", "Closed", "Todo", or "Done".
- Informational **Associations** (`role: "informational"`) never block automatic settlement; only `blocking` associations do.
- Cancelled or failed checks never silently count as resolved.
- The Resource Viewer (`src/web/components/ResourceViewer.tsx`) is the only `<iframe>` in `src/web/`, and it must be sandboxed; bespoke integrated viewers (editors, diff viewers) are forbidden. Resources are URLs, shown in a workspace tab or opened in a browser tab.
