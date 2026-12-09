import type { ResourceAssociation } from "./resources.ts";
import type { MessageAttachment } from "./thread.ts";
import { assertNever } from "./types.ts";

export type IntentShortcutId =
  | "add_script"
  | "add_service"
  | "add_repository"
  | "start_preview"
  | "configure_environment"
  | "fix_ci"
  | "configure_ci"
  | "add_dependency"
  | "configure_deployment"
  | "reproduce_bug"
  | "run_tests";

export interface IntentShortcut {
  readonly id: IntentShortcutId;
  readonly label: string;
  readonly description: string;
  readonly category: "repository" | "service" | "verification" | "delivery";
}

export const INTENT_SHORTCUTS: readonly IntentShortcut[] = [
  {
    id: "add_script",
    label: "Add Script",
    description: "Have the agent add and verify a runnable script in package.json.",
    category: "repository",
  },
  {
    id: "add_service",
    label: "Add Service",
    description: "Configure a Mockingbird service in mockingbird.json and wire it into the app.",
    category: "service",
  },
  {
    id: "add_repository",
    label: "Add Repository",
    description: "Discover and associate a GitHub repository with this thread.",
    category: "repository",
  },
  {
    id: "start_preview",
    label: "Start Preview",
    description: "Boot the application dev server and attach an isolated Preview resource.",
    category: "service",
  },
  {
    id: "configure_environment",
    label: "Configure Environment",
    description: "Discover repo conventions and set up portable repository-owned config.",
    category: "repository",
  },
  {
    id: "fix_ci",
    label: "Fix CI",
    description: "Inspect failing GitHub Actions checks, fix the root cause, and verify tests.",
    category: "verification",
  },
  {
    id: "configure_ci",
    label: "Configure CI",
    description: "Create a standard GitHub Actions workflow under .github/workflows/.",
    category: "verification",
  },
  {
    id: "add_dependency",
    label: "Add Dependency",
    description: "Install a dependency and integrate it with local Mockingbird emulation if needed.",
    category: "repository",
  },
  {
    id: "configure_deployment",
    label: "Configure Deployment",
    description: "Add portable repository-owned deployment config and release workflow.",
    category: "delivery",
  },
  {
    id: "reproduce_bug",
    label: "Reproduce Bug",
    description: "Write a deterministic failing test reproducing the reported issue.",
    category: "verification",
  },
  {
    id: "run_tests",
    label: "Run Tests",
    description: "Execute the repository test suite and summarize failures or coverage.",
    category: "verification",
  },
];

export interface ComposedIntentMessage {
  readonly text: string;
  readonly attachments: readonly MessageAttachment[];
}

/**
 * Composes a visible, transparent user instruction for an intent shortcut.
 * Never executes hidden side effects and never confers elevated authorization:
 * everything flows through the standard Thread message -> Agent run pipeline.
 */
export function composeIntentInstruction(params: {
  intentId: IntentShortcutId;
  resource?: ResourceAssociation;
  detail?: string;
}): ComposedIntentMessage {
  const ref = params.resource ? ` (${params.resource.displayName})` : "";
  const extra = params.detail?.trim() ? ` ${params.detail.trim()}` : "";
  const attachments: MessageAttachment[] = params.resource
    ? [
        {
          kind:
            params.resource.type === "github_pr"
              ? "github_pr"
              : params.resource.type === "github_issue"
                ? "github_issue"
                : "github_repo",
          label: params.resource.displayName,
          resourceId: params.resource.id,
          url: params.resource.url,
        },
      ]
    : [];

  switch (params.intentId) {
    case "add_script":
      return {
        text: `Add an appropriate runnable script to package.json${ref}, verify that it executes cleanly, and keep configuration standard and portable.${extra}`,
        attachments,
      };
    case "add_service":
      return {
        text: `Configure the required infrastructure service using Mockingbird in mockingbird.json${ref}, integrate the emulated endpoint into the application, verify it end-to-end, and associate the Service resource with this thread.${extra}`,
        attachments,
      };
    case "add_repository":
      return {
        text: `Discover and associate the relevant GitHub repository with this thread, inspect its conventions, and summarize what is configured.${extra}`,
        attachments,
      };
    case "start_preview":
      return {
        text: `Start the application development process${ref} with its Mockingbird services, verify readiness, and associate the live Preview resource with this thread.${extra}`,
        attachments,
      };
    case "configure_environment":
      return {
        text: `Inspect repository conventions (package.json, .env.example, mockingbird.json)${ref}, configure a portable local/cloud development environment in the repository without storing secrets, and verify startup.${extra}`,
        attachments,
      };
    case "fix_ci":
      return {
        text: `Inspect the failing CI check${ref}, diagnose the root cause, implement and test the fix locally, and push the update for verification.${extra}`,
        attachments,
      };
    case "configure_ci":
      return {
        text: `Add a standard GitHub Actions verification workflow under .github/workflows/${ref} that runs typecheck, tests, and build cleanly.${extra}`,
        attachments,
      };
    case "add_dependency":
      return {
        text: `Add and integrate the needed dependency${ref} in package.json, ensuring any external service dependency is emulated through Mockingbird by default.${extra}`,
        attachments,
      };
    case "configure_deployment":
      return {
        text: `Add portable repository-owned deployment configuration and a GitHub Actions deployment workflow${ref} with secret documentation and smoke verification.${extra}`,
        attachments,
      };
    case "reproduce_bug":
      return {
        text: `Reproduce the reported bug${ref} with a deterministic automated test using Mockingbird where external dependencies are involved, then report findings.${extra}`,
        attachments,
      };
    case "run_tests":
      return {
        text: `Run the repository test suite${ref} using Mockingbird emulated dependencies and report the results.${extra}`,
        attachments,
      };
    default:
      return assertNever(params.intentId, "Unknown intent shortcut");
  }
}
