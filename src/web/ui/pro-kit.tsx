import type { ReactNode } from "react";
import { ApprovalCard } from "@heroui-pro/react/approval-card";
import { ChatMessage } from "@heroui-pro/react/chat-message";
import { ChatTool } from "@heroui-pro/react/chat-tool";
import { CodeBlock } from "@heroui-pro/react/code-block";
import { Markdown } from "@heroui-pro/react/markdown";

/**
 * Licensed HeroUI Pro adapter, automatically selected by `vite.config.ts`
 * when `@heroui-pro/react` has been authenticated via `npx heroui-pro login`
 * or `HEROUI_AUTH_TOKEN`.
 */
export const UI_KIT_SOURCE = "heroui-pro" as const;

export function MessageCard(props: {
  role: "user" | "assistant" | "system";
  text: string;
  streaming?: boolean;
  timestamp: string;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <ChatMessage
      placement={props.role === "user" ? "end" : "start"}
      variant={props.role === "user" ? "bubble" : "flat"}
    >
      <ChatMessage.Content>
        {props.text.trim().length > 0 && <Markdown>{props.text}</Markdown>}
        {props.children}
        {props.footer && <div className="mt-2 flex flex-wrap gap-2">{props.footer}</div>}
      </ChatMessage.Content>
    </ChatMessage>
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
  const mappedStatus =
    props.status === "failed"
      ? "error"
      : props.status === "running"
        ? "running"
        : "completed";
  return (
    <ChatTool status={mappedStatus} title={props.title}>
      {props.summary && <p className="text-xs text-muted">{props.summary}</p>}
      {props.output && <CodeBlock code={props.output} language="bash" />}
      {props.diff && <CodeBlock code={props.diff} language="diff" />}
      {props.action}
    </ChatTool>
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
    <ApprovalCard
      title={props.title}
      description={props.command ? `${props.description}\n${props.command}` : props.description}
      status={props.status}
      onApprove={props.onApprove}
      onReject={props.onDeny}
      isDisabled={props.busy}
    />
  );
}
