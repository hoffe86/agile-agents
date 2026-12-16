import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { register } from "node:module";
import { runInNewContext } from "node:vm";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commands } from "../domain/commands.mjs";
import { createChoiceControl } from "../ui/choice-control.mjs";
import { createControl } from "../ui/controls.mjs";
import { createApiClient } from "../services/api-client.mjs";
import { createProfileViewModel } from "../ui/profile-view-model.mjs";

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

test("the Commands toolbar button is icon-only and retains its accessible label", async () => {
    const html = await fs.readFile(new URL("../ui/index.html", import.meta.url), "utf8");
    const css = await fs.readFile(new URL("../ui/style.css", import.meta.url), "utf8");
    const button = html.match(/<fluent-button id="commands"[^>]*>[\s\S]*?<\/fluent-button>/)?.[0];
    assert.ok(button);
    assert.match(button, /aria-label="Commands"/);
    assert.match(button, /title="Commands"/);
    assert.match(button, /<svg\b[^>]*aria-hidden="true"/);
    assert.equal(button.replace(/<svg\b[\s\S]*?<\/svg>/, "").replace(/<[^>]+>/g, "").trim(), "");
    assert.match(css, /#commands\s*\{[^}]*width:\s*44px\s*;/);
});

test("the field search uses the Fluent start slot for its non-interactive icon", async () => {
    const html = await fs.readFile(new URL("../ui/index.html", import.meta.url), "utf8");
    const css = await fs.readFile(new URL("../ui/style.css", import.meta.url), "utf8");
    assert.match(html, /<label class="search" for="search">[\s\S]*?<fluent-text-input id="search"[\s\S]*?<svg slot="start"[^>]*aria-hidden="true"/);
    assert.match(css, /\.search svg\s*\{[^}]*pointer-events:\s*none;/);
    assert.doesNotMatch(css, /\.search fluent-text-input\s*\{[^}]*padding-inline-start:/);
});

test("canvas themes follow host root/body modes before the system preference and notify the editor", async () => {
    const source = await fs.readFile(new URL("../../../../../scripts/solution-profile-canvas/fluent-entry.mjs", import.meta.url), "utf8");
    const themes = [];
    const events = [];
    const observed = [];
    const media = { matches: false, addEventListener(_name, listener) { this.change = listener; } };
    const root = { dataset: {}, style: {}, dispatchEvent(event) { events.push(event.type); } };
    const body = { dataset: {} };
    const theme = name => new Proxy({ name }, { get: (target, key) => target[key] ?? `${name}-${key}` });
    let update;
    await runInNewContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), {
        document: { documentElement: root, body },
        matchMedia: () => media,
        setTheme: theme => themes.push(theme),
        webLightTheme: theme("light"), webDarkTheme: theme("dark"),
        Event,
        MutationObserver: class {
            constructor(listener) { update = listener; }
            observe(node, options) {
                observed.push(node);
                assert.deepEqual([...options.attributeFilter], ["data-color-mode"]);
            }
        },
    });
    assert.deepEqual(observed, [root, body]);
    assert.equal(themes.at(-1).name, "light");
    assert.equal(root.style.colorScheme, "light");
    assert.equal(events.at(-1), "profile-theme-change");
    assert.equal(themes.at(-1).colorNeutralBackground1, "var(--background-color-default, light-colorNeutralBackground1)");
    assert.equal(themes.at(-1).colorNeutralForeground1, "var(--text-color-default, light-colorNeutralForeground1)");
    assert.equal(themes.at(-1).fontFamilyBase, "var(--font-sans, light-fontFamilyBase)");
    media.matches = true;
    media.change();
    assert.equal(themes.at(-1).name, "dark");
    root.dataset.colorMode = "light";
    update();
    assert.equal(themes.at(-1).name, "light");
    assert.equal(root.style.colorScheme, "light");
    root.dataset.colorMode = "dark";
    media.matches = false;
    media.change();
    assert.equal(themes.at(-1).name, "dark");
    assert.equal(themes.at(-1).colorNeutralBackground1, "var(--background-color-default, dark-colorNeutralBackground1)");
    delete root.dataset.colorMode;
    body.dataset.colorMode = "dark";
    update();
    assert.equal(themes.at(-1).name, "dark");
    assert.equal(root.style.colorScheme, "dark");
    assert.equal(events.length, themes.length);
    delete body.dataset.colorMode;
    update();
    assert.equal(themes.at(-1).name, "light");
});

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

