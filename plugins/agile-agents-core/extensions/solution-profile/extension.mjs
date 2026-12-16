import * as fs from "node:fs/promises";
import path from "node:path";
import { joinSession, createCanvas, CanvasError } from "@github/copilot-sdk/extension";
import { createStore } from "./services/draft-store.mjs";
import { startServer } from "./services/server.mjs";
import { ProfileError } from "./domain/profile.mjs";

const stores = new Map();
const servers = new Map();
let session;
let resolveSession;
const sessionReady = new Promise(resolve => { resolveSession = resolve; });

async function getStore(ctx, activeSession) {
    const directory = ctx.session?.workingDirectory ??
        (await activeSession.rpc.metadata.snapshot()).workingDirectory;
    if (typeof directory !== "string" || !path.isAbsolute(directory))
        throw new CanvasError("repository_missing", "The active session's working directory is unavailable.");
    const root = await fs.realpath(directory);
    if (!stores.has(root)) {
        const pending = createStore(root, activeSession.workspacePath);
        stores.set(root, pending);
        pending.catch(() => {
            if (stores.get(root) === pending) stores.delete(root);
        });
    }
    return await stores.get(root);
}

async function openServer(ctx) {
    // Restoration calls open before joinSession returns; only API requests wait for the session.
    const store = session ? await getStore(ctx, session)
        : () => sessionReady.then(activeSession => getStore(ctx, activeSession));
    const listModels = async () => {
        const activeSession = await sessionReady;
        if (typeof activeSession.rpc.model?.list !== "function")
            throw new ProfileError("model_discovery_unavailable",
                "This host does not expose a model catalog. You can still enter a custom model ID.", 503);
        return activeSession.rpc.model.list({ skipCache: true });
    };
    return { ...await startServer(store, { listModels }), store };
}

session = await joinSession({
    canvases: [
        createCanvas({
            id: "solution-profile",
            displayName: "Solution profile",
            description: "Edit this repository's solution profile with validation, diff preview and explicit Save.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            actions: [
                {
                    name: "status",
                    description: "Read validation and draft/disk status without saving or executing profile commands.",
                    inputSchema: { type: "object", properties: {}, additionalProperties: false },
                    handler: async (ctx) => {
                        const entry = await servers.get(ctx.instanceId);
                        if (!entry) throw new CanvasError("not_open", "Open the canvas first.");
                        const store = typeof entry.store === "function" ? await entry.store() : entry.store;
                        const state = store.snapshot();
                        const disk = await store.disk();
                        return { path: state.path, dirty: state.dirty, errors: state.errors,
                            warnings: state.warnings, conflict: disk.conflict, version: state.version,
                            generation: state.generation };
                    },
                },
            ],
            open: async (ctx) => {
                if (!servers.has(ctx.instanceId)) {
                    const pending = openServer(ctx);
                    servers.set(ctx.instanceId, pending);
                    pending.catch(() => {
                        if (servers.get(ctx.instanceId) === pending) servers.delete(ctx.instanceId);
                    });
                }
                const entry = await servers.get(ctx.instanceId);
                return { title: "Solution profile", url: entry.url };
            },
            onClose: async (ctx) => {
                const pending = servers.get(ctx.instanceId);
                if (pending) {
                    servers.delete(ctx.instanceId);
                    await (await pending).close();
                }
            },
        }),
    ],
});
resolveSession(session);
