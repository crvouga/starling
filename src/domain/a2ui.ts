/**
 * A2UI (Agent-to-User Interface, v0.8) — the pure half: extracting A2UI blocks from agent
 * messages, applying server messages to surfaces, resolving bound values against the data model,
 * and building the `userAction` sent back to the agent. Rendering lives in the web layer.
 *
 * Transport: the agent replies with a fenced ```a2ui block whose body is JSONL (one server message
 * per line; pretty-printed objects are tolerated). Supported server messages: `surfaceUpdate`,
 * `dataModelUpdate`, `beginRendering`, `deleteSurface`. The user's actions travel back as a user
 * message holding a fenced ```a2ui-action block with one `userAction` object.
 */

export type A2uiJson = null | boolean | number | string | A2uiJson[] | { [key: string]: A2uiJson };
type JsonObject = { [key: string]: A2uiJson };

export interface A2uiComponent {
  readonly id: string;
  /** Catalog name, e.g. `Text`, `Button`, `Column`. */
  readonly type: string;
  readonly props: JsonObject;
}

export interface A2uiSurface {
  readonly surfaceId: string;
  readonly root: string | null;
  readonly components: ReadonlyMap<string, A2uiComponent>;
  readonly data: JsonObject;
}

export interface A2uiUserAction {
  readonly name: string;
  readonly surfaceId: string;
  readonly sourceComponentId: string;
  readonly timestamp: string;
  readonly context: JsonObject;
}

export type MessageSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "a2ui"; readonly source: string; readonly complete: boolean };