test("the installed canvas serves Fluent and Monaco locally under the restrictive policy", async t => {
    const { open } = await fixture(t);
    const panel = await open("monaco-assets");
    const origin = new URL(panel.url).origin;
    const page = await fetch(origin);
    const policy = page.headers.get("content-security-policy");
    assert.match(policy, /font-src 'self'/);
    assert.match(policy, /worker-src 'self'/);
    assert.match(policy, /script-src 'self'/);
    for (const [file, type] of [
        ["ui/view.mjs", "text/javascript"], ["ui/profile-view-model.mjs", "text/javascript"],
        ["domain/commands.mjs", "text/javascript"], ["services/api-client.mjs", "text/javascript"],
        ["vendor/fluent.js", "text/javascript"], ["ui/controls.mjs", "text/javascript"],
        ["vendor/monaco.js", "text/javascript"], ["vendor/monaco-worker.js", "text/javascript"],
        ["vendor/monaco.css", "text/css"], ["vendor/monaco-codicon.ttf", "font/ttf"],
    ]) {
        const response = await fetch(`${origin}/${file}`);
        assert.equal(response.status, 200, file);
        assert.match(response.headers.get("content-type"), new RegExp(`^${type}`));
        const content = Buffer.from(await response.arrayBuffer());
        assert.ok(content.byteLength > 0, file);
        if (file === "vendor/monaco.js") {
            const versions = [...content.toString().matchAll(/@license DOMPurify (\d+)\.(\d+)\.(\d+)/g)];
            assert.equal(versions.length, 1, "the shipped bundle must contain one DOMPurify version");
            const [, major, minor] = versions[0].map(Number);
            assert.ok(major > 3 || (major === 3 && minor >= 5), "DOMPurify must be at least 3.5.0");
        }
    }
    assert.equal((await fetch(`${origin}/vendor/monaco.LICENSE`)).status, 401);
    assert.equal((await fetch(`${origin}/vendor/fluent.LICENSE`)).status, 401);
    assert.equal((await fetch(`${origin}/services/draft-store.mjs`)).status, 401);
    assert.equal((await fetch(`${origin}/domain/profile.mjs`)).status, 401);
    const notices = await fs.readFile(new URL("../vendor/fluent.LICENSE", import.meta.url), "utf8");
    for (const dependency of ["@fluentui/web-components", "@microsoft/fast-element", "@fluentui/tokens", "tslib"])
        assert.ok(notices.includes(dependency), dependency);
});

