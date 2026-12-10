import { describe, expect, it } from "vitest";
import {
  dnsNameMatchesFqdn,
  findSimplyProductForApex,
  isPlausibleIpv4,
  pickStagingTargetIpv4,
  sanitizeStagingDnsLabel,
} from "../src/services/simply-staging.js";

describe("sanitizeStagingDnsLabel", () => {
  it("normalizes valid labels", () => {
    expect(sanitizeStagingDnsLabel("Dev")).toBe("dev");
    expect(sanitizeStagingDnsLabel("stg-1")).toBe("stg-1");
  });
  it("rejects invalid", () => {
    expect(() => sanitizeStagingDnsLabel("")).toThrow();
    expect(() => sanitizeStagingDnsLabel("-bad")).toThrow();
    expect(() => sanitizeStagingDnsLabel("bad-")).toThrow();
  });
});

describe("isPlausibleIpv4", () => {
  it("accepts valid quads", () => {
    expect(isPlausibleIpv4("1.2.3.4")).toBe(true);
    expect(isPlausibleIpv4("192.168.0.1")).toBe(true);
  });
  it("rejects invalid", () => {
    expect(isPlausibleIpv4("256.1.1.1")).toBe(false);
    expect(isPlausibleIpv4("x")).toBe(false);
  });
});

describe("findSimplyProductForApex", () => {
  it("matches domain.name", () => {
    const p = findSimplyProductForApex(
      [
        { object: "other.com", cancelled: false, domain: { name: "other.com" } },
        { object: "north.example", cancelled: false, domain: { name: "north.example" } },
      ],
      "north.example",
    );
    expect(p?.object).toBe("north.example");
  });
  it("skips cancelled", () => {
    const p = findSimplyProductForApex(
      [{ object: "x", cancelled: true, domain: { name: "x" } }],
      "x",
    );
    expect(p).toBeUndefined();
  });
});

describe("pickStagingTargetIpv4", () => {
  const apex = "north.example";
  const records = [
    { name: "north.example", type: "A", data: "10.0.0.1" },
    { name: "www.north.example", type: "A", data: "203.0.113.7" },
  ];

  it("prefers webserver IP from product", () => {
    const ip = pickStagingTargetIpv4(
      {
        object: "north.example",
        servers: { webserver: { ip: "198.51.100.2" } },
      },
      records,
      apex,
    );
    expect(ip).toBe("198.51.100.2");
  });

  it("falls back to apex then www A record", () => {
    expect(
      pickStagingTargetIpv4({ object: "north.example" }, [{ name: "north.example", type: "A", data: "10.0.0.2" }], apex),
    ).toBe("10.0.0.2");
    expect(pickStagingTargetIpv4({ object: "north.example" }, records, apex)).toBe("10.0.0.1");
    expect(
      pickStagingTargetIpv4(
        { object: "north.example" },
        [{ name: "www.north.example", type: "A", data: "203.0.113.9" }],
        apex,
      ),
    ).toBe("203.0.113.9");
  });
});

describe("dnsNameMatchesFqdn", () => {
  it("matches full fqdn and short label forms", () => {
    expect(dnsNameMatchesFqdn("staging.north.example", "staging.north.example", "north.example")).toBe(true);
    expect(dnsNameMatchesFqdn("staging", "staging.north.example", "north.example")).toBe(true);
  });

  it("does not match other names", () => {
    expect(dnsNameMatchesFqdn("dev", "staging.north.example", "north.example")).toBe(false);
  });
});
