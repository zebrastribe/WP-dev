import { describe, expect, it } from "vitest";
import {
  domainPathSlug,
  parseMainDomain,
  suggestProduction,
  suggestStaging,
} from "../src/utils/domain-defaults.js";

describe("parseMainDomain", () => {
  it("normalizes URL and strips www", () => {
    expect(parseMainDomain("https://www.north.example/path")).toBe("north.example");
  });

  it("accepts plain domain", () => {
    expect(parseMainDomain("north.example")).toBe("north.example");
  });
});

describe("domainPathSlug", () => {
  it("maps dots to hyphens", () => {
    expect(domainPathSlug("north.example")).toBe("north-example");
  });

  it("handles multi-label", () => {
    expect(domainPathSlug("shop.example.co.uk")).toBe("shop-example-co-uk");
  });
});

describe("suggestStaging / suggestProduction", () => {
  it("uses slug in path", () => {
    const st = suggestStaging("north.example");
    expect(st.path).toBe("/var/www/north-example");
    expect(st.host).toBe("staging.north.example");
    const pr = suggestProduction("north.example");
    expect(pr.path).toBe("/var/www/north-example");
    expect(pr.host).toBe("north.example");
  });
});