test("the installed HTML entry and its browser module and worker links resolve through public routes", async t => {
    const { open } = await fixture(t);
    const { origin } = new URL((await open("browser-module-links")).url);
    const html = await (await fetch(origin)).text();
    const entries = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)];
    assert.ok(entries.length, "the page must load its browser entry point");
    const pending = entries.map(([, specifier]) => new URL(specifier, origin));
    const visited = new Set();
    for (const url of pending) {
        if (visited.has(url.href)) continue;
        visited.add(url.href);
        assert.equal(url.origin, origin, "browser dependencies must remain local");
        const response = await fetch(url);
        assert.equal(response.status, 200, url.pathname);
        assert.match(response.headers.get("content-type"), /^text\/javascript/, url.pathname);
        const source = await response.text();
        const links = [
            ...source.matchAll(/^\s*(?:import|export)\s+(?:[^;"'\r\n]+\s+from\s+)?["']([^"']+)["']/gm),
            ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
            ...source.matchAll(/\bnew Worker\(\s*new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g),
        ];
        pending.push(...links.map(([, specifier]) => new URL(specifier, url)));
    }
});

const clientProfile = `${valid.replace('location: "docs/"', 'location: "docs/", platform: in-repo')
    .replace("primary_languages:", "frameworks: [one, two], primary_languages:")
    .replace("project_name: consumer", 'project_name: consumer, codename: ""')}engagement_context:\n  preserve: "needed value"\n  remove: "not needed"\n`;

async function clientFixture(t, text = clientProfile) {
    const { consumer, open } = await fixture(t, {
        prepare: async ({ consumer }) => {
            await fs.mkdir(path.join(consumer, ".github"));
            await fs.writeFile(path.join(consumer, ".github/solution-profile.yaml"), text);
        },
    });
    const panel = await open("cleanup-journey");
    const address = new URL(panel.url);
    const [appResponse, pageResponse, choiceResponse] = await Promise.all([
        fetch(`${address.origin}/ui/view.mjs`), fetch(`${address.origin}/`),
        fetch(`${address.origin}/ui/choice-control.mjs`),
    ]);
    assert.equal(appResponse.status, 200);
    assert.equal(pageResponse.status, 200);
    assert.equal(choiceResponse.status, 200);
    const [app, page] = await Promise.all([appResponse.text(), pageResponse.text()]);
    const ids = [...page.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id);
    const allNodes = new Set();
    const handlers = new Map();
    let activeElement;
    const setConnected = (node, connected) => {
        node.isConnected = connected;
        if (!connected && activeElement === node) activeElement = document.body;
        node.children.forEach(child => setConnected(child, connected));
    };
    const matches = (node, selector) => selector.split(",").some(part => {
        const query = part.trim();
        const tag = query.match(/^[a-z][a-z-]*/i)?.[0];
        if (tag && node.tagName !== tag.toUpperCase()) return false;
        if ([...query.matchAll(/\.([\w-]+)/g)].some(([, name]) => !node.classList.contains(name))) return false;
        for (const [, name, expected] of query.matchAll(/\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\]/g)) {
            const value = name.startsWith("data-")
                ? node.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
                : node.getAttribute(name);
            if (value === undefined || (expected && String(value) !== expected)) return false;
        }
        if (query.includes(":checked") && !node.checked) return false;
        if (query.includes(":disabled") && !node.disabled) return false;
        return true;
    });
    const makeNode = tag => {
        const attributes = new Map();
        const classes = new Set();
        let disabled = false;
        const node = {
            tagName: tag.toUpperCase(), dataset: {}, children: [], style: {}, events: {}, isConnected: false,
            value: tag === "fluent-text-input" ? undefined : "", checked: false, open: false, hidden: false,
            scrollWidth: 0, clientWidth: 0, offsetWidth: 0,
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name),
                toggle: (name, force = !classes.has(name)) => {
                    if (force) classes.add(name); else classes.delete(name);
                    return force;
                },
            },
            get className() { return [...classes].join(" "); },
            set className(value) { classes.clear(); value.split(/\s+/).filter(Boolean).forEach(name => classes.add(name)); },
            get childElementCount() { return this.children.length; },
            get parentElement() { return this.parentNode; },
            get previousElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) - 1]; },
            get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1]; },
            get tabIndex() { return Number(attributes.get("tabindex") ?? 0); },
            set tabIndex(value) { attributes.set("tabindex", String(value)); },
            get disabled() { return disabled; },
            set disabled(value) {
                if (disabled === value) return;
                disabled = value;
                if (value && activeElement === this) activeElement = document.body;
                if (this.tagName === "FLUENT-BUTTON") {
                    if (value) attributes.delete("tabindex");
                    else this.tabIndex = 0;
                }
            },
            contains(child) { return this === child || this.children.some(node => node.contains(child)); },
            append(...children) {
                for (const child of children) {
                    child.remove();
                    child.parentNode = this;
                    setConnected(child, this.isConnected);
                    this.children.push(child);
                }
            },
            remove() {
                if (this.parentNode) {
                    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
                    this.parentNode = undefined;
                    setConnected(this, false);
                }
            },
            before(node) {
                const parent = this.parentNode;
                node.remove();
                parent.children.splice(parent.children.indexOf(this), 0, node);
                node.parentNode = parent;
                setConnected(node, parent.isConnected);
            },
            after(node) {
                const parent = this.parentNode;
                node.remove();
                parent.children.splice(parent.children.indexOf(this) + 1, 0, node);
                node.parentNode = parent;
                setConnected(node, parent.isConnected);
            },
            replaceChildren(...children) {
                this.children.forEach(child => { child.parentNode = undefined; setConnected(child, false); });
                this.children = [];
                this.append(...children);
            },
            addEventListener(type, handler) { this.events[type] = handler; handlers.set(`${this.id}:${type}`, handler); },
            dispatchEvent(event) { handlers.get(`${this.id}:${event.type}`)?.(event); },
            querySelectorAll(selector) {
                const descendants = parent => parent.children.flatMap(child => [child, ...descendants(child)]);
                return descendants(this).filter(child => child.isConnected && matches(child, selector));
            },
            querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
            setAttribute(name, value) {
                attributes.set(name, String(value));
                if (name === "value" && this.tagName === "FLUENT-TEXT-INPUT") this.value = String(value);
            },
            removeAttribute(name) { attributes.delete(name); },
            getAttribute(name) {
                if (attributes.has(name)) return attributes.get(name);
                if (name.startsWith("data-")) {
                    return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
                }
                return this[name] === undefined ? undefined : String(this[name]);
            },
            focus() { if (!this.disabled) activeElement = this; },
            showModal() { this.open = true; },
            close() { this.open = false; },
            reset() {},
        };
        allNodes.add(node);
        return node;
    };
    const tagsById = new Map([...page.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"/g)].map(([, tag, id]) => [id, tag]));
    const nodes = Object.fromEntries(ids.map(id => [id, Object.assign(makeNode(tagsById.get(id)), { id, isConnected: true })]));
    for (const [, attributes] of page.matchAll(/<fluent-text-input\b([^>]*)>/g)) {
        const id = attributes.match(/\bid="([^"]+)"/)?.[1];
        const value = attributes.match(/\bvalue="([^"]*)"/)?.[1];
        if (id && value !== undefined) nodes[id].setAttribute("value", value);
    }
    for (const [, id, action] of page.matchAll(/id="([^"]+)"[^>]*data-action="([^"]+)"/g))
        nodes[id].dataset.action = action;
    const toolbar = makeNode("header");
    toolbar.className = "toolbar-shell";
    toolbar.isConnected = true;
    const document = {
        get activeElement() { return activeElement; },
        set activeElement(value) { activeElement = value; },
        body: Object.assign(makeNode("body"), { isConnected: true }),
        documentElement: { style: {}, addEventListener(name, handler) { handlers.set(`root:${name}`, handler); } },
        getElementById: id => nodes[id] ?? [...allNodes].find(node => node.id === id && node.isConnected) ?? null,
        createElement: makeNode,
        querySelector(selector) {
            if (selector === ".toolbar-shell") return toolbar;
            return [...allNodes].find(node => node.isConnected && matches(node, selector)) ?? null;
        },
        querySelectorAll: selector => [...allNodes].filter(node => node.isConnected && matches(node, selector)),
        addEventListener() {},
    };
    nodes["disk-panel"].append(makeNode("summary"));
    const editor = { failLoad: true, colorMode: "dark" };
    const initialState = await request(panel.url, "state");
    let firstState = true;
    const frames = [() => { nodes.yaml.value = ""; }];
    const context = {
        commands, createChoiceControl, createControl, createProfileViewModel, document, location: address,
        createApiClient: token => createApiClient(token, (...args) => context.fetch(...args)),
        getColorMode: () => editor.colorMode, themeChangeEvent: "profile-theme-change",
        sessionStorage: { getItem() { return null; }, setItem() {} },
        window: { addEventListener(name, handler) { handlers.set(`window:${name}`, handler); } },
        fetch: (url, options) => {
            if (url === "/api/state" && firstState) {
                firstState = false;
                return Promise.resolve({ ok: true, json: async () => initialState });
            }
            return fetch(new URL(url, address), options);
        },
        AbortSignal,
        CSS: { escape: value => value },
        ResizeObserver: class { observe() {} },
        getComputedStyle: () => ({ columnGap: "0px" }),
        requestAnimationFrame: callback => frames.push(callback),
        setTimeout,
        cancelAnimationFrame() {},
        confirm: () => false,
        Event: class { constructor(type) { this.type = type; } },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        loadMonaco: async () => {
            if (editor.failLoad) throw new Error("Editor unavailable");
            return { editor: {
            create(_node, options) {
                editor.options = options;
                editor.text = options.value;
                return {
                    getValue: () => editor.text,
                    setValue(value) { editor.text = value; editor.change(); },
                    onDidChangeModelContent(handler) { editor.change = handler; },
                    updateOptions() {},
                    layout() {},
                };
            },
            setTheme(value) { editor.theme = value; },
            } };
        },
    };
    document.activeElement = nodes["review-unused-fields"];
    const client = app.replace(/^import .+;\r?\n/gm, "")
        .replace('import("../vendor/monaco.js")', "loadMonaco()");
    const running = runInNewContext(`(async () => { ${client}\nglobalThis.runCommand = runCommand; })()`, context);
    await new Promise(setImmediate);
    frames.splice(0).forEach(callback => callback());
    await running;
    return { consumer, panel, nodes, handlers, document, context, editor };
}

