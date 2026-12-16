import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { promisify } from "node:util";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import {
    PROFILE, addApprovedModel, addPrimaryLanguage, addStringItems, addTemplateField, describeFields, digest, editField, editStringItems, parseProfile,
    removeOutOfTemplate, setCommand, validateProfile,
} from "../domain/profile.mjs";
import { TEMPLATE, loadProfile, saveProfile } from "../services/profile-files.mjs";
import { createStore } from "../services/draft-store.mjs";
import { startServer } from "../services/server.mjs";
import { commands, normalizePreferences, unavailableReason } from "../domain/commands.mjs";
import { fieldDescription } from "../domain/field-help.mjs";

const template = await fs.readFile(TEMPLATE, "utf8");
const execute = promisify(execFile);
const storeModule = new URL("../services/draft-store.mjs", import.meta.url).href;
const valid = `# owned comment
identity:
  project_name: "example" # retain this
  lifecycle_stage: pilot
documentation: { location: "docs/" }
backlog: { platform: none }
tech_stack:
  primary_languages:
    - { name: python } # language note
  test_discipline: test-after
infrastructure:
  deploy_verify: "off"
custom: { future_key: 42 }
`;

async function fixture(t, text = valid, configuration = ".github") {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-canvas-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, configuration), { recursive: true });
    if (text !== null) await fs.writeFile(path.join(root, configuration, "solution-profile.yaml"), text);
    const workspace = path.join(root, "session");
    return { root, workspace };
}

function draftPath(root, workspace) {
    return path.join(workspace, `solution-profile-draft-${digest(root).slice(0, 20)}.json`);
}

