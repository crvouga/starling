import { useState, type ReactNode } from "react";
import {
  Alert,
  Avatar,
  Button,
  Chip,
  Disclosure,
  Spinner,
  Surface,
} from "@heroui/react";
import { Bird, Check, ChevronRight, ShieldAlert, Terminal, X } from "lucide-react";
import { MarkdownView } from "../components/MarkdownView.tsx";

/**
 * HeroUI v3 composition kit used when `@heroui-pro/react` is not authenticated.
 * Strictly composes native `@heroui/react` primitives and semantic Tailwind tokens
 * (`Surface`, `Avatar`, `Chip`, `Disclosure`, `Alert`, `Button`, `Spinner`) — zero bespoke chat chrome.
 */
export const UI_KIT_SOURCE = "heroui-oss" as const;

export function MessageCard(props: {
  role: "user" | "assistant" | "system";
  text: string;
  streaming?: boolean;
  timestamp: string;
  footer?: ReactNode;
}) {
  if (props.role === "user") {
    return (
      <div className="group flex flex-col items-end gap-1">
        <Surface
          variant="secondary"
          title={props.timestamp}
          className="max-w-full sm:max-w-[82%] rounded-2xl border border-border/60 px-4 py-2.5 text-sm leading-relaxed text-foreground whitespace-pre-wrap break-words shadow-xs"
        >
          {props.text}
        </Surface>
        <span className="px-1.5 text-[11px] text-muted opacity-0 transition-opacity group-hover:opacity-100">
          {props.timestamp}
        </span>
      </div>
    );
  }

  if (props.role === "system") {
    return (
      <Surface
        variant="transparent"
        title={props.timestamp}
        className="py-1 text-xs text-muted leading-relaxed whitespace-pre-wrap break-words"
      >
        {props.text}
      </Surface>
    );
  }

  // Assistant (Starling Agent) message: HeroUI Avatar header + clean editorial Markdown + inline resource chips.
  return (
    <div className="group flex w-full min-w-0 items-start gap-3">
      <Avatar size="sm" color="accent" variant="soft" className="mt-0.5 size-7 shrink-0">
        <Avatar.Fallback>
          <Bird className="size-3.5 text-accent" />
        </Avatar.Fallback>
      </Avatar>

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold tracking-tight text-foreground">Starling</span>
          <span className="text-[11px] text-muted">{props.timestamp}</span>
        </div>

        <div className="w-full min-w-0">
          <MarkdownView text={props.text} />
        </div>

        {props.streaming && (
          <Chip size="sm" variant="soft" color="accent" className="mt-1 inline-flex items-center gap-1.5">
            <Spinner size="sm" />
            <span>Working…</span>
          </Chip>
        )}

        {props.footer && (
          <div className="pt-1 flex flex-wrap items-center gap-1.5">{props.footer}</div>
        )}
      </div>
    </div>
  );
}

export function ToolStepCard(props: {
  title: string;
  status: "running" | "completed" | "failed" | "waiting_approval";
  summary?: string;
  output?: string;
  diff?: string;
  action?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasDetails = Boolean(props.summary || props.output || props.diff);

  const statusText =
    props.status === "waiting_approval"
      ? "Needs approval"
      : props.status === "running"
        ? "Running"
        : props.status === "failed"
          ? "Failed"
          : "Done";

  const statusColor =
    props.status === "failed"
      ? "danger"
      : props.status === "waiting_approval"
        ? "warning"
        : props.status === "running"
          ? "accent"
          : "default";

  return (
    <div className="w-full min-w-0 pl-10">
      <Disclosure isExpanded={expanded} onExpandedChange={setExpanded}>
        <Surface
          variant="transparent"
          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 transition-colors hover:bg-default/50"
        >
          <Disclosure.Heading className="min-w-0 flex-1">
            <Disclosure.Trigger
              isDisabled={!hasDetails}
              className="flex w-full min-w-0 items-center gap-2 text-left text-xs text-foreground/90"
            >
              <Terminal className="size-3.5 shrink-0 text-muted" />
              <span className="truncate font-medium">{props.title}</span>
              {hasDetails && (
                <ChevronRight
                  className={`size-3.5 shrink-0 text-muted transition-transform duration-150 ${
                    expanded ? "rotate-90" : ""
                  }`}
                />
              )}
            </Disclosure.Trigger>
          </Disclosure.Heading>

          <div className="flex shrink-0 items-center gap-1.5">
            <Chip
              size="sm"
              variant="soft"
              color={statusColor}
              className="h-5 px-2 text-[10px] font-medium"
            >
              {props.status === "running" && <Spinner size="sm" className="mr-1 size-2.5" />}
              <span>{statusText}</span>
            </Chip>
            {props.action}
          </div>
        </Surface>

        {hasDetails && (
          <Disclosure.Content>
            <Disclosure.Body className="ml-3 mt-1 mb-1.5 space-y-2 border-l border-border pl-3 py-1">
              {props.summary && <p className="text-xs text-muted">{props.summary}</p>}
              {props.output && (
                <Surface
                  variant="secondary"
                  className="max-h-60 overflow-auto rounded-lg border border-border/70 px-3 py-2"
                >
                  <pre className="m-0 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words">
                    {props.output}
                  </pre>
                </Surface>
              )}
              {props.diff && (
                <Surface
                  variant="secondary"
                  className="max-h-72 overflow-auto rounded-lg border border-border/70 px-3 py-2"
                >
                  <pre className="m-0 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words">
                    {props.diff}
                  </pre>
                </Surface>
              )}
            </Disclosure.Body>
          </Disclosure.Content>
        )}
      </Disclosure>
    </div>
  );
}

export function ApprovalPromptCard(props: {
  title: string;
  description: string;
  command?: string;
  status: "pending" | "approved" | "denied";
  busy?: boolean;
  onApprove: () => void;
  onDeny: () => void;
}) {
  return (
    <Alert
      status={
        props.status === "denied"
          ? "danger"
          : props.status === "approved"
            ? "success"
            : "warning"
      }
      className="rounded-xl"
    >
      <Alert.Indicator>
        <ShieldAlert className="size-4" />
      </Alert.Indicator>
      <Alert.Content className="w-full space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Alert.Title className="text-xs font-semibold">{props.title}</Alert.Title>
          <Chip
            size="sm"
            variant="soft"
            color={
              props.status === "approved"
                ? "success"
                : props.status === "denied"
                  ? "danger"
                  : "warning"
            }
          >
            {props.status}
          </Chip>
        </div>
        <Alert.Description className="text-xs leading-relaxed">
          {props.description}
        </Alert.Description>
        {props.command && (
          <Surface
            variant="secondary"
            className="overflow-x-auto rounded-lg border border-border/70 px-2.5 py-1.5"
          >
            <code className="font-mono text-[11px] text-foreground">{props.command}</code>
          </Surface>
        )}
        {props.status === "pending" && (
          <div className="flex items-center gap-2 pt-0.5">
            <Button
              size="sm"
              variant="primary"
              isDisabled={props.busy}
              onPress={props.onApprove}
              className="h-7 px-3 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Check className="size-3.5" />
              Approve
            </Button>
            <Button
              size="sm"
              variant="danger-soft"
              isDisabled={props.busy}
              onPress={props.onDeny}
              className="h-7 px-3 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <X className="size-3.5" />
              Deny
            </Button>
          </div>
        )}
      </Alert.Content>
    </Alert>
  );
}