test("the client waits for Fluent connection before loading YAML and keeps one tab stop", async t => {
    const { nodes, handlers, context } = await clientFixture(t);
    assert.equal(nodes.search.value, "", "Fluent search must start with an explicit empty value");
    assert.equal(nodes.yaml.value, clientProfile, "the initial Fluent frame must not erase the loaded draft");
    assert.ok(nodes.fields.childElementCount > 0, nodes.error.textContent);
    const assertStartupWarning = () => assert.ok(nodes.issues.children.some(item =>
        item.textContent.includes("testing.smoke — Startup is not verified.")));
    assertStartupWarning();
    assert.equal(nodes["cleanup-notice"].hidden, false);
    assert.match(nodes["cleanup-notice-message"].textContent, /preserve anything you still need before selecting fields to remove/);
    assert.doesNotMatch(nodes["cleanup-notice-message"].textContent, /not used by the plugin/);
    const tabs = nodes.fields.querySelectorAll("[role=tab]");
    const alternateTab = tabs.find(tab => tab.getAttribute("aria-selected") !== "true");
    assert.ok(alternateTab, "fixture should expose multiple profile tabs");
    handlers.get("fields:click")({ target: { closest: () => alternateTab } });
    assert.ok(nodes.fields.querySelectorAll("[role=tab]").some(tab =>
        tab.dataset.tab === alternateTab.dataset.tab && tab.getAttribute("aria-selected") === "true"));
    await context.runCommand("compare");
    assert.equal(nodes.fields.querySelectorAll("[role=tab]").filter(tab => tab.tabIndex === 0).length, 1);
    assertStartupWarning();
    nodes.search.value = "solution_context.solution_type";
    handlers.get("search:input")();
    assertStartupWarning();
    assert.equal(nodes["cleanup-notice"].hidden, false);
    assert.match(nodes["cleanup-notice-message"].textContent, /2 profile fields are outside the current template/);
});

