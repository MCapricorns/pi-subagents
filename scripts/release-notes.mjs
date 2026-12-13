#!/usr/bin/env node
// Print the CHANGELOG.md section for one version (the "## <version>" heading and everything under it, up to the next "## " heading).
// Exit code 1 when the version has no entry or the entry is empty, so a release can never ship without its notes.
import { readFileSync } from "node:fs";

const version = process.argv[2];
if (!version) {
	console.error("usage: node scripts/release-notes.mjs <version>");
	process.exit(2);
}

const lines = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split(/\r?\n/u);
const start = lines.findIndex((line) => line.trim() === `## ${version}`);
if (start === -1) {
	console.error(`CHANGELOG.md has no "## ${version}" heading.`);
	process.exit(1);
}
let end = lines.findIndex((line, index) => index > start && /^## /u.test(line));
if (end === -1) end = lines.length;
const body = lines.slice(start + 1, end).join("\n").trim();
if (!body) {
	console.error(`The "## ${version}" entry in CHANGELOG.md is empty.`);
	process.exit(1);
}
process.stdout.write(`${body}\n`);