async function commandCanary(root) {
    const marker = path.join(root, "NEVER_EXECUTE");
    const script = path.join(root, "command-canary.mjs");
    await fs.writeFile(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed");\n`);
    const argv = [process.execPath, script];
    await execute(argv[0], argv.slice(1));
    assert.equal(await fs.readFile(marker, "utf8"), "executed", "the controlled canary must work");
    await fs.unlink(marker);
    return { marker, script, argv, command: `"${process.execPath}" "${script}"` };
}

test("editing a scalar preserves untouched bytes, comments, unknown keys and quoted off", () => {
    const result = editField(valid, ["identity", "project_name"], "updated");
    assert.equal(result, valid.replace('"example"', '"updated"'));
    assert.equal(parseProfile(result).getIn(["infrastructure", "deploy_verify"]), "off");
});

test("sequence editing round trips unchanged fragments and preserves nested comments", () => {
    const field = describeFields(valid, valid, template, true).find(f => f.key === "tech_stack.primary_languages");
    assert.equal(editField(valid, field.keys, field.value), valid);
    const result = editField(valid, field.keys, field.value.replace("python", "typescript"));
    assert.equal(result, valid.replace("name: python", "name: typescript"));
});

test("language and string sequences expose tags; complex sequences remain YAML", () => {
    const fields = describeFields(valid.replace("custom:", "tags: [a]\ncustom:"), valid, template, true);
    assert.deepEqual(fields.find(f => f.key === "tech_stack.primary_languages").items, [{ name: "python" }]);
    assert.deepEqual(fields.find(f => f.key === "tags").items, ["a"]);
    const complex = describeFields(valid.replace("custom:", "tags: [{ name: a }]\ncustom:"), valid, template, true);
    assert.equal(complex.find(f => f.key === "tags").items, undefined);
    const scalar = describeFields(valid.replace(/primary_languages:\n.*\n/, "primary_languages: null\n"), valid, template, true);
    assert.equal(scalar.find(f => f.key === "tech_stack.primary_languages").items, undefined);
});

test("documentation choices are suggestions and preserve custom profile values", () => {
    const text = valid.replace('documentation: { location: "docs/" }',
        'documentation: { location: "docs/", platform: "in-repo", framework: arc42, diagram_convention: "custom diagram", adr: { format: custom } }');
    const fields = describeFields(text, text, template, true);
    for (const key of ["documentation.platform", "documentation.framework", "documentation.diagram_convention", "documentation.adr.format"]) {
        const field = fields.find(item => item.key === key);
        assert.ok(field.allowCustom);
        assert.ok(field.choices.length);
    }
    assert.equal(fields.find(field => field.key === "documentation.diagram_convention").value, "custom diagram");
    assert.equal(fields.find(field => field.key === "documentation.adr.format").value, "custom");
    assert.deepEqual(validateProfile(text, template).errors, []);
    const edited = editField(text, ["documentation", "adr", "format"], "my format");
    assert.equal(parseProfile(edited).getIn(["documentation", "adr", "format"]), "my format");
    assert.deepEqual(validateProfile(edited, template).errors, []);
});

test("commit convention offers template choices without rejecting existing custom values", () => {
    const text = valid.replace("backlog: { platform: none }", 'backlog: { platform: none, commit_convention: "team convention" }');
    const field = describeFields(text, text, template, true).find(item => item.key === "backlog.commit_convention");
    assert.deepEqual(field.choices, ["conventional-commits", "gitmoji", "freeform"]);
    assert.equal(field.allowCustom, true);
    assert.equal(field.value, "team convention");
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("CI/CD platform offers template choices without rejecting existing custom values", () => {
    const text = `${valid}cicd: { platform: "custom pipeline" }\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "cicd.platform");
    assert.deepEqual(field.choices, ["github-actions", "azure-pipelines", "gitlab-ci", "jenkins"]);
    assert.equal(field.allowCustom, true);
    assert.equal(field.value, "custom pipeline");
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("release strategy offers template choices without rejecting existing custom values", () => {
    const text = `${valid}cicd: { release_strategy: "custom strategy" }\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "cicd.release_strategy");
    assert.deepEqual(field.choices, ["trunk", "gitflow", "release-branches", "env-branches"]);
    assert.equal(field.allowCustom, true);
    assert.equal(field.value, "custom strategy");
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("deployment method offers template choices without rejecting existing custom values", () => {
    const text = `${valid}cicd: { deployment_method: "custom method" }\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "cicd.deployment_method");
    assert.deepEqual(field.choices, ["oidc", "service-principal", "managed-identity", "manual"]);
    assert.equal(field.allowCustom, true);
    assert.equal(field.value, "custom method");
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("data classification offers template choices and retains custom classifications", () => {
    const text = `${valid}compliance_security: { data_classification: "pii" }\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "compliance_security.data_classification");
    assert.deepEqual(field.choices, ["public", "internal", "confidential", "restricted"]);
    assert.equal(field.allowCustom, true);
    assert.equal(field.value, "pii");
    const edited = editField(text, field.keys, "phi");
    assert.equal(parseProfile(edited).getIn(field.keys), "phi");
    assert.deepEqual(validateProfile(edited, template).errors, []);
});

test("observability stack offers template choices without rejecting existing custom values", () => {
    const text = `${valid}operational: { observability_stack: "custom stack" }\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "operational.observability_stack");
    assert.deepEqual(field.choices, ["app-insights", "grafana", "datadog", "prometheus", "dynatrace"]);
    assert.equal(field.allowCustom, true);
    assert.equal(field.value, "custom stack");
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("code localisation backend lists supported choices without changing an existing value", () => {
    const text = `${valid}code_localisation: { backend: "previous-backend" }\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "code_localisation.backend");
    assert.deepEqual(field.choices, ["auto", "tree-sitter", "embedding-rerank", "mcp", "previous-backend"]);
    assert.equal(field.allowCustom, false);
    assert.equal(field.value, "previous-backend");
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("every template field has an explanation and every selector lists its choices", () => {
    const fields = describeFields(template, template, template, false);
    for (const field of fields) {
        assert.ok(fieldDescription(field.key), `Missing field description: ${field.key}`);
        assert.ok(field.hint.includes(fieldDescription(field.key)), `Missing field help: ${field.key}`);
        if (field.choices) assert.match(field.hint, /^[^\n]+(?:\n[^\n]+)*\n\nPossible values(?: \(custom values allowed\))?:\n[^\n]+(?:\n[^\n]+)*$/, `Unexpected tooltip structure: ${field.key}`);
        for (const choice of field.choices ?? [])
            assert.ok(field.hint.includes(choice), `Missing ${choice} from ${field.key} help`);
    }
});

test("choice guidance distinguishes supported options, custom suggestions and retained values", () => {
    const text = `${valid}code_localisation: { backend: previous-backend }\ninfrastructure_extra: true\n`;
    const fields = describeFields(text, text, template, true);
    const backend = fields.find(field => field.key === "code_localisation.backend").hint;
    assert.match(backend, /auto: prefer configured MCP, then embeddings, then tree-sitter/);
    assert.match(backend, /existing unrecognized value is retained/);
    const cloud = fields.find(field => field.key === "infrastructure.cloud").hint;
    assert.match(cloud, /Possible values \(custom values allowed\)/);
    assert.match(cloud, /azure/);
    const lifecycle = fields.find(field => field.key === "identity.lifecycle_stage").hint;
    assert.match(lifecycle, /poc: proof of concept/);
    assert.doesNotMatch(lifecycle, /custom values allowed/);
});

test("custom field help preserves its comment without inventing a description", () => {
    const text = `${valid}custom_setting: value # Project-specific information.\n`;
    const field = describeFields(text, text, template, true).find(item => item.key === "custom_setting");
    assert.equal(field.hint, "Project-specific information.");
});

test("prototype-name unknown keys describe and round trip through state and durable drafts", async t => {
    const text = `${valid}constructor: keep # unknown\ntoString: also keep\n__proto__: unchanged\n`;
    const { root, workspace } = await fixture(t, text);
    const fields = describeFields(text, text, template, true);
    assert.equal(fields.find(field => field.key === "constructor").choices, undefined);
    assert.equal(fields.find(field => field.key === "toString").choices, undefined);
    assert.equal(fields.find(field => field.key === "__proto__").choices, undefined);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const state = await fetch(`${url.origin}/api/state`, { headers });
    assert.equal(state.status, 200);
    assert.equal((await state.json()).text, text);
    const response = await fetch(`${url.origin}/api/draft`, {
        method: "POST", headers, body: JSON.stringify({ version: 0, text }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, text);
    assert.equal((await createStore(root, workspace)).snapshot().text, text);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
});

test("missing template fields include explanations and boolean options", () => {
    const fields = describeFields(valid, valid, template, true);
    const field = fields.find(item => item.key === "quality_gates.test_bar.lint.enabled");
    assert.equal(field.kind, "missing");
    assert.match(field.hint, /Whether the lint check runs in the test bar/);
    assert.match(field.hint, /\n\nPossible values: true or false/);
});

const fixedSelectorProfile = valid.replace('  deploy_verify: "off"', '  deploy_verify: "off"\n  iac_tool: legacy') +
    "ai_copilot: { responsible_ai_tier: legacy }\n" +
    "cost_envelope: { tier: legacy }\n" +
    "data_science: { data_privacy: { pii_policy: legacy } }\n" +
    "legal: { oss_contribution_policy: legacy }\n";
for (const [key, choices] of Object.entries({
    "infrastructure.iac_tool": ["bicep", "terraform", "arm", "pulumi", "none"],
    "ai_copilot.responsible_ai_tier": ["low", "medium", "high"],
    "cost_envelope.tier": ["small", "medium", "large"],
    "data_science.data_privacy.pii_policy": ["synthetic-only", "anonymised", "real-with-approval"],
    "legal.oss_contribution_policy": ["allowed", "review-required", "denied"],
})) {
    test(`${key} offers fixed choices without losing an existing value`, () => {
        const field = describeFields(fixedSelectorProfile, fixedSelectorProfile, template, true).find(item => item.key === key);
        assert.deepEqual(field.choices, [...choices, "legacy"]);
        assert.equal(field.allowCustom, false);
        assert.equal(field.value, "legacy");
        assert.deepEqual(validateProfile(fixedSelectorProfile, template).errors, []);
        assert.equal(parseProfile(editField(fixedSelectorProfile, field.keys, choices[0])).getIn(field.keys), choices[0]);
    });
}

const customSelectorProfile = valid.replace('  deploy_verify: "off"', `  deploy_verify: "off"
  cloud: custom
  hosting_model: custom
  secrets_store: custom`) +
    "cicd: { artifact_registry: custom }\n" +
    "data_science: { data_platform: custom, experiment_tracking: custom }\n";
for (const [key, choices] of Object.entries({
    "infrastructure.cloud": ["azure", "aws", "gcp", "on-prem", "hybrid"],
    "infrastructure.hosting_model": ["aks", "aca", "functions", "app-service", "vm", "on-prem", "edge"],
    "infrastructure.secrets_store": ["key-vault", "github-secrets", "ado-library", "hashicorp-vault"],
    "cicd.artifact_registry": ["acr", "ghcr", "docker-hub", "jfrog", "nuget-org"],
    "data_science.data_platform": ["fabric", "databricks", "synapse", "snowflake", "bigquery", "local-files"],
    "data_science.experiment_tracking": ["mlflow", "azure-ml", "weights-and-biases", "none"],
})) {
    test(`${key} offers suggestions and supports custom values`, () => {
        const field = describeFields(customSelectorProfile, customSelectorProfile, template, true).find(item => item.key === key);
        assert.deepEqual(field.choices, choices);
        assert.equal(field.allowCustom, true);
        assert.equal(field.value, "custom");
        const edited = editField(customSelectorProfile, field.keys, "another custom value");
        assert.equal(parseProfile(edited).getIn(field.keys), "another custom value");
        assert.deepEqual(validateProfile(edited, template).errors, []);
    });
}

test("adding several string items preserves existing entries, comments and unrelated YAML", () => {
    const text = `${valid}tools:\n  frameworks:\n    - old # retain\n  after: unchanged\n`;
    const result = addStringItems(text, ["tools", "frameworks"], [" new: value ", "off"]);
    assert.deepEqual(parseProfile(result).getIn(["tools", "frameworks"]).toJSON(), ["old", "new: value", "off"]);
    assert.ok(result.includes("    - old # retain\n"));
    assert.ok(result.endsWith("  after: unchanged\n"));
    assert.equal(text.includes("new: value"), false);
});

test("adding string items preserves flow lists, CRLF and literal user values", () => {
    const text = `${valid}tools:\n  frameworks: [old, # retain\n  ]\n  after: unchanged\n`.replaceAll("\n", "\r\n");
    const result = addStringItems(text, ["tools", "frameworks"], ["custom: [value]", "off"]);
    assert.deepEqual(parseProfile(result).getIn(["tools", "frameworks"]).toJSON(), ["old", "custom: [value]", "off"]);
    assert.ok(result.includes("# retain\r\n"));
    assert.ok(result.endsWith("  after: unchanged\r\n"));
    assert.equal(result.replaceAll("\r\n", "").includes("\n"), false);
});

test("adding string items rejects empty, duplicate, non-text and dedicated command or model lists", () => {
    const text = `${valid}tools: { frameworks: [existing], complex: [{ name: one }] }\n` +
        "ai_copilot: { approved_models: [] }\nquality_gates: { test_bar: { lint: { command: [] } } }\n";
    for (const input of [[], [""], ["new\nline"], ["existing"], ["new", "new"], [42]])
        assert.throws(() => addStringItems(text, ["tools", "frameworks"], input));
    assert.throws(() => addStringItems(text, ["tools", "complex"], ["new"]), { code: "invalid_items" });
    assert.throws(() => addStringItems(text, ["ai_copilot", "approved_models"], ["new"]), { code: "invalid_field" });
    assert.throws(() => addStringItems(text, ["quality_gates", "test_bar", "lint", "command"], ["new"]), { code: "invalid_field" });
});

test("editing block items preserves comments and untouched entries while adding and removing", () => {
    const text = `${valid}tools:\n  frameworks:\n    - old # keep this comment\n    - retained # retain entry\n  after: unchanged\n`;
    const result = editStringItems(text, ["tools", "frameworks"], [0], ["new: value"]);
    assert.deepEqual(parseProfile(result).getIn(["tools", "frameworks"]).toJSON(), ["retained", "new: value"]);
    assert.ok(result.includes("# keep this comment"));
    assert.ok(result.includes("    - retained # retain entry\n"));
    assert.ok(result.endsWith("  after: unchanged\n"));
});

test("removing all block items leaves an empty list and preserves comments and CRLF", () => {
    const text = `${valid}tools:\n  frameworks:\n    - one # first\n    # between\n    - two # second\n  after: unchanged\n`.replaceAll("\n", "\r\n");
    const result = editStringItems(text, ["tools", "frameworks"], [0, 1], []);
    assert.deepEqual(parseProfile(result).getIn(["tools", "frameworks"]).toJSON(), []);
    assert.ok(result.includes("# first\r\n"));
    assert.ok(result.includes("# between\r\n"));
    assert.ok(result.includes("# second\r\n"));
    assert.equal(result.replaceAll("\r\n", "").includes("\n"), false);
    assert.ok(result.endsWith("  after: unchanged\r\n"));
});

test("editing flow items preserves surrounding comments and removes the selected positions", () => {
    const text = `${valid}tools:\n  frameworks: [one, # first\n    two, # second\n    three] # tail\n  after: unchanged\n`;
    const result = editStringItems(text, ["tools", "frameworks"], [0, 2], ["new"]);
    assert.deepEqual(parseProfile(result).getIn(["tools", "frameworks"]).toJSON(), ["two", "new"]);
    assert.ok(result.includes("# first\n"));
    assert.ok(result.includes("# second\n"));
    assert.ok(result.includes("# tail\n"));
    assert.ok(result.endsWith("  after: unchanged\n"));
});

test("removing the only flow item with a trailing comma leaves an empty list", () => {
    const text = `${valid}tools: { frameworks: [one,] }\n`;
    const result = editStringItems(text, ["tools", "frameworks"], [0], []);
    assert.deepEqual(parseProfile(result).getIn(["tools", "frameworks"]).toJSON(), []);
});

test("editing items rejects invalid removals and duplicate additions without changing the draft", () => {
    const text = `${valid}tools: { frameworks: [one, two], complex: [{ name: one }] }\n`;
    assert.throws(() => editStringItems(text, ["tools", "frameworks"], [0, 0], []), { code: "invalid_items" });
    assert.throws(() => editStringItems(text, ["tools", "frameworks"], [2], []), { code: "invalid_items" });
    assert.throws(() => editStringItems(text, ["tools", "frameworks"], [0], ["two"]), { code: "duplicate_item" });
    assert.throws(() => editStringItems(text, ["tools", "complex"], [], []), { code: "invalid_items" });
    assert.throws(() => editStringItems(text, ["tech_stack", "primary_languages"], [], []), { code: "invalid_field" });
});

test("item edits are atomic, version checked and do not write the profile", async t => {
    const text = `${valid}tools: { frameworks: [one, two] }\n`;
    const { root, workspace } = await fixture(t, text);
    const store = await createStore(root, workspace);
    const before = store.snapshot();
    const after = await store.mutate("edit-items", { version: before.version, keys: ["tools", "frameworks"], removedIndices: [0], items: ["three"] });
    assert.deepEqual(parseProfile(after.text).getIn(["tools", "frameworks"]).toJSON(), ["two", "three"]);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
    await assert.rejects(store.mutate("edit-items", { version: before.version, keys: ["tools", "frameworks"], removedIndices: [0], items: [] }),
        { code: "draft_conflict" });
    await assert.rejects(store.mutate("edit-items", { version: after.version, keys: ["tools", "frameworks"], removedIndices: [0], items: ["three"] }),
        { code: "duplicate_item" });
    assert.equal(store.snapshot().text, after.text);
});

test("the item edit API requires authentication and changes only the draft", async t => {
    const text = `${valid}tools: { frameworks: [one, two] }\n`;
    const { root, workspace } = await fixture(t, text);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const endpoint = `${url.origin}/api/edit-items`;
    const body = JSON.stringify({ version: 0, keys: ["tools", "frameworks"], removedIndices: [0], items: ["three"] });
    assert.equal((await fetch(endpoint, { method: "POST", body })).status, 401);
    const response = await fetch(endpoint, {
        method: "POST", headers: { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" }, body,
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).fields.find(field => field.key === "tools.frameworks").items, ["two", "three"]);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
});

test("adding string items only updates the session draft and rejects stale versions", async t => {
    const text = `${valid}tools: { frameworks: [] }\n`;
    const { root, workspace } = await fixture(t, text);
    const store = await createStore(root, workspace);
    const before = store.snapshot();
    const after = await store.mutate("add-items", { version: before.version, keys: ["tools", "frameworks"], items: ["one", "two"] });
    assert.deepEqual(parseProfile(after.text).getIn(["tools", "frameworks"]).toJSON(), ["one", "two"]);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
    await assert.rejects(store.mutate("add-items", { version: before.version, keys: ["tools", "frameworks"], items: ["three"] }),
        { code: "draft_conflict" });
    await assert.rejects(store.mutate("add-items", { version: after.version, keys: ["tools", "frameworks"], items: ["three", "one"] }),
        { code: "duplicate_item" });
    assert.equal(store.snapshot().text, after.text);
    assert.equal(store.snapshot().version, after.version);
});

test("the items API enforces authentication and modifies only the draft", async t => {
    const text = `${valid}tools: { frameworks: [] }\n`;
    const { root, workspace } = await fixture(t, text);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const endpoint = `${url.origin}/api/add-items`;
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ version: 0, keys: ["tools", "frameworks"], items: ["one", "two"] });
    assert.equal((await fetch(endpoint, { method: "POST", body })).status, 401);
    assert.equal((await fetch(endpoint, { method: "POST", headers: { ...headers, Origin: "https://example.com" }, body })).status, 403);
    assert.equal((await fetch(endpoint, { method: "POST", headers: { ...headers, "Content-Type": "text/plain" }, body })).status, 415);
    const response = await fetch(endpoint, { method: "POST", headers, body });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).fields.find(field => field.key === "tools.frameworks").items, ["one", "two"]);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
});

test("approved models expose their IDs for tags, including an empty nullable list", () => {
    const text = `${valid}ai_copilot:\n  approved_models: ["model-a", "provider/model-b"]\n`;
    const field = describeFields(text, text, template, true).find(f => f.key === "ai_copilot.approved_models");
    assert.deepEqual(field.items, ["model-a", "provider/model-b"]);
    const nullable = text.replace('["model-a", "provider/model-b"]', "null");
    assert.deepEqual(describeFields(nullable, nullable, template, true)
        .find(f => f.key === "ai_copilot.approved_models").items, []);
});

test("CRLF scalar edits do not reflow untouched lines", () => {
    const text = valid.replaceAll("\n", "\r\n");
    assert.equal(editField(text, ["identity", "project_name"], "updated"), text.replace('"example"', '"updated"'));
});

test("implicit null fields can be set without breaking trailing comments", () => {
    const text = `${valid}optional:                  # keep\n`;
    assert.equal(parseProfile(editField(text, ["optional"], 2)).get("optional"), 2);
    assert.match(editField(text, ["optional"], 2), /# keep/);
});

test("invalid YAML, duplicate keys, aliases and tagged input are rejected explicitly", () => {
    assert.throws(() => parseProfile("identity: ["), { code: "invalid_yaml" });
    assert.throws(() => parseProfile("a: 1\na: 2"), /unique/);
    assert.throws(() => parseProfile("a: &x 1\nb: *x"), /Anchors/);
    assert.throws(() => parseProfile("a: !unknown text"), /Unresolved tag/);
    assert.throws(() => parseProfile("%YAML 1.1\n---\na: off"), /YAML 1.2/);
});

test("validation blocks missing basics, incorrect types and empty enabled commands", () => {
    const text = valid.replace('project_name: "example"', 'project_name: ""') +
        "quality_gates:\n  test_bar:\n    enabled: true\n    lint: { enabled: true, command: '' }\n";
    const result = validateProfile(text, template);
    assert.ok(result.errors.some(e => e.path === "identity.project_name"));
    assert.ok(result.errors.some(e => e.path === "quality_gates.test_bar.lint.command"));
    assert.ok(validateProfile(valid.replace("deploy_verify: \"off\"", "deploy_verify: false"), template)
        .errors.some(e => e.path === "infrastructure.deploy_verify"));
});

test("disabled checks remain visible skips and missing startup remains unverified", () => {
    const text = valid + "quality_gates:\n  test_bar:\n    lint: { enabled: false, command: '' }\n";
    const result = validateProfile(text, template);
    assert.equal(result.errors.length, 0);
    assert.ok(result.warnings.some(w => w.path === "quality_gates.test_bar.lint"));
    assert.ok(result.warnings.some(w => w.path === "testing.smoke"));
});

test("command strings and argv lists follow the same profile contract", () => {
    const text = valid + "quality_gates:\n  test_bar:\n    lint: { enabled: true, command: [python, check.py] }\n" +
        "testing:\n  smoke: { command: 'python app.py', url: 'http://localhost:9000' }\n";
    assert.deepEqual(validateProfile(text, template).errors, []);
});

test("invalid section structures and unquoted off cannot evade validation", () => {
    assert.ok(validateProfile(valid + "quality_gates: false\n", template).errors.some(e => e.path === "quality_gates"));
    assert.ok(validateProfile(valid.replace('"off"', "off"), template).errors.some(e => e.path === "infrastructure.deploy_verify"));
});

test("e2e requires all five fields and correctly typed worker settings", () => {
    const result = validateProfile(valid + "testing:\n  e2e: { framework: none, parallelism: 0 }\n", template);
    assert.ok(result.errors.some(e => e.path === "testing.e2e.headless"));
    assert.ok(result.errors.some(e => e.path === "testing.e2e.flake_retries"));
    assert.ok(result.errors.some(e => e.path === "testing.e2e.parallelism"));
});

test("missing profile starts from the template without writing or inventing confirmed facts", async t => {
    const { root } = await fixture(t, null);
    const state = await loadProfile(root);
    assert.equal(state.text, template);
    assert.equal(state.revision, "missing");
    await assert.rejects(fs.stat(path.join(root, PROFILE)), { code: "ENOENT" });
    const fields = describeFields(state.text, state.text, template, false);
    assert.equal(fields.find(f => f.key === "identity.project_name").origin, "Unknown");
    assert.equal(fields.find(f => f.key === "identity.default_branch").origin, "Template default");
});

test("fields outside the current template are identified without dropping them", () => {
    const fields = describeFields(valid, valid, template, true);
    assert.equal(fields.find(f => f.key === "identity.project_name").outOfTemplate, false);
    assert.equal(fields.find(f => f.key === "custom.future_key").outOfTemplate, true);
    assert.equal(parseProfile(valid).getIn(["custom", "future_key"]), 42);
});

test("legacy token limit is eligible for explicit cleanup", () => {
    const text = `${valid}cost_envelope:\n  max_aiu_per_run: 30000\n  max_tokens_per_run: 2000000 # obsolete\n`;
    const field = describeFields(text, text, template, true).find(f => f.key === "cost_envelope.max_tokens_per_run");
    assert.equal(field.outOfTemplate, true);
    assert.equal(removeOutOfTemplate(text, template, [field.keys]),
        text.replace("  max_tokens_per_run: 2000000 # obsolete\n", ""));
});

test("removed context and USD settings are eligible for cleanup", () => {
    const text = `${valid}solution_context:\n  solution_type: customer\n  delivery_phase: build\n` +
        "  contract_type: fixed-price\n  ip_ownership: client\ncost_envelope:\n" +
        "  max_aiu_per_run: 30000\n  usd_per_aiu: 0.5\n  max_usd_per_run: 25\n";
    const fields = describeFields(text, text, template, true);
    for (const key of ["solution_context.delivery_phase", "solution_context.contract_type",
        "solution_context.ip_ownership", "cost_envelope.usd_per_aiu", "cost_envelope.max_usd_per_run"]) {
        assert.equal(fields.find(field => field.key === key).outOfTemplate, true, key);
    }
});

test("removed solution context fields are eligible for selective cleanup", () => {
    const text = `${valid}solution_context:\n  solution_type: customer\n` +
        "  third_parties: [vendor-a]\n  contractual_constraints: [nda]\n";
    const fields = describeFields(text, text, template, true);
    const thirdParties = fields.find(field => field.key === "solution_context.third_parties");
    const constraints = fields.find(field => field.key === "solution_context.contractual_constraints");
    assert.equal(thirdParties.outOfTemplate, true);
    assert.equal(constraints.outOfTemplate, true);
    assert.equal(removeOutOfTemplate(text, template, [thirdParties.keys]),
        text.replace("  third_parties: [vendor-a]\n", ""));
});

test("solution type offers the supported audiences and rejects unknown values", () => {
    const text = `${valid}solution_context:\n  solution_type: customer\n`;
    const field = describeFields(text, text, template, true).find(f => f.key === "solution_context.solution_type");
    assert.deepEqual(field.choices, ["internal", "customer", "open-source", "partner"]);
    assert.equal(field.outOfTemplate, false);
    assert.equal(validateProfile(text, template).errors.length, 0);
    assert.ok(validateProfile(text.replace("customer", "external-project"), template)
        .errors.some(e => e.path === "solution_context.solution_type"));
});

test("cleaning one obsolete field preserves every unchecked value byte-for-byte", () => {
    const text = `${valid}engagement_context:\n  engagement_type: external-project # selected\n` +
        "  delivery_phase: build # keep\n  third_parties:\n    - name: vendor-a\n      role: hosting\n" +
        "  contractual_constraints:\n    - data_residency: EU\n    - nda: required\n";
    const fields = describeFields(text, text, template, true);
    const legacy = fields.find(f => f.key === "engagement_context.engagement_type");
    assert.equal(legacy.outOfTemplate, true);
    assert.equal(fields.find(f => f.key === "solution_context.solution_type").kind, "missing");
    const expected = text.replace("  engagement_type: external-project # selected\n", "");
    const cleaned = removeOutOfTemplate(text, template, [legacy.keys]);
    assert.equal(cleaned, expected);
    assert.equal(parseProfile(cleaned).getIn(["engagement_context", "delivery_phase"]), "build");
    assert.deepEqual(parseProfile(cleaned).getIn(["engagement_context", "third_parties"]).toJSON(),
        [{ name: "vendor-a", role: "hosting" }]);
    assert.deepEqual(parseProfile(cleaned).getIn(["engagement_context", "contractual_constraints"]).toJSON(),
        [{ data_residency: "EU" }, { nda: "required" }]);
});

test("cleaning every leaf in a nested obsolete mapping preserves its unchecked sibling", () => {
    const text = `${valid}engagement_context:\n  keep: preserve\n  details:\n` +
        "    owner: old-team\n    region: EU\n  enabled: true\n";
    const paths = [
        ["engagement_context", "details", "owner"],
        ["engagement_context", "details", "region"],
    ];

    const cleaned = removeOutOfTemplate(text, template, paths);

    assert.equal(cleaned, text.replace("  details:\n    owner: old-team\n    region: EU\n", ""));
    assert.equal(parseProfile(cleaned).getIn(["engagement_context", "keep"]), "preserve");
    assert.equal(parseProfile(cleaned).getIn(["engagement_context", "enabled"]), true);
});

test("session drafts survive provider reload, share a document identity and never write profile implicitly", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const snapshot = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "draft" });
    assert.equal(snapshot.dirty, true);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    await assert.rejects(fs.stat(path.join(root, "AGENTS.md")), { code: "ENOENT" });
    const reopened = await createStore(root, workspace);
    assert.equal(reopened.snapshot().text, snapshot.text);
    await assert.rejects(store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "stale" }),
        { code: "draft_conflict" });
});