test("cleanup removes only selected fields and restores its opener", async t => {
    const { panel, nodes, handlers, document } = await clientFixture(t);
    nodes["review-unused-fields"].focus();
    await handlers.get("review-unused-fields:click")();
    assert.equal(nodes["cleanup-dialog"].open, true);
    const checkboxes = nodes["cleanup-list"].querySelectorAll("fluent-checkbox");
    assert.equal(checkboxes.length, 2);
    assert.equal(checkboxes.some(box => box.checked), false);
    assert.equal(nodes["confirm-cleanup"].disabled, true);
    assert.equal(nodes["confirm-cleanup"].textContent, "Remove 0 selected");

    checkboxes.find(box => box.dataset.cleanupIndex === "1").checked = true;
    handlers.get("cleanup-list:change")();
    await handlers.get("cleanup-form:submit")({ preventDefault() {} });

    assert.equal(nodes["cleanup-dialog"].open, false, nodes.error.textContent);
    assert.equal(document.activeElement, nodes["review-unused-fields"]);
    const updated = await request(panel.url, "state");
    assert.equal(updated.text.includes('preserve: "needed value"'), true);
    assert.equal(updated.text.includes('remove: "not needed"'), false);
    assert.equal(updated.dirty, true);
    assert.equal(nodes["cleanup-notice"].hidden, false);
    assert.match(nodes["cleanup-notice-message"].textContent, /1 profile field is outside the current template/);
    assert.equal(updated.fields.filter(field => field.outOfTemplate).length, 1);
    nodes["review-unused-fields"].focus();
    await handlers.get("review-unused-fields:click")();
    const remaining = nodes["cleanup-list"].querySelectorAll("fluent-checkbox");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].checked, false);
    remaining[0].checked = true;
    handlers.get("cleanup-list:change")();
    await handlers.get("cleanup-form:submit")({ preventDefault() {} });
    assert.equal(nodes["cleanup-notice"].hidden, true);
    assert.equal((await request(panel.url, "state")).fields.filter(field => field.outOfTemplate).length, 0);
});

test("pending custom choices block Save and survive search until resolved or discarded", async t => {
    const { consumer, panel, nodes, handlers, context } = await clientFixture(t);
    nodes.search.value = "documentation.platform";
    handlers.get("search:input")();
    let choice = nodes.fields.querySelector(".choice-select");
    choice.value = "__custom__";
    choice.events.change();
    assert.equal(nodes.save.disabled, true);
    assert.match(nodes["save-hint"].textContent, /documentation\.platform/);
    let unloadPrevented = false;
    handlers.get("window:beforeunload")({ preventDefault() { unloadPrevented = true; } });
    assert.equal(unloadPrevented, true);
    await context.runCommand("reload-view");
    assert.equal(nodes.save.disabled, true);
    await context.runCommand("save");
    assert.equal(nodes["save-dialog"].open, false);
    await context.runCommand("changes");
    assert.equal(nodes["changes-view"].hidden, true);
    let customInput = nodes.fields.querySelector(".choice-input");
    assert.equal(customInput.tagName, "FLUENT-TEXT-INPUT");
    customInput.value = "bad\u0085value";
    customInput.events.input();
    customInput.events.change();
    assert.equal(customInput.getAttribute("aria-invalid"), "true");
    assert.equal(nodes.save.disabled, true);
    await handlers.get("save-form:submit")({ preventDefault() {} });
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), clientProfile);
    nodes.search.value = "identity.project_name";
    handlers.get("search:input")();
    assert.equal(nodes.save.disabled, true);
    nodes.search.value = "documentation.platform";
    handlers.get("search:input")();
    customInput = nodes.fields.querySelector(".choice-input");
    assert.equal(customInput.value, "bad\u0085value");
    assert.equal(customInput.getAttribute("aria-invalid"), "true");
    customInput.value = "custom platform";
    customInput.events.input();
    await customInput.events.change();
    assert.equal(nodes.save.disabled, false);
    assert.equal((await request(panel.url, "state")).fields.find(field => field.key === "documentation.platform").value, "custom platform");
    choice = nodes.fields.querySelector(".choice-select");
    customInput = nodes.fields.querySelector(".choice-input");
    customInput.value = "unfinished";
    customInput.events.input();
    assert.equal(nodes.save.disabled, true);
    choice.value = "in-repo";
    await choice.events.change();
    assert.equal(nodes.save.disabled, false);
    assert.equal((await request(panel.url, "state")).fields.find(field => field.key === "documentation.platform").value, "in-repo");
    unloadPrevented = false;
    handlers.get("window:beforeunload")({ preventDefault() { unloadPrevented = true; } });
    assert.equal(unloadPrevented, false);
    choice = nodes.fields.querySelector(".choice-select");
    choice.value = "__custom__";
    choice.events.change();
    assert.equal(nodes.save.disabled, true);
    context.confirm = () => true;
    await context.runCommand("reload-view");
    assert.equal(nodes.save.disabled, false);
    assert.equal((await request(panel.url, "state")).fields.find(field => field.key === "documentation.platform").value, "in-repo");
});

