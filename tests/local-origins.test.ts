import { describe, expect, it } from "vitest";
import { loopbackAliases } from "../src/local/server.ts";

describe("local server loopback origins", () => {
  it("accepts every loopback spelling of the same port, so localhost and 127.0.0.1 both pass CSRF", () => {
    expect(loopbackAliases("127.0.0.1", 8787)).toEqual(["http://localhost:8787", "http://[::1]:8787"]);
    expect(loopbackAliases("localhost", 9000)).toEqual(["http://127.0.0.1:9000", "http://[::1]:9000"]);
    expect(loopbackAliases("::1", 8787)).toEqual(["http://127.0.0.1:8787", "http://localhost:8787"]);
  });

  it("adds nothing when bound to a non-loopback host", () => {
    expect(loopbackAliases("0.0.0.0", 8787)).toEqual([]);
    expect(loopbackAliases("192.168.1.20", 8787)).toEqual([]);
  });
});