test("independent owners refresh durable versions and reject stale edits without losing acknowledgement", async t => {
    const { root, workspace } = await fixture(t);
    const first = await createStore(root, workspace);
    const second = await createStore(root, workspace);
    const acknowledged = await first.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "first" });
    await assert.rejects(second.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "stale" }),
        { code: "draft_conflict" });
    assert.equal(second.snapshot().text, acknowledged.text);
    const next = await second.mutate("draft", { version: acknowledged.version, text: `${acknowledged.text}extra: keep\n` });
    await assert.rejects(first.mutate("draft", { version: acknowledged.version, text: valid }), { code: "draft_conflict" });
    assert.equal(first.snapshot().text, next.text);
    const reopened = (await createStore(root, workspace)).snapshot();
    assert.equal(reopened.text, next.text);
    assert.equal(reopened.version, 2);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
});

test("HTTP stale edits return the current durable draft rather than the rejected value", async t => {
    const { root, workspace } = await fixture(t);
    const first = await createStore(root, workspace);
    const second = await createStore(root, workspace);
    const current = await first.mutate("edit", { version: 0, keys: ["identity", "lifecycle_stage"], value: "pilot" });
    const server = await startServer(second);
    t.after(() => server.close());
    const url = new URL(server.url);
    const response = await fetch(`${url.origin}/api/edit`, {
        method: "POST",
        headers: { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ version: 0, keys: ["identity", "lifecycle_stage"], value: "production" }),
    });
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.error, "draft_conflict");
    assert.equal(result.state.text, current.text);
    assert.equal(result.state.version, current.version);
    assert.equal(result.state.fields.find(field => field.key === "identity.lifecycle_stage").value, "pilot");
    assert.equal((await createStore(root, workspace)).snapshot().text, current.text);
});

test("a second owner cannot interleave a write while the first draft is not yet published", { timeout: 10_000 }, async t => {
    const { root, workspace } = await fixture(t);
    const first = await createStore(root, workspace);
    const second = await createStore(root, workspace);
    const file = draftPath(root, workspace);
    let writing, release;
    const started = new Promise(resolve => { writing = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const rename = fs.rename;
    const hook = t.mock.method(fs.default, "rename", async (source, target) => {
        if (target === file) { writing(); await gate; }
        return rename(source, target);
    });
    syncBuiltinESMExports();
    t.after(() => { release(); hook.mock.restore(); syncBuiltinESMExports(); });
    const mutation = first.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "first" });
    await started;
    await assert.rejects(second.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "second" }),
        { code: "draft_locked" });
    release();
    const acknowledged = await mutation;
    assert.equal(acknowledged.version, 1);
    assert.equal((await createStore(root, workspace)).snapshot().text, acknowledged.text);
    await assert.rejects(second.mutate("draft", { version: 0, text: valid }), { code: "draft_conflict" });
    assert.equal(second.snapshot().text, acknowledged.text);
});

