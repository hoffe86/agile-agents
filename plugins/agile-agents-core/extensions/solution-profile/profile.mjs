import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import YAML from "./yaml.cjs";
import { fieldDescription, OPTION_DETAILS } from "./field-help.mjs";

const { isAlias, isMap, isScalar, isSeq, parseDocument, visit } = YAML;

export const PROFILE = ".github/solution-profile.yaml";
export const TEMPLATE = new URL("../../skills/solution-profile-interview/references/solution-profile.template.yaml", import.meta.url);
export const MAX_BYTES = 1024 * 1024;
export const REQUIRED = [
    "identity.project_name", "identity.lifecycle_stage", "documentation.location",
    "backlog.platform", "tech_stack.primary_languages", "tech_stack.test_discipline",
];
const CHECKS = ["lint", "typecheck", "unit_test", "integration_test", "coverage", "mutation"];
const ENUMS = {
    "identity.lifecycle_stage": ["poc", "pilot", "production", "sunset"],
    "backlog.platform": ["github-issues", "ado-boards", "jira", "linear", "none"],
    "tech_stack.test_discipline": ["tdd", "bdd", "test-after", "none"],
    "solution_context.solution_type": ["internal", "customer", "open-source", "partner"],
    "infrastructure.deploy_verify": ["off", "dev"],
};
const SELECT_CHOICES = {
    "infrastructure.iac_tool": ["bicep", "terraform", "arm", "pulumi", "none"],
    "code_localisation.backend": ["auto", "tree-sitter", "embedding-rerank", "mcp"],
    "ai_copilot.responsible_ai_tier": ["low", "medium", "high"],
    "cost_envelope.tier": ["small", "medium", "large"],
    "data_science.data_privacy.pii_policy": ["synthetic-only", "anonymised", "real-with-approval"],
    "legal.oss_contribution_policy": ["allowed", "review-required", "denied"],
};
const SUGGESTED_CHOICES = {
    "backlog.commit_convention": ["conventional-commits", "gitmoji", "freeform"],
    "infrastructure.cloud": ["azure", "aws", "gcp", "on-prem", "hybrid"],
    "infrastructure.hosting_model": ["aks", "aca", "functions", "app-service", "vm", "on-prem", "edge"],
    "infrastructure.secrets_store": ["key-vault", "github-secrets", "ado-library", "hashicorp-vault"],
    "cicd.platform": ["github-actions", "azure-pipelines", "gitlab-ci", "jenkins"],
    "cicd.release_strategy": ["trunk", "gitflow", "release-branches", "env-branches"],
    "cicd.artifact_registry": ["acr", "ghcr", "docker-hub", "jfrog", "nuget-org"],
    "cicd.deployment_method": ["oidc", "service-principal", "managed-identity", "manual"],
    "compliance_security.data_classification": ["public", "internal", "confidential", "restricted"],
    "data_science.data_platform": ["fabric", "databricks", "synapse", "snowflake", "bigquery", "local-files"],
    "data_science.experiment_tracking": ["mlflow", "azure-ml", "weights-and-biases", "none"],
    "operational.observability_stack": ["app-insights", "grafana", "datadog", "prometheus", "dynatrace"],
    "documentation.platform": ["in-repo", "separate-repo", "github-wiki", "ado-wiki", "confluence", "sharepoint", "notion", "none"],
    "documentation.framework": ["arc42", "c4-only", "togaf", "4+1", "none"],
    "documentation.diagram_convention": ["mermaid-c4", "drawio", "lucidchart", "plantuml"],
    "documentation.adr.format": ["madr", "nygard", "none"],
};

function fieldHint(key, comment, value) {
    const description = fieldDescription(key);
    const text = [description || (comment ? "" : "No description is available for this field."), comment]
        .filter(Boolean).join("\n").replace(/\n\s*\n/g, "\n");
    const choices = [ENUMS, SELECT_CHOICES, SUGGESTED_CHOICES]
        .find(group => Object.hasOwn(group, key))?.[key];
    if (choices) {
        const details = Object.hasOwn(OPTION_DETAILS, key) ? OPTION_DETAILS[key] : {};
        const options = choices.map(choice => Object.hasOwn(details, choice) ? `${choice}: ${details[choice]}` : choice);
        if (Object.hasOwn(SELECT_CHOICES, key) && typeof value === "string" && value && !choices.includes(value))
            options.push("The existing unrecognized value is retained.");
        const heading = Object.hasOwn(SUGGESTED_CHOICES, key) ? "Possible values (custom values allowed)" : "Possible values";
        return `${text}\n\n${heading}:\n${options.join("\n")}`;
    }
    return typeof value === "boolean" ? `${text}\n\nPossible values: true or false.` : text;
}

