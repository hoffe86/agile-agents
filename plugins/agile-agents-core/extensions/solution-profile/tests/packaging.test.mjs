import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { register } from "node:module";
import { runInNewContext } from "node:vm";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Only the host SDK boundary is replaced; copied plugin code, YAML and generators run unchanged.
const sdk = `data:text/javascript,${encodeURIComponent(`
export const createCanvas = options => options;
export class CanvasError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}
export async function joinSession({ canvases }) {
    globalThis.canvasFixture.canvas = canvases[0];
    await globalThis.canvasFixture.onJoin?.(canvases[0]);
    return globalThis.canvasFixture.session;
}
`)}`;
register(`data:text/javascript,${encodeURIComponent(`
export function resolve(specifier, context, nextResolve) {
    if (specifier === "@github/copilot-sdk/extension")
        return { url: ${JSON.stringify(sdk)}, shortCircuit: true };
    return nextResolve(specifier, context);
}
`)}`, import.meta.url);

const pluginRoot = fileURLToPath(new URL("../../../", import.meta.url));
const valid = `identity: { project_name: consumer, lifecycle_stage: pilot }
documentation: { location: "docs/" }
backlog: { platform: none }
tech_stack: { primary_languages: [python], test_discipline: test-after }
infrastructure: { deploy_verify: "off" }
`;

async function fixture(t, { restore = false, prepare } = {}) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "installed-profile-canvas-"));
    const installed = path.join(temporary, "plugin");
    const consumer = path.join(temporary, "consumer");
    const artifacts = path.join(temporary, "artifacts");
    const instances = new Set();
    let canvas;
    t.after(async () => {
        try {
            const results = await Promise.allSettled([...instances].map(async instanceId => canvas.onClose({ instanceId })));
            const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
            if (errors.length) throw new AggregateError(errors, "Canvas fixture cleanup failed.");
        }
        finally { await fs.rm(temporary, { recursive: true, force: true }); }
    });
    await fs.cp(pluginRoot, installed, {
        recursive: true,
        filter: source => !["node_modules", ".git"].includes(path.basename(source)),
    });
    await fs.mkdir(consumer);
    const manifest = JSON.parse(await fs.readFile(path.join(installed, ".github/plugin/plugin.json"), "utf8"));
    const extension = path.join(installed, manifest.extensions[0], "solution-profile");
    await assert.rejects(fs.stat(path.join(extension, "node_modules")), { code: "ENOENT" });
    await prepare?.({ consumer, artifacts, extension });
    let restored;
    const host = {
        session: {
            workspacePath: artifacts,
            rpc: { metadata: { snapshot: async () => ({ workingDirectory: consumer }) } },
        },
        onJoin: restore ? async canvas => {
            restored = await canvas.open({ instanceId: "restored", session: { workingDirectory: consumer } });
            instances.add("restored");
            const page = await fetch(new URL(restored.url).origin, { signal: AbortSignal.timeout(1_000) });
            assert.equal(page.status, 200);
            assert.match(await page.text(), /Loading profile/);
            const unauthorized = await fetch(`${new URL(restored.url).origin}/api/state`,
                { signal: AbortSignal.timeout(1_000) });
            assert.equal(unauthorized.status, 401);
        } : undefined,
    };
    globalThis.canvasFixture = host;
    try { await import(pathToFileURL(path.join(extension, "extension.mjs")).href); }
    finally { canvas = host.canvas; delete globalThis.canvasFixture; }
    return {
        installed, consumer, artifacts, canvas, session: host.session, restored,
        async open(instanceId, workingDirectory) {
            const panel = await canvas.open({ instanceId,
                ...(workingDirectory === undefined ? {} : { session: { workingDirectory } }) });
            instances.add(instanceId);
            return panel;
        },
    };
}

