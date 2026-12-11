import { useState } from "react";
import { Bot, Network, Plus, X } from "lucide-react";
import type { ThreadSnapshot, ThreadSummary } from "../../domain/thread.ts";
import { delegateMutation } from "../../sync/mutations.ts";
import { useMutation } from "../../sync/react.tsx";

interface DelegationProps {
  thread: ThreadSnapshot;
  threadsById: ReadonlyMap<string, ThreadSummary>;
  onSelectThread: (id: string) => void;
}

const blankTask = () => ({ title: "", instruction: "" });
const field = "min-w-0 w-full rounded-lg border border-border bg-background px-2 py-1.5 text-sm focus:border-accent";
const action = "inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 font-medium text-muted hover:bg-default/60 hover:text-foreground aria-expanded:bg-default aria-expanded:text-foreground";

export function DelegationPanel(props: DelegationProps) {
  return <ThreadDelegation key={props.thread.id} {...props} />;
}

function ThreadDelegation({ thread, threadsById, onSelectThread }: DelegationProps) {
  const [mode, setMode] = useState<"single" | "swarm" | null>(null);
  const [name, setName] = useState("");
  const [tasks, setTasks] = useState([blankTask(), blankTask()]);
  const [error, setError] = useState("");
  const { mutate, pending } = useMutation(delegateMutation);
  const swarm = mode === "swarm";
  const active = swarm ? tasks : tasks.slice(0, 1);
  const ready = (!swarm || name.trim()) && active.every((task) => task.title.trim() && task.instruction.trim());
  const groups = new Map<string, ThreadSummary[]>();
  for (const child of threadsById.values()) {
    if (child.parentThreadId !== thread.id) continue;
    const key = child.swarmId ?? child.id;
    const group = groups.get(key) ?? [];
    group.push(child);
    groups.set(key, group);
  }

  async function launch() {
    if (pending || !ready) return;
    setError("");
    try {
      await mutate({ parentThreadId: thread.id, assignment: swarm ? { name, tasks } : tasks[0]! });
      setMode(null);
      setTasks([blankTask(), blankTask()]);
      setName("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delegate work.");
    }
  }

  return (
    <section aria-label="Delegation" className="mx-auto w-full max-w-3xl shrink-0 px-1 text-xs">
      <div className="flex min-w-0 items-center gap-1">
        <button type="button" className={action} aria-expanded={mode === "single"} disabled={pending}
          onClick={() => setMode(mode === "single" ? null : "single")}>
          <Bot size={15} aria-hidden /> Sub-agent
        </button>
        <button type="button" className={action} aria-expanded={swarm} disabled={pending}
          onClick={() => setMode(swarm ? null : "swarm")}>
          <Network size={15} aria-hidden /> Swarm
        </button>
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
          {[...groups].map(([key, children]) => (
            <div key={key} className="flex shrink-0 items-center gap-1 border-l border-border pl-2">
              {children[0]?.swarmName && <span className="max-w-28 truncate font-medium">{children[0].swarmName}</span>}
              {children.map((child) => (
                <button key={child.id} type="button" onClick={() => onSelectThread(child.id)}
                  title={child.title + " · " + child.statusLabel}
                  className="flex items-center gap-1.5 rounded-lg bg-surface-secondary px-2 py-1 hover:bg-default">
                  <span className={`size-1.5 rounded-full ${child.hasPendingApproval ? "bg-warning" : child.hasActiveAgent ? "animate-pulse bg-accent" : "bg-muted"}`} />
                  <span className="max-w-32 truncate">{child.title}</span>
                  <span className="max-w-32 truncate text-muted">{child.statusLabel}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
      {mode && (
        <form className="my-1 max-h-[38dvh] space-y-2 overflow-y-auto rounded-xl border border-border bg-surface p-2"
          onSubmit={(event) => { event.preventDefault(); void launch(); }}>
          <fieldset disabled={pending} className="min-w-0 space-y-2">
            {swarm && <input className={field} aria-label="Swarm name" placeholder="Swarm name" required maxLength={80}
              value={name} onChange={(event) => setName(event.target.value)} />}
            {active.map((task, index) => (
              <div key={index} className="flex items-start gap-1">
                <div className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  <input className={field} required maxLength={120} aria-label={`Task ${index + 1} title`}
                    placeholder={swarm ? `Task ${index + 1} title` : "Task title"} value={task.title}
                    onChange={(event) => setTasks(tasks.map((t, i) => i === index ? { ...t, title: event.target.value } : t))} />
                  <textarea className={field} rows={2} required maxLength={20000} aria-label={`Task ${index + 1} instruction`}
                    placeholder="Give this agent a self-contained instruction" value={task.instruction}
                    onChange={(event) => setTasks(tasks.map((t, i) => i === index ? { ...t, instruction: event.target.value } : t))} />
                </div>
                {swarm && tasks.length > 2 && <button type="button" className={action} aria-label={`Remove task ${index + 1}`}
                  onClick={() => setTasks(tasks.filter((_, i) => i !== index))}><X size={14} /></button>}
              </div>
            ))}
            {error && <p role="alert" className="text-danger">{error}</p>}
            <div className="flex flex-wrap items-center gap-1">
              {swarm && tasks.length < 8 && <button type="button" className={action}
                onClick={() => setTasks([...tasks, blankTask()])}><Plus size={14} /> Add task</button>}
              <button type="button" className={action + " ml-auto"} onClick={() => setMode(null)}>Cancel</button>
              <button type="submit" disabled={!ready} className="rounded-lg bg-accent px-3 py-1.5 font-medium text-accent-foreground disabled:opacity-50">
                {pending ? "Launching…" : swarm ? `Launch swarm (${tasks.length})` : "Launch sub-agent"}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </section>
  );
}
