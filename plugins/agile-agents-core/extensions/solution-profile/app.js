import { commands, unavailableReason } from "./commands.mjs";
import { createChoiceControl } from "./choice-control.mjs";
import { createControl } from "./controls.mjs";
import { getColorMode, themeChangeEvent } from "./fluent.js";

const $ = id => document.getElementById(id);
// Keep the host's canvas URL stable; fragments are excluded from HTTP requests and referrers.
const token = location.hash.slice(1) || sessionStorage.getItem("profile-token");
if (location.hash) {
    sessionStorage.setItem("profile-token", token);
}
let state;
let busy = false;
let yamlChanged = false;
let yamlEditor;
let yamlEditorLoading;
let reviewedHash = null;
const pendingChoices = new Map();
const commandContext = () => ({ state, busy, yamlChanged, reviewedHash, pendingCustom: pendingChoices.keys().next().value });
let activeTab = "overview";
// Central solution facts shown together; each field is edited only here, not in its section tab.
const OVERVIEW_GROUPS = [
    { title: "Project", keys: ["identity.project_name", "identity.codename", "identity.lifecycle_stage", "identity.owner", "identity.tech_lead"] },
    { title: "Context", keys: ["solution_context.solution_type", "identity.customer", "identity.business_unit"] },
    { title: "Repository", keys: ["identity.repo_url", "identity.default_branch"] },
];
const STATUS_DESCRIPTIONS = {
    "Existing profile": "This value comes from the existing profile and has not changed in the draft.",
    "Template default": "This value comes from the starting template, not an existing profile.",
    "Edited": "This value differs from the original profile or starting template.",
    "Unknown": "This value is empty or has not been provided.",
    "Not in profile": "This field is not present in the current draft.",
};
let currentView = "form";
let pinned = [];
let preferencesBusy = false;
let commandOpener;
let languageOpener;
let modelOpener;
let modelRequest = 0;
let itemsField;
let itemsOpener;
let itemsVersion;
let itemEntries = [];
let commandField;
let commandEditorOpener;

