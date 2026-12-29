import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { PROFILE, MAX_BYTES, ProfileError, digest, validateProfile } from "../domain/profile.mjs";

export const TEMPLATE = new URL("../../../skills/solution-profile-interview/references/solution-profile.template.yaml", import.meta.url);

export async function safeFile(root, relative, optional = false) {
    const target = path.join(root, relative);
    let current = root;
    const parts = relative.split("/");
    for (const part of parts) {
        current = path.join(current, part);
        let stat;
        try { stat = await fs.lstat(current); }
        catch (error) {
            if (optional && error.code === "ENOENT") return null;
            throw error;
        }
        if (stat.isSymbolicLink()) throw new ProfileError("unsafe_path", `Symbolic links are not allowed: ${relative}`);
        if (current === target && (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES))
            throw new ProfileError("unsafe_path", `Expected a regular, unlinked file <= 1 MiB: ${relative}`);
    }
    return fs.readFile(target, "utf8");
}

export async function discover(root) {
    const suggestions = {};
    const entries = await fs.readdir(root, { withFileTypes: true });
    if (entries.some(e => e.name === "docs" && e.isDirectory()))
        suggestions["documentation.location"] = { value: "docs/", source: "docs/ directory", origin: "Discovered (confirm)" };
    const names = new Set(entries.filter(e => e.isFile()).map(e => e.name));
    const languages = [];
    if (names.has("pyproject.toml") || names.has("requirements.txt")) languages.push({ name: "python" });
    if (names.has("tsconfig.json")) languages.push({ name: "typescript" });
    else if (names.has("package.json")) languages.push({ name: "javascript" });
    if ([...names].some(n => n.endsWith(".csproj"))) languages.push({ name: "csharp" });
    if (languages.length) suggestions["tech_stack.primary_languages"] = {
        value: languages, source: "Root language manifests (not verified commands)", origin: "Discovered (confirm)",
    };
    return suggestions;
}

export async function loadProfile(root) {
    const text = await safeFile(root, PROFILE, true);
    const template = await fs.readFile(TEMPLATE, "utf8");
    return { text: text ?? template, baseText: text ?? template, exists: text !== null,
        revision: text === null ? "missing" : digest(text), template, suggestions: await discover(root) };
}

export async function saveProfile(root, text, revision, template) {
    const validation = validateProfile(text, template);
    if (validation.errors.length) throw new ProfileError("validation_failed", "Fix validation errors before saving.", 422);
    await safeFile(root, PROFILE, true);
    await fs.mkdir(path.join(root, ".github"), { recursive: true });
    return saveFile(root, PROFILE, text, revision);
}

export async function saveFile(root, relative, text, revision) {
    const target = path.join(root, relative);
    const lockPath = `${target}.canvas-lock`;
    let lock;
    try { lock = await fs.open(lockPath, "wx", 0o600); }
    catch (error) {
        if (error.code === "EEXIST") throw new ProfileError("save_busy", "Another save owns the lock. Retry after it completes; inspect an abandoned lock before removing it.", 409);
        throw error;
    }
    const temporary = `${target}.canvas-new-${randomUUID()}`;
    const backup = `${target}.canvas-backup-${randomUUID()}`;
    let preserved = false;
    try {
        const current = await safeFile(root, relative, true);
        if ((current === null ? "missing" : digest(current)) !== revision)
            throw new ProfileError("conflict", "The file changed on disk. Keep your draft, compare with disk, then reload deliberately.", 409);
        if (current === text) return { revision, backup: null };
        const handle = await fs.open(temporary, "wx", 0o600);
        try { await handle.writeFile(text); await handle.sync(); }
        finally { await handle.close(); }
        if (current !== null) {
            // Retain the displaced inode, including late external writes, for recovery.
            await fs.rename(target, backup);
            preserved = true;
            const displaced = await fs.readFile(backup, "utf8");
            if (digest(displaced) !== revision) throw new ProfileError("conflict", "Concurrent edit detected during save.", 409);
            const stat = await fs.stat(backup);
            await fs.chmod(temporary, stat.mode & 0o777);
        }
        // Exclusive link, unlike rename, cannot overwrite a concurrently-created file.
        await fs.link(temporary, target);
        return { revision: digest(text), backup: preserved ? path.relative(root, backup) : null };
    } catch (error) {
        if (preserved) {
            try { await fs.link(backup, target); await fs.unlink(backup); preserved = false; }
            catch (restoreError) {
                if (restoreError.code !== "EEXIST")
                    throw new ProfileError("recovery_required", `Restore failed (${restoreError.code}). Original retained at ${path.relative(root, backup)}.`, 409);
            }
        }
        if (preserved) throw new ProfileError("conflict", `Concurrent file preserved. Your previous file is at ${path.relative(root, backup)}; draft remains unsaved.`, 409);
        if (error.code === "EEXIST") throw new ProfileError("conflict", "A concurrent file appeared. Draft not saved.", 409);
        throw error;
    } finally {
        await fs.rm(temporary, { force: true });
        await lock.close();
        await fs.unlink(lockPath);
    }
}
