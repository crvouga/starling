import { useState, type ReactNode } from "react";
import { Alert, Button, Chip, Disclosure, Spinner } from "@heroui/react";
import { Check, ChevronRight, Loader2, ShieldAlert, Terminal, X } from "lucide-react";
import { MarkdownView } from "../components/MarkdownView.tsx";

/**
 * HeroUI OSS v3 composition kit used when `@heroui-pro/react` is not authenticated.
 * Strictly composes native `@heroui/react` primitives and semantic Tailwind tokens.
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
        <div
          title={props.timestamp}
          className="max-w-full sm:max-w-[82%] rounded-2xl bg-default/70 px-4 py-3 text-sm leading-relaxed text-foreground whitespace-pre-wrap break-words"
        >
          {props.text}
        </div>
        <span className="px-1.5 text-[11px] text-muted opacity-0 transition-opacity group-hover:opacity-100">
          {props.timestamp}
        </span>
      </div>
    );
  }

  if (props.role === "system") {
    return (
      <div
        title={props.timestamp}
        className="py-1 text-xs text-muted leading-relaxed whitespace-pre-wrap break-words"
      >
        {props.text}
      </div>
    );
  }

  // Assistant (Agent) messages: borderless, flat editorial prose directly on the canvas.
  return (
    <div className="group w-full min-w-0">
      <div title={props.timestamp} className="w-full min-w-0">
        <MarkdownView text={props.text} />
      </div>
      {props.streaming && (
        <div className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted">
          <Spinner size="sm" />
          <span>Working…</span>
        </div>
      )}
      {props.footer && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">{props.footer}</div>
      )}
      <div className="mt-1 text-[11px] text-muted opacity-0 transition-opacity group-hover:opacity-100">
        {props.timestamp}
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

  const statusTextClass =
    props.status === "failed"
      ? "text-danger"
      : props.status === "waiting_approval"
        ? "text-warning"
        : props.status === "running"
          ? "text-accent"
          : "text-muted";

  const dotClass =
    props.status === "failed"
      ? "bg-danger"
      : props.status === "waiting_approval"
        ? "bg-warning"
        : "bg-success";

  return (
    <div className="w-full min-w-0">
      <Disclosure isExpanded={expanded} onExpandedChange={setExpanded}>
        <div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-default/50">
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

          <div className="flex shrink-0 items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${statusTextClass}`}>
              {props.status === "running" ? (
                <Loader2 className="size-3 animate-spin text-accent" />
              ) : (
                <span className={`size-1.5 rounded-full ${dotClass}`} />
              )}
              <span>{statusText}</span>
            </span>
            {props.action}
          </div>
        </div>

        {hasDetails && (
          <Disclosure.Content>
            <Disclosure.Body className="ml-4 mt-1 mb-1.5 space-y-2 border-l border-border pl-3 py-1">
              {props.summary && <p className="text-xs text-muted">{props.summary}</p>}
              {props.output && (
                <pre className="max-h-60 overflow-auto rounded-lg border border-border/70 bg-surface-secondary px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground">
                  {props.output}
                </pre>
              )}
              {props.diff && (
                <pre className="max-h-72 overflow-auto rounded-lg border border-border/70 bg-surface-secondary px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground">
                  {props.diff}
                </pre>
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
          <pre className="overflow-x-auto rounded-lg border border-border/70 bg-surface-secondary px-2.5 py-1.5 font-mono text-[11px] text-foreground">
            <code>{props.command}</code>
          </pre>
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
