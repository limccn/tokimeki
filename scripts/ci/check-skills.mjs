/**
 * Static hygiene check for skills/tokimeki/.
 *
 * Enforces:
 * 1. SKILL.md exists and has YAML frontmatter with `name` and `description`.
 * 2. Prompt-only invariant: only Markdown files live under skills/tokimeki/
 *    (no executable scripts, hooks, or binaries).
 * 3. No accidental real JWTs or private-key blocks inside skill files.
 */

import { readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const SKILL_ROOT = resolve("skills/tokimeki");
const ALLOWED_EXTS = new Set([".md"]);
const SECRET_PATTERNS = [
  /eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/,
  /-----BEGIN (?:EC |RSA |OPENSSH )?PRIVATE KEY-----/,
];

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

const files = walk(SKILL_ROOT);
if (files.length === 0) {
  console.error("check-skills: no files found under skills/tokimeki");
  process.exit(1);
}

const skillDoc = readFileSync(join(SKILL_ROOT, "SKILL.md"), "utf8");
const frontmatterMatch = skillDoc.match(/^---\r?\n([\s\S]*?)\r?\n---/);
if (frontmatterMatch === null) {
  console.error("check-skills: skills/tokimeki/SKILL.md is missing YAML frontmatter");
  process.exit(1);
}
const frontmatter = frontmatterMatch[1];
if (!/^name:\s*\S+/m.test(frontmatter) || !/^description:\s*\S+/m.test(frontmatter)) {
  console.error("check-skills: SKILL.md frontmatter must declare name and description");
  process.exit(1);
}

for (const file of files) {
  const ext = extname(file).toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) {
    console.error(`check-skills: disallowed non-markdown file in prompt-only skill: ${file}`);
    process.exit(1);
  }
  const content = readFileSync(file, "utf8");
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(content)) {
      console.error(`check-skills: potential secret material found in ${file}`);
      process.exit(1);
    }
  }
}

console.log(`check-skills: OK (${files.length} markdown files verified)`);