test("independent processes cannot both acknowledge the same draft version", { timeout: 10_000 }, async t => {
    const { root, workspace } = await fixture(t);
    const script = `
        import { createStore } from ${JSON.stringify(storeModule)};
        const store = await createStore(${JSON.stringify(root)}, ${JSON.stringify(workspace)});
        process.send("ready");
        process.once("message", async value => {
            try { process.send({ state: await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value }) }); }
            catch (error) { process.send({ error: error.code }); }
            process.disconnect();
        });`;
    const options = { stdio: ["ignore", "pipe", "pipe", "ipc"] };
    const first = spawn(process.execPath, ["--input-type=module", "--eval", script], options);
    const second = spawn(process.execPath, ["--input-type=module", "--eval", script], options);
    t.after(() => { first.kill(); second.kill(); });
    const firstExit = once(first, "exit");
    const secondExit = once(second, "exit");
    await Promise.all([once(first, "message"), once(second, "message")]);
    const firstResult = once(first, "message");
    const secondResult = once(second, "message");
    first.send("first");
    second.send("second");
    const results = (await Promise.all([firstResult, secondResult])).map(([result]) => result);
    assert.equal(results.filter(result => result.state).length, 1);
    assert.ok(["draft_locked", "draft_conflict"].includes(results.find(result => result.error).error));
    assert.deepEqual(await firstExit, [0, null]);
    assert.deepEqual(await secondExit, [0, null]);
    const winner = results.find(result => result.state).state;
    const reopened = (await createStore(root, workspace)).snapshot();
    assert.equal(reopened.text, winner.text);
    assert.equal(reopened.version, winner.version);
});

test("an existing draft lock is never stolen and reports explicit crash recovery requirements", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    await fs.mkdir(workspace, { recursive: true });
    const lock = `${draftPath(root, workspace)}.lock`;
    await fs.writeFile(lock, "active or abandoned owner");
    await fs.utimes(lock, new Date(0), new Date(0));
    await assert.rejects(store.mutate("draft", { version: 0, text: valid }),
        error => error.code === "draft_locked" && /stop all owners.*before removing/.test(error.message));
    assert.equal(await fs.readFile(lock, "utf8"), "active or abandoned owner");
    assert.equal(store.snapshot().version, 0);
    await fs.unlink(lock);
    assert.equal((await store.mutate("draft", { version: 0, text: valid })).version, 1);
});

test("failed draft persistence retains acknowledged bytes and version and permits retry", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const before = await store.mutate("draft", { version: 0, text: `${valid}extra: durable\n` });
    const file = draftPath(root, workspace);
    const durable = await fs.readFile(file, "utf8");
    await fs.mkdir(`${file}.tmp`);
    await assert.rejects(store.mutate("draft", { version: before.version, text: `${valid}extra: rejected\n` }));
    assert.deepEqual(store.snapshot(), before);
    assert.equal(await fs.readFile(file, "utf8"), durable);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    assert.equal((await createStore(root, workspace)).snapshot().text, before.text);
    await fs.rmdir(`${file}.tmp`);
    const retried = await store.mutate("draft", { version: before.version, text: `${valid}extra: retried\n` });
    assert.equal(retried.version, before.version + 1);
    assert.equal((await createStore(root, workspace)).snapshot().text, retried.text);
});

test("Windows retries only the contended draft rename while retaining exclusive ownership and acknowledged bytes",
    { skip: process.platform !== "win32" }, async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const before = await store.mutate("draft", { version: 0, text: valid });
    const otherOwner = await createStore(root, workspace);
    const file = draftPath(root, workspace);
    const durable = await fs.readFile(file, "utf8");
    const rename = fs.rename;
    let attempts = 0;
    const writes = t.mock.method(fs.default, "writeFile");
    const unlinks = t.mock.method(fs.default, "unlink");
    const hook = t.mock.method(fs.default, "rename", async (source, target) => {
        assert.equal(source, `${file}.tmp`);
        assert.equal(target, file);
        attempts++;
        if (attempts === 1) {
            assert.deepEqual(store.snapshot(), before);
            assert.equal(await fs.readFile(file, "utf8"), durable);
            assert.equal((await fs.stat(`${file}.lock`)).isFile(), true);
            await assert.rejects(otherOwner.mutate("draft", { version: before.version, text: `${valid}extra: rejected\n` }),
                { code: "draft_locked" });
        }
        if (attempts <= 2)
            throw Object.assign(new Error("controlled Windows replacement contention"),
                { code: "EPERM", syscall: "rename", path: source, dest: target });
        return rename(source, target);
    });
    syncBuiltinESMExports();
    t.after(() => {
        hook.mock.restore(); writes.mock.restore(); unlinks.mock.restore(); syncBuiltinESMExports();
    });
    const after = await store.mutate("draft", { version: before.version, text: `${valid}extra: acknowledged\n` });
    assert.equal(attempts, 3);
    assert.equal(writes.mock.callCount(), 1, "retry the rename, not the staging-file write");
    assert.deepEqual(unlinks.mock.calls.map(call => call.arguments[0]), [`${file}.lock`],
        "never delete the acknowledged destination to work around contention");
    assert.equal(after.version, before.version + 1);
    assert.equal((await createStore(root, workspace)).snapshot().text, after.text);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
});

test("non-contention draft rename failures surface immediately without replacing acknowledged state", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const before = await store.mutate("draft", { version: 0, text: valid });
    const file = draftPath(root, workspace);
    const durable = await fs.readFile(file, "utf8");
    const failure = Object.assign(new Error("controlled permanent I/O failure"),
        { code: "EIO", syscall: "rename", path: `${file}.tmp`, dest: file });
    const hook = t.mock.method(fs.default, "rename", async (source, target) => {
        assert.equal(source, `${file}.tmp`);
        assert.equal(target, file);
        throw failure;
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.mutate("draft", { version: before.version, text: `${valid}extra: rejected\n` }),
        error => error === failure);
    assert.equal(hook.mock.callCount(), 1);
    assert.deepEqual(store.snapshot(), before);
    assert.equal(await fs.readFile(file, "utf8"), durable);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    await assert.rejects(fs.stat(`${file}.lock`), { code: "ENOENT" });
});

test("Windows permanent replacement contention exhausts four attempts and reports the partial Save for recovery",
    { skip: process.platform !== "win32" }, async t => {
    const { root, workspace } = await fixture(t);
    const owned = "# Team instructions\n";
    await fs.writeFile(path.join(root, "TEAM.md"), owned);
    await fs.symlink(path.join(root, "TEAM.md"), path.join(root, "AGENTS.md"));
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "kept" });
    const file = draftPath(root, workspace);
    const rename = fs.rename;
    let attempts = 0, obstruct = true;
    const hook = t.mock.method(fs.default, "rename", async (source, target) => {
        if (target === file && obstruct && JSON.parse(await fs.readFile(source, "utf8")).generation?.status === "failed") {
            attempts++;
            throw Object.assign(new Error("controlled permanent Windows replacement denial"),
                { code: "EPERM", syscall: "rename", path: source, dest: target });
        }
        return rename(source, target);
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const response = await fetch(`${url.origin}/api/save`, {
        method: "POST",
        headers: { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ version: draft.version, reviewedHash: draft.hash }),
    });
    assert.equal(response.status, 500);
    const result = await response.json();
    assert.equal(attempts, 4, "one rename attempt plus three bounded retries");
    assert.equal(result.error, "draft_persistence_failed");
    assert.match(result.message, /generation failed, but draft storage failed \(EPERM\)/);
    assert.equal(result.state.version, draft.version + 1);
    assert.equal(result.state.dirty, false);
    assert.equal(result.state.generation.status, "failed");
    assert.deepEqual(JSON.parse(JSON.stringify(store.snapshot())), result.state);
    const durable = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(durable.text, draft.text);
    assert.equal(durable.version, result.state.version);
    assert.equal(durable.generation.status, "pending");
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), draft.text);
    assert.equal(await fs.readFile(path.join(root, "TEAM.md"), "utf8"), owned);
    const reopened = await createStore(root, workspace);
    await assert.rejects(reopened.mutate("draft", { version: durable.version, text: valid }), { code: "draft_locked" });
    obstruct = false;
    await fs.unlink(path.join(root, "AGENTS.md"));
    const recovered = await store.mutate("save", { version: result.state.version, reviewedHash: draft.hash });
    assert.equal(recovered.generation.status, "updated");
    assert.equal((await createStore(root, workspace)).snapshot().version, recovered.version);
    await assert.rejects(fs.stat(`${file}.lock`), { code: "ENOENT" });
});

test("HTTP partial Save retains saved state and exclusive ownership until draft persistence can retry", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "saved" });
    const file = draftPath(root, workspace);
    const durable = await fs.readFile(file, "utf8");
    await fs.mkdir(`${file}.tmp`);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const response = await fetch(`${url.origin}/api/save`, {
        method: "POST", headers, body: JSON.stringify({ version: draft.version, reviewedHash: draft.hash }),
    });
    assert.equal(response.status, 500);
    const result = await response.json();
    assert.equal(result.error, "draft_persistence_failed");
    assert.match(result.message, /Profile saved/);
    assert.equal(result.state.text, draft.text);
    assert.equal(result.state.version, draft.version + 1);
    assert.equal(result.state.dirty, false);
    assert.equal(result.state.revision, digest(draft.text));
    assert.equal(result.state.generation.status, "pending");
    assert.deepEqual(JSON.parse(JSON.stringify(store.snapshot())), result.state);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), draft.text);
    assert.equal(await fs.readFile(path.join(root, result.state.backup), "utf8"), valid);
    assert.equal(await fs.readFile(file, "utf8"), durable);
    const otherOwner = await createStore(root, workspace);
    assert.equal(otherOwner.snapshot().version, draft.version);
    await assert.rejects(otherOwner.mutate("draft", { version: draft.version, text: valid }), { code: "draft_locked" });
    await assert.rejects(store.mutate("save", { version: result.state.version, reviewedHash: draft.hash }),
        { code: "draft_persistence_failed" });
    assert.deepEqual(JSON.parse(JSON.stringify(store.snapshot())), result.state);
    await fs.rmdir(`${file}.tmp`);
    const retry = await fetch(`${url.origin}/api/save`, {
        method: "POST", headers, body: JSON.stringify({ version: result.state.version, reviewedHash: draft.hash }),
    });
    assert.equal(retry.status, 200);
    const saved = await retry.json();
    assert.equal(saved.generation.status, "updated");
    assert.equal(saved.version, result.state.version + 1);
    assert.equal(saved.dirty, false);
    assert.equal((await createStore(root, workspace)).snapshot().version, saved.version);
    await assert.rejects(otherOwner.mutate("draft", { version: draft.version, text: valid }), { code: "draft_conflict" });
    await assert.rejects(fs.stat(`${file}.lock`), { code: "ENOENT" });
});