export class ProfileError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

export function digest(text) {
    return createHash("sha256").update(text).digest("hex");
}

export function parseProfile(text) {
    if (typeof text !== "string" || Buffer.byteLength(text) > MAX_BYTES)
        throw new ProfileError("invalid_yaml", "YAML must be text no larger than 1 MiB.");
    const doc = parseDocument(text, { keepSourceTokens: true, uniqueKeys: true, stringKeys: true });
    const problems = [...doc.errors, ...doc.warnings];
    if (problems.length) throw new ProfileError("invalid_yaml", problems.map(p => p.message).join("\n"));
    if (!isMap(doc.contents)) throw new ProfileError("invalid_yaml", "The profile must be one YAML mapping.");
    if (doc.directives.yaml.version !== "1.2")
        throw new ProfileError("unsupported_yaml", "Use YAML 1.2; quote values such as \"off\".");
    visit(doc, {
        Node(_, node) {
            if (isAlias(node) || node.anchor || node.tag)
                throw new ProfileError("unsupported_yaml", "Anchors, aliases and explicit tags need manual editing outside this canvas.");
        },
    });
    return doc;
}

function leaves(node, keys = []) {
    if (isMap(node) && node.items.length)
        return node.items.flatMap(pair => leaves(pair.value, [...keys, pair.key.value]));
    return [{ keys, node }];
}

function entries(node, keys = []) {
    return [{ keys, node }, ...(isMap(node)
        ? node.items.flatMap(pair => entries(pair.value, [...keys, pair.key.value])) : [])];
}

function valueAt(doc, key) {
    return doc.getIn(key.split("."));
}

function plain(node) {
    return node?.toJSON ? node.toJSON() : node;
}

export const isCommandKey = key => key === "testing.smoke.command" ||
    new RegExp(`^quality_gates\\.test_bar\\.(${CHECKS.join("|")})\\.command$`).test(key);
const empty = value => value == null || value === "" || (Array.isArray(value) && !value.length);
const commandSet = value => typeof value === "string" ? !!value.trim()
    : Array.isArray(value) && value.length > 0 && value.every(v => typeof v === "string" && !!v.trim());
const modelId = value => typeof value === "string" && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);

