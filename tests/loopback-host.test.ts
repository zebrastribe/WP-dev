import { describe, expect, it } from "vitest";
import { hostIsLoopback } from "../docker/loopback-host.mjs";

describe("terminal host check", () => {
  it("accepts loopback and rejects a rebinding name", () => {
    expect(hostIsLoopback("127.0.0.1:7681")).toBe(true);
    expect(hostIsLoopback("localhost")).toBe(true);
    expect(hostIsLoopback("[::1]:7681")).toBe(true);
    expect(hostIsLoopback("rebind.attacker.com:7681")).toBe(false);
  });
});
