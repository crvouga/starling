import { expect, it } from "vitest";
import { GitHubClient } from "../src/integrations/github/client.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";

it("agent inspection retrieves an old issue directly instead of searching the latest page", async () => {
  const requests: string[] = [];
  const client = new GitHubClient({ token: "test-token", fetchImpl: (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    return Response.json({ number: 7, title: "Old issue", body: "Still relevant", state: "open", html_url: "https://github.com/octo/app/issues/7", user: { login: "octo" }, labels: [] });
  }) as typeof fetch });
  const ai = createScriptedAi((input) => input.messages.at(-1)?.role === "tool"
    ? { text: "Inspected issue" }
    : { toolCalls: [{ name: "github_inspect", args: { owner: "octo", repo: "app", kind: "issue", numberOrRef: "#7" } }] });
  const world = new World({ ai, github: async () => client });
  try {
    await world.startThread("user_alice", "Look up issue #7");
    await world.settle();
    expect(requests).toEqual(["https://api.github.com/repos/octo/app/issues/7"]);
    expect(JSON.stringify(ai.calls.at(-1)?.messages)).toContain("Old issue");
    await expect(client.getIssue("octo", "app", NaN)).rejects.toThrow("Invalid issue number");
    expect(requests).toHaveLength(1);
  } finally { await world.dispose(); }
});