test("structured edits restore the replaced select and retain the tab roving index", async t => {
    const { nodes, document, panel } = await clientFixture(t);
    const control = document.getElementById("field-identity.lifecycle_stage");
    control.focus();
    control.value = "production";
    await control.events.change();
    assert.notEqual(document.activeElement, control);
    assert.equal(document.activeElement.id, control.id);
    assert.equal(document.activeElement.value, "production");
    assert.equal(document.activeElement.isConnected, true);
    assert.equal(nodes.fields.querySelectorAll("[role=tab]").filter(tab => tab.tabIndex === 0).length, 1);
    assert.equal((await request(panel.url, "state")).fields.find(field => field.key === "identity.lifecycle_stage").value, "production");
});

test("a field update preserves the next Tab target instead of returning to the changed input", async t => {
    const { document } = await clientFixture(t);
    const control = document.getElementById("field-identity.codename");
    const next = document.getElementById("field-identity.lifecycle_stage-help");
    control.value = "new codename";
    control.focus();
    const changing = control.events.change();
    next.focus();
    await changing;
    assert.equal(document.activeElement.id, next.id);
    assert.equal(document.activeElement.isConnected, true);
});

test("an in-flight field update does not steal focus moved outside the fields", async t => {
    const { nodes, context, document } = await clientFixture(t);
    const originalFetch = context.fetch;
    let release;
    let started;
    const requested = new Promise(resolve => { started = resolve; });
    context.fetch = async (...args) => {
        await new Promise(resolve => { release = resolve; started(); });
        return originalFetch(...args);
    };
    const control = document.getElementById("field-identity.codename");
    control.focus();
    control.value = "new codename";
    const changing = control.events.change();
    await requested;
    nodes["view-title"].focus();
    release();
    await changing;
    assert.equal(document.activeElement, nodes["view-title"]);
});

test("a rejected structured edit restores focus and displays the current shared draft", async t => {
    const { nodes, panel, document } = await clientFixture(t);
    const state = await request(panel.url, "state");
    await request(panel.url, "edit", { version: state.version, keys: ["identity", "codename"], value: "from another panel" });
    const control = document.getElementById("field-identity.lifecycle_stage");
    control.focus();
    control.value = "production";
    await control.events.change();
    assert.equal(nodes.error.hidden, false);
    assert.match(nodes.error.textContent, /Another panel|draft|updated/i);
    assert.equal(document.activeElement.id, control.id);
    assert.equal(document.activeElement.value, "pilot");
    assert.equal(document.getElementById("field-identity.codename").value, "from another panel");
});

