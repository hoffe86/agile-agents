import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";

const domain = new URL("../domain/", import.meta.url);
const sources = await Promise.all((await fs.readdir(domain))
    .filter(file => file.endsWith(".mjs"))
    .map(async file => ({ file, source: await fs.readFile(new URL(file, domain), "utf8") })));

for (const { file, source } of sources) {
    test(`domain/${file} depends only on domain modules, YAML and pure crypto`, () => {
        const imports = [...source.matchAll(
            /\b(?:import|export)\s+(?:[^"']*?\s+from\s*)?["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']/g,
        )].map(match => match[1] ?? match[2]);
        const disallowed = imports.filter(specifier =>
            specifier !== "node:crypto" && specifier !== "../vendor/yaml.cjs" &&
            !(specifier.startsWith("./") && new URL(specifier, domain).href.startsWith(domain.href)));
        assert.deepEqual(disallowed, []);
        assert.doesNotMatch(source, /\bprocess\s*(?:\.|\[)|\b(?:import|require)\s*\(\s*[^"'\s]/);
    });
}