export function validateProfile(text, template) {
    const errors = [];
    const warnings = [];
    let doc;
    try { doc = parseProfile(text); }
    catch (error) {
        if (!(error instanceof ProfileError)) throw error;
        return { errors: [{ path: "", message: error.message }], warnings };
    }
    const get = key => plain(valueAt(doc, key));
    const add = (key, message) => errors.push({ path: key, message });
    for (const key of REQUIRED) {
        const value = get(key);
        if (empty(value) || (typeof value === "string" && !value.trim())) add(key, "Required value is missing.");
        else if (key !== "tech_stack.primary_languages" && typeof value !== "string") add(key, "Must be text.");
    }
    const languages = get("tech_stack.primary_languages");
    if (languages != null && (!Array.isArray(languages) || languages.some(v =>
        !(typeof v === "string" && v.trim()) &&
        !(v && typeof v === "object" && typeof v.name === "string" && v.name.trim()))))
        add("tech_stack.primary_languages", "Use a nonempty list of language names or { name, version } entries.");
    const models = get("ai_copilot.approved_models");
    if (Array.isArray(models)) {
        if (!models.every(modelId)) add("ai_copilot.approved_models", "Use nonempty, single-line model IDs.");
        if (new Set(models).size !== models.length) add("ai_copilot.approved_models", "Remove duplicate model IDs.");
    }
    for (const [key, choices] of Object.entries(ENUMS)) {
        const value = get(key);
        if (!empty(value) && !choices.includes(value)) add(key, `Choose: ${choices.join(", ")}.`);
    }
    for (const { keys, node } of entries(parseProfile(template).contents)) {
        if (!keys.length) continue;
        if (!doc.hasIn(keys)) continue;
        const actual = doc.getIn(keys, true);
        const expected = plain(node);
        const value = plain(actual);
        const key = keys.join(".");
        if (isCommandKey(key)) {
            if (typeof value !== "string" && !(Array.isArray(value) && value.every(v => typeof v === "string")))
                add(key, "Use a command string or an argv list of strings.");
        } else if (isSeq(node) && !Array.isArray(value)) add(key, "Must be a list.");
        else if (isMap(node) && !isMap(actual)) add(key, "Must be a mapping.");
        else if (expected !== null && isScalar(node) && typeof value !== typeof expected)
            add(key, `Must be ${typeof expected}.`);
    }
    const deploy = doc.getIn(["infrastructure", "deploy_verify"], true);
    if (plain(deploy) === "off" && !["QUOTE_DOUBLE", "QUOTE_SINGLE"].includes(deploy.type))
        add("infrastructure.deploy_verify", 'Quote "off" to preserve its string type across YAML readers.');
    const bar = get("quality_gates.test_bar");
    if (bar?.enabled !== false) {
        for (const check of CHECKS) {
            const config = bar?.[check];
            if (config?.enabled === true && !commandSet(config.command))
                add(`quality_gates.test_bar.${check}.command`, "Enabled check needs an explicit command.");
        }
    }
    if (bar) for (const check of CHECKS) {
        const config = bar[check];
        if (config?.enabled === false)
            warnings.push({ path: `quality_gates.test_bar.${check}`, message: "Disabled: this check will be skipped." });
    }
    const e2e = get("testing.e2e");
    if (e2e != null) {
        for (const key of ["framework", "base_url", "headless", "parallelism", "flake_retries"])
            if (!Object.hasOwn(e2e, key)) add(`testing.e2e.${key}`, "Required when the e2e section is present.");
        for (const [key, min] of [["parallelism", 1], ["flake_retries", 0]])
            if (!Number.isInteger(e2e[key]) || e2e[key] < min) add(`testing.e2e.${key}`, `Must be an integer >= ${min}.`);
    }
    if (get("infrastructure.deploy_verify") === "dev" &&
        (empty(get("infrastructure.environment_chain")) || empty(get("cicd.platform"))))
        add("infrastructure.deploy_verify", "dev needs an environment chain and CI/CD platform.");
    if (get("data_science.enabled") === true && empty(get("data_science.data_privacy.pii_policy")))
        add("data_science.data_privacy.pii_policy", "Enabled data science needs a PII policy.");
    if (!commandSet(get("testing.smoke.command")) || empty(get("testing.smoke.url")))
        warnings.push({ path: "testing.smoke", message: "Startup is not verified. Resolve from repo evidence, or explicitly justify not applicable in the test bar." });
    return { errors, warnings };
}

function fragment(text, node) {
    const [start, end] = node.range;
    const indent = start - text.lastIndexOf("\n", start - 1) - 1;
    return text.slice(start, end).replaceAll(`\n${" ".repeat(indent)}`, "\n").replace(/\r?\n$/, "");
}

// Shortest prefix of `keys` absent from the template, or null when the path is known.
// Children of an empty template mapping (e.g. `model_tiers: {}`) are user-defined entries.
function outOfTemplateRoot(model, keys) {
    for (let i = 1; i <= keys.length; i++) {
        const prefix = keys.slice(0, i);
        if (!model.hasIn(prefix)) return prefix;
        const node = model.getIn(prefix, true);
        if (isMap(node) && !node.items.length) return null;
    }
    return null;
}

