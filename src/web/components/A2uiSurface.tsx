import { useMemo, useState, type ReactNode } from "react";
import { Button, Card, Checkbox, Input, Separator, Spinner, Tabs } from "@heroui/react";
import {
  boundPath,
  buildA2uiSurfaces,
  buildUserAction,
  resolveBound,
  resolveChildren,
  setAtPath,
  type A2uiComponent,
  type A2uiJson,
  type A2uiSurface,
  type A2uiUserAction,
} from "../../domain/a2ui.ts";

type JsonObject = { [key: string]: A2uiJson };

const MAX_DEPTH = 24;
const SAFE_IMAGE_URL = /^https:\/\//i;

function asText(v: A2uiJson | undefined): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Renders every surface an ```a2ui block builds. While the block is still streaming (or invalid)
 * the raw JSON is never shown: a quiet placeholder stands in.
 */
export function A2uiBlock(props: {
  readonly source: string;
  readonly complete: boolean;
  readonly onAction: (action: A2uiUserAction) => void;
}) {
  const built = useMemo(() => buildA2uiSurfaces(props.source), [props.source]);
  if (!props.complete) {
    return (
      <div role="status" className="inline-flex items-center gap-2 text-xs text-muted">
        <Spinner size="sm" />
        <span>Building interface…</span>
      </div>
    );
  }
  if (built.surfaces.length === 0) {
    return (
      <div className="rounded-lg border border-border px-3 py-2 text-xs text-muted">
        Interface could not be rendered{built.errors[0] ? `: ${built.errors[0]}` : "."}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {built.surfaces.map((surface) => (
        <A2uiSurfaceView key={surface.surfaceId} surface={surface} onAction={props.onAction} />
      ))}
    </div>
  );
}

/** Local action lists share the same catalog as messages. Only locally supplied actions can run here. */
export function A2uiActions<T extends { id: string; label: string }>(props: {
  id: string;
  actions: readonly T[];
  onSelect: (action: T) => void;
}) {
  const components = new Map<string, A2uiComponent>();
  components.set("root", { id: "root", type: "Row", props: {
    distribution: "center", children: { explicitList: props.actions.map(a => a.id) },
  } });
  for (const { id, label } of props.actions) {
    components.set(id, { id, type: "Button", props: { label: { literalString: label }, action: { name: id } } });
  }
  return <A2uiSurfaceView inline surface={{ surfaceId: props.id, root: "root", components, data: {} }}
    onAction={({ name }) => {
      const action = props.actions.find(a => a.id === name);
      if (action) props.onSelect(action);
    }} />;
}

function A2uiSurfaceView(props: { readonly inline?: boolean; readonly surface: A2uiSurface; readonly onAction: (a: A2uiUserAction) => void }) {
  const [data, setData] = useState<JsonObject>(props.surface.data);
  const [sent, setSent] = useState<string | null>(null);
  const write = (path: string, value: A2uiJson) => setData((prev) => setAtPath(prev, path, value));

  const render = (id: string, scope: string, depth: number, trail: ReadonlySet<string>): ReactNode => {
    const comp = props.surface.components.get(id);
    if (!comp || depth > MAX_DEPTH || trail.has(`${id}@${scope}`)) return null;
    const next = new Set(trail).add(`${id}@${scope}`);
    const child = (childId: A2uiJson | undefined) =>
      typeof childId === "string" ? render(childId, scope, depth + 1, next) : null;
    const children = () =>
      resolveChildren(comp.props.children, data, scope).map((c, i) => (
        <FragmentKey key={`${c.id}:${c.scope}:${i}`}>{render(c.id, c.scope, depth + 1, next)}</FragmentKey>
      ));
    return (
      <A2uiNode
        key={`${id}:${scope}`}
        comp={comp}
        scope={scope}
        data={data}
        write={write}
        renderChild={child}
        renderChildren={children}
        onAction={(action) => {
          const ua = buildUserAction({
            surfaceId: props.surface.surfaceId,
            sourceComponentId: comp.id,
            action,
            data,
            scope,
          });
          if (!ua) return;
          if (!props.inline) setSent(ua.name);
          props.onAction(ua);
        }}
        sent={sent}
      />
    );
  };

  return (
    <div
      data-a2ui-surface={props.surface.surfaceId}
      className={props.inline ? "min-w-0" : "w-full min-w-0 rounded-2xl border border-border bg-surface p-4"}
    >
      {render(props.surface.root ?? "root", "", 0, new Set())}
    </div>
  );
}

function FragmentKey(props: { readonly children: ReactNode }) {
  return <>{props.children}</>;
}

const TEXT_HINT_CLASS: Record<string, string> = {
  h1: "text-xl font-semibold tracking-tight text-foreground",
  h2: "text-lg font-semibold tracking-tight text-foreground",
  h3: "text-base font-semibold text-foreground",
  h4: "text-sm font-semibold text-foreground",
  h5: "text-sm font-medium text-foreground",
  caption: "text-xs text-muted",
  // No color: body text inherits, so it reads correctly inside solid buttons too.
  body: "text-sm leading-relaxed",
};

function alignClass(v: A2uiJson | undefined, axis: "main" | "cross"): string {
  const s = typeof v === "string" ? v : "";
  if (axis === "main") {
    return (
      {
        start: "justify-start",
        center: "justify-center",
        end: "justify-end",
        spaceBetween: "justify-between",
        spaceAround: "justify-around",
        spaceEvenly: "justify-evenly",
      }[s] ?? ""
    );
  }
  return ({ start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" }[s] ?? "");
}

function A2uiNode(props: {
  readonly comp: A2uiComponent;
  readonly scope: string;
  readonly data: JsonObject;
  readonly write: (path: string, value: A2uiJson) => void;
  readonly renderChild: (id: A2uiJson | undefined) => ReactNode;
  readonly renderChildren: () => ReactNode[];
  readonly onAction: (action: A2uiJson | undefined) => void;
  readonly sent: string | null;
}) {
  const { comp, scope, data } = props;
  const p = comp.props;
  const bound = (v: A2uiJson | undefined) => resolveBound(v, data, scope);

  switch (comp.type) {
    case "Text": {
      const hint = typeof p.usageHint === "string" ? p.usageHint : "body";
      return <p className={`whitespace-pre-wrap break-words ${TEXT_HINT_CLASS[hint] ?? TEXT_HINT_CLASS.body}`}>{asText(bound(p.text))}</p>;
    }
    case "Image": {
      const url = asText(bound(p.url));
      if (!SAFE_IMAGE_URL.test(url)) return null;
      return <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" className="max-h-80 max-w-full rounded-xl object-contain" />;
    }
    case "Icon":
      return null;
    case "Divider":
      return <Separator />;
    case "Row":
      return (
        <div className={`flex flex-wrap gap-2 ${alignClass(p.distribution, "main")} ${alignClass(p.alignment, "cross") || "items-center"}`}>
          {props.renderChildren()}
        </div>
      );
    case "Column":
    case "List": {
      const horizontal = comp.type === "List" && p.direction === "horizontal";
      return (
        <div
          className={`flex gap-3 ${horizontal ? "flex-row flex-wrap" : "flex-col"} ${alignClass(p.distribution, "main")} ${alignClass(p.alignment, "cross")}`}
        >
          {props.renderChildren()}
        </div>
      );
    }
    case "Card":
    case "Modal":
      return (
        <Card variant="secondary" className="border border-border/70">
          <Card.Content className="flex flex-col gap-3 p-4">
            {props.renderChild(p.child ?? p.contentChild)}
            {props.renderChildren()}
          </Card.Content>
        </Card>
      );
    case "Tabs": {
      const items = Array.isArray(p.tabItems) ? p.tabItems.filter(isObject) : [];
      if (items.length === 0) return null;
      return (
        <Tabs defaultSelectedKey="0">
          <Tabs.ListContainer>
            <Tabs.List aria-label="Tabs" className="w-full">
              {items.map((item, i) => (
                <Tabs.Tab key={i} id={String(i)} className="min-h-9 flex-1 px-2 text-sm">
                  {asText(bound(item.title)) || `Tab ${i + 1}`}
                  <Tabs.Indicator />
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.ListContainer>
          {items.map((item, i) => (
            <Tabs.Panel key={i} id={String(i)} className="pt-3">
              {props.renderChild(item.child)}
            </Tabs.Panel>
          ))}
        </Tabs>
      );
    }
    case "Button": {
      const action = isObject(p.action) ? p.action : undefined;
      const name = typeof action?.name === "string" ? action.name : null;
      return (
        <Button
          size="md"
          variant={p.primary === true ? "primary" : "secondary"}
          isDisabled={!name}
          onPress={() => props.onAction(action)}
          className={p.primary === true ? "btn-solid" : undefined}
        >
          {props.renderChild(p.child) ?? (asText(bound(p.label)) || name)}
          {props.sent !== null && props.sent === name ? <span className="text-xs opacity-70">Sent</span> : null}
        </Button>
      );
    }
    case "CheckBox": {
      const path = boundPath(p.value, scope);
      return (
        <Checkbox
          isSelected={bound(p.value) === true}
          onChange={(selected) => path && props.write(path, selected)}
          className="flex-row items-center gap-2.5"
        >
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          <Checkbox.Content>
            <span className="text-sm">{asText(bound(p.label))}</span>
          </Checkbox.Content>
        </Checkbox>
      );
    }
    case "TextField": {
      const path = boundPath(p.text, scope);
      const label = asText(bound(p.label));
      const kind = typeof p.textFieldType === "string" ? p.textFieldType : "shortText";
      const common = {
        "aria-label": label || "Text input",
        value: asText(bound(p.text)),
      };
      return (
        <label className="flex flex-col gap-1">
          {label && <span className="text-xs font-medium text-muted">{label}</span>}
          {kind === "longText" ? (
            <textarea
              {...common}
              rows={3}
              onChange={(e) => path && props.write(path, e.target.value)}
              className="w-full resize-y rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-foreground/40"
            />
          ) : (
            <Input
              {...common}
              fullWidth
              type={kind === "number" ? "number" : kind === "obscured" ? "password" : kind === "date" ? "date" : "text"}
              onChange={(e) => path && props.write(path, kind === "number" ? Number(e.target.value) : e.target.value)}
            />
          )}
        </label>
      );
    }
    case "DateTimeInput": {
      const path = boundPath(p.value, scope);
      const type = p.enableDate === false ? "time" : p.enableTime === true ? "datetime-local" : "date";
      return (
        <input
          type={type}
          aria-label="Date"
          value={asText(bound(p.value))}
          onChange={(e) => path && props.write(path, e.target.value)}
          className="rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground"
        />
      );
    }
    case "Slider": {
      const path = boundPath(p.value, scope);
      const min = Number(bound(p.minValue) ?? 0);
      const max = Number(bound(p.maxValue) ?? 100);
      const value = Number(bound(p.value) ?? min);
      return (
        <div className="flex items-center gap-3">
          <input
            type="range"
            aria-label="Slider"
            min={min}
            max={max}
            value={value}
            onChange={(e) => path && props.write(path, Number(e.target.value))}
            className="w-full accent-foreground"
          />
          <span className="w-10 text-right text-xs tabular-nums text-muted">{value}</span>
        </div>
      );
    }
    case "MultipleChoice": {
      const path = boundPath(p.selections, scope);
      const current = bound(p.selections);
      const selected = new Set(Array.isArray(current) ? current.map(asText) : current ? [asText(current)] : []);
      const maxAllowed = typeof p.maxAllowedSelections === "number" ? p.maxAllowedSelections : Infinity;
      const options = Array.isArray(p.options) ? p.options.filter(isObject) : [];
      return (
        <div className="flex flex-wrap gap-2">
          {options.map((opt, i) => {
            const value = asText(opt.value);
            const on = selected.has(value);
            return (
              <button
                key={`${value}:${i}`}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  if (!path) return;
                  let nextSel = new Set(selected);
                  if (on) nextSel.delete(value);
                  else if (maxAllowed === 1) nextSel = new Set([value]);
                  else if (nextSel.size < maxAllowed) nextSel.add(value);
                  props.write(path, [...nextSel]);
                }}
                className={`min-h-9 rounded-xl border px-3 text-sm transition-colors ${
                  on ? "border-foreground bg-foreground text-background" : "border-border text-foreground hover:bg-default/60"
                }`}
              >
                {asText(bound(opt.label)) || value}
              </button>
            );
          })}
        </div>
      );
    }
    default:
      // Unknown catalog entries degrade to their children so the rest of the surface still works.
      return (
        <>
          {props.renderChild(p.child)}
          {props.renderChildren()}
        </>
      );
  }
}