function element(tag, text, className) {
    const node = createControl(document, tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

async function request(route, data) {
    const response = await fetch(`/api/${route}`, {
        method: data ? "POST" : "GET",
        headers: { Authorization: `Bearer ${token}`, ...(data ? { "Content-Type": "application/json" } : {}) },
        body: data ? JSON.stringify(data) : undefined,
        signal: AbortSignal.timeout(route === "save" ? 45000 : 15000),
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.message || "Request failed."), { state: result.state });
    return result;
}

function error(message) {
    $("error").textContent = message;
    $("error").hidden = false;
}

function saveState() {
    document.querySelectorAll("fluent-button, fluent-text-input, fluent-textarea, fluent-checkbox, input, select").forEach(node => {
        node.disabled = !state || busy || node.dataset.missing === "true";
    });
    document.querySelectorAll("[role=tab]").forEach(node => {
        node.tabIndex = node.getAttribute("aria-selected") === "true" ? 0 : -1;
    });
    yamlEditor?.updateOptions({ readOnly: !state || busy });
    document.querySelectorAll("[data-action]").forEach(node => {
        const reason = unavailableReason(node.dataset.action, commandContext());
        node.disabled = !!reason;
        node.title = reason || node.dataset.label || node.textContent;
        if (node.dataset.view) node.setAttribute("aria-pressed", String(node.dataset.view === currentView));
    });
    document.querySelectorAll("[data-pin]").forEach(node => {
        node.disabled = !state || busy || preferencesBusy;
    });
    // Dismissal must remain available while a request is running.
    $("close-commands").disabled = false;
    const customLanguage = $("language-choice").value === "__custom__";
    $("custom-language").hidden = !customLanguage;
    $("language-name").disabled = !customLanguage || !state || busy;
    $("language-name").required = customLanguage;
    const customModel = $("model-choice").value === "__custom__";
    $("custom-model").hidden = !customModel;
    $("model-id").disabled = !customModel || !state || busy;
    $("model-id").required = customModel;
    $("save-hint").textContent = unavailableReason("save", commandContext()) ||
        "Save opens the checks and the exact diff for approval.";
    $("close-save").disabled = false;
    $("close-cleanup").disabled = false;
    if ($("cleanup-list").childElementCount) syncCleanup();
    $("cancel-save").disabled = busy;
    $("reviewed").disabled = !state || busy || !!state.errors.length || pendingChoices.size > 0;
    $("confirm-hint").textContent = unavailableReason("confirm-save", commandContext()) ||
        "Save writes the profile and regenerates AGENTS.md using the bundled generator.";
}

async function act(operation, data = {}) {
    if (busy) return;
    if (yamlChanged && ["edit", "add-language", "add-model", "add-items", "edit-items", "set-command", "add-field", "remove-fields"].includes(operation)) {
        error("Apply your YAML edits to the draft before changing structured fields.");
        return false;
    }
    busy = true;
    // Let native Tab navigation finish before disabling or replacing fields.
    if (operation === "edit") await new Promise(resolve => setTimeout(resolve, 0));
    const focused = document.activeElement;
    const focusId = focused && $("fields").contains(focused) ? focused.id : null;
    if (operation !== "save") { reviewedHash = null; $("reviewed").checked = false; }
    $("error").hidden = true;
    saveState();
    try {
        const next = await request(operation, { version: state.version, ...data });
        if (next.hash !== state.hash) reviewedHash = null;
        state = next;
        yamlChanged = false;
        if (operation === "edit") pendingChoices.delete(data.keys.join("."));
        render();
        $("message").textContent = operation === "save"
            ? `Profile saved and AGENTS.md regenerated.${state.backup ? ` Previous profile retained at ${state.backup}.` : ""}${state.generation?.backup ? ` Previous AGENTS.md retained at ${state.generation.backup}.` : ""}`
            : operation === "reload" ? "Draft discarded; loaded current disk content."
            : "Session draft updated. Profile file is unchanged.";
        return true;
    } catch (e) {
        if (e.state) { state = e.state; yamlChanged = false; render(); }
        $("message").textContent = "";
        error(e.message);
        return false;
    }
    finally {
        busy = false;
        saveState();
        if (focusId && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
            const control = $(focusId);
            if (control?.isConnected && !control.disabled) control.focus();
        }
    }
}

function switchView(view) {
    currentView = view;
    for (const name of ["form", "yaml", "changes"]) $(`${name}-view`).hidden = name !== view;
    $("view-title").textContent = commands.find(command => command.id === view).label;
    if (view === "yaml") void openYamlEditor();
    saveState();
}

async function openYamlEditor() {
    if (yamlEditor) { yamlEditor.layout(); return; }
    if (yamlEditorLoading) return;
    yamlEditorLoading = true;
    try {
        const { editor } = await import("./monaco.js");
        const editorTheme = () => getColorMode() === "dark" ? "vs-dark" : "vs";
        $("yaml-editor").hidden = false;
        yamlEditor = editor.create($("yaml-editor"), {
            value: $("yaml").value, language: "yaml", ariaLabel: "Draft YAML",
            theme: editorTheme(), automaticLayout: true,
            minimap: { enabled: false }, readOnly: !state || busy,
            scrollBeyondLastLine: false, tabSize: 2, tabFocusMode: true,
        });
        document.documentElement.addEventListener(themeChangeEvent, () => editor.setTheme(editorTheme()));
        yamlEditor.onDidChangeModelContent(() => {
            const text = yamlEditor.getValue();
            if (text === $("yaml").value) return;
            $("yaml").value = text;
            $("yaml").dispatchEvent(new Event("input", { bubbles: true }));
        });
        $("yaml").hidden = true;
        if ($("error").textContent.startsWith("Monaco editor could not load;")) $("error").hidden = true;
        if (currentView === "yaml") yamlEditor.layout();
    } catch (e) {
        yamlEditor?.dispose();
        yamlEditor = undefined;
        $("yaml-editor").hidden = true;
        $("yaml").hidden = false;
        error(`Monaco editor could not load; the plain YAML editor remains available. ${e.message}`);
    } finally {
        yamlEditorLoading = false;
    }
}

function actionButton(command) {
    const button = element("button", command.label, command.danger ? "danger" : "");
    button.type = "button";
    button.dataset.action = command.id;
    if (command.view) button.dataset.view = command.id;
    return button;
}

function renderCommands() {
    const query = $("command-search").value.trim().toLowerCase();
    const matches = commands.filter(command => `${command.label} ${command.group}`.toLowerCase().includes(query));
    $("command-results").replaceChildren(...matches.map(actionButton));
    $("command-empty").hidden = matches.length > 0;
    saveState();
}

function renderPins() {
    $("pinned").replaceChildren(...pinned.map(id => actionButton(commands.find(command => command.id === id))));
    $("pinned").hidden = !pinned.length;
    document.querySelectorAll("[data-pin]").forEach(button => {
        const active = pinned.includes(button.dataset.pin);
        button.setAttribute("aria-pressed", String(active));
        button.textContent = active ? "Unpin" : "Pin";
        button.setAttribute("aria-label", `${active ? "Unpin" : "Pin"} ${button.dataset.label}`);
    });
    saveState();
}

const secondaryCommands = commands.filter(command => !command.view && command.id !== "save");
$("view-actions").append(...commands.filter(command => command.view).map(actionButton));
for (const group of [...new Set(secondaryCommands.map(command => command.group))]) {
    $("secondary-actions").append(element("h3", group));
    for (const command of secondaryCommands.filter(command => command.group === group)) {
        $("secondary-actions").append(actionButton(command));
    }
}
for (const command of commands.filter(command => command.id !== "save")) {
    const row = element("div", undefined, "pin-row");
    const button = element("button", "Pin");
    button.type = "button";
    button.dataset.pin = command.id;
    button.dataset.label = command.label;
    row.append(element("span", command.label), button);
    $("pin-actions").append(row);
}

function closeMenu(id, restoreFocus = false) {
    const menu = $(id);
    const wasOpen = menu.open;
    menu.open = false;
    if (restoreFocus && wasOpen) menu.querySelector("summary").focus();
}

function closeCommands() {
    $("command-dialog").close();
    if (commandOpener?.isConnected && !commandOpener.disabled) commandOpener.focus();
}

let cleanupFields = [];
let cleanupOpener;
function cleanupPreview(value) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text === undefined || text === "" ? "(empty)" : text;
}

function renderCleanup() {
    cleanupFields = state.fields.filter(f => f.outOfTemplate);
    $("cleanup-list").replaceChildren(...cleanupFields.map((field, index) => {
        const input = element("checkbox");
        input.checked = false;
        input.dataset.cleanupIndex = String(index);
        const label = element("label");
        label.append(input, element("code", field.key), element("span", cleanupPreview(field.value), "cleanup-value"));
        const item = element("li");
        item.append(label);
        return item;
    }));
    syncCleanup();
}

function syncCleanup() {
    const boxes = [...$("cleanup-list").querySelectorAll("fluent-checkbox")];
    const selected = boxes.filter(box => box.checked).length;
    $("cleanup-all").checked = selected === boxes.length && boxes.length > 0;
    $("cleanup-all").indeterminate = selected > 0 && selected < boxes.length;
    $("confirm-cleanup").disabled = busy || selected === 0;
    $("confirm-cleanup").textContent = `Remove ${selected} selected`;
}

function openCleanup() {
    cleanupOpener = document.activeElement;
    renderCleanup();
    $("cleanup-error").hidden = true;
    $("cleanup-dialog").showModal();
    $("cancel-cleanup").focus();
}

function closeCleanup() {
    $("cleanup-dialog").close();
    if (cleanupOpener?.isConnected && !cleanupOpener.disabled) cleanupOpener.focus();
    else $("options").querySelector("summary").focus();
}

function closeLanguage() {
    $("language-dialog").close();
    const opener = languageOpener?.isConnected ? languageOpener : document.querySelector("[data-add-language]");
    if (opener && !opener.disabled) opener.focus();
}

function closeModel() {
    modelRequest++;
    $("model-dialog").close();
    const opener = modelOpener?.isConnected ? modelOpener : document.querySelector("[data-add-model]");
    if (opener && !opener.disabled) opener.focus();
}

async function openModel(opener) {
    if (yamlChanged) { error("Apply your YAML edits to the draft before adding a model."); return; }
    modelOpener = opener;
    $("model-form").reset();
    const placeholder = element("option", "Choose a model");
    placeholder.value = "";
    const custom = element("option", "Custom model ID...");
    custom.value = "__custom__";
    $("model-choice").replaceChildren(placeholder, custom);
    $("model-error").hidden = true;
    $("model-catalog-error").hidden = true;
    $("model-status").textContent = "Loading models from the current Copilot session...";
    saveState();
    $("model-dialog").showModal();
    $("model-choice").focus();
    const serial = ++modelRequest;
    try {
        const { models } = await request("models");
        if (serial !== modelRequest || !$("model-dialog").open) return;
        const selected = $("model-choice").value;
        const approved = state.fields.find(field => field.key === "ai_copilot.approved_models")?.items ?? [];
        const options = models.map(model => {
            const alreadyApproved = approved.some(id => typeof id === "string" && id.trim() === model.id);
            const name = model.name === model.id ? model.id : `${model.name} (${model.id})`;
            const option = element("option", name + (alreadyApproved ? " (already approved)" : ""));
            option.value = `model:${model.id}`;
            option.disabled = alreadyApproved;
            return option;
        });
        $("model-choice").replaceChildren(placeholder, ...options, custom);
        $("model-choice").value = selected;
        $("model-status").textContent = models.length
            ? "Suggestions from the current Copilot session, including its configured providers. Already-approved IDs are unavailable for adding again."
            : "No models were returned by this session. You can enter a custom model ID.";
        saveState();
    } catch (e) {
        if (serial !== modelRequest || !$("model-dialog").open) return;
        $("model-status").textContent = "Live model suggestions are unavailable. Custom input is still available.";
        $("model-catalog-error").textContent = e.message;
        $("model-catalog-error").hidden = false;
    }
}

function commandArgs() {
    return [...$("command-args").querySelectorAll("fluent-text-input")].map(input => input.value);
}

function renderCommandPreview() {
    const executable = $("command-executable").value.trim();
    const args = commandArgs();
    const argv = [executable, ...args];
    $("command-preview").textContent = executable ? JSON.stringify(argv) : "Enter an executable.";
    const list = commandField.kind === "yaml" || args.some(a => /\s/.test(a));
    $("command-format").textContent = list
        ? (commandField.kind === "yaml" ? "Written as a YAML argv list, as before."
            : "Written as a YAML argv list because an argument contains whitespace.")
        : "Written as a single command string, as before.";
}

function argumentRow(value = "") {
    const li = document.createElement("li");
    const input = createControl(document, "input");
    input.type = "text";
    input.value = value;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.addEventListener("input", renderCommandPreview);
    const control = (text, label, move) => {
        const button = element("button", text);
        button.type = "button";
        button.setAttribute("aria-label", label);
        button.addEventListener("click", () => move(li, input));
        return button;
    };
    li.append(input,
        control("\u2191", "Move argument up", row => {
            if (row.previousElementSibling) { row.after(row.previousElementSibling); relabelArguments(); input.focus(); }
        }),
        control("\u2193", "Move argument down", row => {
            if (row.nextElementSibling) { row.before(row.nextElementSibling); relabelArguments(); input.focus(); }
        }),
        control("Remove", "Remove argument", row => {
            const next = row.nextElementSibling?.querySelector("fluent-text-input") || row.previousElementSibling?.querySelector("fluent-text-input");
            row.remove();
            relabelArguments();
            (next || $("add-command-arg")).focus();
        }));
    return li;
}

function relabelArguments() {
    [...$("command-args").children].forEach((row, index) => {
        const n = index + 1;
        row.querySelector("fluent-text-input").setAttribute("aria-label", `Argument ${n}`);
        const [up, down, remove] = row.querySelectorAll("fluent-button");
        up.setAttribute("aria-label", `Move argument ${n} up`);
        down.setAttribute("aria-label", `Move argument ${n} down`);
        remove.setAttribute("aria-label", `Remove argument ${n}`);
    });
    renderCommandPreview();
}

function openCommandEditor(field, opener) {
    if (yamlChanged) { error("Apply your YAML edits to the draft before editing a command."); return; }
    commandField = field;
    commandEditorOpener = opener;
    const [executable = "", ...args] = field.argv;
    $("command-editor-path").textContent = field.key;
    $("command-executable").value = executable;
    $("command-args").replaceChildren(...args.map(arg => argumentRow(arg)));
    $("command-error").hidden = true;
    relabelArguments();
    saveState();
    $("command-editor").showModal();
    $("command-executable").focus();
}

let saveOpener = null;
function openSave() {
    saveOpener = document.activeElement;
    reviewedHash = null;
    render();
    $("save-dialog").showModal();
    (state.errors.length ? $("cancel-save") : $("reviewed")).focus();
}

function closeSave() {
    $("save-dialog").close();
    if (saveOpener?.isConnected && !saveOpener.disabled) saveOpener.focus();
    else $("save").focus();
}

function closeCommandEditor() {
    $("command-editor").close();
    const opener = commandEditorOpener?.isConnected ? commandEditorOpener
        : document.querySelector(`[data-edit-command="${CSS.escape(commandField?.key ?? "")}"]`);
    if (opener && !opener.disabled) opener.focus();
}

async function runCommand(id) {
    if (!commands.some(command => command.id === id) ||
        unavailableReason(id, commandContext())) return;
    if ($("command-dialog").open) closeCommands();
    closeMenu("views", true);
    closeMenu("options", true);
    if (["form", "yaml", "changes"].includes(id)) {
        switchView(id);
        $("view-title").focus();
    } else if (id === "apply-yaml") await act("draft", { text: $("yaml").value });
    else if (id === "save") openSave();
    else if (id === "cleanup") openCleanup();
    else if (id === "compare") {
        busy = true;
        saveState();
        try {
            const disk = await request("disk");
            $("disk").textContent = disk.exists ? disk.text : "(Profile does not exist on disk.)";
            $("disk-panel").open = true;
            $("disk-panel").querySelector("summary").focus();
            $("message").textContent = disk.conflict ? "Disk changed since this draft began. Save will refuse to overwrite it." : "Disk still matches the draft's base.";
        } catch (e) { error(e.message); }
        finally { busy = false; saveState(); }
    } else if (id === "discard") {
        if (confirm("Discard the session draft and any unapplied YAML or custom field edits, then load the current file?")) {
            reviewedHash = null;
            if (await act("reload")) {
                pendingChoices.clear();
                renderFields();
                saveState();
            }
        }
    } else if (id === "reload-view") {
        if ((yamlChanged || pendingChoices.size) && !confirm("Discard unapplied YAML and custom field edits and reload the shared session draft?")) return;
        busy = true;
        saveState();
        try {
            state = await request("state");
            yamlChanged = false;
            reviewedHash = null;
            pendingChoices.clear();
            render();
            $("error").hidden = true;
        } catch (e) { error(e.message); }
        finally { busy = false; saveState(); }
    }
}

function fieldTags(field, id) {
    const items = field.items;
    const models = field.key === "ai_copilot.approved_models";
    const languages = field.key === "tech_stack.primary_languages";
    const list = element("ul", undefined, "tags");
    list.setAttribute("aria-labelledby", `${id}-label`);
    if (!items.length) list.append(element("li", models ? "No approved models yet." : languages ? "No languages yet." : "No items yet.", "muted"));
    items.forEach((item, index) => {
        const entry = item && typeof item === "object" ? item : { name: item };
        const name = models || !languages ? (typeof item === "string" ? item : JSON.stringify(item))
            : typeof entry.name === "string" && entry.name.trim() ? entry.name : "(unnamed)";
        const li = document.createElement("li");
        const tag = element("span", name + (languages && entry.version ? ` ${entry.version}` : ""), "tag");
        tag.tabIndex = 0;
        if (!languages) {
            tag.title = models ? `Model ID: ${name}` : name;
            li.append(tag);
            list.append(li);
            return;
        }
        const details = Object.entries(entry).map(([k, v]) =>
            `${k}: ${v && typeof v === "object" ? JSON.stringify(v) : String(v ?? "null")}`);
        if (!("version" in entry)) details.push("version: not specified");
        const tip = element("span", details.join("\n"), "tag-tip");
        tip.id = `${id}-tag-${index}`;
        tip.setAttribute("role", "tooltip");
        tag.setAttribute("aria-describedby", tip.id);
        tag.addEventListener("keydown", event => {
            if (event.key === "Escape") { li.classList.add("tip-dismissed"); event.stopPropagation(); }
        });
        tag.addEventListener("blur", () => li.classList.remove("tip-dismissed"));
        li.addEventListener("mouseleave", () => li.classList.remove("tip-dismissed"));
        li.append(tag, tip);
        list.append(li);
    });
    if (field.kind !== "missing") list.append(addTagButton(field));
    return list;
}

function addTagButton(field) {
    const models = field.key === "ai_copilot.approved_models";
    const languages = field.key === "tech_stack.primary_languages";
    const add = element("button", "+", models ? "tag-add add-model" : languages ? "tag-add add-language" : "tag-add add-items");
    add.type = "button";
    add.title = models ? "Add model" : languages ? "Add language" : "Edit items";
    add.setAttribute("aria-label", add.title);
    add.setAttribute("aria-haspopup", "dialog");
    if (models) {
        add.dataset.addModel = "";
        add.addEventListener("click", () => openModel(add));
    } else if (languages) {
        add.dataset.addLanguage = "";
        add.addEventListener("click", () => {
            if (yamlChanged) {
                error("Apply your YAML edits to the draft before adding a language.");
                return;
            }
            languageOpener = add;
            $("language-form").reset();
            $("language-error").hidden = true;
            saveState();
            $("language-dialog").showModal();
            $("language-choice").focus();
        });
    } else {
        add.dataset.addItems = field.key;
        add.addEventListener("click", () => openItems(field, add));
    }
    const li = document.createElement("li");
    li.append(add);
    return li;
}

function renderItems() {
    const list = $("items-list");
    list.replaceChildren();
    itemEntries.forEach((entry, index) => {
        const li = document.createElement("li");
        const remove = element("button", `${entry.value} ×`, "tag item-tag");
        remove.type = "button";
        remove.setAttribute("aria-label", `Remove ${entry.value}`);
        remove.addEventListener("click", () => {
            itemEntries.splice(index, 1);
            renderItems();
            (list.querySelectorAll("fluent-button")[Math.min(index, itemEntries.length - 1)] || $("item-input")).focus();
        });
        li.append(remove);
        list.append(li);
    });
}

function addItem() {
    const input = $("item-input");
    const value = input.value.trim();
    if (!value || /[\x00-\x1f\x7f]/.test(input.value)) {
        $("items-error").textContent = "Enter a nonempty, single-line item.";
    } else if (itemEntries.some(entry => entry.value === value)) {
        $("items-error").textContent = "This item is already in the list.";
    } else {
        itemEntries.push({ value });
        input.value = "";
        $("items-error").hidden = true;
        renderItems();
        input.focus();
        return;
    }
    $("items-error").hidden = false;
    input.focus();
}

function openItems(field, opener) {
    if (yamlChanged) { error("Apply your YAML edits to the draft before editing items."); return; }
    itemsField = field;
    itemsOpener = opener;
    itemsVersion = state.version;
    itemEntries = field.items.map((value, index) => ({ value, index }));
    $("items-path").textContent = field.key;
    $("item-input").value = "";
    $("items-error").hidden = true;
    renderItems();
    saveState();
    $("items-dialog").showModal();
    $("item-input").focus();
}

function closeItems() {
    $("items-dialog").close();
    const opener = itemsOpener?.isConnected ? itemsOpener
        : document.querySelector(`[data-add-items="${CSS.escape(itemsField?.key ?? "")}"]`);
    if (opener && !opener.disabled) opener.focus();
}

function fieldControl(field) {
    const id = `field-${encodeURIComponent(field.key)}`;
    const wrapper = element("div", undefined, "field");
    const problems = state.errors.filter(e => e.path === field.key);
    if (problems.length) wrapper.classList.add("invalid");
    const label = element("label", field.key.split(".").at(-1).replaceAll("_", " ") + (field.required ? " *" : ""));
    label.htmlFor = id;
    label.id = `${id}-label`;
    const head = element("div", undefined, "field-head");
    head.append(label);
    wrapper.append(head, element("span", field.key, "path"));
    let control;
    let customChoice;
    const readOnlyCommand = field.command && field.kind !== "missing";
    if (readOnlyCommand) {
        control = document.createElement("output");
        control.className = "command-readonly";
        const argv = field.argv ?? [];
        control.textContent = argv.length && argv[0]
            ? argv.map(a => /[\s"']|^$/.test(a) ? JSON.stringify(a) : a).join(" ")
            : "Not set";
        control.classList.toggle("empty", !(argv.length && argv[0]));
        control.title = control.textContent;
    } else if (field.allowCustom && field.kind === "string") {
        customChoice = createChoiceControl({
            document, createElement: tag => createControl(document, tag), id, label: field.key.split(".").at(-1).replaceAll("_", " "),
            value: field.value, choices: field.choices,
            pending: pendingChoices.get(field.key),
            onPending: (value, invalid) => {
                pendingChoices.set(field.key, { value, invalid });
                reviewedHash = null;
                $("reviewed").checked = false;
                saveState();
            },
            onChange: value => act("edit", { keys: field.keys, value }),
        });
        control = customChoice.select;
    } else if (field.choices || field.kind === "boolean") {
        control = document.createElement("select");
        const choices = field.choices ? ["", ...field.choices] : ["true", "false"];
        for (const value of choices) {
            const option = element("option", value || "Choose a value");
            option.value = value;
            control.append(option);
        }
        control.value = String(field.value ?? "");
    } else if (Array.isArray(field.items)) {
        control = fieldTags(field, id);
    } else if (field.kind === "yaml" || (typeof field.value === "string" && field.value.includes("\n"))) {
        control = createControl(document, "textarea");
        control.style.height = `${Math.min(10, Math.max(3, field.value.split("\n").length)) * 1.6 + 1.5}em`;
        control.setAttribute("resize", "vertical");
        control.spellcheck = false;
        control.value = field.value;
    } else {
        control = field.kind === "number" ? document.createElement("input") : createControl(document, "input");
        control.type = field.kind === "number" ? "number" : "text";
        control.value = field.kind === "nullable" ? JSON.stringify(field.value) : field.value ?? "";
    }
    control.id = id;
    if (readOnlyCommand) {
        control.setAttribute("aria-describedby", problems.length ? `${id}-hint ${id}-error` : `${id}-hint`);
        if (problems.length) control.setAttribute("aria-invalid", "true");
    } else if (control.tagName !== "UL") {
        control.disabled = field.kind === "missing";
        control.dataset.missing = String(field.kind === "missing");
        control.setAttribute("aria-describedby", problems.length ? `${id}-hint ${id}-error` : `${id}-hint`);
        if (problems.length) control.setAttribute("aria-invalid", "true");
        if (!customChoice) control.addEventListener("change", async () => {
            try {
                const value = field.kind === "boolean" ? control.value === "true"
                    : field.kind === "number" ? (control.value.trim() ? Number(control.value) : null)
                    : field.kind === "nullable" ? JSON.parse(control.value) : control.value;
                await act("edit", { keys: field.keys, value });
            } catch { error("Enter null, a quoted string, a number or a boolean."); }
        });
    }
    const hint = element("p", field.hint + (readOnlyCommand ? "\nRead-only here: use the command editor, or the YAML editor for advanced changes."
        : control.tagName === "UL" ? (field.key === "ai_copilot.approved_models"
            ? "\nModel IDs are a policy record, not runtime selection or enforcement. Edit or remove entries in the YAML editor."
            : field.key === "tech_stack.primary_languages"
                ? "\nHover or focus a tag for its details; edit or remove entries in the YAML editor."
                : "\nUse the items dialog to add or remove entries.")
        : field.kind === "yaml" ? "\nYAML fragment: keep comments you want to retain."
        : field.kind === "nullable" ? "\nUse null or a JSON scalar (quote text)." : ""), "help-tip");
    hint.id = `${id}-hint`;
    hint.setAttribute("role", "tooltip");
    const help = createControl(document, "button");
    help.id = `${id}-help`;
    help.type = "button";
    help.className = "help-button";
    help.dataset.help = field.key;
    help.setAttribute("aria-label", `Help for ${field.key.split(".").at(-1).replaceAll("_", " ")}`);
    help.setAttribute("aria-describedby", hint.id);
    help.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/></svg>';
    help.addEventListener("keydown", event => {
        if (event.key === "Escape") { head.classList.add("tip-dismissed"); event.stopPropagation(); }
    });
    help.addEventListener("blur", () => head.classList.remove("tip-dismissed"));
    head.addEventListener("mouseleave", () => head.classList.remove("tip-dismissed"));
    if (problems.length) {
        const errorTip = element("p", problems.map(p => p.message).join("\n"), "help-tip");
        errorTip.id = `${id}-error`;
        errorTip.setAttribute("role", "tooltip");
        const errorButton = createControl(document, "button");
        errorButton.id = `${id}-error-button`;
        errorButton.type = "button";
        errorButton.className = "help-button error-button";
        errorButton.dataset.error = field.key;
        errorButton.setAttribute("aria-label", `${problems.length} validation ${problems.length === 1 ? "issue" : "issues"}`);
        errorButton.setAttribute("aria-describedby", errorTip.id);
        errorButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/></svg>';
        errorButton.addEventListener("keydown", event => {
            if (event.key === "Escape") { head.classList.add("tip-dismissed"); event.stopPropagation(); }
        });
        errorButton.addEventListener("blur", () => head.classList.remove("tip-dismissed"));
        head.append(errorButton, errorTip);
    }
    const status = element("span", field.origin, "badge status-badge");
    status.id = `${id}-origin`;
    const statusTip = element("span", STATUS_DESCRIPTIONS[field.origin], "help-tip status-tip");
    status.tabIndex = 0;
    statusTip.id = `${id}-status`;
    statusTip.setAttribute("role", "tooltip");
    status.setAttribute("aria-describedby", statusTip.id);
    status.addEventListener("keydown", event => {
        if (event.key === "Escape") { head.classList.add("tip-dismissed"); event.stopPropagation(); }
    });
    status.addEventListener("blur", () => head.classList.remove("tip-dismissed"));
    head.append(help, hint, status, statusTip);
    wrapper.append(control);
    if (customChoice) {
        customChoice.input.setAttribute("aria-describedby", problems.length ? `${id}-hint ${id}-error` : `${id}-hint`);
        if (problems.length) customChoice.input.setAttribute("aria-invalid", "true");
        wrapper.append(customChoice.custom);
    }
    if (field.kind === "missing" && "templateDefault" in field) {
        const add = element("button", "Add with template default", "add-field");
        add.type = "button";
        add.setAttribute("aria-describedby", `${id}-hint`);
        add.addEventListener("click", () => act("add-field", { keys: field.keys }));
        wrapper.append(add);
    }
    if (readOnlyCommand) {
        const edit = element("button", field.argv?.[0] ? "Edit command and args…" : "Set command and args…", "edit-command");
        edit.type = "button";
        edit.dataset.editCommand = field.key;
        edit.setAttribute("aria-haspopup", "dialog");
        edit.addEventListener("click", () => openCommandEditor(field, edit));
        wrapper.append(edit);
    }
    if (field.suggestion && (field.origin === "Unknown" || field.kind === "missing")) {
        wrapper.append(element("p", `Discovered (confirm): ${JSON.stringify(field.suggestion.value)} from ${field.suggestion.source}. Use the YAML editor to accept or correct it.`, "hint"));
    }
    return wrapper;
}

function renderCleanupNotice(fields) {
    const obsolete = fields.filter(f => f.outOfTemplate);
    $("cleanup-notice").hidden = obsolete.length === 0;
    $("cleanup-notice-message").textContent = obsolete.length
        ? `${obsolete.length} profile field${obsolete.length === 1 ? " is" : "s are"} outside the current template. Review the values and preserve anything you still need before selecting fields to remove.`
        : "";
    return obsolete;
}

function renderFields() {
    const query = $("search").value.trim().toLowerCase();
    const hiddenBy = dependentsOfDisabled();
    const matches = state.fields.filter(f => !hiddenBy.has(f.key) && `${f.key} ${f.hint}`.toLowerCase().includes(query));
    const outOfTemplate = renderCleanupNotice(state.fields);
    const fields = matches.filter(f => !f.outOfTemplate);
    const overviewKeys = OVERVIEW_GROUPS.flatMap(group => group.keys);
    const overview = fields.filter(f => overviewKeys.includes(f.key));
    const verification = fields.filter(f => f.key.startsWith("quality_gates.") || f.key.startsWith("testing."));
    const other = fields.filter(f => !overview.includes(f) && !verification.includes(f));
    const container = $("fields");
    container.replaceChildren();
    const tabs = [
        { id: "overview", label: "Overview", title: "Project overview", fields: overview, groups: OVERVIEW_GROUPS },
        { id: "verification", label: "Verification", title: "Verification commands and testing", fields: verification },
        ...[...new Set(other.map(f => f.key.split(".")[0]))].map(name => ({
            id: name, label: name.replaceAll("_", " "), title: name.replaceAll("_", " "),
            fields: other.filter(f => f.key.startsWith(`${name}.`)),
        })),
    ];
    const visible = tabs.filter(tab => tab.fields.length);
    if (visible.length) {
        if (!visible.some(tab => tab.id === activeTab)) activeTab = visible[0].id;
        const bar = element("div", undefined, "tab-bar");
        const tablist = element("div", undefined, "tabs");
        tablist.setAttribute("role", "tablist");
        tablist.setAttribute("aria-label", "Profile sections");
        for (const tab of visible) {
            const selected = tab.id === activeTab;
            const errors = tab.fields.filter(f => state.errors.some(e => e.path === f.key)).length;
            const button = element("button", undefined, "tab");
            button.type = "button";
            button.id = `tab-${tab.id}`;
            button.dataset.tab = tab.id;
            button.setAttribute("role", "tab");
            button.setAttribute("aria-selected", String(selected));
            button.setAttribute("aria-controls", "tab-panel");
            button.tabIndex = selected ? 0 : -1;
            button.append(element("span", tab.label), element("span", String(tab.fields.length), "tab-count"));
            if (errors) {
                button.append(element("span", "!", "tab-error"));
                button.title = `${errors} field${errors === 1 ? "" : "s"} with errors`;
            }
            button.setAttribute("aria-label", `${tab.label}, ${tab.fields.length} fields${errors ? `, ${errors} with errors` : ""}`);
            button.dataset.errors = String(errors);
            tablist.append(button);
        }
        const more = element("details", undefined, "tab-more");
        more.hidden = true;
        const moreSummary = element("summary");
        moreSummary.setAttribute("aria-label", "More sections");
        more.append(moreSummary, element("div", undefined, "tab-more-menu"));
        more.addEventListener("keydown", e => {
            if (e.key === "Escape" && more.open) { more.open = false; moreSummary.focus(); e.preventDefault(); e.stopPropagation(); return; }
            const items = [...more.querySelectorAll(".tab-more-item")];
            if (!items.length) return;
            const index = items.indexOf(e.target);
            const next = e.target === moreSummary
                ? { ArrowDown: 0, ArrowUp: items.length - 1 }[e.key]
                : index < 0 ? undefined
                    : { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[e.key];
            if (next === undefined) return;
            e.preventDefault();
            more.open = true;
            items[(next + items.length) % items.length].focus();
        });
        bar.append(tablist, more);
        const tab = visible.find(t => t.id === activeTab);
        const panel = element("section", undefined, "group tab-panel");
        panel.id = "tab-panel";
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", `tab-${tab.id}`);
        panel.append(element("h2", tab.title));
        panel.append(...subsections(tab).map(group => {
            const box = element("section", undefined, "subsection");
            const heading = element("h3", group.title);
            heading.id = `subsection-${encodeURIComponent(group.path)}`;
            box.setAttribute("aria-labelledby", heading.id);
            box.append(heading);
            for (const field of group.fields) {
                box.append(fieldControl(field));
                const hidden = [...hiddenBy.values()].filter(gate => gate === field.key).length;
                if (hidden) box.append(element("p", `${hidden} dependent setting${hidden === 1 ? " is" : "s are"} hidden while this is off.`, "muted dependents-note"));
            }
            return box;
        }));
        container.append(bar, panel);
        layoutTabs();
    }
    if (!fields.length) {
        const message = outOfTemplate.length
            ? "Matching fields are outside the current template. Use Clean up unused fields in the menu to review them."
            : "No editable fields. Check the YAML view and validation messages.";
        container.append(element("p", message, "muted"));
    }
}

const isGate = field => field.key.endsWith(".enabled") || field.key === "testing.e2e.framework";

// A switched-off section hides the settings under it: `<path>.enabled: false`, or E2E with framework "none".
// Fields with validation errors stay visible so problems are never hidden. Returns dependent key → gate key.
function dependentsOfDisabled() {
    const gates = state.fields.filter(f => isGate(f) && (f.value === false || f.value === "none"));
    const hiddenBy = new Map();
    for (const gate of gates) {
        const parent = gate.key.slice(0, gate.key.lastIndexOf("."));
        for (const field of state.fields) {
            if (field === gate || !field.key.startsWith(`${parent}.`) || hiddenBy.has(field.key)) continue;
            if (state.errors.some(e => e.path === field.key)) continue;
            hiddenBy.set(field.key, gate.key);
        }
    }
    return hiddenBy;
}

// Fields sharing a parent path form one subsection; a domain tab's own top-level fields are "General".
function subsections(tab) {
    if (tab.groups) {
        return tab.groups
            .map(group => ({ path: group.title, title: group.title, fields: group.keys.map(key => tab.fields.find(f => f.key === key)).filter(Boolean) }))
            .filter(group => group.fields.length);
    }
    const groups = new Map();
    for (const field of tab.fields) {
        const path = field.key.split(".").slice(0, -1).join(".");
        if (!groups.has(path)) groups.set(path, []);
        groups.get(path).push(field);
    }
    return [...groups].sort(([a], [b]) => (b === tab.id) - (a === tab.id)).map(([path, fields]) => {
        const relative = path === tab.id ? "" : path.startsWith(`${tab.id}.`) ? path.slice(tab.id.length + 1) : path;
        const title = relative ? relative.split(".").map(part => part.replaceAll("_", " ")).join(" › ") : "General";
        return { path, title, fields: [...fields].sort((a, b) => isGate(b) - isGate(a)) };
    });
}

// Tabs that do not fit the bar move into the "More" menu; the selected tab always stays in the bar.
function layoutTabs() {
    const tablist = $("fields").querySelector(".tabs");
    const more = $("fields").querySelector(".tab-more");
    if (!tablist || !more) return;
    const tabs = [...tablist.querySelectorAll("[role=tab]")];
    tablist.classList.remove("aligned");
    tabs.forEach(tab => { tab.hidden = false; });
    more.hidden = true;
    if (tablist.scrollWidth <= tablist.clientWidth + 1) {
        tablist.classList.add("aligned");
        return;
    }
    more.hidden = false;
    const available = tablist.clientWidth;
    const gap = parseFloat(getComputedStyle(tablist).columnGap) || 0;
    const widths = new Map(tabs.map(tab => [tab, tab.offsetWidth]));
    const active = tabs.find(tab => tab.getAttribute("aria-selected") === "true");
    let used = widths.get(active);
    const kept = new Set([active]);
    for (const tab of tabs) {
        if (tab === active) continue;
        const width = widths.get(tab) + gap;
        if (used + width > available) break;
        used += width;
        kept.add(tab);
    }
    const hidden = tabs.filter(tab => !kept.has(tab));
    hidden.forEach(tab => { tab.hidden = true; });
    if (!hidden.length) {
        more.hidden = true;
        tablist.classList.add("aligned");
        return;
    }
    const hiddenErrors = hidden.reduce((sum, tab) => sum + Number(tab.dataset.errors), 0);
    const summary = more.querySelector("summary");
    summary.replaceChildren(element("span", "More"), element("span", String(hidden.length), "tab-count"));
    if (hiddenErrors) summary.append(element("span", "!", "tab-error"));
    summary.setAttribute("aria-label", `More sections, ${hidden.length} hidden${hiddenErrors ? `, ${hiddenErrors} fields with errors` : ""}`);
    more.querySelector(".tab-more-menu").replaceChildren(...hidden.map(tab => {
        const item = element("button", undefined, "tab-more-item");
        item.type = "button";
        item.dataset.tab = tab.dataset.tab;
        item.setAttribute("aria-label", tab.getAttribute("aria-label"));
        item.append(...[...tab.children].map(child => child.cloneNode(true)));
        return item;
    }));
    tablist.classList.add("aligned");
}

function render() {
    $("summary").replaceChildren(
        element("span", state.exists ? "Existing profile" : "New from template", "badge"),
        element("span", state.dirty ? "Unsaved draft" : "Saved snapshot", "badge"),
        element("span", `${state.errors.length} errors`, "badge"),
    );
    $("yaml").value = state.text;
    if (yamlEditor && yamlEditor.getValue() !== state.text) yamlEditor.setValue(state.text);
    $("diff").textContent = state.diff;
    $("save-diff").textContent = state.diff || "(No YAML changes; Save retries AGENTS.md regeneration.)";
    $("reviewed").checked = reviewedHash === state.hash;
    $("issues").replaceChildren(...[
        ...state.errors.map(i => element("li", `Error: ${i.path || "YAML"} — ${i.message}`, "danger")),
        ...(["failed", "pending"].includes(state.generation?.status)
            ? [element("li", `AGENTS.md regeneration ${state.generation.status}: ${state.generation.message || "not confirmed"}. Review and Save again to retry.`, "danger")]
            : []),
        ...state.warnings.map(i => element("li", `${i.path} — ${i.message}`)),
    ]);
    renderFields();
    saveState();
}

$("search").addEventListener("input", () => { switchView("form"); renderFields(); });
function selectTab(id, focus) {
    activeTab = id;
    renderFields();
    saveState();
    if (focus) $(`tab-${id}`)?.focus();
}
$("fields").addEventListener("click", e => {
    const tab = e.target.closest("[role=tab], .tab-more-item");
    if (tab && tab.dataset.tab !== activeTab) selectTab(tab.dataset.tab, true);
});
let tabLayoutFrame = 0;
let lastFieldsWidth = 0;
new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === lastFieldsWidth) return;
    lastFieldsWidth = entry.contentRect.width;
    cancelAnimationFrame(tabLayoutFrame);
    tabLayoutFrame = requestAnimationFrame(layoutTabs);
}).observe($("fields"));
document.addEventListener("click", e => {
    const more = $("fields").querySelector(".tab-more[open]");
    if (more && !more.contains(e.target)) more.open = false;
});
$("fields").addEventListener("keydown", e => {
    const tab = e.target.closest("[role=tab]");
    if (!tab) return;
    const all = [...tab.parentElement.querySelectorAll("[role=tab]")];
    const index = all.indexOf(tab);
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: all.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    selectTab(all[(next + all.length) % all.length].dataset.tab, true);
});
$("yaml").addEventListener("input", () => { yamlChanged = $("yaml").value !== state.text; reviewedHash = null; $("reviewed").checked = false; saveState(); });
$("reviewed").addEventListener("change", e => { reviewedHash = e.target.checked ? state.hash : null; saveState(); });
$("language-choice").addEventListener("change", () => {
    $("language-error").hidden = true;
    saveState();
    if ($("language-choice").value === "__custom__") $("language-name").focus();
});
$("model-choice").addEventListener("change", () => {
    $("model-error").hidden = true;
    saveState();
    if ($("model-choice").value === "__custom__") $("model-id").focus();
});
$("model-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (busy) return;
    $("model-error").hidden = true;
    const model = $("model-choice").value === "__custom__" ? $("model-id").value : $("model-choice").value.slice("model:".length);
    if (await act("add-model", { model })) closeModel();
    else {
        $("model-error").textContent = $("error").textContent;
        $("model-error").hidden = false;
        $("model-error").focus();
    }
});
$("save-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (unavailableReason("confirm-save", commandContext())) return;
    if (await act("save", { reviewedHash })) closeSave();
});
$("close-save").addEventListener("click", closeSave);
$("cancel-save").addEventListener("click", closeSave);
$("save-dialog").addEventListener("cancel", e => { e.preventDefault(); if (!busy) closeSave(); });
$("close-model").addEventListener("click", closeModel);
$("cancel-model").addEventListener("click", closeModel);
$("model-dialog").addEventListener("cancel", e => { e.preventDefault(); if (!busy) closeModel(); });
$("language-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (busy) return;
    const name = $("language-choice").value === "__custom__" ? $("language-name").value : $("language-choice").value;
    $("language-error").hidden = true;
    if (await act("add-language", { language: { name, version: $("language-version").value } })) {
        closeLanguage();
    } else {
        $("language-error").textContent = $("error").textContent;
        $("language-error").hidden = false;
        $("language-error").focus();
    }
});
$("add-item").addEventListener("click", addItem);
$("item-input").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); addItem(); }
});
$("items-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (busy) return;
    $("items-error").hidden = true;
    if ($("item-input").value.trim()) {
        $("items-error").textContent = "Add the typed item with + before applying.";
        $("items-error").hidden = false;
        $("item-input").focus();
        return;
    }
    const kept = new Set(itemEntries.map(entry => entry.index));
    const removedIndices = itemsField.items.map((_, index) => index).filter(index => !kept.has(index));
    const items = itemEntries.filter(entry => entry.index === undefined).map(entry => entry.value);
    if (!removedIndices.length && !items.length) { closeItems(); return; }
    if (await act("edit-items", { keys: itemsField.keys, removedIndices, items, version: itemsVersion })) closeItems();
    else {
        $("items-error").textContent = $("error").textContent;
        $("items-error").hidden = false;
        $("items-error").focus();
    }
});
$("close-items").addEventListener("click", closeItems);
$("cancel-items").addEventListener("click", closeItems);
$("items-dialog").addEventListener("cancel", e => { e.preventDefault(); if (!busy) closeItems(); });
$("command-executable").addEventListener("input", renderCommandPreview);
$("add-command-arg").addEventListener("click", () => {
    const row = argumentRow();
    $("command-args").append(row);
    relabelArguments();
    row.querySelector("fluent-text-input").focus();
});
$("command-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (busy) return;
    $("command-error").hidden = true;
    const command = { executable: $("command-executable").value, args: commandArgs() };
    if (await act("set-command", { keys: commandField.keys, command })) closeCommandEditor();
    else {
        $("command-error").textContent = $("error").textContent;
        $("command-error").hidden = false;
        $("command-error").focus();
    }
});
$("close-command-editor").addEventListener("click", closeCommandEditor);
$("cancel-command-editor").addEventListener("click", closeCommandEditor);
$("command-editor").addEventListener("cancel", e => { e.preventDefault(); if (!busy) closeCommandEditor(); });
$("cleanup-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (busy) return;
    const keys = [...$("cleanup-list").querySelectorAll("fluent-checkbox")].filter(box => box.checked).map(box => cleanupFields[Number(box.dataset.cleanupIndex)].keys);
    if (!keys.length) return;
    if (await act("remove-fields", { keys })) closeCleanup();
    else {
        $("cleanup-error").textContent = $("error").textContent;
        $("cleanup-error").hidden = false;
        $("cleanup-error").focus();
    }
});
$("cancel-cleanup").addEventListener("click", closeCleanup);
$("close-cleanup").addEventListener("click", closeCleanup);
$("review-unused-fields").addEventListener("click", openCleanup);
$("cleanup-list").addEventListener("change", syncCleanup);
$("cleanup-all").addEventListener("change", e => {
    $("cleanup-list").querySelectorAll("fluent-checkbox").forEach(box => { box.checked = e.target.checked; });
    syncCleanup();
});
$("cleanup-dialog").addEventListener("cancel", e => { e.preventDefault(); if (!busy) closeCleanup(); });
$("close-language").addEventListener("click", closeLanguage);
$("cancel-language").addEventListener("click", closeLanguage);
$("language-dialog").addEventListener("cancel", e => {
    e.preventDefault();
    if (!busy) closeLanguage();
});
$("commands").addEventListener("click", e => {
    closeMenu("views");
    closeMenu("options");
    commandOpener = e.currentTarget;
    $("command-search").value = "";
    renderCommands();
    $("command-dialog").showModal();
    $("command-search").focus();
});
$("close-commands").addEventListener("click", closeCommands);
$("command-dialog").addEventListener("cancel", e => { e.preventDefault(); closeCommands(); });
$("command-search").addEventListener("input", renderCommands);
$("command-dialog").addEventListener("keydown", e => {
    if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
    const buttons = [...$("command-results").querySelectorAll("fluent-button")].filter(button => !button.disabled);
    if (!buttons.length) return;
    e.preventDefault();
    const index = buttons.indexOf(document.activeElement);
    const next = index < 0 ? (e.key === "ArrowDown" ? 0 : buttons.length - 1)
        : (index + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length;
    buttons[next].focus();
});
$("views").addEventListener("keydown", e => {
    const buttons = [...$("view-actions").querySelectorAll("fluent-button")].filter(button => !button.disabled);
    if (!buttons.length) return;
    const index = buttons.indexOf(e.target);
    const next = e.target === $("views").querySelector("summary")
        ? { ArrowDown: 0, ArrowUp: buttons.length - 1 }[e.key]
        : index < 0 ? undefined
            : { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: buttons.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    $("views").open = true;
    buttons[(next + buttons.length) % buttons.length].focus();
});
document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    const menu = ["views", "options"].find(id => $(id).open);
    if (menu) { closeMenu(menu, true); e.preventDefault(); }
});
document.addEventListener("click", async e => {
    const action = e.target.closest("[data-action]");
    if (action && !action.disabled) { await runCommand(action.dataset.action); return; }
    const pin = e.target.closest("[data-pin]");
    if (pin && !pin.disabled) {
        preferencesBusy = true;
        $("error").hidden = true;
        saveState();
        try {
            const next = pinned.includes(pin.dataset.pin)
                ? pinned.filter(id => id !== pin.dataset.pin) : [...pinned, pin.dataset.pin];
            const preferences = await request("preferences", { pinned: next });
            pinned = preferences.pinned;
            renderPins();
            $("message").textContent = "Toolbar pins saved for this workspace and session.";
        } catch (e) { error(e.message); }
        finally { preferencesBusy = false; saveState(); }
    }
    if (!$("views").contains(e.target)) closeMenu("views");
    if (!$("options").contains(e.target)) closeMenu("options");
});
new ResizeObserver(([entry]) => {
    document.documentElement.style.scrollPaddingTop = `${entry.target.offsetHeight + 16}px`;
}).observe(document.querySelector(".toolbar-shell"));
window.addEventListener("beforeunload", e => { if (yamlChanged || pendingChoices.size) { e.preventDefault(); e.returnValue = ""; } });
saveState();
// Fluent's first connection frame initializes the static textarea value.
await new Promise(requestAnimationFrame);
try { state = await request("state"); render(); }
catch (e) { error(e.message); $("summary").textContent = "Could not load profile."; }
try { pinned = (await request("preferences")).pinned; renderPins(); }
catch (e) { error(`Could not load toolbar pins: ${e.message}`); }