export function describeFields(text, baseText, template, exists, suggestions = {}) {
    const doc = parseProfile(text);
    const base = parseProfile(baseText);
    const model = parseProfile(template);
    const fields = leaves(doc.contents).map(({ keys, node }) => {
        const key = keys.join(".");
        const value = plain(node);
        const original = base.getIn(keys, true);
        const hint = model.getIn(keys, true);
        const kind = isSeq(node) || isMap(node) ? "yaml" : value === null ? "nullable" : typeof value;
        const fixedChoices = Object.hasOwn(SELECT_CHOICES, key) ? SELECT_CHOICES[key] : undefined;
        const choices = fixedChoices && typeof value === "string" && value && !fixedChoices.includes(value)
            ? [...fixedChoices, value] : fixedChoices;
        let origin = empty(value) ? "Unknown" : exists && original ? "Existing profile" : "Template default";
        if (JSON.stringify(value) !== JSON.stringify(plain(original))) origin = "Edited";
        return {
            keys, key, kind, value: kind === "yaml" ? fragment(text, node) : value,
            origin, required: REQUIRED.includes(key), choices: Object.hasOwn(ENUMS, key) ? ENUMS[key]
                : Object.hasOwn(SUGGESTED_CHOICES, key) ? SUGGESTED_CHOICES[key] : choices,
            allowCustom: Object.hasOwn(SUGGESTED_CHOICES, key),
            outOfTemplate: !!outOfTemplateRoot(model, keys),
            hint: fieldHint(key, hint?.comment?.trim() || node?.comment?.trim() || "", value),
            suggestion: Object.hasOwn(suggestions, key) ? suggestions[key] : undefined,
            ...((key === "tech_stack.primary_languages" && isSeq(node)) ||
                (key === "ai_copilot.approved_models" && (isSeq(node) || value === null)) ||
                (isSeq(node) && value.every(item => typeof item === "string")) ? { items: value ?? [] } : {}),
            ...(isCommandKey(key) ? { command: true, argv: Array.isArray(value) ? value
                : typeof value === "string" ? value.trim().split(/\s+/).filter(Boolean) : [] } : {}),
        };
    });
    for (const { keys, node } of missingTemplateFields(text, template)) fields.push({
        keys, key: keys.join("."), kind: "missing", value: plain(node), required: REQUIRED.includes(keys.join(".")),
        origin: "Not in profile", outOfTemplate: false, templateDefault: plain(node),
        hint: fieldHint(keys.join("."), node?.comment?.replace(/\n\s*/g, "\n").trim() || "", plain(node)),
        suggestion: suggestions[keys.join(".")] });
    for (const key of REQUIRED) if (!fields.some(f => f.key === key))
        fields.push({ key, keys: key.split("."), kind: "missing", value: "", required: true,
            origin: "Unknown", outOfTemplate: false,
            hint: fieldHint(key, "Missing key: add it in the YAML editor.", ""), suggestion: suggestions[key] });
    return fields;
}

// Patch only the selected source range; stringify never rewrites the document.
export function editField(text, keys, input) {
    const doc = parseProfile(text);
    if (!Array.isArray(keys) || !keys.length || keys.some(k => typeof k !== "string"))
        throw new ProfileError("invalid_field", "Invalid field path.");
    const node = doc.getIn(keys, true);
    if (!node?.range) throw new ProfileError("invalid_field", "Missing fields must be added in the YAML editor.");
    const value = plain(node);
    let replacement;
    if (isMap(node) || isSeq(node)) {
        if (typeof input !== "string") throw new ProfileError("invalid_field", "Enter a YAML fragment.");
        if (input === fragment(text, node)) return text;
        const indent = node.range[0] - text.lastIndexOf("\n", node.range[0] - 1) - 1;
        replacement = input.replace(/\r\n/g, "\n").replaceAll("\n", `\n${" ".repeat(indent)}`);
        if (text.slice(...node.range.slice(0, 2)).endsWith("\n")) replacement += "\n";
    } else {
        if (value !== null && typeof input !== typeof value)
            throw new ProfileError("invalid_field", `Expected ${typeof value}.`);
        if (!["string", "boolean", "number"].includes(typeof input) && input !== null)
            throw new ProfileError("invalid_field", "Enter a scalar value.");
        if (typeof input === "number" && !Number.isFinite(input))
            throw new ProfileError("invalid_field", "Enter a finite number.");
        replacement = JSON.stringify(input);
        if (/^[|>]/.test(text.slice(node.range[0], node.range[0] + 1))) {
            // Block-scalar headers may contain comments; don't silently drop them.
            if (node.comment) throw new ProfileError("manual_edit", "Edit this commented block scalar in YAML to retain its comment.");
            replacement += "\n";
        }
        if (node.range[0] === node.range[1]) replacement = ` ${replacement} `;
    }
    const next = text.slice(0, node.range[0]) + replacement + text.slice(node.range[1]);
    const updated = parseProfile(next);
    if (isScalar(node) && plain(updated.getIn(keys, true)) !== input)
        throw new ProfileError("manual_edit", "This YAML value needs manual editing in the YAML view.");
    return next;
}

