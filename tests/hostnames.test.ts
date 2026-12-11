import { describe, expect, it } from "vitest";
import { resourceHostname } from "../src/domain/hostnames.ts";
import { parsePreviewHost } from "../src/worker/app.ts";
import { machineHostname } from "../src/worker/machines/cloudflare-api.ts";

describe("single-level resource hostnames", () => {
  it("keeps production and staging inside the existing zone wildcard and separate from each other", () => {
    for (const namespace of ["preview", "preview-staging", "machines", "machines-staging"]) {
      const host = resourceHostname("sbx-123-3000", `${namespace}.starling.codes`);
      expect(host.split(".")).toHaveLength(3);
      expect(host).toMatch(/^[a-z0-9-]+\.starling\.codes$/);
    }
    expect(machineHostname("mach_123", "machines-staging.starling.codes"))
      .toBe("mach-123-machines-staging.starling.codes");
    expect(parsePreviewHost("sbx-123-3000-preview-staging.starling.codes", "preview-staging.starling.codes"))
      .toEqual({ sandboxId: "sbx-123", port: 3000 });
    expect(parsePreviewHost("sbx-123-3000-preview-staging.starling.codes", "preview.starling.codes")).toBeNull();
  });

  it("rejects nested, neighboring, malformed, and overlong preview hosts", () => {
    const suffix = "preview.starling.codes";
    for (const host of [
      "sbx-123-3000.preview.starling.codes",
      "nested.sbx-123-3000-preview.starling.codes",
      "sbx-123-3000-preview.starling.codes.evil.test",
      "sbx-123-3000-preview.starling-codes",
      "sbx-123-80-preview.starling.codes",
      "sbx-123-65536-preview.starling.codes",
      `sbx-${"a".repeat(60)}-3000-preview.starling.codes`,
      "sbx-123--3000-preview.starling.codes",
    ]) expect(parsePreviewHost(host, suffix)).toBeNull();
    expect(parsePreviewHost("SBX-123-65535-PREVIEW.STARLING.CODES", suffix))
      .toEqual({ sandboxId: "sbx-123", port: 65535 });
  });

  it("rejects identities that cannot share a DNS label with the namespace before provisioning", () => {
    for (const identity of ["a.b", "a/b", "a_b", "a-", "", "x".repeat(63)]) {
      expect(() => resourceHostname(identity, "machines.starling.codes")).toThrow();
    }
    expect(() => resourceHostname("id", "-machines.starling.codes")).toThrow();
    expect(() => resourceHostname("id", "machines..starling.codes")).toThrow();
  });
});