test("the command editor collects Fluent arguments through reorder, removal, cancel and rejection", async t => {
    const text = `${clientProfile}quality_gates:\n  test_bar:\n    enabled: true\n    lint:\n      enabled: true\n      command: "node --test"\n`;
    const { nodes, panel, consumer, handlers } = await clientFixture(t, text);
    nodes.search.value = "quality_gates.test_bar.lint.command";
    handlers.get("search:input")();
    nodes.fields.querySelector(".edit-command").events.click();
    assert.equal(nodes["command-editor"].open, true);
    assert.equal(nodes["command-executable"].value, "node");
    assert.equal(nodes["command-args"].children[0].querySelector("fluent-text-input").value, "--test");
    handlers.get("add-command-arg:click")();
    nodes["command-args"].children[1].querySelector("fluent-text-input").value = "file one.mjs";
    handlers.get("add-command-arg:click")();
    nodes["command-args"].children[2].querySelector("fluent-text-input").value = "--reporter";
    nodes["command-args"].children[2].querySelectorAll("fluent-button")[0].events.click();
    nodes["command-args"].children[0].querySelectorAll("fluent-button")[2].events.click();
    nodes["command-args"].children[0].querySelectorAll("fluent-button")[1].events.click();
    assert.equal(nodes["command-preview"].textContent, '["node","file one.mjs","--reporter"]');
    await handlers.get("command-form:submit")({ preventDefault() {} });
    assert.equal(nodes["command-editor"].open, false, nodes["command-error"].textContent);
    const state = await request(panel.url, "state");
    assert.deepEqual(state.fields.find(field => field.key === nodes["command-editor-path"].textContent).argv, ["node", "file one.mjs", "--reporter"]);
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), text);
    nodes.fields.querySelector(".edit-command").events.click();
    nodes["command-args"].children[0].querySelector("fluent-text-input").value = "cancelled";
    handlers.get("cancel-command-editor:click")();
    assert.equal((await request(panel.url, "state")).version, state.version);
    nodes.fields.querySelector(".edit-command").events.click();
    nodes["command-executable"].value = "";
    await handlers.get("command-form:submit")({ preventDefault() {} });
    assert.equal(nodes["command-editor"].open, true);
    assert.equal(nodes["command-error"].hidden, false);
    assert.equal((await request(panel.url, "state")).version, state.version);
});

test("item edits stay in the draft and preserve accessible field help and status", async t => {
    const { consumer, panel, nodes, handlers } = await clientFixture(t);
    nodes.search.value = "tech_stack.frameworks";
    handlers.get("search:input")();
    const fieldHead = nodes.fields.querySelector(".field-head");
    assert.equal(fieldHead.children[0].tagName, "LABEL");
    assert.match(fieldHead.querySelector(".help-tip").textContent, /Application frameworks used by the solution/);
    const status = fieldHead.querySelector(".status-badge");
    const statusTip = fieldHead.querySelector(".status-tip");
    assert.equal(status.textContent, "Existing profile");
    assert.equal(status.tabIndex, 0);
    assert.equal(status.getAttribute("aria-describedby"), statusTip.id);
    assert.match(statusTip.textContent, /existing profile.*not changed/i);
    assert.equal(statusTip.getAttribute("role"), "tooltip");
    status.events.keydown({ key: "Escape", stopPropagation() {} });
    assert.equal(fieldHead.classList.contains("tip-dismissed"), true);
    status.events.blur();
    assert.equal(fieldHead.classList.contains("tip-dismissed"), false);
    nodes.fields.querySelector(".add-items").events.click();
    assert.equal(nodes["items-dialog"].open, true);
    let tags = nodes["items-list"].querySelectorAll("fluent-button");
    assert.deepEqual(tags.map(tag => tag.textContent), ["one ×", "two ×"]);
    tags[0].events.click();
    assert.deepEqual((await request(panel.url, "state")).fields.find(field => field.key === "tech_stack.frameworks").items, ["one", "two"]);
    nodes["item-input"].value = "two";
    handlers.get("add-item:click")();
    assert.match(nodes["items-error"].textContent, /already in the list/);
    await handlers.get("items-form:submit")({ preventDefault() {} });
    assert.equal(nodes["items-dialog"].open, true);
    assert.match(nodes["items-error"].textContent, /Add the typed item/);
    nodes["item-input"].value = "three";
    handlers.get("add-item:click")();
    tags = nodes["items-list"].querySelectorAll("fluent-button");
    assert.deepEqual(tags.map(tag => tag.textContent), ["two ×", "three ×"]);
    await handlers.get("items-form:submit")({ preventDefault() {} });
    assert.equal(nodes["items-dialog"].open, false, nodes["items-error"].textContent);
    assert.deepEqual((await request(panel.url, "state")).fields.find(field => field.key === "tech_stack.frameworks").items, ["two", "three"]);
    assert.equal(nodes.fields.querySelector(".status-badge").textContent, "Edited");
    assert.match(nodes.fields.querySelector(".status-tip").textContent, /differs from the original/i);

    nodes.fields.querySelector(".add-items").events.click();
    nodes["items-list"].querySelectorAll("fluent-button")[0].events.click();
    handlers.get("cancel-items:click")();
    assert.deepEqual((await request(panel.url, "state")).fields.find(field => field.key === "tech_stack.frameworks").items, ["two", "three"]);

    nodes.search.value = "identity.codename";
    handlers.get("search:input")();
    assert.equal(nodes.fields.querySelector("fluent-text-input").value, "");
    assert.equal(nodes.fields.querySelector(".status-badge").textContent, "Unknown");
    assert.match(nodes.fields.querySelector(".status-tip").textContent, /empty or has not been provided/);
    nodes.search.value = "tech_stack.coverage_threshold";
    handlers.get("search:input")();
    assert.equal(nodes.fields.querySelector(".status-badge").textContent, "Not in profile");
    assert.match(nodes.fields.querySelector(".status-tip").textContent, /not present in the current draft/);
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), clientProfile);
});