test("HTTP Save reports completed generation when its final draft persistence fails and recovers on retry", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "generated" });
    const file = draftPath(root, workspace);
    const rename = fs.rename;
    let obstruct = true;
    const hook = t.mock.method(fs.default, "rename", async (source, target) => {
        await rename(source, target);
        if (target === file && obstruct) {
            obstruct = false;
            await fs.mkdir(`${file}.tmp`);
        }
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const response = await fetch(`${url.origin}/api/save`, {
        method: "POST", headers, body: JSON.stringify({ version: draft.version, reviewedHash: draft.hash }),
    });
    assert.equal(response.status, 500);
    const result = await response.json();
    assert.equal(result.error, "draft_persistence_failed");
    assert.match(result.message, /Profile saved; AGENTS.md generation updated/);
    assert.equal(result.state.dirty, false);
    assert.equal(result.state.version, draft.version + 1);
    assert.equal(result.state.text, draft.text);
    assert.equal(result.state.generation.status, "updated");
    assert.deepEqual(JSON.parse(JSON.stringify(store.snapshot())), result.state);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), draft.text);
    assert.match(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), /# AGENTS.md — generated/);
    const durable = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(durable.text, draft.text);
    assert.equal(durable.baseText, draft.text);
    assert.equal(durable.version, result.state.version);
    assert.equal(durable.generation.status, "pending");
    const reopened = await createStore(root, workspace);
    assert.equal(reopened.snapshot().text, draft.text);
    await assert.rejects(reopened.mutate("draft", { version: durable.version, text: valid }), { code: "draft_locked" });
    await fs.rmdir(`${file}.tmp`);
    const retry = await store.mutate("save", { version: result.state.version, reviewedHash: draft.hash });
    assert.equal(retry.generation.status, "updated");
    assert.equal(retry.dirty, false);
    assert.equal(retry.version, result.state.version + 1);
    assert.equal((await createStore(root, workspace)).snapshot().generation.status, "updated");
    await assert.rejects(fs.stat(`${file}.lock`), { code: "ENOENT" });
});

test("restored drafts use the current template and suggestions without changing saved bytes", async t => {
    const profileText = `${valid}engagement_context:\n  old_field: "keep me" # preserve these bytes\n`;
    const savedBaseText = profileText.replace('"example"', '"older base"');
    const { root, workspace } = await fixture(t, profileText);
    await fs.mkdir(path.join(root, "docs"));

    const oldTemplate = template
        .replace('  solution_type: ""             # internal | customer | open-source | partner\n', "")
        .concat('\nengagement_context:\n  old_field: ""\n');
    const draftFile = path.join(workspace, `solution-profile-draft-${digest(root).slice(0, 20)}.json`);
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(draftFile, JSON.stringify({
        root,
        text: profileText,
        baseText: savedBaseText,
        revision: digest(savedBaseText),
        exists: true,
        version: 6,
        template: oldTemplate,
        suggestions: {
            "documentation.location": {
                value: "obsolete-docs/",
                source: "stale saved discovery",
                origin: "Discovered (confirm)",
            },
        },
    }));

    const store = await createStore(root, workspace);
    const snapshot = store.snapshot();
    assert.equal(snapshot.text, profileText);
    assert.equal(snapshot.dirty, true);
    assert.equal(snapshot.fields.find(field => field.key === "engagement_context.old_field").outOfTemplate, true);
    assert.equal(snapshot.fields.find(field => field.key === "solution_context.solution_type").kind, "missing");
    assert.equal(snapshot.fields.find(field => field.key === "documentation.location").suggestion.value, "docs/");
    assert.deepEqual(await store.disk(), {
        text: profileText,
        exists: true,
        revision: digest(profileText),
        conflict: true,
    });
    await assert.rejects(store.mutate("edit", {
        version: 5, keys: ["identity", "project_name"], value: "stale",
    }), { code: "draft_conflict" });
    await assert.rejects(store.mutate("save", { version: 6, reviewedHash: digest(profileText) }),
        { code: "conflict" });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), profileText);
    assert.equal(store.snapshot().text, profileText);
    assert.equal(store.snapshot().revision, digest(savedBaseText));
    assert.equal(store.snapshot().version, 6);
    assert.equal((await store.disk()).conflict, true);
    const persistedDraft = JSON.parse(await fs.readFile(draftFile, "utf8"));
    assert.equal(persistedDraft.text, profileText);
    assert.equal(persistedDraft.revision, digest(savedBaseText));
    assert.equal(persistedDraft.version, 6);
    await assert.rejects(store.mutate("save", { version: 6, reviewedHash: "stale" }),
        { code: "preview_changed" });
    const unchanged = await store.mutate("draft", { version: 6, text: profileText });
    assert.equal(unchanged.version, 7);
    assert.equal(unchanged.text, profileText);
    const compact = JSON.parse(await fs.readFile(draftFile, "utf8"));
    assert.equal(Object.hasOwn(compact, "template"), false);
    assert.equal(Object.hasOwn(compact, "suggestions"), false);
    assert.equal((await createStore(root, workspace)).snapshot().text, profileText);
});

test("explicit save requires exact preview and retains the prior file for recovery", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "saved" });
    await assert.rejects(store.mutate("save", { version: draft.version, reviewedHash: "stale" }), { code: "preview_changed" });
    const result = await store.mutate("save", { version: draft.version, reviewedHash: draft.hash });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), draft.text);
    assert.equal(await fs.readFile(path.join(root, result.backup), "utf8"), valid);
    assert.equal(result.dirty, false);
    assert.equal(result.generation.status, "updated");
    const agents = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    assert.match(agents, /# AGENTS.md — saved/);
    assert.match(agents, /Documentation.*docs\//);
});

test("generation failure preserves hand-maintained instructions and supports retry after ownership resolution", async t => {
    const { root, workspace } = await fixture(t);
    const owned = "# Team instructions\nKeep this file.\n";
    await fs.writeFile(path.join(root, "AGENTS.md"), owned);
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "after-save" });
    await assert.rejects(store.mutate("save", { version: draft.version, reviewedHash: draft.hash }),
        { code: "generation_failed" });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), draft.text);
    assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), owned);
    const reopened = await createStore(root, workspace);
    const failed = reopened.snapshot();
    assert.equal(failed.dirty, false);
    assert.equal(failed.generation.status, "failed");
    await fs.rename(path.join(root, "AGENTS.md"), path.join(root, "TEAM.md"));
    const result = await reopened.mutate("save", { version: failed.version, reviewedHash: failed.hash });
    assert.equal(result.generation.status, "updated");
    assert.match(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), /# AGENTS.md — after-save/);
    assert.equal(await fs.readFile(path.join(root, "TEAM.md"), "utf8"), owned);
});

test("regeneration replaces only generated files and retains their prior content", async t => {
    const { root, workspace } = await fixture(t);
    const canary = await commandCanary(root);
    const before = "<!-- GENERATED-BY: scripts/generate-agents-md.ps1 -->\n# Old generated file\n";
    await fs.writeFile(path.join(root, "AGENTS.md"), before);
    const store = await createStore(root, workspace);
    const draft = await store.mutate("draft", { version: 0,
        text: valid + `testing:\n  smoke:\n    command: ${JSON.stringify(canary.argv)}\n` });
    const result = await store.mutate("save", { version: draft.version, reviewedHash: draft.hash });
    assert.equal(result.generation.status, "updated");
    assert.equal(await fs.readFile(path.join(root, result.generation.backup), "utf8"), before);
    await assert.rejects(fs.stat(canary.marker), { code: "ENOENT" });
});

test("Save starts only the bundled generator from a private directory with checkout PATH entries removed", async t => {
    const { root, workspace } = await fixture(t);
    const canary = await commandCanary(root);
    const script = `
        import childProcess from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        const execute = childProcess.execFile;
        const calls = [];
        childProcess.execFile = function(command, args, options, callback) {
            calls.push({ command, args, cwd: options.cwd, searchPath: options.env.PATH,
                timeout: options.timeout, bashEnv: options.env.BASH_ENV, env: options.env.ENV });
            return execute(command, args, options, callback);
        };
        syncBuiltinESMExports();
        const { createStore } = await import(${JSON.stringify(storeModule)});
        const store = await createStore(${JSON.stringify(root)}, ${JSON.stringify(workspace)});
        const draft = await store.mutate("draft", { version: 0, text: ${JSON.stringify(valid + `testing:\n  smoke:\n    command: ${JSON.stringify(canary.argv)}\n`)} });
        const result = await store.mutate("save", { version: draft.version, reviewedHash: draft.hash });
        console.log(JSON.stringify({ calls, generation: result.generation }));`;
    const { stdout } = await execute(process.execPath, ["--input-type=module", "--eval", script], {
        cwd: root, env: { ...process.env, PATH: `${root}${path.delimiter}.${path.delimiter}${process.env.PATH}` },
        timeout: 45_000,
    });
    const result = JSON.parse(stdout);
    assert.equal(result.generation.status, "updated");
    assert.equal(result.calls.length, 1, "profile commands must not cross the process boundary");
    const [call] = result.calls;
    assert.ok(path.isAbsolute(call.command));
    assert.notEqual(path.dirname(call.command), root);
    assert.notEqual(call.cwd, root);
    assert.match(path.basename(call.cwd), /^profile-generation-/);
    assert.equal(call.searchPath.split(path.delimiter).includes(root), false);
    assert.equal(call.searchPath.split(path.delimiter).includes("."), false);
    assert.equal(call.timeout, 30_000);
    assert.equal(call.bashEnv, "");
    assert.equal(call.env, "");
    const generator = process.platform === "win32" ? "generate-agents-md.ps1" : "generate-agents-md.sh";
    assert.ok(call.args.includes(fileURLToPath(new URL(`../../../skills/solution-profile-interview/scripts/${generator}`, import.meta.url))));
    assert.ok(call.args.includes(root));
    assert.ok(call.args.includes(path.join(call.cwd, "profile.json")));
    assert.ok(call.args.includes(path.join(call.cwd, "AGENTS.md")));
    await assert.rejects(fs.stat(canary.marker), { code: "ENOENT" });
});

test("Windows generator ignores checkout-supplied pwsh.exe in cwd and PATH", { skip: process.platform !== "win32" }, async t => {
    const { root, workspace } = await fixture(t);
    const canary = await commandCanary(root);
    const shadow = path.join(root, "pwsh.exe");
    await fs.copyFile(process.execPath, shadow);
    await execute(shadow, [canary.script], { cwd: root });
    assert.equal(await fs.readFile(canary.marker, "utf8"), "executed");
    await fs.unlink(canary.marker);
    const script = `
        import { createStore } from ${JSON.stringify(storeModule)};
        const store = await createStore(${JSON.stringify(root)}, ${JSON.stringify(workspace)});
        const result = await store.mutate("save", { version: 0, reviewedHash: store.snapshot().hash });
        console.log(JSON.stringify(result.generation));`;
    const { stdout } = await execute(process.execPath, ["--input-type=module", "--eval", script], {
        cwd: root, env: { ...process.env, PATH: `${root};${process.env.PATH}` }, timeout: 45_000,
    });
    assert.equal(JSON.parse(stdout).status, "updated");
    await assert.rejects(fs.stat(canary.marker), { code: "ENOENT" });
});

test("generation fails closed when PATH offers no interpreter outside the checkout", async t => {
    const { root, workspace } = await fixture(t);
    await fs.writeFile(path.join(root, process.platform === "win32" ? "pwsh.exe" : "bash"), "not a trusted interpreter");
    const script = `
        import { createStore } from ${JSON.stringify(storeModule)};
        const store = await createStore(${JSON.stringify(root)}, ${JSON.stringify(workspace)});
        try { await store.mutate("save", { version: 0, reviewedHash: store.snapshot().hash }); }
        catch (error) { console.log(JSON.stringify({ error: error.code, message: error.message, state: store.snapshot() })); }`;
    const { stdout } = await execute(process.execPath, ["--input-type=module", "--eval", script], {
        cwd: root, env: { ...process.env, PATH: root }, timeout: 10_000,
    });
    const result = JSON.parse(stdout);
    assert.equal(result.error, "generation_failed");
    assert.match(result.message, /No generator interpreter is available outside the consumer checkout/);
    assert.equal(result.state.dirty, false);
    assert.equal(result.state.generation.status, "failed");
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    await assert.rejects(fs.stat(path.join(root, "AGENTS.md")), { code: "ENOENT" });
});

