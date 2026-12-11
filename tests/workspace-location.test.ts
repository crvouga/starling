import { describe, expect, it } from "vitest";
import { readWorkspaceLocation, workspaceUrl } from "../src/domain/workspace-location.ts";

describe("workspace browser addresses", () => {
  it("round-trips thread and resource identifiers without losing unrelated query parameters", () => {
    const state = { threadId: "thread-1", resourceId: "pr:octo/app#7", view: "resources" } as const;
    const url = workspaceUrl("https://app.test/?theme=dark&new=1", state);
    expect(readWorkspaceLocation(new URL(url))).toEqual(state);
    expect(new URL(url).searchParams.get("theme")).toBe("dark");
    expect(new URL(url).searchParams.has("new")).toBe(false);
  });
  it("clears a resource on returning to the conversation and explicitly addresses a new thread", () => {
    const url = workspaceUrl("https://app.test/?thread=a&resource=b", { threadId: "a", resourceId: null, view: "conversation" });
    expect(new URL(url).searchParams.has("resource")).toBe(false);
    const fresh = workspaceUrl(url, { threadId: null, resourceId: null, view: "conversation" });
    expect(new URL(fresh).searchParams.get("new")).toBe("1");
    expect(readWorkspaceLocation(new URL(fresh)).threadId).toBeNull();
  });
  it("does not open an orphaned resource or accept oversized identifiers", () => {
    expect(readWorkspaceLocation(new URL("https://app.test/?resource=x")).view).toBe("conversation");
    expect(readWorkspaceLocation(new URL(`https://app.test/?thread=${"x".repeat(129)}&resource=x`)).threadId).toBeNull();
  });
});
