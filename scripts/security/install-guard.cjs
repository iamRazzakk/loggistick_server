#!/usr/bin/env node
/**
 * Turns the malware guard on for this clone.
 *
 * Copies the hooks (.githooks/) and the scanner into .git/malware-guard/ and
 * points core.hooksPath there. Git then runs only these TRUSTED copies: a
 * pull that changes .githooks/ or the scanner cannot change what runs.
 * Re-run after you deliberately update the guard: node scripts/security/install-guard.cjs
 */
"use strict";
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const root = git("rev-parse", "--show-toplevel");
const gitDir = path.resolve(root, git("rev-parse", "--git-common-dir"));
const guardDir = path.join(gitDir, "malware-guard");
const hooksDir = path.join(guardDir, "hooks");
fs.mkdirSync(hooksDir, { recursive: true });

const HOOKS = ["_guard.sh", "pre-commit", "pre-push", "post-merge", "post-rewrite", "post-checkout"];
for (const h of HOOKS) {
  const src = path.join(root, ".githooks", h);
  if (!fs.existsSync(src)) continue;
  const dst = path.join(hooksDir, h);
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, 0o755);
}
for (const f of ["scan-malware.cjs", "safe-pull.sh"]) {
  const src = path.join(root, "scripts", "security", f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(guardDir, f));
}
execFileSync("git", ["config", "core.hooksPath", path.relative(root, hooksDir).replace(/\\/g, "/")], { cwd: root });
console.log(`✅ Malware guard installed: hooks + scanner in ${path.relative(root, guardDir)} (trusted copy).`);