const A2UI_FENCE_OPEN = /^(\s*)(`{3,}|~{3,})\s*a2ui\s*$/i;

/**
 * Splits a message into Markdown and A2UI segments. An unterminated ```a2ui fence (still
 * streaming) becomes an incomplete segment so its raw JSON is never shown as text.
 */
export function splitA2uiSegments(text: string): MessageSegment[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const segments: MessageSegment[] = [];
  let markdown: string[] = [];
  const flushMarkdown = () => {
    const joined = markdown.join("\n");
    if (joined.trim().length > 0) segments.push({ kind: "markdown", text: joined });
    markdown = [];
  };
  let i = 0;
  while (i < lines.length) {
    const open = A2UI_FENCE_OPEN.exec(lines[i] ?? "");
    if (!open) {
      markdown.push(lines[i] ?? "");
      i += 1;
      continue;
    }
    const fence = open[2]!;
    const close = new RegExp(`^\\s*${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
    const body: string[] = [];
    i += 1;
    let complete = false;
    while (i < lines.length) {
      if (close.test(lines[i] ?? "")) {
        complete = true;
        i += 1;
        break;
      }
      body.push(lines[i] ?? "");
      i += 1;
    }
    flushMarkdown();
    segments.push({ kind: "a2ui", source: body.join("\n"), complete });
  }
  flushMarkdown();
  return segments;
}

/** Splits concatenated / newline-delimited / pretty-printed JSON values into top-level values. */
export function splitJsonValues(source: string): { values: A2uiJson[]; errors: string[] } {
  const values: A2uiJson[] = [];
  const errors: string[] = [];
  const trimmed = source.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as A2uiJson;
      if (Array.isArray(parsed)) return { values: parsed, errors };
    } catch {
      // fall through to the scanner
    }
  }
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const chunk = source.slice(start, i + 1);
        try {
          values.push(JSON.parse(chunk) as A2uiJson);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
        start = -1;
      } else if (depth < 0) {
        depth = 0;
      }
    }
  }
  if (depth > 0) errors.push("Unterminated JSON value");
  return { values, errors };
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Accepts v0.8 `{id, component: {Text: {...}}}` and the flat `{id, component: "Text", ...props}` shape. */
function normalizeComponent(raw: A2uiJson): A2uiComponent | null {
  if (!isObject(raw) || typeof raw.id !== "string") return null;
  const comp = raw.component;
  if (typeof comp === "string") {
    const { id: _id, component: _component, ...props } = raw;
    return { id: raw.id, type: comp, props };
  }
  if (isObject(comp)) {
    const [type] = Object.keys(comp);
    if (!type) return null;
    const props = comp[type];
    return { id: raw.id, type, props: isObject(props) ? props : {} };
  }
  return null;
}

/** v0.8 data entries: `[{key, valueString | valueNumber | valueBoolean | valueMap}]` → plain object. */
function decodeDataEntries(entries: A2uiJson): JsonObject {
  if (isObject(entries)) return entries;
  const out: JsonObject = {};
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.key !== "string") continue;
    if ("valueString" in entry) out[entry.key] = entry.valueString ?? null;
    else if ("valueNumber" in entry) out[entry.key] = entry.valueNumber ?? null;
    else if ("valueBoolean" in entry) out[entry.key] = entry.valueBoolean ?? null;
    else if ("valueMap" in entry) out[entry.key] = decodeDataEntries(entry.valueMap ?? []);
    else if ("valueList" in entry && Array.isArray(entry.valueList)) out[entry.key] = entry.valueList;
    else if ("value" in entry) out[entry.key] = entry.value ?? null;
  }
  return out;
}

export function pathSegments(path: string): string[] {
  return path
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== ".");
}

export function getAtPath(data: A2uiJson, path: string): A2uiJson | undefined {
  let cursor: A2uiJson | undefined = data;
  for (const seg of pathSegments(path)) {
    if (Array.isArray(cursor)) cursor = cursor[Number(seg)];
    else if (isObject(cursor)) cursor = cursor[seg];
    else return undefined;
  }
  return cursor;
}

/** Immutable write; missing intermediate objects are created. */
export function setAtPath(data: JsonObject, path: string, value: A2uiJson): JsonObject {
  const segs = pathSegments(path);
  if (segs.length === 0) return isObject(value) ? value : data;
  const write = (node: A2uiJson | undefined, index: number): A2uiJson => {
    const seg = segs[index]!;
    const last = index === segs.length - 1;
    if (Array.isArray(node)) {
      const copy = [...node];
      const at = Number(seg);
      copy[at] = last ? value : write(copy[at], index + 1);
      return copy;
    }
    const obj: JsonObject = isObject(node) ? { ...node } : {};
    obj[seg] = last ? value : write(obj[seg], index + 1);
    return obj;
  };
  return write(data, 0) as JsonObject;
}

/** Resolves an A2UI path, relative paths (no leading `/`) against the template item scope. */
export function resolvePath(path: string, scope: string): string {
  if (path.startsWith("/")) return path;
  return `${scope.replace(/\/+$/, "")}/${path}`;
}

/** BoundValue → concrete value. Bare literals are tolerated. */
export function resolveBound(value: A2uiJson | undefined, data: JsonObject, scope = ""): A2uiJson | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) return value;
  if (typeof value.path === "string") {
    const found = getAtPath(data, resolvePath(value.path, scope));
    if (found !== undefined) return found;
  }
  if ("literalString" in value) return value.literalString;
  if ("literalNumber" in value) return value.literalNumber;
  if ("literalBoolean" in value) return value.literalBoolean;
  if ("literalArray" in value) return value.literalArray;
  return undefined;
}

export function boundPath(value: A2uiJson | undefined, scope = ""): string | null {
  return isObject(value) && typeof value.path === "string" ? resolvePath(value.path, scope) : null;
}

/** Child references: `{explicitList: [...]}`, `{template: {componentId, dataBinding}}`, or a bare array. */
export function resolveChildren(
  children: A2uiJson | undefined,
  data: JsonObject,
  scope = "",
): { id: string; scope: string }[] {
  if (Array.isArray(children)) {
    return children.filter((c): c is string => typeof c === "string").map((id) => ({ id, scope }));
  }
  if (!isObject(children)) return [];
  if (Array.isArray(children.explicitList)) {
    return children.explicitList.filter((c): c is string => typeof c === "string").map((id) => ({ id, scope }));
  }
  const template = children.template;
  if (isObject(template) && typeof template.componentId === "string" && typeof template.dataBinding === "string") {
    const base = resolvePath(template.dataBinding, scope);
    const list = getAtPath(data, base);
    const keys = Array.isArray(list) ? list.map((_, i) => String(i)) : isObject(list) ? Object.keys(list) : [];
    return keys.map((key) => ({ id: template.componentId as string, scope: `${base}/${key}` }));
  }
  return [];
}

/** Applies a stream of A2UI server messages, returning the surfaces that began rendering. */
export function buildA2uiSurfaces(source: string): { surfaces: A2uiSurface[]; errors: string[] } {
  const { values, errors } = splitJsonValues(source);
  const order: string[] = [];
  const state = new Map<
    string,
    { root: string | null; components: Map<string, A2uiComponent>; data: JsonObject; rendering: boolean }
  >();
  const surface = (id: string) => {
    let s = state.get(id);
    if (!s) {
      s = { root: null, components: new Map(), data: {}, rendering: false };
      state.set(id, s);
      order.push(id);
    }
    return s;
  };
  for (const msg of values) {
    if (!isObject(msg)) continue;
    if (isObject(msg.surfaceUpdate)) {
      const u = msg.surfaceUpdate;
      const s = surface(typeof u.surfaceId === "string" ? u.surfaceId : "main");
      for (const raw of Array.isArray(u.components) ? u.components : []) {
        const comp = normalizeComponent(raw);
        if (comp) s.components.set(comp.id, comp);
        else errors.push("Ignored a malformed component");
      }
    } else if (isObject(msg.dataModelUpdate)) {
      const u = msg.dataModelUpdate;
      const s = surface(typeof u.surfaceId === "string" ? u.surfaceId : "main");
      const path = typeof u.path === "string" ? u.path : "/";
      const contents = decodeDataEntries(u.contents ?? []);
      const existing = getAtPath(s.data, path);
      s.data =
        pathSegments(path).length === 0
          ? { ...s.data, ...contents }
          : setAtPath(s.data, path, { ...(isObject(existing) ? existing : {}), ...contents });
    } else if (isObject(msg.beginRendering)) {
      const b = msg.beginRendering;
      const s = surface(typeof b.surfaceId === "string" ? b.surfaceId : "main");
      s.root = typeof b.root === "string" ? b.root : s.root;
      s.rendering = true;
    } else if (isObject(msg.deleteSurface)) {
      const id = msg.deleteSurface.surfaceId;
      if (typeof id === "string") state.delete(id);
    }
  }
  const surfaces: A2uiSurface[] = [];
  for (const id of order) {
    const s = state.get(id);
    if (!s) continue;
    // Lenient: a surface with components but no beginRendering renders from `root` if present.
    const root = s.root ?? (s.components.has("root") ? "root" : null);
    if (!root || !s.components.has(root)) {
      if (s.rendering) errors.push(`Surface '${id}' has no root component '${s.root ?? ""}'`);
      continue;
    }
    surfaces.push({ surfaceId: id, root, components: s.components, data: s.data });
  }
  return { surfaces, errors };
}

/** Resolves a Button's `action.context` against the live data model. */
export function buildUserAction(params: {
  surfaceId: string;
  sourceComponentId: string;
  action: A2uiJson | undefined;
  data: JsonObject;
  scope?: string;
  now?: Date;
}): A2uiUserAction | null {
  if (!isObject(params.action) || typeof params.action.name !== "string") return null;
  const context: JsonObject = {};
  const raw = params.action.context;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isObject(entry) || typeof entry.key !== "string") continue;
      context[entry.key] = resolveBound(entry.value, params.data, params.scope ?? "") ?? null;
    }
  } else if (isObject(raw)) {
    for (const [key, v] of Object.entries(raw)) context[key] = resolveBound(v, params.data, params.scope ?? "") ?? null;
  }
  return {
    name: params.action.name,
    surfaceId: params.surfaceId,
    sourceComponentId: params.sourceComponentId,
    timestamp: (params.now ?? new Date()).toISOString(),
    context,
  };
}

/** The user message that carries an action back to the agent. */
export function formatUserActionMessage(action: A2uiUserAction): string {
  return ["```a2ui-action", JSON.stringify({ userAction: action }), "```"].join("\n");
}

/** Recognizes a user message produced by {@link formatUserActionMessage}. */
export function parseUserActionMessage(text: string): A2uiUserAction | null {
  const m = /^\s*```a2ui-action\s*\n([\s\S]*?)\n```\s*$/.exec(text);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as A2uiJson;
    const ua = isObject(parsed) ? parsed.userAction : null;
    if (!isObject(ua) || typeof ua.name !== "string") return null;
    return {
      name: ua.name,
      surfaceId: typeof ua.surfaceId === "string" ? ua.surfaceId : "main",
      sourceComponentId: typeof ua.sourceComponentId === "string" ? ua.sourceComponentId : "",
      timestamp: typeof ua.timestamp === "string" ? ua.timestamp : "",
      context: isObject(ua.context) ? ua.context : {},
    };
  } catch {
    return null;
  }
}
