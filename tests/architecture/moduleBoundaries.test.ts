// Module boundary rule (see ARCHITECTURE.md):
//   code outside a module may import only its public entry points —
//   `<module>/index.ts` (in-process API) or `<module>/jobs.ts` (worker jobs).
// The one exception is src/app/routes/index.ts, which mounts route files.
import fs from "fs";
import path from "path";

const SRC = path.resolve(__dirname, "../../src");
const MODULES = path.join(SRC, "app", "modules");
const ROUTE_REGISTRY = path.join(SRC, "app", "routes", "index.ts");
const PUBLIC_ENTRY_FILES = new Set(["index", "jobs"]);
const IMPORT_PATTERN = /(?:import|export)\s[^;]*?from\s+"(\.{1,2}\/[^"]+)"/g;

const listTypeScriptFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listTypeScriptFiles(fullPath);
    return entry.name.endsWith(".ts") ? [fullPath] : [];
  });

/** "booking" for anything under src/app/modules/booking/, else null. */
const moduleOf = (filePath: string) => {
  const relative = path.relative(MODULES, filePath);
  if (relative.startsWith("..")) return null;
  return relative.split(path.sep)[0];
};

const isPublicEntry = (targetPath: string, targetModule: string) => {
  const insideModule = path.relative(path.join(MODULES, targetModule), targetPath);
  if (insideModule === "") return true; // "../booking" resolves to index.ts
  return PUBLIC_ENTRY_FILES.has(insideModule.replace(/\.ts$/, ""));
};

describe("module boundaries", () => {
  it("imports other modules only through index.ts or jobs.ts", () => {
    const violations: string[] = [];

    for (const file of listTypeScriptFiles(SRC)) {
      if (file === ROUTE_REGISTRY) continue;
      const ownModule = moduleOf(file);
      const source = fs.readFileSync(file, "utf8");

      for (const match of source.matchAll(IMPORT_PATTERN)) {
        const targetPath = path.resolve(path.dirname(file), match[1]);
        const targetModule = moduleOf(targetPath);
        if (!targetModule || targetModule === ownModule) continue;
        if (isPublicEntry(targetPath, targetModule)) continue;
        violations.push(`${path.relative(SRC, file)} -> ${match[1]}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