export function addPrimaryLanguage(text, input) {
    if (!input || typeof input.name !== "string" || !input.name.trim() ||
        (input.version !== undefined && typeof input.version !== "string") ||
        /[\x00-\x1f\x7f]/.test(input.name + (input.version ?? "")))
        throw new ProfileError("invalid_language", "Enter a language name and an optional version as single-line text.");
    const language = { name: input.name.trim() };
    if (input.version?.trim()) language.version = input.version.trim();
    const keys = ["tech_stack", "primary_languages"];
    const doc = parseProfile(text);
    const node = doc.getIn(keys, true);
    if (!node?.range || (!isSeq(node) && plain(node) !== null))
        throw new ProfileError("invalid_language", "Use the YAML editor to make tech_stack.primary_languages a list first.");
    const languages = plain(node) ?? [];
    if (languages.some(item => {
        const name = typeof item === "string" ? item : item?.name;
        const version = typeof item === "object" ? item?.version : undefined;
        return typeof name === "string" && name.trim().toLowerCase() === language.name.toLowerCase() &&
            String(version ?? "").trim().toLowerCase() === (language.version ?? "").toLowerCase();
    })) throw new ProfileError("duplicate_language", "This language and version are already in the list.");
    const entry = `{ name: ${JSON.stringify(language.name)}${language.version ? `, version: ${JSON.stringify(language.version)}` : ""} }`;
    return appendSequenceEntry(text, node, keys, language, entry);
}

export function addApprovedModel(text, input) {
    if (!modelId(input))
        throw new ProfileError("invalid_model", "Enter a nonempty model ID as single-line text.");
    const model = input.trim();
    const keys = ["ai_copilot", "approved_models"];
    const node = parseProfile(text).getIn(keys, true);
    if (!node?.range || (!isSeq(node) && plain(node) !== null) ||
        (isSeq(node) && !plain(node).every(modelId)))
        throw new ProfileError("invalid_model", "Use the YAML editor to make ai_copilot.approved_models a list of model IDs first.");
    if ((plain(node) ?? []).some(id => id.trim() === model))
        throw new ProfileError("duplicate_model", "This model ID is already approved in the profile.");
    return appendSequenceEntry(text, node, keys, model, JSON.stringify(model));
}

export function addStringItems(text, keys, input) {
    if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== "string") ||
        isCommandKey(keys.join(".")) || ["tech_stack.primary_languages", "ai_copilot.approved_models"].includes(keys.join(".")))
        throw new ProfileError("invalid_field", "Use the dedicated editor for this field.");
    if (!Array.isArray(input) || !input.length || input.some(item =>
        typeof item !== "string" || !item.trim() || /[\x00-\x1f\x7f]/.test(item)))
        throw new ProfileError("invalid_items", "Enter nonempty, single-line text for each item.");
    const items = input.map(item => item.trim());
    let result = text;
    for (const item of items) {
        const node = parseProfile(result).getIn(keys, true);
        const existing = plain(node);
        if (!isSeq(node) || !existing.every(value => typeof value === "string"))
            throw new ProfileError("invalid_items", "Use the YAML editor for a list containing non-text values.");
        if (existing.includes(item))
            throw new ProfileError("duplicate_item", "Each item must be unique in the list.");
        result = appendSequenceEntry(result, node, keys, item, JSON.stringify(item));
    }
    return result;
}

export function editStringItems(text, keys, removedIndices, additions) {
    if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== "string") ||
        isCommandKey(keys.join(".")) || ["tech_stack.primary_languages", "ai_copilot.approved_models"].includes(keys.join(".")))
        throw new ProfileError("invalid_field", "Use the dedicated editor for this field.");
    const node = parseProfile(text).getIn(keys, true);
    if (!isSeq(node) || !plain(node).every(value => typeof value === "string"))
        throw new ProfileError("invalid_items", "Use the YAML editor for a list containing non-text values.");
    if (!Array.isArray(removedIndices) || removedIndices.some(index =>
        !Number.isSafeInteger(index) || index < 0 || index >= node.items.length) ||
        new Set(removedIndices).size !== removedIndices.length || !Array.isArray(additions))
        throw new ProfileError("invalid_items", "Invalid item changes.");

    let result = text;
    for (const index of [...removedIndices].sort((a, b) => b - a)) {
        const seq = parseProfile(result).getIn(keys, true);
        const item = seq.items[index];
        const expected = plain(seq).filter((_, itemIndex) => itemIndex !== index);
        if (seq.flow) {
            const tokens = seq.srcToken;
            const comma = (index > 0 ? tokens.items[index].start : tokens.items[1]?.start ?? tokens.end)
                .find(token => token.type === "comma");
            const ranges = [[item.range[0], item.range[1]], ...(comma ? [[comma.offset, comma.offset + 1]] : [])];
            for (const [start, end] of ranges.sort((a, b) => b[0] - a[0]))
                result = result.slice(0, start) + result.slice(end);
        } else {
            const token = seq.srcToken.items[index].start.find(part => part.type === "seq-item-ind");
            if (!token || item.srcToken?.props?.some(part => part.type === "comment"))
                throw new ProfileError("manual_edit", "Edit this commented item in the YAML view to preserve its comments.");
            const removed = result.slice(token.offset, item.range[1]);
            const replacement = expected.length ? (removed.endsWith("\n") ? "\n" : "") : "[]";
            result = result.slice(0, token.offset) + replacement + result.slice(item.range[1]);
        }
        let actual;
        try { actual = plain(parseProfile(result).getIn(keys, true)); }
        catch (error) {
            if (!(error instanceof ProfileError)) throw error;
            throw new ProfileError("manual_edit", "Edit this list in the YAML view to preserve its structure.");
        }
        if (JSON.stringify(actual) !== JSON.stringify(expected))
            throw new ProfileError("manual_edit", "Edit this list in the YAML view to preserve its structure.");
    }
    return additions.length ? addStringItems(result, keys, additions) : result;
}