async function request(url, operation, input) {
    const address = new URL(url);
    const response = await fetch(`${address.origin}/api/${operation}`, {
        method: input ? "POST" : "GET",
        headers: {
            authorization: `Bearer ${address.hash.slice(1)}`,
            ...(input ? { "content-type": "application/json" } : {}),
        },
        body: input ? JSON.stringify(input) : undefined,
        signal: AbortSignal.timeout(45_000),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
}

test("the packaged client authenticates without rewriting the host canvas URL", async t => {
    const { open } = await fixture(t);
    const panel = await open("stable-url");
    const address = new URL(panel.url);
    const source = await (await fetch(`${address.origin}/app.js`)).text();
    const bootstrap = source.slice(source.indexOf("const $"), source.indexOf("function error("));
    const storage = new Map();
    const calls = [];
    const context = {
        location: address,
        sessionStorage: {
            getItem: key => storage.get(key),
            setItem: (key, value) => storage.set(key, value),
        },
        history: { replaceState() { throw new Error("Native canvas URL must remain stable."); } },
        AbortSignal,
        fetch: async (url, options) => {
            calls.push({ url, authorization: options.headers.Authorization });
            return fetch(new URL(url, address), options);
        },
    };
    const state = await runInNewContext(`${bootstrap}\nrequest("state");`, context);
    assert.equal(address.href, panel.url);
    assert.deepEqual(calls, [{ url: "/api/state", authorization: `Bearer ${address.hash.slice(1)}` }]);
    assert.equal(storage.get("profile-token"), address.hash.slice(1));
    assert.equal(state.exists, false);
});

test("installed plugin opens and saves a fresh consumer without npm or writes to the plugin", async t => {
    const { installed, consumer, canvas, open } = await fixture(t);
    const pluginProfile = path.join(installed, ".github/solution-profile.yaml");
    await fs.writeFile(pluginProfile, "# Installed plugin must not be edited.\n");
    const panel = await open("consumer");
    const state = await request(panel.url, "state");
    assert.equal(state.exists, false);
    assert.ok(state.fields.some(field => field.key === "identity.project_name"));
    await assert.rejects(fs.stat(path.join(consumer, ".github")), { code: "ENOENT" });
    const address = new URL(panel.url);
    assert.equal((await fetch(`${address.origin}/app.js`)).status, 200);
    assert.equal((await fetch(`${address.origin}/style.css`)).status, 200);
    const commandsAsset = await fetch(`${address.origin}/commands.mjs`);
    assert.equal(commandsAsset.status, 200);
    assert.match(commandsAsset.headers.get("content-type"), /javascript/);
    const draft = await request(panel.url, "draft", { version: state.version, text: valid });
    const saved = await request(panel.url, "save", { version: draft.version, reviewedHash: draft.hash });
    assert.equal(saved.generation.status, "updated");
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), valid);
    assert.match(await fs.readFile(path.join(consumer, "AGENTS.md"), "utf8"), /# AGENTS.md — consumer/);
    assert.equal(await fs.readFile(pluginProfile, "utf8"), "# Installed plugin must not be edited.\n");
    await assert.rejects(fs.stat(path.join(installed, "AGENTS.md")), { code: "ENOENT" });
    assert.equal((await canvas.actions[0].handler({ instanceId: "consumer" })).dirty, false);
});

test("panels share a workspace draft but never reuse it for another workspace", async t => {
    const { consumer, installed, canvas, open } = await fixture(t);
    const other = path.join(path.dirname(consumer), "other");
    await fs.mkdir(other);
    const first = await open("first", consumer);
    const draft = await request(first.url, "draft", { version: 0, text: valid });
    const peer = await open("peer", consumer);
    assert.equal((await request(peer.url, "state")).text, draft.text);
    const separate = await open("other", other);
    assert.equal((await request(separate.url, "state")).version, 0);
    assert.notEqual((await request(separate.url, "state")).text, draft.text);
    assert.equal((await canvas.actions[0].handler({ instanceId: "first" })).version, 1);
    assert.equal((await canvas.actions[0].handler({ instanceId: "other" })).version, 0);
    await canvas.onClose({ instanceId: "first" });
    await assert.rejects(canvas.actions[0].handler({ instanceId: "first" }), { code: "not_open" });
    await assert.rejects(fs.stat(path.join(installed, ".github/solution-profile.yaml")), { code: "ENOENT" });
});

test("missing or relative session directories fail instead of using the installed plugin or process cwd", async t => {
    const { consumer, session, open } = await fixture(t);
    session.rpc.metadata.snapshot = async () => ({});
    await assert.rejects(open("missing"), { code: "repository_missing" });
    await assert.rejects(open("relative", "relative/path"), { code: "repository_missing" });
    assert.deepEqual(await fs.readdir(consumer), []);
});

test("concurrent opens of one panel share a listener and closing releases it", async t => {
    const { consumer, canvas, open } = await fixture(t);
    const [first, second] = await Promise.all([open("shared", consumer), open("shared", consumer)]);
    assert.equal(first.url, second.url);
    await canvas.onClose({ instanceId: "shared" });
    await assert.rejects(fetch(first.url, { signal: AbortSignal.timeout(1_000) }));
});

test("the installed canvas lists models through its own session without changing profile policy", async t => {
    const { consumer, session, open } = await fixture(t);
    let received;
    session.rpc.model = { list: async input => {
        received = input;
        return { list: [{ id: "host/model-a", name: "Host Model A" }] };
    } };
    const panel = await open("model-catalog", consumer);
    const before = await request(panel.url, "state");
    assert.deepEqual(await request(panel.url, "models"), { models: [{ id: "host/model-a", name: "Host Model A" }] });
    assert.deepEqual(received, { skipCache: true });
    assert.equal((await request(panel.url, "state")).hash, before.hash);
    await assert.rejects(fs.stat(path.join(consumer, ".github")), { code: "ENOENT" });
});

test("restoration opens before joinSession returns and preserves the saved profile and session draft", { timeout: 5_000 }, async t => {
    const draftText = valid.replace("consumer", "unsaved-consumer");
    const { consumer, canvas, open, restored } = await fixture(t, {
        restore: true,
        prepare: async ({ consumer, artifacts, extension }) => {
            await fs.mkdir(path.join(consumer, ".github"));
            await fs.writeFile(path.join(consumer, ".github/solution-profile.yaml"), valid);
            const { createStore } = await import(pathToFileURL(path.join(extension, "server.mjs")).href);
            const store = await createStore(await fs.realpath(consumer), artifacts);
            await store.mutate("draft", { version: 0, text: draftText });
        },
    });
    const state = await request(restored.url, "state");
    assert.equal(state.text, draftText);
    assert.equal(state.version, 1);
    assert.equal(state.dirty, true);
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), valid);
    assert.equal((await canvas.actions[0].handler({ instanceId: "restored" })).version, 1);
    const peer = await open("peer", consumer);
    assert.equal((await request(peer.url, "state")).hash, state.hash);
    await canvas.onClose({ instanceId: "restored" });
    await assert.rejects(fetch(restored.url, { signal: AbortSignal.timeout(1_000) }));
});