test("Unix bundled Python helpers ignore checkout json.py and PYTHONPATH", { skip: process.platform === "win32" }, async t => {
    const { root, workspace } = await fixture(t);
    const marker = path.join(root, "PYTHON_MODULE_EXECUTED");
    await fs.writeFile(path.join(root, "json.py"),
        `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("executed")\nraise RuntimeError("controlled module canary")\n`);
    const env = { ...process.env, PYTHONPATH: root };
    await assert.rejects(execute("python3", ["-c", "import json"], { cwd: root, env }),
        error => error.stderr.includes("controlled module canary"));
    assert.equal(await fs.readFile(marker, "utf8"), "executed");
    await fs.unlink(marker);
    const script = `
        import { createStore } from ${JSON.stringify(storeModule)};
        const store = await createStore(${JSON.stringify(root)}, ${JSON.stringify(workspace)});
        const result = await store.mutate("save", { version: 0, reviewedHash: store.snapshot().hash });
        console.log(JSON.stringify(result.generation));`;
    const { stdout } = await execute(process.execPath, ["--input-type=module", "--eval", script], { cwd: root, env, timeout: 45_000 });
    assert.equal(JSON.parse(stdout).status, "updated");
    await assert.rejects(fs.stat(marker), { code: "ENOENT" });
});

test("external edits block saving and preserve both disk and draft", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "draft" });
    const external = valid.replace('"example"', '"external"');
    await fs.writeFile(path.join(root, PROFILE), external);
    await assert.rejects(store.mutate("save", { version: draft.version, reviewedHash: draft.hash }), { code: "conflict" });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), external);
    assert.equal(store.snapshot().text, draft.text);
    assert.equal((await store.disk()).conflict, true);
});

test("simultaneous saves cannot silently overwrite one another", async t => {
    const { root } = await fixture(t);
    const a = valid.replace('"example"', '"A"'), b = valid.replace('"example"', '"B"');
    const results = await Promise.allSettled([
        saveProfile(root, a, digest(valid), template),
        saveProfile(root, b, digest(valid), template),
    ]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(results.filter(r => r.status === "rejected").length, 1);
    assert.ok([a, b].includes(await fs.readFile(path.join(root, PROFILE), "utf8")));
});

test("symbolic links and validation errors cannot be saved through the canvas", async t => {
    const { root } = await fixture(t);
    await assert.rejects(saveProfile(root, "identity: {}", digest(valid), template), { code: "validation_failed" });
    await fs.rename(path.join(root, PROFILE), path.join(root, "outside.yaml"));
    await fs.symlink(path.join(root, "outside.yaml"), path.join(root, PROFILE));
    await assert.rejects(loadProfile(root), { code: "unsafe_path" });
    assert.equal(await fs.readFile(path.join(root, "outside.yaml"), "utf8"), valid);
});

test("a linked configuration directory cannot redirect profile creation or saving", async t => {
    const { root } = await fixture(t, valid, "outside");
    const outside = path.join(root, "outside");
    await fs.symlink(outside, path.join(root, ".github"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(loadProfile(root), { code: "unsafe_path" });
    await assert.rejects(saveProfile(root, valid, digest(valid), template), { code: "unsafe_path" });
    assert.equal(await fs.readFile(path.join(outside, "solution-profile.yaml"), "utf8"), valid);
});

test("the public asset allowlist serves the exact relocated files without a capability", async t => {
    const server = await startServer(() => { throw new Error("Static requests must not load a draft."); });
    t.after(() => server.close());
    const { origin } = new URL(server.url);
    const assets = [
        ["/", "../ui/index.html", "text/html; charset=utf-8"],
        ["/ui/view.mjs", "../ui/view.mjs", "text/javascript; charset=utf-8"],
        ["/ui/profile-view-model.mjs", "../ui/profile-view-model.mjs", "text/javascript; charset=utf-8"],
        ["/ui/style.css", "../ui/style.css", "text/css; charset=utf-8"],
        ["/ui/controls.mjs", "../ui/controls.mjs", "text/javascript; charset=utf-8"],
        ["/ui/choice-control.mjs", "../ui/choice-control.mjs", "text/javascript; charset=utf-8"],
        ["/domain/commands.mjs", "../domain/commands.mjs", "text/javascript; charset=utf-8"],
        ["/services/api-client.mjs", "../services/api-client.mjs", "text/javascript; charset=utf-8"],
        ["/vendor/fluent.js", "../vendor/fluent.js", "text/javascript; charset=utf-8"],
        ["/vendor/monaco.js", "../vendor/monaco.js", "text/javascript; charset=utf-8"],
        ["/vendor/monaco-worker.js", "../vendor/monaco-worker.js", "text/javascript; charset=utf-8"],
        ["/vendor/monaco.css", "../vendor/monaco.css", "text/css; charset=utf-8"],
        ["/vendor/monaco-codicon.ttf", "../vendor/monaco-codicon.ttf", "font/ttf"],
    ];
    await Promise.all(assets.map(async ([route, file, type]) => {
        const response = await fetch(`${origin}${route}`);
        assert.equal(response.status, 200, route);
        assert.equal(response.headers.get("content-type"), type, route);
        assert.equal(response.headers.get("cache-control"), "no-store", route);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff", route);
        assert.equal(response.headers.get("referrer-policy"), "no-referrer", route);
        assert.equal(response.headers.get("content-security-policy"),
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; font-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'", route);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), await fs.readFile(new URL(file, import.meta.url)), route);
    }));
    assert.equal((await fetch(`${origin}/ui/view.mjs`, { headers: { Origin: "https://example.com" } })).status, 403);
    const foreignHostStatus = await new Promise((resolve, reject) => {
        const req = request(`${origin}/ui/view.mjs`, { headers: { Host: "example.com" } }, response => {
            response.resume();
            response.once("end", () => resolve(response.statusCode));
        });
        req.once("error", reject);
        req.end();
    });
    assert.equal(foreignHostStatus, 403);
});

test("the asset allowlist never exposes Node services, profile domain or unlisted files", async t => {
    const { root, workspace } = await fixture(t);
    const server = await startServer(await createStore(root, workspace));
    t.after(() => server.close());
    const url = new URL(server.url);
    const headers = { authorization: `Bearer ${url.hash.slice(1)}` };
    const privateRoutes = [
        "/extension.mjs", "/services/server.mjs", "/services/draft-store.mjs",
        "/services/profile-files.mjs", "/services/regenerate.mjs", "/domain/profile.mjs",
        "/domain/field-help.mjs", "/vendor/yaml.cjs", "/vendor/yaml.LICENSE",
        "/ui/index.html", "/ui/", "/vendor/", "/app.js", "/server.mjs", "/profile.mjs",
        "/ui/../services/profile-files.mjs", "/ui/%2e%2e/services/regenerate.mjs",
    ];
    await Promise.all(privateRoutes.map(async route => {
        assert.equal((await fetch(`${url.origin}${route}`)).status, 401, route);
        assert.equal((await fetch(`${url.origin}${route}`, { headers })).status, 404, route);
    }));
});

test("HTTP API requires a capability, rejects foreign origins and never executes command strings", async t => {
    const { root, workspace } = await fixture(t);
    const canary = await commandCanary(root);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const authorization = `Bearer ${url.hash.slice(1)}`;
    const headers = { authorization };
    const unauthorized = await fetch(`${url.origin}/api/state`);
    assert.equal(unauthorized.status, 401);
    const foreign = await fetch(`${url.origin}/api/state`, { headers: { ...headers, Origin: "https://example.com" } });
    assert.equal(foreign.status, 403);
    const response = await fetch(`${url.origin}/api/draft`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ version: 0, text: valid + `testing:\n  smoke:\n    command: ${JSON.stringify(canary.command)}\n` }),
    });
    assert.equal(response.status, 200);
    await assert.rejects(fs.stat(canary.marker), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
});

test("HTTP save failure reports the saved profile state without overwriting linked AGENTS.md", async t => {
    const { root, workspace } = await fixture(t);
    const owned = "# Team instructions\n";
    await fs.writeFile(path.join(root, "TEAM.md"), owned);
    await fs.symlink(path.join(root, "TEAM.md"), path.join(root, "AGENTS.md"));
    const store = await createStore(root, workspace);
    const draft = await store.mutate("edit", { version: 0, keys: ["identity", "project_name"], value: "kept" });
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const response = await fetch(`${url.origin}/api/save`, {
        method: "POST",
        headers: { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ version: draft.version, reviewedHash: draft.hash }),
    });
    assert.equal(response.status, 500);
    const result = await response.json();
    assert.equal(result.error, "generation_failed", result.message);
    assert.equal(result.state.dirty, false);
    assert.equal(result.state.generation.status, "failed");
    assert.match(result.message, /Profile saved/);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), draft.text);
    assert.equal(await fs.readFile(path.join(root, "TEAM.md"), "utf8"), owned);
});

test("pins survive reopen and discard without changing draft identity or profile files", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const before = store.snapshot();
    assert.deepEqual(await store.preferences(), { pinned: [] });
    assert.deepEqual(await store.savePreferences({ pinned: ["changes", "yaml", "changes"] }),
        { pinned: ["changes", "yaml"] });
    assert.deepEqual(store.snapshot(), before);
    await assert.rejects(fs.stat(path.join(root, "AGENTS.md")), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    const reopened = await createStore(root, workspace);
    await reopened.mutate("reload", { version: 0 });
    assert.deepEqual(await reopened.preferences(), { pinned: ["changes", "yaml"] });
    const otherRoot = path.join(root, "other");
    await fs.mkdir(otherRoot);
    assert.deepEqual(await (await createStore(otherRoot, workspace)).preferences(), { pinned: [] });
});

test("pin writes serialize and report persistence errors without losing saved preferences", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    await Promise.all([
        store.savePreferences({ pinned: ["yaml"] }),
        store.savePreferences({ pinned: ["changes"] }),
    ]);
    const temporary = path.join(workspace, `solution-profile-ui-${digest(root).slice(0, 20)}.json.tmp`);
    await fs.mkdir(temporary);
    await assert.rejects(store.savePreferences({ pinned: ["compare"] }));
    await fs.rmdir(temporary);
    assert.deepEqual(await store.preferences(), { pinned: ["changes"] });
    await store.savePreferences({ pinned: [] });
    assert.deepEqual(await store.preferences(), { pinned: [] });
});

test("invalid saved pins surface an error rather than silently resetting preferences", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    await store.savePreferences({ pinned: ["yaml"] });
    const file = path.join(workspace, `solution-profile-ui-${digest(root).slice(0, 20)}.json`);
    await fs.writeFile(file, '{"pinned": ["arbitrary-command"]}');
    await assert.rejects(store.preferences(), { code: "preferences_invalid" });
    await fs.writeFile(file, "{");
    await assert.rejects(store.preferences(), { code: "preferences_invalid" });
});

