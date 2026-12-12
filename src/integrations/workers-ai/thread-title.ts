/**
 * Thread titles written by the model: a few specific words naming the work, so the Threads list
 * reads as a list of tasks rather than a list of first messages ("hello", "can you look at…").
 */
import { z } from "zod";
import { consumeWorkersAiResponse, runWorkersAiStructuredOutput, type WorkersAiBinding } from "./agent.ts";

/** The structured-output schema name; the local simulation recognises title requests by it. */
export const THREAD_TITLE_SCHEMA_NAME = "thread_title";
export const MAX_THREAD_TITLE_CHARS = 80;

const MAX_MESSAGE_CHARS = 1_500;
const MAX_EXCERPT_CHARS = 6_000;

const SYSTEM_PROMPT = [
  "Name each thread after the work the user wants to accomplish.",
  "Reply with a title of 2 to 7 words that says what the work is: name the deliverable, subject, repository or question when the conversation does.",
  "Sentence case. No quotes, no trailing punctuation, no emoji, no prefix such as 'Title:'.",
  "When there is no task yet (a greeting, say), describe the conversation plainly, e.g. 'Greeting and introductions'.",
].join(" ");

/** One line, no wrapping quotes or trailing punctuation, at most `MAX_THREAD_TITLE_CHARS`. Null when nothing is left. */
export function cleanThreadTitle(raw: string): string | null {
  let title = (raw.split("\n").find((line) => line.trim().length > 0) ?? "")
    .replace(/^\s*(?:title|thread title)\s*:\s*/i, "")
    .replace(/^[#*\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  title = title.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
  title = title.replace(/[.!?:;,\s]+$/, "").trim();
  if (title.length > MAX_THREAD_TITLE_CHARS) {
    const cut = title.slice(0, MAX_THREAD_TITLE_CHARS - 1);
    title = (cut.lastIndexOf(" ") > MAX_THREAD_TITLE_CHARS / 2 ? cut.slice(0, cut.lastIndexOf(" ")) : cut).trim() + "…";
  }
  return title.length > 0 ? title : null;
}

/** The part of a conversation a title is written from: its opening requests and where it ended up. */
export function titleExcerpt(conversation: readonly { role: string; content: string }[]): string {
  const clip = (text: string) => (text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text);
  const users = conversation.filter((m) => m.role === "user" && m.content.trim().length > 0);
  const lastAssistant = [...conversation].reverse().find((m) => m.role === "assistant" && m.content.trim().length > 0);
  const lines = users.slice(0, 3).map((m) => `User: ${clip(m.content.trim())}`);
  if (users.length > 3) lines.push(`User (latest): ${clip(users.at(-1)!.content.trim())}`);
  if (lastAssistant) lines.push(`Agent: ${clip(lastAssistant.content.trim())}`);
  return lines.join("\n\n").slice(0, MAX_EXCERPT_CHARS);
}

/** Asks the model for a title. Null when there is nothing to title or the model gives nothing usable. */
export async function generateThreadTitle(params: {
  ai: WorkersAiBinding;
  model?: string;
  conversation: readonly { role: string; content: string }[];
  threadId?: string;
  retryDelaysMs?: readonly number[];
  /**
   * Ask for the title as plain text on exactly `model`, with no structured output and no fallback
   * models: a user's own endpoint may not support JSON schemas, and titles stay on that endpoint.
   */
  plainText?: boolean;
  signal?: AbortSignal;
}): Promise<string | null> {
  const excerpt = titleExcerpt(params.conversation);
  if (!excerpt) return null;
  if (params.plainText) {
    if (!params.model) throw new Error("A plain-text title needs a model.");
    const raw = await params.ai.run(
      params.model,
      {
        messages: [
          { role: "system", content: `${SYSTEM_PROMPT} Reply with the title only.` },
          { role: "user", content: `Title this thread.\n\n${excerpt}` },
        ],
        stream: false,
        max_tokens: 1_024,
      },
      params.signal ? { signal: params.signal } : undefined,
    );
    const { text } = await consumeWorkersAiResponse(raw);
    return cleanThreadTitle(text);
  }
  const { data } = await runWorkersAiStructuredOutput({
    ai: params.ai,
    model: params.model,
    schemaName: THREAD_TITLE_SCHEMA_NAME,
    schema: z.object({ title: z.string() }),
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: `Title this thread.\n\n${excerpt}` },
    ],
    threadId: params.threadId,
    // A title is not worth a long wait: one quick retry per model, then the next model.
    retryDelaysMs: params.retryDelaysMs ?? [1_000],
  });
  return cleanThreadTitle(data.title);
}
