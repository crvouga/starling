import { describe, expect, it } from "vitest";
import { parseIssueNumber } from "../src/domain/mentions.ts";

describe("parseIssueNumber", () => {
  it("reads the number from every form an agent passes", () => {
    for (const value of [12, "12", " #12 ", "crvouga/starling#12", "https://github.com/crvouga/starling/pull/12", "https://github.com/o/r/pull/12/files", "https://github.com/o/r/issues/12"]) {
      expect(parseIssueNumber(value), String(value)).toBe(12);
    }
  });

  it("returns null for anything that is not a number, never NaN", () => {
    for (const value of ["feature/login", "t3/browser-tabs", "abc", "#", "0", 0, -3, 1.5, "12abc"]) {
      expect(parseIssueNumber(value), String(value)).toBeNull();
    }
  });
});