test("preference API keeps capability, origin, content type and action allowlist protections", async t => {
    const { root, workspace } = await fixture(t);
    const canary = await commandCanary(root);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const endpoint = `${url.origin}/api/preferences`;
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    assert.equal((await fetch(endpoint)).status, 401);
    assert.equal((await fetch(endpoint, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(endpoint, {
        method: "POST", headers: { ...headers, Origin: "https://example.com" }, body: "{}",
    })).status, 403);
    assert.equal((await fetch(endpoint, {
        method: "POST", headers: { ...headers, "Content-Type": "text/plain" }, body: "{}",
    })).status, 415);
    assert.equal((await fetch(endpoint, {
        method: "POST", headers, body: JSON.stringify({ pinned: [canary.command] }),
    })).status, 400);
    const response = await fetch(endpoint, {
        method: "POST", headers, body: JSON.stringify({ pinned: ["yaml", "yaml"] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { pinned: ["yaml"] });
    assert.deepEqual(await (await fetch(endpoint, { headers })).json(), { pinned: ["yaml"] });
    await assert.rejects(fs.stat(canary.marker), { code: "ENOENT" });
    assert.equal(store.snapshot().version, 0);
});

test("pin validation rejects unknown shapes and keeps Save permanently separate", () => {
    assert.throws(() => normalizePreferences(null), TypeError);
    assert.throws(() => normalizePreferences({ pinned: "yaml" }), TypeError);
    assert.throws(() => normalizePreferences({ pinned: [null] }), TypeError);
    assert.throws(() => normalizePreferences({ pinned: ["save"] }), TypeError);
    assert.throws(() => normalizePreferences({ pinned: ["yaml"], token: "not-a-preference" }), TypeError);
});

test("Save opens the review dialog; only confirming requires a reviewed, valid exact draft", () => {
    const state = { errors: [], dirty: true, hash: "current" };
    const context = { state, busy: false, yamlChanged: false, reviewedHash: null };
    assert.equal(unavailableReason("save", context), "");
    assert.equal(unavailableReason("save", { ...context, state: { ...state, errors: [{}] } }), "");
    assert.match(unavailableReason("save", { ...context, yamlChanged: true }), /Apply/);
    assert.match(unavailableReason("save", { ...context, pendingCustom: "documentation.platform" }), /documentation\.platform/);
    assert.match(unavailableReason("confirm-save", { ...context, pendingCustom: "documentation.platform", reviewedHash: "current" }), /documentation\.platform/);
    assert.match(unavailableReason("changes", { ...context, pendingCustom: "documentation.platform" }), /documentation\.platform/);
    assert.match(unavailableReason("confirm-save", context), /exact diff/);
    assert.equal(unavailableReason("confirm-save", { ...context, reviewedHash: "current" }), "");
    assert.match(unavailableReason("confirm-save", { ...context, reviewedHash: "old" }), /exact diff/);
    assert.match(unavailableReason("confirm-save", { ...context, reviewedHash: "current", yamlChanged: true }), /Apply/);
    assert.match(unavailableReason("confirm-save", { ...context, reviewedHash: "current", state: { ...state, errors: [{}] } }), /errors/);
    assert.match(unavailableReason("confirm-save", { ...context, reviewedHash: "current", busy: true }), /Wait/);
    assert.match(unavailableReason("apply-yaml", context), /no unapplied/);
    assert.equal(unavailableReason("apply-yaml", { ...context, yamlChanged: true }), "");
    assert.ok(commands.every(command => unavailableReason(command.id, { ...context, busy: true })));
    assert.ok(commands.every(command => unavailableReason(command.id, { ...context, state: undefined })));
    assert.match(unavailableReason("save", { ...context, state: { ...state, dirty: false } }), /matches/);
    assert.equal(unavailableReason("save", { ...context, reviewedHash: "current",
        state: { ...state, dirty: false, generation: { status: "failed" } } }), "");
});

test("Clean up unused fields is available only for out-of-template fields without unapplied YAML", () => {
    const context = { busy: false, yamlChanged: false, reviewedHash: null };
    const withUnused = { errors: [], fields: [{ key: "custom.old", outOfTemplate: true }] };
    assert.equal(unavailableReason("cleanup", { ...context, state: withUnused }), "");
    assert.match(unavailableReason("cleanup", { ...context, state: { errors: [], fields: [{ key: "identity.project_name", outOfTemplate: false }] } }), /No fields/);
    assert.match(unavailableReason("cleanup", { ...context, state: withUnused, yamlChanged: true }), /Apply/);
});

test("adding a language preserves existing entries, comments and all unrelated bytes", () => {
    const result = addPrimaryLanguage(valid, { name: " typescript ", version: " 5.6 " });
    const original = "    - { name: python } # language note\n";
    assert.equal(result, valid.replace(original, `${original}    - { name: "typescript", version: "5.6" }\n`));
    assert.deepEqual(parseProfile(result).getIn(["tech_stack", "primary_languages"]).toJSON(),
        [{ name: "python" }, { name: "typescript", version: "5.6" }]);
});

for (const [title, source] of [
    ["flow sequence", "[python, { name: go, version: '1.23' }] # retained"],
    ["flow sequence with trailing comma", "[python, # retained\n    ]"],
    ["empty sequence", "[] # retained"],
    ["implicit null", "# retained"],
    ["explicit null", "null # retained"],
]) test(`adding a custom language handles ${title} without interpreting user text as YAML`, () => {
    const text = `tech_stack:\n  primary_languages: ${source}\ncustom: { future_key: 42 }\n`;
    const result = addPrimaryLanguage(text, { name: "custom: [language]", version: "off" });
    const languages = parseProfile(result).getIn(["tech_stack", "primary_languages"]).toJSON();
    assert.deepEqual(languages.at(-1), { name: "custom: [language]", version: "off" });
    assert.ok(result.includes("# retained"));
    assert.ok(result.endsWith("custom: { future_key: 42 }\n"));
});

test("adding a language preserves CRLF and supports a list without a final newline", () => {
    const crlf = "tech_stack:\r\n  primary_languages:\r\n    - python # keep\r\n";
    assert.equal(addPrimaryLanguage(crlf, { name: "go", version: "" }),
        `${crlf}    - { name: "go" }\r\n`);
    const noNewline = "tech_stack:\n  primary_languages:\n    - python";
    assert.equal(addPrimaryLanguage(noNewline, { name: "go" }),
        `${noNewline}\n    - { name: "go" }\n`);
});

test("the language dialog rejects blank, multiline, nontext and duplicate entries", () => {
    assert.throws(() => addPrimaryLanguage(valid, { name: " " }), { code: "invalid_language" });
    assert.throws(() => addPrimaryLanguage(valid, { name: "go\ninjected: true" }), { code: "invalid_language" });
    assert.throws(() => addPrimaryLanguage(valid, { name: "go", version: 1.23 }), { code: "invalid_language" });
    assert.throws(() => addPrimaryLanguage(valid, { name: "go", version: "1\n2" }), { code: "invalid_language" });
    assert.throws(() => addPrimaryLanguage(valid, { name: " PYTHON " }), { code: "duplicate_language" });
    assert.throws(() => addPrimaryLanguage("tech_stack: { primary_languages: python }", { name: "go" }),
        { code: "invalid_language" });
    const versioned = addPrimaryLanguage(valid, { name: "python", version: "3.12" });
    assert.throws(() => addPrimaryLanguage(versioned, { name: "Python", version: "3.12" }), { code: "duplicate_language" });
});

test("adding a language mutates only the draft and keeps stale version and exact-review protections", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const before = store.snapshot();
    const draft = await store.mutate("add-language", { version: before.version, language: { name: "go", version: "1.23" } });
    assert.equal(draft.version, before.version + 1);
    assert.notEqual(draft.hash, before.hash);
    assert.equal(draft.dirty, true);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    await assert.rejects(fs.stat(path.join(root, "AGENTS.md")), { code: "ENOENT" });
    await assert.rejects(store.mutate("add-language", { version: before.version, language: { name: "rust" } }),
        { code: "draft_conflict" });
    await assert.rejects(store.mutate("save", { version: draft.version, reviewedHash: before.hash }),
        { code: "preview_changed" });
    await assert.rejects(store.mutate("add-language", { version: draft.version, language: { name: "go", version: "1.23" } }),
        { code: "duplicate_language" });
    assert.equal(store.snapshot().version, draft.version);
    assert.equal((await createStore(root, workspace)).snapshot().text, draft.text);
});

test("the add-language API validates input and shares existing authentication and origin checks", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const endpoint = `${url.origin}/api/add-language`;
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ version: 0, language: { name: "csharp", version: "net9.0" } });
    assert.equal((await fetch(endpoint, { method: "POST", body })).status, 401);
    assert.equal((await fetch(endpoint, {
        method: "POST", headers: { ...headers, Origin: "https://example.com" }, body,
    })).status, 403);
    assert.equal((await fetch(endpoint, {
        method: "POST", headers, body: JSON.stringify({ version: 0, language: { name: "" } }),
    })).status, 400);
    const response = await fetch(endpoint, { method: "POST", headers, body });
    assert.equal(response.status, 200);
    assert.deepEqual(parseProfile((await response.json()).text).getIn(["tech_stack", "primary_languages"]).toJSON().at(-1),
        { name: "csharp", version: "net9.0" });
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
});

test("adding an approved model preserves existing IDs, comments, line endings and unrelated bytes", () => {
    const text = `${valid}ai_copilot:\n  approved_models: # policy\n    - "model-a" # retain\n  active_agents: []\n`;
    const expected = text.replace('    - "model-a" # retain\n', '    - "model-a" # retain\n    - "provider/model-b"\n');
    assert.equal(addApprovedModel(text, " provider/model-b "), expected);
    assert.equal(addApprovedModel(text.replaceAll("\n", "\r\n"), "provider/model-b"), expected.replaceAll("\n", "\r\n"));
    const noNewline = 'ai_copilot:\n  approved_models:\n    - "model-a"';
    assert.equal(addApprovedModel(noNewline, "model-b"), `${noNewline}\n    - "model-b"\n`);
});

for (const [title, source] of [
    ["flow sequence", '["model-a"] # retain'],
    ["flow sequence with trailing comma", '["model-a", # retain\n  ]'],
    ["empty sequence", "[] # retain"],
    ["implicit null", "# retain"],
    ["explicit null", "null # retain"],
]) test(`adding a custom model handles ${title} without interpreting its ID as YAML`, () => {
    const text = `ai_copilot:\n  approved_models: ${source}\ncustom: { key: true }\n`;
    const result = addApprovedModel(text, "custom: [model]");
    assert.equal(parseProfile(result).getIn(["ai_copilot", "approved_models"]).toJSON().at(-1), "custom: [model]");
    assert.ok(result.includes("# retain"));
    assert.ok(result.endsWith("custom: { key: true }\n"));
});

test("approved-model input rejects blank, multiline, nontext, duplicates and malformed lists", () => {
    const text = `${valid}ai_copilot: { approved_models: ["model-a"] }\n`;
    assert.throws(() => addApprovedModel(text, " "), { code: "invalid_model" });
    assert.throws(() => addApprovedModel(text, "model\ninjected: true"), { code: "invalid_model" });
    assert.throws(() => addApprovedModel(text, 42), { code: "invalid_model" });
    assert.throws(() => addApprovedModel(text, " model-a "), { code: "duplicate_model" });
    assert.throws(() => addApprovedModel(valid, "model-b"), { code: "invalid_model" });
    assert.throws(() => addApprovedModel(text.replace('["model-a"]', "[42]"), "model-b"), { code: "invalid_model" });
    assert.throws(() => addApprovedModel(text.replace('["model-a"]', "model-a"), "model-b"), { code: "invalid_model" });
    assert.deepEqual(validateProfile(text.replace('["model-a"]', '["model-a", "model-a", 42]'), template).errors
        .filter(error => error.path === "ai_copilot.approved_models").map(error => error.message),
    ["Use nonempty, single-line model IDs.", "Remove duplicate model IDs."]);
});

