import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PROFILE, MAX_BYTES, ProfileError, digest, parseProfile } from "../domain/profile.mjs";
import { safeFile, saveFile } from "./profile-files.mjs";

const execute = promisify(execFile);
const scripts = fileURLToPath(new URL("../../../skills/solution-profile-interview/scripts/", import.meta.url));
const marker = "<!-- GENERATED-BY: scripts/generate-agents-md.ps1 -->";

async function interpreter(root, windows) {
    const checkout = await fs.realpath(root);
    const outside = candidate => {
        const relative = path.relative(checkout, candidate);
        return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    };
    const directories = [];
    for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
        if (!path.isAbsolute(entry)) continue;
        try {
            const directory = await fs.realpath(entry);
            if (outside(directory)) directories.push(directory);
        } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
        }
    }
    for (const directory of directories) {
        try {
            const command = await fs.realpath(path.join(directory, windows ? "pwsh.exe" : "bash"));
            if (outside(command) && (await fs.stat(command)).isFile())
                return { command, searchPath: directories.join(path.delimiter) };
        } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
        }
    }
    throw new ProfileError("generator_failed", "No generator interpreter is available outside the consumer checkout.");
}

export async function regenerate(root, text) {
    const current = await safeFile(root, "AGENTS.md", true);
    if (current !== null && current.split(/\r?\n/, 1)[0] !== marker)
        throw new ProfileError("unmanaged_agents", "AGENTS.md is hand-maintained or belongs to another generator; it was not overwritten.");
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "profile-generation-"));
    try {
        // JSON is a lossless snapshot for the generators, including flow YAML and quoted '#' values.
        const snapshot = path.join(temporary, "profile.json");
        const outputPath = path.join(temporary, "AGENTS.md");
        await fs.writeFile(snapshot, JSON.stringify(parseProfile(text).toJSON()), { mode: 0o600 });
        const windows = process.platform === "win32";
        const { command, searchPath } = await interpreter(root, windows);
        const args = windows
            ? ["-NoProfile", "-File", path.join(scripts, "generate-agents-md.ps1"),
                "-RepoRoot", root, "-ProfilePath", snapshot, "-Output", outputPath]
            : [path.join(scripts, "generate-agents-md.sh"), "--repo-root", root, "--profile", snapshot,
                "--output", outputPath];
        try {
            await execute(command, args, {
                cwd: temporary, timeout: 30_000, maxBuffer: MAX_BYTES, windowsHide: true,
                env: { ...process.env, PATH: searchPath, BASH_ENV: "", ENV: "" },
            });
        } catch (error) {
            throw new ProfileError("generator_failed",
                `Bundled generator failed (${error.code ?? error.signal ?? "unknown"}): ${error.stderr?.trim() || error.message}`);
        }
        if ((await fs.stat(outputPath)).size > MAX_BYTES)
            throw new ProfileError("invalid_generation", "Generator returned invalid or oversized output; AGENTS.md was not changed.");
        const output = (await fs.readFile(outputPath, "utf8")).replaceAll("\r\n", "\n").trimEnd() + "\n";
        if (!output.startsWith(`${marker}\n`) || Buffer.byteLength(output) > MAX_BYTES)
            throw new ProfileError("invalid_generation", "Generator returned invalid or oversized output; AGENTS.md was not changed.");
        if (await safeFile(root, PROFILE) !== text)
            throw new ProfileError("generation_conflict", "Profile changed during generation; AGENTS.md was not changed.");
        const saved = await saveFile(root, "AGENTS.md", output, current === null ? "missing" : digest(current));
        return { status: "updated", backup: saved.backup };
    } finally {
        await fs.rm(temporary, { recursive: true, force: true });
    }
}
