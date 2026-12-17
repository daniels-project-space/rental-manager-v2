import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

describe("archive_to_r2 R2 command imports", () => {
  it("uses static command constructors that survive Convex code splitting", () => {
    const source = readFileSync(new URL("./archive_to_r2.ts", import.meta.url), "utf8");
    // A dynamic import is emitted as its own chunk with only `export default`.
    // Destructuring HeadObjectCommand from that namespace is undefined, and
    // the minified `new s()` throws "s is not a constructor".
    expect(source).not.toMatch(/await\s+import\(\s*["']@aws-sdk\/client-s3["']\s*\)/);
    expect(source).toContain(
      'import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3"',
    );
    expect(new HeadObjectCommand({ Bucket: "b", Key: "cold/archive/k" }).constructor.name).toBe(
      "HeadObjectCommand",
    );
    expect(new PutObjectCommand({ Bucket: "b", Key: "k", Body: "x" }).constructor.name).toBe(
      "PutObjectCommand",
    );
  });
});
