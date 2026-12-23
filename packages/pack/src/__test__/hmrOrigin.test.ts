import { describe, expect, it } from "vitest";
import { isHmrOriginAllowed } from "../core/hmrOrigin";

describe("HMR WebSocket origin checks", () => {
  const local = { hostname: "localhost", secure: false };

  it.each([
    ["http://localhost:3000", "LOCALHOST:3000", false],
    ["http://127.0.0.1:3000", "127.0.0.1:3000", false],
    ["http://192.168.1.10:3000", "192.168.1.10:3000", false],
    ["https://[::1]:8443", "[::1]:8443", true],
    ["http://localhost", "localhost:80", false],
    ["https://localhost:443", "localhost", true],
  ] as const)("accepts the same origin %s", (origin, host, secure) => {
    expect(
      isHmrOriginAllowed(origin, host, { hostname: "0.0.0.0", secure }),
    ).toBe(true);
  });

  it("only trusts a matching DNS name when configured on the server", () => {
    const host = "dev.example.test:3000";
    const origin = `http://${host}`;
    expect(
      isHmrOriginAllowed(origin, host, {
        ...local,
        hostname: "dev.example.test",
      }),
    ).toBe(true);
    expect(isHmrOriginAllowed(origin, host, local)).toBe(false);
    expect(
      isHmrOriginAllowed(origin, host, { ...local, hostname: "0.0.0.0" }),
    ).toBe(false);
  });

  it.each([
    undefined,
    "",
    "null",
    "not an origin",
    "http://localhost:3000/path",
    "http://localhost:3000?query",
    "http://localhost:3000#fragment",
    "http://user@localhost:3000",
    "http://localhost:3000, http://other.test",
    "http://localhost.other.test:3000",
    "http://127.0.0.1:3000",
    "http://localhost:3001",
    "https://localhost:3000",
    "ws://localhost:3000",
  ])("rejects an untrusted Origin header %s", (origin) => {
    expect(isHmrOriginAllowed(origin, "localhost:3000", local)).toBe(false);
  });

  it.each([undefined, "", "localhost:bad", "user@localhost", "localhost/"])(
    "rejects a missing or invalid Host %s",
    (host) => {
      expect(isHmrOriginAllowed("http://localhost", host, local)).toBe(false);
    },
  );

  it("only permits exact, valid HTTP(S) origins from the allowlist", () => {
    const options = {
      ...local,
      allowedHmrOrigins: [
        "https://app.test:8000",
        "https://portal.test:443",
        "*",
        "null",
        "file://",
      ],
    };
    const allowed = (origin: string) =>
      isHmrOriginAllowed(origin, "localhost:3000", options);

    expect(allowed("https://app.test:8000")).toBe(true);
    expect(allowed("https://portal.test")).toBe(true);
    expect(allowed("http://localhost:3000")).toBe(true);
    expect(allowed("https://app.test:8001")).toBe(false);
    expect(allowed("http://app.test:8000")).toBe(false);
    expect(allowed("https://sub.app.test:8000")).toBe(false);
    expect(allowed("https://app.test:8000/path")).toBe(false);
    expect(allowed("null")).toBe(false);
    expect(allowed("file://")).toBe(false);
  });
});