test("adding an approved model persists only the draft and keeps version and exact-review protections", async t => {
    const text = `${valid}ai_copilot: { approved_models: ["model-a"] }\n`;
    const { root, workspace } = await fixture(t, text);
    const store = await createStore(root, workspace);
    const before = store.snapshot();
    const draft = await store.mutate("add-model", { version: before.version, model: "provider/model-b" });
    assert.deepEqual(draft.fields.find(field => field.key === "ai_copilot.approved_models").items, ["model-a", "provider/model-b"]);
    assert.equal(draft.dirty, true);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
    await assert.rejects(fs.stat(path.join(root, "AGENTS.md")), { code: "ENOENT" });
    await assert.rejects(store.mutate("add-model", { version: before.version, model: "model-c" }), { code: "draft_conflict" });
    await assert.rejects(store.mutate("add-model", { version: draft.version, model: "model-a" }), { code: "duplicate_model" });
    await assert.rejects(store.mutate("save", { version: draft.version, reviewedHash: before.hash }), { code: "preview_changed" });
    assert.equal(store.snapshot().version, draft.version);
    assert.equal((await createStore(root, workspace)).snapshot().text, draft.text);
});

test("the approved-model API enforces authentication, origin, content type and model validation", async t => {
    const text = `${valid}ai_copilot: { approved_models: [] }\n`;
    const { root, workspace } = await fixture(t, text);
    const store = await createStore(root, workspace);
    const server = await startServer(store);
    t.after(() => server.close());
    const url = new URL(server.url);
    const endpoint = `${url.origin}/api/add-model`;
    const headers = { authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ version: 0, model: "provider/model-b" });
    assert.equal((await fetch(endpoint, { method: "POST", body })).status, 401);
    assert.equal((await fetch(endpoint, { method: "POST", headers: { ...headers, Origin: "https://example.com" }, body })).status, 403);
    assert.equal((await fetch(endpoint, { method: "POST", headers: { ...headers, "Content-Type": "text/plain" }, body })).status, 415);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ version: 0, model: "" }) })).status, 400);
    const response = await fetch(endpoint, { method: "POST", headers, body });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).fields.find(field => field.key === "ai_copilot.approved_models").items, ["provider/model-b"]);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), text);
});

test("model discovery is authenticated, read-only and exposes only selectable model IDs and names", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    let calls = 0;
    const server = await startServer(store, { listModels: async () => {
        calls++;
        return { list: [
            { id: "model-a", name: "Model A", billing: { multiplier: 1 } },
            { id: "provider/model-b", name: "Provider Model B" },
            { id: "model-a", name: "Model A" },
            { id: "disabled-model", name: "Disabled", policy: { state: "disabled" } },
        ], quotaSnapshots: { premium: {} } };
    } });
    t.after(() => server.close());
    const url = new URL(server.url);
    const headers = { authorization: `Bearer ${url.hash.slice(1)}` };
    const endpoint = `${url.origin}/api/models`;
    const before = store.snapshot();
    assert.equal((await fetch(endpoint)).status, 401);
    assert.equal((await fetch(endpoint, { headers: { ...headers, Origin: "https://example.com" } })).status, 403);
    assert.equal(calls, 0);
    const response = await fetch(endpoint, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { models: [
        { id: "model-a", name: "Model A" }, { id: "provider/model-b", name: "Provider Model B" },
    ] });
    assert.equal(calls, 1);
    assert.equal(store.snapshot().version, before.version);
    assert.equal(store.snapshot().hash, before.hash);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    await assert.rejects(fs.stat(path.join(root, "AGENTS.md")), { code: "ENOENT" });
});

for (const [title, listModels, status, code] of [
    ["unsupported host", undefined, 503, "model_discovery_unavailable"],
    ["host failure", async () => { throw new Error("Catalog request failed"); }, 502, "model_discovery_failed"],
    ["malformed catalog", async () => ({ models: [] }), 502, "model_discovery_failed"],
    ["invalid model entry", async () => ({ list: [{ name: "No ID" }] }), 502, "model_discovery_failed"],
]) test(`model discovery reports ${title} explicitly without blocking custom input`, async t => {
    const { root, workspace } = await fixture(t);
    const server = await startServer(await createStore(root, workspace), { listModels });
    t.after(() => server.close());
    const url = new URL(server.url);
    const response = await fetch(`${url.origin}/api/models`, { headers: { authorization: `Bearer ${url.hash.slice(1)}` } });
    assert.equal(response.status, status);
    const result = await response.json();
    assert.equal(result.error, code);
    assert.match(result.message, /custom model ID/);
});

const gates = `quality_gates:
  test_bar:
    lint: "npm run lint"   # keep
    coverage_threshold_percent: 0   # retired
                                    # continuation
    unit_test: "npm test"
`;

test("cleanup removes only out-of-template fields with their comments and keeps every other byte", () => {
    const keys = [["quality_gates", "test_bar", "coverage_threshold_percent"]];
    const expected = `quality_gates:
  test_bar:
    lint: "npm run lint"   # keep
    unit_test: "npm test"
`;
    assert.equal(removeOutOfTemplate(gates, template, keys), expected);
    assert.equal(removeOutOfTemplate(gates.replace(/\n/g, "\r\n"), template, keys), expected.replace(/\n/g, "\r\n"));
    assert.equal(removeOutOfTemplate(valid, template, [["custom", "future_key"]]), valid.replace("custom: { future_key: 42 }\n", ""));
});

test("cleanup refuses template fields, model tier entries, emptied parents and flow mappings", () => {
    assert.throws(() => removeOutOfTemplate(gates, template, [["quality_gates", "test_bar", "lint"]]), { code: "invalid_field" });
    assert.throws(() => removeOutOfTemplate(gates, template, []), { code: "invalid_field" });
    const tiers = "cost_envelope:\n  model_tiers:\n    heavy: x\n";
    assert.equal(describeFields(tiers, tiers, template).some(f => f.outOfTemplate), false);
    assert.throws(() => removeOutOfTemplate(tiers, template, [["cost_envelope", "model_tiers", "heavy"]]), { code: "invalid_field" });
    const only = "quality_gates:\n  test_bar:\n    coverage_threshold_percent: 0\n";
    assert.throws(() => removeOutOfTemplate(only, template, [["quality_gates", "test_bar", "coverage_threshold_percent"]]),
        { code: "manual_edit" });
    const flow = "quality_gates:\n  test_bar: { lint: x, coverage_threshold_percent: 0 }\n";
    assert.throws(() => removeOutOfTemplate(flow, template, [["quality_gates", "test_bar", "coverage_threshold_percent"]]),
        { code: "manual_edit" });
});

test("cleanup rejects overlapping parent and child selections without changing the source", () => {
    const text = `${valid}future:\n  branch:\n    leaf: keep\n`;
    const original = text;

    assert.throws(() => removeOutOfTemplate(text, template, [
        ["future", "branch"],
        ["future", "branch", "leaf"],
    ]), { code: "invalid_field" });
    assert.equal(text, original);
});

test("missing template fields are listed and added in template order with their comments", () => {
    const text = `code_localisation:
  backend: "auto"   # mine
  max_results: 20
`;
    const missing = describeFields(text, text, template).filter(f => f.kind === "missing").map(f => f.key);
    assert.ok(missing.includes("code_localisation.embedding_model"));
    assert.ok(missing.includes("identity.project_name"));
    const added = addTemplateField(text, template, ["code_localisation", "embedding_model"]);
    const lines = added.split("\n");
    assert.match(lines[2], /^  embedding_model: "" +# e\.g\./);
    assert.equal(lines.slice(0, 2).join("\n") + "\n" + lines.slice(3).join("\n"), text);
    assert.match(addTemplateField(text.replace(/\n/g, "\r\n"), template, ["code_localisation", "embedding_model"]),
        /^code_localisation:\r\n  backend: "auto"   # mine\r\n  embedding_model: ""[^\n]*\r\n  max_results: 20\r\n$/);
    assert.throws(() => addTemplateField(text, template, ["code_localisation", "backend"]), { code: "invalid_field" });
    assert.throws(() => addTemplateField(text, template, ["code_localisation", "nope"]), { code: "invalid_field" });
});

test("cleanup and add-field mutate only the session draft", async t => {
    const { root, workspace } = await fixture(t);
    const store = await createStore(root, workspace);
    const before = store.snapshot();
    const cleaned = await store.mutate("remove-fields", { version: before.version, keys: [["custom", "future_key"]] });
    assert.equal(cleaned.text, valid.replace("custom: { future_key: 42 }\n", ""));
    const added = await store.mutate("add-field", { version: cleaned.version, keys: ["code_localisation", "max_results"] });
    assert.equal(parseProfile(added.text).getIn(["code_localisation", "max_results"]), 20);
    assert.equal(await fs.readFile(path.join(root, PROFILE), "utf8"), valid);
    await assert.rejects(store.mutate("add-field", { version: before.version, keys: ["code_localisation"] }), { code: "draft_conflict" });
});

const commandProfile = `quality_gates:
  test_bar:
    lint:
      command: "npm run lint" # keep
      enabled: true
    unit_test:
      command: [dotnet, test]
testing:
  smoke:
    command:
      - npm
      - "3030"
    url: "http://localhost:3030/"
`;
const lintKeys = ["quality_gates", "test_bar", "lint", "command"];
const smokeKeys = ["testing", "smoke", "command"];

test("setCommand keeps each command form and every byte outside the edited value", () => {
    const string = setCommand(commandProfile, lintKeys, { executable: "npx", args: ["eslint", "."] });
    assert.equal(string, commandProfile.replace('"npm run lint"', '"npx eslint ."'));

    const flow = setCommand(commandProfile, ["quality_gates", "test_bar", "unit_test", "command"],
        { executable: "dotnet", args: ["test", "--no-build"] });
    assert.equal(flow, commandProfile.replace("[dotnet, test]", "[dotnet, test, --no-build]"));

    const block = setCommand(commandProfile, smokeKeys, { executable: "npm", args: ["run", "start", "--port", "3030"] });
    assert.equal(block, commandProfile.replace('      - npm\n      - "3030"\n',
        '      - npm\n      - run\n      - start\n      - --port\n      - "3030"\n'));
    assert.deepEqual(parseProfile(block).toJS().testing.smoke.command, ["npm", "run", "start", "--port", "3030"]);
});

test("setCommand writes a list when an argument contains whitespace and rejects invalid input", () => {
    const next = setCommand(commandProfile, lintKeys, { executable: "python", args: ["-c", "print(1) # x"] });
    assert.deepEqual(parseProfile(next).toJS().quality_gates.test_bar.lint.command, ["python", "-c", "print(1) # x"]);
    assert.match(next, /# keep/);
    const comma = setCommand(commandProfile, ["quality_gates", "test_bar", "unit_test", "command"],
        { executable: "dotnet", args: ["test", "a,b"] });
    assert.deepEqual(parseProfile(comma).toJS().quality_gates.test_bar.unit_test.command, ["dotnet", "test", "a,b"]);
    assert.throws(() => setCommand(commandProfile, ["testing", "smoke", "url"], { executable: "npm", args: [] }),
        { code: "invalid_field" });
    for (const command of [{ executable: " ", args: [] }, { executable: "npm run", args: [] },
        { executable: "npm", args: [""] }, { executable: "npm", args: ["a\nb"] }, { executable: "npm", args: [1] }])
        assert.throws(() => setCommand(commandProfile, lintKeys, command), { code: "invalid_command" });
});

test("command fields expose argv for the command editor", () => {
    const fields = describeFields(commandProfile, commandProfile, template, true);
    assert.deepEqual(fields.find(f => f.key === lintKeys.join(".")).argv, ["npm", "run", "lint"]);
    assert.deepEqual(fields.find(f => f.key === smokeKeys.join(".")).argv, ["npm", "3030"]);
    assert.equal(fields.find(f => f.key === "testing.smoke.url").command, undefined);
});