test("YAML editing retries Monaco, follows the app theme and requires exact Save approval", async t => {
    const { consumer, panel, nodes, handlers, context, editor } = await clientFixture(t);
    await context.runCommand("yaml");
    await Promise.resolve();
    assert.match(nodes.error.textContent, /plain YAML editor remains available/);
    assert.equal(nodes.yaml.hidden, false);
    editor.failLoad = false;
    await context.runCommand("form");
    await context.runCommand("yaml");
    await Promise.resolve();
    assert.equal(editor.options.language, "yaml");
    assert.equal(editor.options.tabFocusMode, true);
    assert.equal(editor.options.value, clientProfile);
    assert.equal(editor.options.theme, "vs-dark", "the app's dark mode overrides a light system preference");
    assert.equal(nodes.error.hidden, true);
    editor.text = `# kept in the editor\n${editor.text}`;
    editor.change();
    editor.colorMode = "light";
    handlers.get("root:profile-theme-change")();
    assert.equal(editor.theme, "vs");
    assert.match(nodes.yaml.value, /^# kept in the editor/);
    assert.equal(nodes["apply-yaml"].disabled, false);
    assert.equal(nodes.save.disabled, true);
    await context.runCommand("form");
    await context.runCommand("yaml");
    assert.match(nodes.yaml.value, /^# kept in the editor/);
    await context.runCommand("apply-yaml");
    assert.match((await request(panel.url, "state")).text, /^# kept in the editor/);
    assert.equal(nodes["apply-yaml"].disabled, true);
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), clientProfile);

    await context.runCommand("save");
    assert.equal(nodes["save-dialog"].open, true);
    assert.equal(nodes.reviewed.checked, false);
    assert.equal(nodes["confirm-save"].disabled, true);
    await handlers.get("save-form:submit")({ preventDefault() {} });
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"), clientProfile);
    nodes.reviewed.checked = true;
    handlers.get("reviewed:change")({ target: nodes.reviewed });
    assert.equal(nodes["confirm-save"].disabled, false);
    await handlers.get("save-form:submit")({ preventDefault() {} });
    assert.equal(nodes["save-dialog"].open, false, nodes.error.textContent);
    assert.equal(await fs.readFile(path.join(consumer, ".github/solution-profile.yaml"), "utf8"),
        (await request(panel.url, "state")).text);
    assert.match(await fs.readFile(path.join(consumer, "AGENTS.md"), "utf8"), /# AGENTS.md/);
});

test("a partial Save response displays saved state and an error without claiming completion", async t => {
    const { nodes, context, handlers, panel } = await clientFixture(t);
    nodes.yaml.value = `# draft\n${clientProfile}`;
    handlers.get("yaml:input")();
    await context.runCommand("apply-yaml");
    await context.runCommand("save");
    nodes.reviewed.checked = true;
    handlers.get("reviewed:change")({ target: nodes.reviewed });
    const state = await request(panel.url, "state");
    context.fetch = async () => ({
        ok: false,
        json: async () => ({
            message: "Profile saved, but draft storage failed. Reload from disk before further changes.",
            state: { ...state, version: state.version + 1, dirty: false, generation: { status: "pending" } },
        }),
    });
    await handlers.get("save-form:submit")({ preventDefault() {} });
    assert.equal(nodes.error.hidden, false);
    assert.match(nodes.error.textContent, /Profile saved, but draft storage failed/);
    assert.equal(nodes.message.textContent, "");
    assert.equal(nodes.summary.children[1].textContent, "Saved snapshot");
    assert.equal(nodes["save-dialog"].open, true);
    assert.equal(nodes.yaml.value, state.text);
});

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
    const source = await (await fetch(`${address.origin}/ui/view.mjs`)).text();
    const bootstrap = source.slice(source.indexOf("const token"), source.indexOf("const vm"));
    const storage = new Map();
    const calls = [];
    const context = {
        createApiClient,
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
    const state = await runInNewContext(`${bootstrap}\ncreateApiClient(token, fetch)("state");`, context);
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
    assert.equal((await fetch(`${address.origin}/ui/view.mjs`)).status, 200);
    assert.equal((await fetch(`${address.origin}/ui/style.css`)).status, 200);
    const commandsAsset = await fetch(`${address.origin}/domain/commands.mjs`);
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
            const { createStore } = await import(pathToFileURL(path.join(extension, "services", "draft-store.mjs")).href);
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
            const { createStore } = await import(pathToFileURL(path.join(extension, "services", "draft-store.mjs")).href);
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
