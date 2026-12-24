import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Fail a website build if any server trace includes local Graphify artifacts. */
export function checkNoGraphifyTraces(root = process.cwd()) {
  const server = path.join(root, ".next", "server");
  const pending = [server]; let traces = 0;
  try {
    while (pending.length) {
      const directory = pending.pop();
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && entry.name.endsWith(".nft.json")) {
          const contents = JSON.parse(readFileSync(file, "utf8"));
          if (!Array.isArray(contents.files)) throw Error("Invalid trace");
          traces++;
          for (const item of contents.files) {
            if (typeof item !== "string") throw Error("Invalid trace path");
            if (path.resolve(directory, item).split(path.sep).includes("graphify-out")) throw Error("Graphify data was included in a server trace");
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Graphify")) throw error;
    throw Error("Cannot verify website build traces");
  }
  if (!traces) throw Error("No website server traces found");
}