function appendSequenceEntry(text, node, keys, value, entry) {
    let position = node.range[1];
    let start = position;
    let insertion;
    if (isSeq(node) && node.flow) {
        position--;
        start = position;
        const last = node.items.at(-1);
        const tail = text.slice(last?.range?.[1] ?? node.range[0] + 1, position);
        const trailingComma = tail.replace(/#[^\r\n]*/g, "").includes(",");
        insertion = `${node.items.length && !trailingComma ? ", " : " "}${entry}`;
    } else if (isSeq(node)) {
        const indent = node.range[0] - text.lastIndexOf("\n", node.range[0] - 1) - 1;
        const newline = text.includes("\r\n") ? "\r\n" : "\n";
        insertion = `${text[position - 1] === "\n" ? "" : newline}${" ".repeat(indent)}- ${entry}${newline}`;
    } else {
        start = node.range[0];
        insertion = start === position ? ` [${entry}] ` : `[${entry}]`;
    }
    const next = text.slice(0, start) + insertion + text.slice(position);
    if (JSON.stringify(plain(parseProfile(next).getIn(keys, true))) !== JSON.stringify([...(plain(node) ?? []), value]))
        throw new ProfileError("manual_edit", `Edit ${keys.join(".")} in the YAML view to preserve its structure.`);
    return next;
}

// Plain YAML only when it round-trips as the same string; otherwise JSON-quote.
const yamlArg = arg => /^-*[A-Za-z0-9_./~][A-Za-z0-9_./~=+:@%-]*$/.test(arg) &&
    parseDocument(arg).toJS() === arg ? arg : JSON.stringify(arg);

// Write argv while keeping the field's form: lists stay lists, strings stay strings
// unless an argument contains whitespace and therefore needs a list.
export function setCommand(text, keys, input) {
    if (!Array.isArray(keys) || keys.some(k => typeof k !== "string") || !isCommandKey(keys.join(".")))
        throw new ProfileError("invalid_field", "Only verification command fields can use the command editor.");
    const args = input?.args ?? [];
    if (typeof input?.executable !== "string" || !input.executable.trim() || /\s/.test(input.executable.trim()) ||
        !Array.isArray(args) || args.some(a => typeof a !== "string" || !a.length) ||
        /[\x00-\x1f\x7f]/.test([input.executable, ...args].join("")))
        throw new ProfileError("invalid_command", "Enter one executable without spaces and nonempty single-line arguments.");
    const argv = [input.executable.trim(), ...args];
    const doc = parseProfile(text);
    const node = doc.getIn(keys, true);
    if (!node?.range) throw new ProfileError("invalid_field", "Add this field to the profile before editing its command.");
    const value = plain(node);
    const asList = isSeq(node) || argv.some(a => /\s/.test(a));
    let next;
    if (isSeq(node) && !node.flow) {
        next = editField(text, keys, argv.map(a => `- ${yamlArg(a)}`).join("\n"));
    } else if (!asList && (typeof value === "string" || value === null)) {
        next = editField(text, keys, argv.join(" "));
    } else {
        if (!isSeq(node) && (!isScalar(node) || (value !== null && typeof value !== "string") ||
            /^[|>]/.test(text.slice(node.range[0], node.range[0] + 1))))
            throw new ProfileError("manual_edit", "Edit this command in the YAML view.");
        let replacement = `[${argv.map(yamlArg).join(", ")}]`;
        if (node.range[0] === node.range[1]) replacement = ` ${replacement} `;
        next = text.slice(0, node.range[0]) + replacement + text.slice(node.range[1]);
    }
    const written = plain(parseProfile(next).getIn(keys, true));
    if (JSON.stringify(written) !== JSON.stringify(asList ? argv : argv.join(" ")))
        throw new ProfileError("manual_edit", "This command needs manual editing in the YAML view.");
    return next;
}

const lineStart = (text, index) => text.lastIndexOf("\n", index - 1) + 1;
const indentAt = (text, index) => index - lineStart(text, index);

// End of a block-map pair, including its trailing continuation comment lines.
function pairEnd(text, pair) {
    const indent = indentAt(text, pair.key.range[0]);
    const valueEnd = pair.value?.range?.[1] ?? pair.key.range[1];
    const newline = text.indexOf("\n", valueEnd - 1);
    let end = text[valueEnd - 1] === "\n" ? valueEnd : newline < 0 ? text.length : newline + 1;
    for (;;) {
        const next = text.indexOf("\n", end);
        const line = text.slice(end, next < 0 ? text.length : next);
        const match = /^( *)#/.exec(line);
        if (!match || match[1].length <= indent || end >= text.length) return end;
        end = next < 0 ? text.length : next + 1;
    }
}

function blockPair(text, parent, name, label) {
    const pair = parent?.items?.find(p => p.key?.value === name);
    if (!isMap(parent) || parent.flow || !pair?.key?.range)
        throw new ProfileError("manual_edit", `Edit ${label} in the YAML view; it is not in a block mapping.`);
    if (text.slice(lineStart(text, pair.key.range[0]), pair.key.range[0]).trim())
        throw new ProfileError("manual_edit", `Edit ${label} in the YAML view; it shares a line with other content.`);
    return pair;
}

const mapAt = (doc, keys) => keys.length ? doc.getIn(keys, true) : doc.contents;

// Remove whole block-map entries by source range so all other bytes stay intact.
export function removeOutOfTemplate(text, template, requested) {
    if (!Array.isArray(requested) || !requested.length ||
        requested.some(k => !Array.isArray(k) || !k.length || k.some(p => typeof p !== "string")))
        throw new ProfileError("invalid_field", "Select at least one field to remove.");
    const doc = parseProfile(text);
    const model = parseProfile(template);
    const selected = new Map();
    for (const keys of requested) {
        const root = outOfTemplateRoot(model, keys);
        if (!root || !doc.hasIn(keys))
            throw new ProfileError("invalid_field", `${keys.join(".")} is not a field outside the current template.`);
        selected.set(keys.join("\u0000"), keys);
    }
    const requestedPaths = [...selected.values()];
    if (requestedPaths.some(path => requestedPaths.some(other => other.length > path.length &&
        path.every((part, index) => other[index] === part))))
        throw new ProfileError("invalid_field", "Select fields without overlapping parent mappings.");
    const selectedLeaves = new Set(selected.keys());
    const removableMappings = entries(doc.contents)
        .filter(({ keys, node }) => keys.length && isMap(node) &&
            outOfTemplateRoot(model, keys))
        .filter(({ keys, node }) => {
            const descendants = leaves(node).map(field => [...keys, ...field.keys]);
            return descendants.length > 0 &&
                descendants.every(path => selectedLeaves.has(path.join("\u0000")));
        })
        .map(({ keys }) => keys)
        .sort((a, b) => a.length - b.length);
    const collapsed = removableMappings.filter(path => !removableMappings.some(other =>
        other.length < path.length && other.every((part, index) => path[index] === part)));
    const paths = [
        ...[...selected.values()].filter(path => !collapsed.some(root =>
            root.length <= path.length && root.every((part, index) => path[index] === part))),
        ...collapsed,
    ];
    const expected = parseProfile(text);
    const selectedPaths = new Set(paths.map(path => path.join("\u0000")));
    const ranges = [];
    for (const keys of paths) {
        expected.deleteIn(keys);
        const parent = mapAt(doc, keys.slice(0, -1));
        const label = keys.join(".");
        const pair = blockPair(text, parent, keys.at(-1), label);
        if (parent.items.every(p => selectedPaths.has([...keys.slice(0, -1), p.key.value].join("\u0000"))))
            throw new ProfileError("manual_edit", `Removing ${label} would empty its parent mapping; edit it in the YAML view.`);
        ranges.push([lineStart(text, pair.key.range[0]), pairEnd(text, pair)]);
    }
    let next = text;
    for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) next = next.slice(0, start) + next.slice(end);
    if (JSON.stringify(parseProfile(next).toJSON()) !== JSON.stringify(expected.toJSON()))
        throw new ProfileError("manual_edit", "These fields need manual removal in the YAML view.");
    return next;
}

