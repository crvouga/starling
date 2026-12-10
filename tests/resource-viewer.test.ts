import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowsFraming, isKnownUnframeableUrl } from "../src/domain/resources.ts";
import { createFakeGitHub } from "../src/local/fake-github.ts";
import { createLocalControlPlane } from "../src/local/host.ts";
import { World } from "../src/local/world.ts";
import { checkFrameable, createStarlingApp } from "../src/worker/app.ts";

/** Resources open by URL in the resource viewer (an <iframe>) unless the page refuses to be framed. */

const APP = "https://app.test";

describe("frame policy", () => {
  it("knows hosts that never allow framing", () => {
    expect(isKnownUnframeableUrl("https://github.com/o/r/pull/1")).toBe(true);
    expect(isKnownUnframeableUrl("https://gist.github.com/x")).toBe(true);
    expect(isKnownUnframeableUrl("https://example.com/")).toBe(false);
    expect(isKnownUnframeableUrl("https://notgithub.com/")).toBe(false);
    expect(isKnownUnframeableUrl("javascript:alert(1)")).toBe(true);
  });

  it("reads X-Frame-Options and CSP frame-ancestors the way browsers do", () => {
    expect(allowsFraming({}, APP)).toBe(true);
    expect(allowsFraming({ xFrameOptions: "DENY" }, APP)).toBe(false);
    expect(allowsFraming({ xFrameOptions: "sameorigin" }, APP)).toBe(false);
    expect(allowsFraming({ contentSecurityPolicy: "frame-ancestors 'none'" }, APP)).toBe(false);
    expect(allowsFraming({ contentSecurityPolicy: "frame-ancestors 'self'" }, APP)).toBe(false);
    expect(allowsFraming({ contentSecurityPolicy: "default-src 'self'; frame-ancestors *" }, APP)).toBe(true);
    expect(allowsFraming({ contentSecurityPolicy: "frame-ancestors https://app.test" }, APP)).toBe(true);
    expect(allowsFraming({ contentSecurityPolicy: "frame-ancestors https://*.test" }, APP)).toBe(true);
    expect(allowsFraming({ contentSecurityPolicy: "frame-ancestors https://other.test" }, APP)).toBe(false);
    // frame-ancestors wins over X-Frame-Options.
    expect(allowsFraming({ xFrameOptions: "DENY", contentSecurityPolicy: "frame-ancestors *" }, APP)).toBe(true);
    // A CSP without frame-ancestors leaves the decision to X-Frame-Options.
    expect(allowsFraming({ contentSecurityPolicy: "default-src 'self'", xFrameOptions: "DENY" }, APP)).toBe(false);
  });

  it("checks a page's headers after redirects, and caches the answer", async () => {
    let calls = 0;
    const fakeFetch = (async (url: string | URL | Request) => {
      calls += 1;
      const target = String(url);
      const headers: Record<string, string> = target.includes("blocked") ? { "x-frame-options": "DENY" } : {};
      const res = new Response("<html></html>", { headers });
      Object.defineProperty(res, "url", { value: target });
      return res;
    }) as typeof fetch;

    expect(await checkFrameable("https://docs.example/ok", APP, fakeFetch)).toEqual({ embeddable: true });
    const blocked = await checkFrameable("https://blocked.example/page", APP, fakeFetch);
    expect(blocked.embeddable).toBe(false);
    expect(blocked.reason).toContain("blocked.example");
    await checkFrameable("https://docs.example/ok", APP, fakeFetch);
    expect(calls).toBe(2);

    // Known hosts and non-web links are answered without a request.
    expect((await checkFrameable("https://github.com/o/r", APP, fakeFetch)).embeddable).toBe(false);
    expect((await checkFrameable("ftp://files.example/x", APP, fakeFetch)).embeddable).toBe(false);
    expect(calls).toBe(2);
  });

  it("lets the browser try when the server can't reach the page", async () => {
    const failing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    expect(await checkFrameable("https://intranet.example/unreachable", APP, failing)).toEqual({ embeddable: true });
  });
});

describe("frame headers on the app", () => {
  let world: World;
  let app: ReturnType<typeof createStarlingApp>;
  beforeEach(() => {
    world = new World({ appOrigin: APP, github: async () => createFakeGitHub() });
    app = createStarlingApp(
      createLocalControlPlane(world, { appOrigin: APP, previewOrigin: "http://preview.test", previewSigningSecret: "s" }),
    );
  });
  afterEach(async () => {
    await world.dispose();
  });

  it("lets only standalone resource pages be framed, and only by the app itself", async () => {
    const resourcePage = await app.request(`${APP}/resources/thr_x/res_y`);
    expect(resourcePage.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    const api = await app.request(`${APP}/api/usage`);
    expect(api.headers.get("x-frame-options")).toBe("DENY");
  });

  it("requires sign-in and a valid url for the frame check", async () => {
    expect((await app.request(`${APP}/api/frame-check?url=https://example.com`)).status).toBe(401);
  });
});