test("restored canvases report unavailable storage without discarding the saved draft", { timeout: 5_000 }, async t => {
    let draftFile;
    let savedDraft;
    const { restored, session } = await fixture(t, {
        restore: true,
        prepare: async ({ consumer, artifacts, extension }) => {
            const { createStore } = await import(pathToFileURL(path.join(extension, "server.mjs")).href);
            const store = await createStore(await fs.realpath(consumer), artifacts);
            await store.mutate("draft", { version: 0, text: valid });
            const [name] = await fs.readdir(artifacts);
            draftFile = path.join(artifacts, name);
            savedDraft = await fs.readFile(draftFile, "utf8");
        },
    });
    session.workspacePath = undefined;
    const address = new URL(restored.url);
    const response = await fetch(`${address.origin}/api/state`, {
        headers: { authorization: `Bearer ${address.hash.slice(1)}` },
        signal: AbortSignal.timeout(1_000),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "workspace_missing");
    assert.equal(await fs.readFile(draftFile, "utf8"), savedDraft);
});

test("restored model discovery reports unsupported hosts without blocking the profile", { timeout: 5_000 }, async t => {
    const { restored } = await fixture(t, { restore: true });
    const address = new URL(restored.url);
    const response = await fetch(`${address.origin}/api/models`, {
        headers: { authorization: `Bearer ${address.hash.slice(1)}` },
        signal: AbortSignal.timeout(1_000),
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "model_discovery_unavailable");
    assert.ok((await request(restored.url, "state")).fields.length);
});
