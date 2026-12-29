import * as fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
    PROFILE, MAX_BYTES, ProfileError, digest, describeFields, diffText,
    addApprovedModel, addPrimaryLanguage, addStringItems, addTemplateField, editField, editStringItems, removeOutOfTemplate, setCommand, validateProfile,
} from "../domain/profile.mjs";
import { loadProfile, saveProfile } from "./profile-files.mjs";
import { regenerate } from "./regenerate.mjs";
import { normalizePreferences } from "../domain/commands.mjs";

export async function createStore(root, workspace) {
    if (!workspace) throw new ProfileError("workspace_missing", "Session artifact storage is unavailable; drafts cannot be kept safely.");
    const file = path.join(workspace, `solution-profile-draft-${digest(root).slice(0, 20)}.json`);
    const preferencesFile = path.join(workspace, `solution-profile-ui-${digest(root).slice(0, 20)}.json`);
    const initial = await loadProfile(root);
    let state = { ...initial, version: 0 };
    async function restore() {
        try {
            const saved = JSON.parse(await fs.readFile(file, "utf8"));
            if (saved.root !== root || typeof saved.text !== "string" ||
                typeof saved.baseText !== "string" || typeof saved.revision !== "string" ||
                typeof saved.exists !== "boolean" || !Number.isSafeInteger(saved.version) || saved.version < 0 ||
                Buffer.byteLength(saved.text) > MAX_BYTES)
                throw new ProfileError("draft_invalid", `Invalid saved draft. Recover it from ${file} before reopening.`);
            state = { ...state, ...saved, template: initial.template, suggestions: initial.suggestions };
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
    await restore();
    let queue = Promise.resolve();
    const lockFile = `${file}.lock`;
    let locked = false;
    let pendingPersistence = false;
    async function withDraftLock(action) {
        // A partial Save keeps ownership until its saved state is durable.
        if (!locked) {
            await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
            let handle;
            try { handle = await fs.open(lockFile, "wx", 0o600); }
            catch (error) {
                if (error.code === "EEXIST")
                    throw new ProfileError("draft_locked",
                        `Another owner is updating this draft. Retry when it finishes. If an owner crashed, stop all owners and recover the draft and profile before removing ${lockFile}.`, 409);
                throw error;
            }
            locked = true;
            await handle.close();
        }
        try { return await action(); }
        finally {
            if (!pendingPersistence) {
                await fs.unlink(lockFile);
                locked = false;
            }
        }
    }
    async function persist(next) {
        await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
        const temporary = `${file}.tmp`;
        const { template, suggestions, ...durable } = next;
        await fs.writeFile(temporary, JSON.stringify({ ...durable, root }), { mode: 0o600 });
        // Windows readers/scanners can briefly deny replacement. Keep the lock and
        // retry only the atomic rename; never unlink the acknowledged destination.
        for (let attempt = 0; ; attempt++) {
            try { await fs.rename(temporary, file); break; }
            catch (error) {
                if (process.platform !== "win32" || error.code !== "EPERM" || attempt === 3) throw error;
                await delay(10 * 2 ** attempt);
            }
        }
        state = next;
    }
    function summarize() {
        const validation = validateProfile(state.text, state.template);
        let fields = [];
        try { fields = describeFields(state.text, state.baseText, state.template, state.exists, state.suggestions); }
        catch (error) { if (!(error instanceof ProfileError)) throw error; }
        return {
            path: PROFILE, text: state.text, version: state.version, hash: digest(state.text),
            revision: state.revision, exists: state.exists, fields, ...validation,
            dirty: !state.exists || state.text !== state.baseText,
            diff: diffText(state.exists ? state.baseText : "", state.text),
            backup: state.backup ?? null,
            generation: state.generation ?? null,
        };
    }
    return {
        snapshot: summarize,
        async preferences() {
            try {
                return normalizePreferences(JSON.parse(await fs.readFile(preferencesFile, "utf8")));
            } catch (error) {
                if (error.code === "ENOENT") return { pinned: [] };
                if (error instanceof SyntaxError || error instanceof TypeError)
                    throw new ProfileError("preferences_invalid",
                        `Invalid canvas preferences in ${preferencesFile}. Recover that file before changing pins.`);
                throw error;
            }
        },
        savePreferences(input) {
            let preferences;
            try { preferences = normalizePreferences(input); }
            catch (error) { throw new ProfileError("preferences_invalid", error.message); }
            const task = queue.then(async () => {
                await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
                const temporary = `${preferencesFile}.tmp`;
                try {
                    await fs.writeFile(temporary, JSON.stringify(preferences), { mode: 0o600 });
                    await fs.rename(temporary, preferencesFile);
                } finally {
                    await fs.rm(temporary, { force: true });
                }
                return preferences;
            });
            queue = task.then(() => undefined, () => undefined);
            return task;
        },
        async disk() {
            const disk = await loadProfile(root);
            return { text: disk.text, exists: disk.exists, revision: disk.revision, conflict: disk.revision !== state.revision };
        },
        mutate(operation, input) {
            const task = queue.then(() => withDraftLock(async () => {
                // Never replace a saved-but-not-yet-durable state with the old durable draft.
                if (pendingPersistence) {
                    try { await persist(state); }
                    catch {
                        throw new ProfileError("draft_persistence_failed",
                            "Profile saved, but draft storage is still unavailable. Restore storage and retry in this view.", 500);
                    }
                    pendingPersistence = false;
                } else await restore();
                if (!input || input.version !== state.version)
                    throw new ProfileError("draft_conflict", "Another panel updated this draft. Reload the view before editing.", 409);
                let next = { ...state, version: state.version + 1 };
                if (operation === "edit") next.text = editField(state.text, input.keys, input.value);
                else if (operation === "add-language") next.text = addPrimaryLanguage(state.text, input.language);
                else if (operation === "add-model") next.text = addApprovedModel(state.text, input.model);
                else if (operation === "add-items") next.text = addStringItems(state.text, input.keys, input.items);
                else if (operation === "edit-items") next.text = editStringItems(state.text, input.keys, input.removedIndices, input.items);
                else if (operation === "set-command") next.text = setCommand(state.text, input.keys, input.command);
                else if (operation === "add-field") next.text = addTemplateField(state.text, state.template, input.keys);
                else if (operation === "remove-fields") next.text = removeOutOfTemplate(state.text, state.template, input.keys);
                else if (operation === "draft") {
                    if (typeof input.text !== "string" || Buffer.byteLength(input.text) > MAX_BYTES)
                        throw new ProfileError("invalid_draft", "Draft must be text no larger than 1 MiB.");
                    next.text = input.text;
                } else if (operation === "reload") next = { ...await loadProfile(root), version: next.version };
                else if (operation === "save") {
                    if (input.reviewedHash !== digest(state.text))
                        throw new ProfileError("preview_changed", "Review the latest diff before saving.", 409);
                    const saved = await saveProfile(root, state.text, state.revision, state.template);
                    next = { ...next, ...saved, backup: saved.backup ?? state.backup,
                        baseText: state.text, exists: true, generation: { status: "pending" } };
                } else throw new ProfileError("not_found", "Unknown operation.", 404);
                try { await persist(next); }
                catch (error) {
                    if (operation === "save") {
                        state = next;
                        pendingPersistence = true;
                        throw new ProfileError("draft_persistence_failed",
                            `Profile saved, but draft storage failed (${error.code ?? "unknown"}). Restore storage and retry in this view.`, 500);
                    }
                    throw error;
                }
                if (operation === "save") {
                    let generation;
                    try { generation = await regenerate(root, state.text); }
                    catch (error) {
                        generation = { status: "failed", message: error.message };
                    }
                    next = { ...state, generation };
                    try { await persist(next); }
                    catch (error) {
                        state = next;
                        pendingPersistence = true;
                        throw new ProfileError("draft_persistence_failed",
                            `Profile saved; AGENTS.md generation ${generation.status}, but draft storage failed (${error.code ?? "unknown"}). Restore storage and retry in this view.`, 500);
                    }
                    if (generation.status === "failed")
                        throw new ProfileError("generation_failed", `Profile saved, but AGENTS.md was not regenerated: ${generation.message}`, 500);
                }
                return summarize();
            }));
            queue = task.then(() => undefined, () => undefined);
            return task;
        },
    };
}