const canonical = value => JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);

// Shortest prefix of a template path that the profile lacks, or null when present.
function missingRoot(doc, keys) {
    for (let i = 1; i <= keys.length; i++) if (!doc.hasIn(keys.slice(0, i))) return keys.slice(0, i);
    return null;
}

export function missingTemplateFields(text, template) {
    const doc = parseProfile(text);
    return leaves(parseProfile(template).contents).filter(({ keys }) => keys.length && missingRoot(doc, keys));
}

// Insert the template's default (with its comments) in template order; nothing else moves.
export function addTemplateField(text, template, keys) {
    if (!Array.isArray(keys) || !keys.length || keys.some(k => typeof k !== "string"))
        throw new ProfileError("invalid_field", "Invalid field path.");
    const doc = parseProfile(text);
    const model = parseProfile(template);
    const label = keys.join(".");
    if (!model.hasIn(keys)) throw new ProfileError("invalid_field", `${label} is not in the current template.`);
    const root = missingRoot(doc, keys);
    if (!root) throw new ProfileError("invalid_field", `${label} is already in the profile.`);
    const parentKeys = root.slice(0, -1);
    const parent = mapAt(doc, parentKeys);
    if (!isMap(parent) || parent.flow)
        throw new ProfileError("manual_edit", `Add ${label} in the YAML view; its parent is not a block mapping.`);
    const source = blockPair(template, mapAt(model, parentKeys), root.at(-1), root.join("."));
    const from = lineStart(template, source.key.range[0]);
    const block = template.slice(from, pairEnd(template, source)).replace(/\r\n/g, "\n").replace(/\n?$/, "\n");
    const shift = (parent.items.length ? indentAt(text, parent.items[0].key.range[0]) : 0) -
        indentAt(template, source.key.range[0]);
    const lines = block.slice(0, -1).split("\n").map(line =>
        !line.trim() ? line : shift >= 0 ? " ".repeat(shift) + line : line.replace(new RegExp(`^ {0,${-shift}}`), ""));
    // Insert before the next template sibling that exists, else after the last pair.
    const order = mapAt(model, parentKeys).items.map(p => p.key.value);
    const following = order.slice(order.indexOf(root.at(-1)) + 1);
    const next = parent.items.find(p => following.includes(p.key?.value));
    let at;
    if (next) at = lineStart(text, blockPair(text, parent, next.key.value, label).key.range[0]);
    else if (parent.items.length) at = pairEnd(text, parent.items.at(-1));
    else at = text.length;
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let insert = lines.join(eol) + eol;
    if (at > 0 && text[at - 1] !== "\n") insert = eol + insert;
    const result = text.slice(0, at) + insert + text.slice(at);
    const expected = parseProfile(text).toJSON();
    let target = expected;
    for (const key of parentKeys) target = target[key];
    target[root.at(-1)] = model.getIn(root, true).toJSON();
    if (canonical(parseProfile(result).toJSON()) !== canonical(expected))
        throw new ProfileError("manual_edit", `Add ${label} in the YAML view.`);
    return result;
}

export function diffText(before, after) {
    if (before === after) return "No changes.";
    const a = before.split("\n"), b = after.split("\n");
    let start = 0, end = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    while (end < a.length - start && end < b.length - start && a.at(-end - 1) === b.at(-end - 1)) end++;
    const from = Math.max(0, start - 2);
    const toA = Math.min(a.length, a.length - end + 2);
    const toB = Math.min(b.length, b.length - end + 2);
    return [`--- saved profile`, `+++ draft`, `@@ -${from + 1},${toA - from} +${from + 1},${toB - from} @@`,
        ...a.slice(from, start).map(l => ` ${l}`),
        ...a.slice(start, a.length - end).map(l => `-${l}`),
        ...b.slice(start, b.length - end).map(l => `+${l}`),
        ...b.slice(b.length - end, toB).map(l => ` ${l}`)].join("\n");
}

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
