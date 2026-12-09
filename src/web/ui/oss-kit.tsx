import { useState, type ReactNode } from "react";
import { Alert, Button, Chip, Disclosure, Spinner, Surface } from "@heroui/react";
import { Ban, Bird, Check, ChevronRight, CircleCheck, ShieldAlert, Terminal } from "lucide-react";
import { MarkdownView } from "../components/MarkdownView.tsx";
import { humanizeToolName } from "./icons.tsx";

/**
 * HeroUI v3 composition kit used when `@heroui-pro/react` is not authenticated.
 * Strictly composes native `@heroui/react` primitives and semantic Tailwind tokens
 * (`Surface`, `Chip`, `Disclosure`, `Alert`, `Button`, `Spinner`) — zero bespoke chat chrome.
 *
 * Color discipline: neutral by default; warning/danger only for what needs the user.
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
          className="max-w-[88%] rounded-3xl rounded-br-lg px-4 py-3 text-base leading-relaxed text-foreground whitespace-pre-wrap break-words md:max-w-[82%] md:text-sm"
        >
          {props.text}
        </Surface>
        <span className="px-2 text-xs text-muted opacity-0 transition-opacity group-hover:opacity-100">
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
        className="py-1 text-sm text-muted leading-relaxed whitespace-pre-wrap break-words md:text-xs"
      >
        {props.text}
      </Surface>
    );
  }

  // Assistant (Starling Agent): quiet byline, then full-width Markdown + inline resource chips.
  return (
    <div className="group flex w-full min-w-0 flex-col gap-2">
      <div className="flex items-center gap-2 text-muted">
        <Bird aria-hidden="true" className="size-4 shrink-0" />
        <span className="text-sm font-semibold tracking-tight text-foreground md:text-xs">
          Starling
        </span>
        <span className="text-sm md:text-xs">{props.timestamp}</span>
      </div>

      <div className="w-full min-w-0">
        <MarkdownView text={props.text} />
      </div>

      {props.streaming && (
        <div role="status" className="inline-flex items-center gap-2 text-sm text-muted md:text-xs">
          <Spinner size="sm" />
          <span>Working</span>
        </div>
      )}

      {props.footer && <div className="flex flex-wrap items-center gap-2 pt-1">{props.footer}</div>}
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

  return (
    <div className="w-full min-w-0">
      <Disclosure isExpanded={expanded} onExpandedChange={setExpanded}>
        <Surface
          variant="transparent"
          className="flex min-h-11 items-center justify-between gap-2 rounded-xl px-2 transition-colors hover:bg-default/60 md:min-h-9"
        >
          <Disclosure.Heading className="min-w-0 flex-1">
            <Disclosure.Trigger
              isDisabled={!hasDetails}
              className="flex min-h-11 w-full min-w-0 items-center gap-2.5 text-left text-sm text-foreground/90 md:min-h-9 md:text-[0.8125rem]"
            >
              <Terminal aria-hidden="true" className="size-4 shrink-0 text-muted" />
              <span className="truncate font-medium">{humanizeToolName(props.title)}</span>
              {hasDetails && (
                <ChevronRight
                  aria-hidden="true"
                  className={`size-4 shrink-0 text-muted transition-transform duration-150 ${
                    expanded ? "rotate-90" : ""
                  }`}
                />
              )}
            </Disclosure.Trigger>
          </Disclosure.Heading>

          <div className="flex shrink-0 items-center gap-1.5">
            {props.status === "running" && (
              <span role="status" aria-label="Running" className="inline-flex">
                <Spinner size="sm" />
              </span>
            )}
            {props.status === "completed" && (
              <CircleCheck role="img" aria-label="Done" className="size-4 text-muted" />
            )}
            {props.status === "failed" && (
              <Chip size="sm" variant="soft" color="danger" className="h-6 px-2 text-xs font-medium">
                Failed
              </Chip>
            )}
            {props.status === "waiting_approval" && (
              <Chip size="sm" variant="soft" color="warning" className="h-6 px-2 text-xs font-medium">
                Needs approval
              </Chip>
            )}
            {props.action}
          </div>
        </Surface>

        {hasDetails && (
          <Disclosure.Content>
            <Disclosure.Body className="mt-1 mb-1.5 ml-4 space-y-2 border-l border-border py-1 pl-3">
              {props.summary && <p className="text-sm text-muted md:text-xs">{props.summary}</p>}
              {props.output && (
                <Surface
                  variant="secondary"
                  className="max-h-60 overflow-auto rounded-xl border border-border/70 px-3 py-2.5"
                >
                  <pre className="m-0 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
                    {props.output}
                  </pre>
                </Surface>
              )}
              {props.diff && (
                <Surface
                  variant="secondary"
                  className="max-h-72 overflow-auto rounded-xl border border-border/70 px-3 py-2.5"
                >
                  <pre className="m-0 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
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
  const resolved = props.status !== "pending";
  return (
    <Alert
      status={
        props.status === "denied" ? "default" : props.status === "approved" ? "default" : "warning"
      }
      className="rounded-2xl"
    >
      <Alert.Indicator>
        {resolved ? (
          props.status === "approved" ? (
            <Check className="size-5" />
          ) : (
            <Ban className="size-5" />
          )
        ) : (
          <ShieldAlert className="size-5" />
        )}
      </Alert.Indicator>
      <Alert.Content className="w-full space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <Alert.Title className="text-base font-semibold md:text-sm">{props.title}</Alert.Title>
          {resolved && (
            <span className="shrink-0 text-sm text-muted md:text-xs">
              {props.status === "approved" ? "Approved" : "Denied"}
            </span>
          )}
        </div>
        <Alert.Description className="text-sm leading-relaxed md:text-xs">
          {props.description}
        </Alert.Description>
        {props.command && (
          <Surface
            variant="secondary"
            className="overflow-x-auto rounded-xl border border-border/70 px-3 py-2"
          >
            <code className="font-mono text-xs text-foreground">{props.command}</code>
          </Surface>
        )}
        {props.status === "pending" && (
          <div className="flex items-center gap-2 pt-1">
            <Button
              size="lg"
              variant="primary"
              isDisabled={props.busy}
              onPress={props.onApprove}
              className="whitespace-nowrap"
            >
              <Check />
              Approve
            </Button>
            <Button
              size="lg"
              variant="secondary"
              isDisabled={props.busy}
              onPress={props.onDeny}
              className="whitespace-nowrap"
            >
              <Ban />
              Deny
            </Button>
          </div>
        )}
      </Alert.Content>
    </Alert>
  );
}
