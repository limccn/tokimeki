import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const fixtures = new URL("./fixtures/", import.meta.url);

interface ManifestItem {
  readonly path: string;
  readonly kind: string;
  readonly expect: string;
}

interface Manifest {
  readonly version: number;
  readonly fixtures: readonly ManifestItem[];
}

function readFixture(name: string): Buffer {
  return readFileSync(new URL(name, fixtures));
}

describe("config v1 fixtures", () => {
  it("lists existing fixtures with a frozen manifest version", () => {
    const manifest = JSON.parse(readFixture("manifest.json").toString("utf8")) as Manifest;
    expect(manifest.version).toBe(1);
    expect(manifest.fixtures.length).toBeGreaterThan(10);
    for (const item of manifest.fixtures) {
      expect(() => readFixture(item.path)).not.toThrow();
    }
  });

  it("keeps JSON fixtures parseable and free of real JWT shapes", () => {
    const manifest = JSON.parse(readFixture("manifest.json").toString("utf8")) as Manifest;
    for (const item of manifest.fixtures) {
      if (!item.path.endsWith(".json")) continue;
      const text = readFixture(item.path).toString("utf8");
      expect(() => JSON.parse(text)).not.toThrow();
      expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
    }
  });

  it("uses tab-separated credential fixtures", () => {
    const valid = readFixture("credentials-valid.txt").toString("utf8");
    const lines = valid.split("\n").filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.split("\t").length).toBeGreaterThanOrEqual(3);
  });
});
