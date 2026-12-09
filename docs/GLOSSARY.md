# Starling Canonical Product Glossary

Starling follows a strict, single-vocabulary model across UI copy, API contracts, domain code, and documentation:

> **Threads are where work happens. Resources are what work involves.**

All product surfaces and code modules must use the canonical terms defined below. Do not introduce synonyms (such as "Inbox", "Workspace Tree", "Archived", or "Done") in UI chrome or domain types.

---

## 3-Pane Mental Model

Starling has exactly three primary panes (displayed as side-by-side columns on desktop and adaptive drawers on tablet/mobile):

| Pane | Canonical Name | Responsibility |
| --- | --- | --- |
| **Pane 1 (Left)** | **Threads** | Minimal, flat, four-section list of all user threads (`Attention` in blue on top; `Working`, `Snoozed`, `Settled` neutral & collapsed at the bottom) plus New Thread action. Search and actions live in the `⌘K` Command Palette (`is:thread`, `is:attention`, etc.). |
| **Pane 2 (Center)** | **Thread** | Primary conversation timeline, inline resource chips, tool execution steps, approval cards, and a minimal `@`-mention composer (`@agent:codex`, `@effort:high`, `@repo:`, `@file:`, `@service:`) with `Send`, `Steer`, `Queue`, and `Stop`. |
| **Pane 3 (Right, on-demand)** | **Resources** | Contextual inspector pane listing every **Resource** associated with the active thread and rendering its type-specific **Viewer**. |

---

## Core Concepts

- **Thread**: The top-level durable unit of work backed by a dedicated `ThreadDO`. Holds the conversation timeline, queued commands, agent runs, pending approvals, resource associations, snooze rules, and deterministic lifecycle state.
- **Resource**: Any external or runtime entity relevant to a thread's work (e.g., a GitHub Repository, Pull Request, Preview, Mockingbird Service fleet, Sandbox, or Artifact). Identified by a canonical ID (`canonicalResourceId`).
- **Viewer**: A contextual, lazy-loaded inspection surface inside the **Resources** pane tailored to a resource type (isolated live Preview iframe with responsive viewports, Mockingbird Services & Notifications inspector, Git diff viewer, Pull Request / Issue / Checks view, Sandbox logs & checkpoints).
- **Association**: The typed link (`ResourceAssociation`) connecting a **Thread** and a **Resource**. Tracks current state, resolution (`unresolved`, `in_progress`, `resolved`, `failed`, `unknown`, `stale`), role (`blocking` vs `informational`), source (`user`, `agent_tool`, `webhook`, `system`), monotonic version, and webhook delivery ID.
- **Agent**: The coding assistant executing inside a thread via the `CodingAgentProvider` port (currently implemented exclusively by OpenAI **Codex** `app-server`).
- **Message**: A human, agent, or system entry in a thread's conversation timeline (`ThreadMessage`), optionally carrying attachments and inline resource links. Submissions are idempotent via `commandId`.
- **Run**: A single execution turn initiated by the **Agent** (`AgentRunSummary`), transitioning through `queued`, `running`, `waiting_approval`, `waiting_input`, `completed`, `failed`, or `cancelled`.
- **Sandbox**: A disposable, per-thread Cloudflare Container managed by `SandboxDO` (`uninitialized` -> `restoring` -> `ready` -> `running` -> `checkpointing` -> `sleeping` / `failed`). Runs repository code, background processes, Codex `app-server`, and Mockingbird emulators, sleeping cleanly to $0/hr compute when idle.
- **Checkpoint**: A verified, tenant-scoped durable snapshot persisted to Cloudflare R2 (`CheckpointManifest`) via the strict 8-step checkpoint-before-sleep protocol (git bundle, uncommitted patch, directory backup, non-secret agent session state, Mockingbird archive, startup config, SHA-256 verification).

---

## External Resources

Resources connected to a thread fall into the following canonical external and runtime categories:

- **Repository**: A source code repository (`github_repo`), typically attached by the user or discovered from the prompt.
- **Branch**: A Git branch (`github_branch`) where changes are authored and diffed.
- **Pull Request**: A GitHub Pull Request (`github_pr`), tracking mergeability, review decision, CI check rollup, auto-merge state, and superseding PR chains.
- **Issue**: A GitHub Issue (`github_issue`), tracking open/closed state and state reason (`completed`, `not_planned`, `reopened`). Untrusted issue bodies are always wrapped in `<untrusted_input>` envelopes.
- **Deployment**: A release or deployment check/artifact (`github_release` / `github_check`), tracking CI runs, workflow conclusions, and published release tags.
- **Service**: An emulated external dependency managed by a **Mockingbird** fleet (`mockingbird_fleet`), such as Postgres, Redis, AWS S3/SQS/STS, Stripe, or Resend, inspectable via the Services & Notifications viewer.
- **File**: A workspace file, diff hunk, or captured build/screenshot artifact (`artifact` or file attachment) surfaced in changes or artifact viewers.
- **URL**: An external web reference or link attached to a resource (e.g., GitHub PR/Issue/Check URL, Mockingbird dashboard URL, or external documentation URL).
- **Preview**: A live HTTP preview of an application port running inside a **Sandbox** (`preview`), served exclusively on an isolated origin (`<sandboxId>-<port>.preview.starling.codes`) and authenticated with short-lived HMAC preview tickets.

---

## Thread Statuses

Every thread belongs to **strictly one** of four canonical sidebar sections (`ThreadSection` in [`src/domain/lifecycle.ts`](../src/domain/lifecycle.ts)), derived deterministically from authoritative thread and resource state without an LLM:

| Status | Meaning | Typical Triggers |
| --- | --- | --- |
| **Attention** | Human attention is needed now (the only colored section in the sidebar — blue). | Pending approval, clarification request, provider/auth failure, execution or CI failure, failed/stale/unreviewed blocking resource, or completed work awaiting human feedback. |
| **Working** | Autonomous work is actively progressing. | Active or queued agent **Run**, queued user commands, pending CI checks, auto-merge waiting on checks, or an in-progress deliverable. |
| **Snoozed** | Temporarily deferred while unresolved obligations remain. | Snoozed until a scheduled timestamp (`until_time`) or until a specific event (`until_event`, e.g., CI finishes, PR reviewed/merged, resource reopened). Wakes automatically via `ThreadDO` alarm or webhook. |
| **Settled** | All obligations are resolved or explicitly acknowledged. | Auto-settled when all blocking resources, deliverables, and runs are resolved; or manually settled after explicitly acknowledging each remaining obligation. Automatically reactivates to **Attention** if a blocking resource reopens or fails. |

---

## Vocabulary Drift Rules (Enforced by `npm run arch:check`)

- Sidebar section labels must remain strictly **Attention**, **Working**, **Snoozed**, **Settled** — never "Inbox", "Ready", "Active", "Archived", "Closed", "Todo", or "Done".
- Informational **Associations** (`role: "informational"`) never block automatic settlement; only `blocking` associations do.
- Cancelled or failed checks never silently count as resolved.
