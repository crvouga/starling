import type { ThreadSummary } from "./thread.ts";

export interface ThreadTreeRow {
  readonly thread: ThreadSummary;
  readonly parentId: string | null;
  readonly depth: number;
  readonly descendants: number;
  readonly settled: number;
  readonly attention: number;
}

/** Preorder across lifecycle sections. Preserve input order among siblings and roots. */
export function buildThreadTree(threads: readonly ThreadSummary[]): ThreadTreeRow[] {
  const byId = new Map<string, ThreadSummary>();
  for (const thread of threads) if (!byId.has(thread.id)) byId.set(thread.id, thread);

  const parents = new Map<string, string>();
  for (const { id, parentThreadId } of byId.values()) {
    if (parentThreadId && byId.has(parentThreadId)) parents.set(id, parentThreadId);
  }

  // Cut one edge per cycle, including self-links. Never discard a branch attached to a cycle.
  const visited = new Set<string>();
  for (const id of parents.keys()) {
    if (visited.has(id)) continue;
    const path = new Set<string>();
    let cursor: string | undefined = id;
    while (cursor !== undefined && !visited.has(cursor)) {
      visited.add(cursor);
      path.add(cursor);
      cursor = parents.get(cursor);
    }
    if (cursor !== undefined && path.has(cursor)) parents.delete(cursor);
  }

  const children = new Map<string | null, string[]>();
  for (const id of byId.keys()) {
    const parent = parents.get(id) ?? null;
    const siblings = children.get(parent) ?? [];
    siblings.push(id);
    children.set(parent, siblings);
  }
  const childIds = (parent: string | null) => children.get(parent) ?? [];

  const rows = new Map<string, { -readonly [K in keyof ThreadTreeRow]: ThreadTreeRow[K] }>();
  const stack = childIds(null).reverse();
  while (stack.length) {
    const id = stack.pop()!;
    const parentId = parents.get(id) ?? null;
    const depth = parentId === null ? 0 : rows.get(parentId)!.depth + 1;
    rows.set(id, { thread: byId.get(id)!, parentId, depth, descendants: 0, settled: 0, attention: 0 });
    const branch = childIds(id);
    for (let i = branch.length - 1; i >= 0; i--) stack.push(branch[i]!);
  }

  const ordered = [...rows.values()];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const row = ordered[i]!;
    if (row.parentId === null) continue;
    const parent = rows.get(row.parentId)!;
    parent.descendants += row.descendants + 1;
    parent.settled += row.settled + Number(row.thread.section === "settled");
    parent.attention += row.attention + Number(row.thread.section === "attention");
  }
  return ordered;
}

/** Search includes ancestors for context. A folded branch still reveals the selection path. */
export function visibleThreadTree(
  rows: readonly ThreadTreeRow[],
  folded: ReadonlySet<string>,
  selectedId: string | null,
  term: string,
) {
  const matches = new Set<string>();
  const path = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const { thread, parentId } = rows[i]!;
    if (term && [thread.title, thread.statusLabel, ...thread.resourceBadges]
      .some((value) => value.toLowerCase().includes(term))) matches.add(thread.id);
    if (term ? matches.has(thread.id) : thread.id === selectedId) path.add(thread.id);
    if (parentId !== null && path.has(thread.id)) path.add(parentId);
  }
  let hiddenBelow = Infinity;
  const visible = rows.filter(({ thread, depth }) => {
    if (term) return path.has(thread.id);
    if (depth <= hiddenBelow) hiddenBelow = Infinity;
    if (hiddenBelow !== Infinity) return path.has(thread.id);
    if (folded.has(thread.id)) hiddenBelow = depth;
    return true;
  });
  return { visible, matches };
}
