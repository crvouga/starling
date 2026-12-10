import { describe, expect, it } from "vitest";
import {
  buildA2uiSurfaces,
  buildUserAction,
  formatUserActionMessage,
  parseUserActionMessage,
  resolveBound,
  resolveChildren,
  setAtPath,
  splitA2uiSegments,
} from "../src/domain/a2ui.ts";

const FORM = [
  '{"surfaceUpdate":{"surfaceId":"main","components":[',
  '{"id":"root","component":{"Column":{"children":{"explicitList":["title","name","go"]}}}},',
  '{"id":"title","component":{"Text":{"text":{"literalString":"Deploy"},"usageHint":"h2"}}},',
  '{"id":"name","component":{"TextField":{"label":{"literalString":"Name"},"text":{"path":"/form/name"}}}},',
  '{"id":"go","component":{"Button":{"child":"go_text","action":{"name":"deploy","context":[{"key":"name","value":{"path":"/form/name"}}]}}}},',
  '{"id":"go_text","component":{"Text":{"text":{"literalString":"Go"}}}}]}}',
].join("");

describe("A2UI", () => {
  it("splits an assistant message into markdown and a2ui segments, including a still-streaming block", () => {
    const text = ["Here is a form:", "", "```a2ui", FORM, "```", "", "Thanks.", "```a2ui", '{"surfaceUpdate"'].join("\n");
    const segments = splitA2uiSegments(text);
    expect(segments.map((s) => s.kind)).toEqual(["markdown", "a2ui", "markdown", "a2ui"]);
    expect(segments[1]).toMatchObject({ kind: "a2ui", complete: true });
    expect(segments[3]).toMatchObject({ kind: "a2ui", complete: false });
  });

  it("builds a surface from JSONL and pretty-printed messages and decodes the data model", () => {
    const source = [
      FORM,
      JSON.stringify(
        {
          dataModelUpdate: {
            surfaceId: "main",
            path: "/form",
            contents: [{ key: "name", valueString: "api" }, { key: "opts", valueMap: [{ key: "dry", valueBoolean: true }] }],
          },
        },
        null,
        2,
      ),
      '{"beginRendering":{"surfaceId":"main","root":"root"}}',
    ].join("\n");
    const { surfaces, errors } = buildA2uiSurfaces(source);
    expect(errors).toEqual([]);
    expect(surfaces).toHaveLength(1);
    const s = surfaces[0]!;
    expect(s.root).toBe("root");
    expect(s.components.get("name")?.type).toBe("TextField");
    expect(s.data).toEqual({ form: { name: "api", opts: { dry: true } } });
    expect(resolveBound({ path: "/form/name" }, s.data)).toBe("api");
    expect(resolveBound({ literalString: "x" }, s.data)).toBe("x");
  });

  it("accepts the flat component shape and a JSON array of messages", () => {
    const { surfaces } = buildA2uiSurfaces(
      JSON.stringify([
        { surfaceUpdate: { surfaceId: "s", components: [{ id: "root", component: "Text", text: { literalString: "hi" } }] } },
        { beginRendering: { surfaceId: "s", root: "root" } },
      ]),
    );
    expect(surfaces[0]?.components.get("root")).toEqual({ id: "root", type: "Text", props: { text: { literalString: "hi" } } });
  });

  it("expands template children over a data list with item-relative paths", () => {
    const data = { items: [{ title: "a" }, { title: "b" }] };
    const kids = resolveChildren({ template: { componentId: "row", dataBinding: "/items" } }, data);
    expect(kids).toEqual([
      { id: "row", scope: "/items/0" },
      { id: "row", scope: "/items/1" },
    ]);
    expect(resolveBound({ path: "title" }, data, "/items/1")).toBe("b");
  });

  it("resolves a button's action context and round-trips the action message", () => {
    const data = setAtPath({}, "/form/name", "web");
    const action = buildUserAction({
      surfaceId: "main",
      sourceComponentId: "go",
      action: { name: "deploy", context: [{ key: "name", value: { path: "/form/name" } }] },
      data,
      now: new Date(0),
    });
    expect(action).toEqual({
      name: "deploy",
      surfaceId: "main",
      sourceComponentId: "go",
      timestamp: "1970-01-01T00:00:00.000Z",
      context: { name: "web" },
    });
    expect(parseUserActionMessage(formatUserActionMessage(action!))).toEqual(action);
    expect(parseUserActionMessage("hello")).toBeNull();
  });
});
