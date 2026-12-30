import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerFromDataUri } from "../src/workers/inline";

const script = "data:text/javascript;base64,c2VsZi5jbG9zZSgp";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("createWorkerFromDataUri", () => {
  it("releases the script URL for each new Worker", () => {
    const revoked = vi.spyOn(URL, "revokeObjectURL");
    const scripts: string[] = [];
    vi.stubGlobal(
      "Worker",
      class {
        constructor(url: string) {
          expect(revoked).not.toHaveBeenCalledWith(url);
          scripts.push(url);
        }
      },
    );
    createWorkerFromDataUri(script);
    createWorkerFromDataUri(script);
    expect(new Set(scripts).size).toBe(2);
    expect(revoked.mock.calls).toEqual(scripts.map((url) => [url]));
  });

  it("releases the script URL if construction throws", () => {
    const revoked = vi.spyOn(URL, "revokeObjectURL");
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          throw new Error("Cannot start worker");
        }
      },
    );
    expect(() => createWorkerFromDataUri(script)).toThrow("Cannot start worker");
    expect(revoked).toHaveBeenCalledWith(expect.stringMatching(/^blob:/));
  });
});
