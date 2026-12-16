import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { MAX_BYTES, ProfileError } from "../domain/profile.mjs";

const assets = new Map([
    ["/", ["../ui/index.html", "text/html; charset=utf-8"]],
    ["/ui/view.mjs", ["../ui/view.mjs", "text/javascript; charset=utf-8"]],
    ["/ui/profile-view-model.mjs", ["../ui/profile-view-model.mjs", "text/javascript; charset=utf-8"]],
    ["/ui/style.css", ["../ui/style.css", "text/css; charset=utf-8"]],
    ["/ui/controls.mjs", ["../ui/controls.mjs", "text/javascript; charset=utf-8"]],
    ["/ui/choice-control.mjs", ["../ui/choice-control.mjs", "text/javascript; charset=utf-8"]],
    ["/domain/commands.mjs", ["../domain/commands.mjs", "text/javascript; charset=utf-8"]],
    ["/services/api-client.mjs", ["./api-client.mjs", "text/javascript; charset=utf-8"]],
    ["/vendor/fluent.js", ["../vendor/fluent.js", "text/javascript; charset=utf-8"]],
    ["/vendor/monaco.js", ["../vendor/monaco.js", "text/javascript; charset=utf-8"]],
    ["/vendor/monaco-worker.js", ["../vendor/monaco-worker.js", "text/javascript; charset=utf-8"]],
    ["/vendor/monaco.css", ["../vendor/monaco.css", "text/css; charset=utf-8"]],
    ["/vendor/monaco-codicon.ttf", ["../vendor/monaco-codicon.ttf", "font/ttf"]],
]);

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
