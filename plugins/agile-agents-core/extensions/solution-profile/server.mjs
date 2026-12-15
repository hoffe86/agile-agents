import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
    PROFILE, MAX_BYTES, ProfileError, digest, describeFields, diffText,
    addApprovedModel, addPrimaryLanguage, addStringItems, addTemplateField, editField, editStringItems, removeOutOfTemplate, setCommand, loadProfile, saveProfile, validateProfile,
} from "./profile.mjs";
import { regenerate } from "./regenerate.mjs";
import { normalizePreferences } from "./commands.mjs";

const assets = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
    ["/style.css", ["style.css", "text/css; charset=utf-8"]],
    ["/commands.mjs", ["commands.mjs", "text/javascript; charset=utf-8"]],
    ["/choice-control.mjs", ["choice-control.mjs", "text/javascript; charset=utf-8"]],
    ["/controls.mjs", ["controls.mjs", "text/javascript; charset=utf-8"]],
    ["/fluent.js", ["fluent.js", "text/javascript; charset=utf-8"]],
    ["/monaco.js", ["monaco.js", "text/javascript; charset=utf-8"]],
    ["/monaco-worker.js", ["monaco-worker.js", "text/javascript; charset=utf-8"]],
    ["/monaco.css", ["monaco.css", "text/css; charset=utf-8"]],
    ["/monaco-codicon.ttf", ["monaco-codicon.ttf", "font/ttf"]],
]);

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

async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES * 2) throw new ProfileError("request_too_large", "Request too large.", 413);
        chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new ProfileError("invalid_json", "Expected JSON."); }
}

export async function startServer(storeSource, { listModels } = {}) {
    const token = randomBytes(32).toString("hex");
    const cachedAssets = new Map(await Promise.all([...assets].map(async ([route, [file, type]]) =>
        [route, { data: await fs.readFile(new URL(file, import.meta.url)), type }])));
    let origin;
    const server = createServer(async (req, res) => {
        let store;
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; font-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'");
        function json(status, data) {
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(data));
        }
        try {
            if (req.headers.host !== new URL(origin).host ||
                (req.headers.origin && req.headers.origin !== origin))
                throw new ProfileError("forbidden", "Origin rejected.", 403);
            const url = new URL(req.url, origin);
            if (req.method === "GET" && cachedAssets.has(url.pathname)) {
                const asset = cachedAssets.get(url.pathname);
                res.writeHead(200, { "Content-Type": asset.type });
                res.end(asset.data);
                return;
            }
            if (req.headers.authorization !== `Bearer ${token}`)
                throw new ProfileError("unauthorized", "Reopen the canvas to obtain access.", 401);
            store = typeof storeSource === "function" ? await storeSource() : storeSource;
            if (req.method === "GET" && url.pathname === "/api/state") json(200, store.snapshot());
            else if (req.method === "GET" && url.pathname === "/api/models") {
                if (!listModels)
                    throw new ProfileError("model_discovery_unavailable",
                        "This host does not expose a model catalog. You can still enter a custom model ID.", 503);
                let catalog;
                try { catalog = await listModels(); }
                catch (error) {
                    if (error instanceof ProfileError) throw error;
                    throw new ProfileError("model_discovery_failed",
                        `Could not read the current session's models: ${error.message}. Reopen the dialog to retry, or enter a custom model ID.`, 502);
                }
                if (!Array.isArray(catalog?.list) || catalog.list.some(model =>
                    !model || typeof model.id !== "string" || !model.id.trim() || /[\x00-\x1f\x7f]/.test(model.id)))
                    throw new ProfileError("model_discovery_failed",
                        "The host returned an unsupported model catalog. You can still enter a custom model ID.", 502);
                const models = new Map(catalog.list.filter(model => model.policy?.state !== "disabled")
                    .map(model => [model.id, { id: model.id,
                        name: typeof model.name === "string" && model.name.trim() ? model.name : model.id }]));
                json(200, { models: [...models.values()] });
            }
            else if (req.method === "GET" && url.pathname === "/api/preferences") json(200, await store.preferences());
            else if (req.method === "POST" && url.pathname === "/api/preferences") {
                if (req.headers["content-type"] !== "application/json")
                    throw new ProfileError("invalid_content_type", "Expected application/json.", 415);
                json(200, await store.savePreferences(await body(req)));
            }
            else if (req.method === "GET" && url.pathname === "/api/disk") json(200, await store.disk());
            else if (req.method === "POST" && /^\/api\/(edit|add-language|add-model|add-items|edit-items|set-command|add-field|remove-fields|draft|reload|save)$/.test(url.pathname)) {
                if (req.headers["content-type"] !== "application/json")
                    throw new ProfileError("invalid_content_type", "Expected application/json.", 415);
                json(200, await store.mutate(url.pathname.slice(5), await body(req)));
            } else throw new ProfileError("not_found", "Route not found.", 404);
        } catch (error) {
            json(error.status ?? 500, { error: error.code ?? "io_error",
                state: ["draft_conflict", "generation_failed", "draft_persistence_failed"].includes(error.code) ? store.snapshot() : undefined,
                message: error instanceof ProfileError ? error.message : `Operation failed (${error.code ?? "unexpected error"}). The draft was not discarded.` });
        }
    });
    server.requestTimeout = 10_000;
    server.headersTimeout = 10_000;
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    return {
        url: `${origin}/#${token}`,
        async close() {
            server.closeIdleConnections();
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        },
    };
}
