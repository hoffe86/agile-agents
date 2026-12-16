import { test } from "node:test";
import assert from "node:assert/strict";
import { createProfileViewModel } from "../ui/profile-view-model.mjs";
import { createApiClient } from "../services/api-client.mjs";

const snapshot = overrides => ({
    text: "original", hash: "original-hash", version: 1, dirty: true,
    errors: [], warnings: [], fields: [], ...overrides,
});

test("the DOM-free ViewModel loads and edits through its service while preserving request ordering", async () => {
    const calls = [];
    const initial = snapshot();
    const updated = snapshot({ text: "edited", hash: "edited-hash", version: 2 });
    const vm = createProfileViewModel(async (route, input) => {
        calls.push({ route, input });
        return route === "state" ? initial : updated;
    });
    await vm.load();
    vm.review(true);
    vm.setPendingChoice("documentation.platform", "custom", false);
    let release;
    vm.onChange = phase => phase === "busy" ? new Promise(resolve => { release = resolve; }) : undefined;
    const editing = vm.act("edit", { keys: ["documentation", "platform"], value: "custom" });
    assert.equal(vm.busy, true);
    assert.equal(await vm.act("reload"), undefined, "a second mutation cannot pass the busy guard");
    assert.equal(calls.length, 1, "the View must finish its native focus transition before the request");
    release();
    assert.equal(await editing, true);
    assert.deepEqual(calls[1], {
        route: "edit", input: { version: 1, keys: ["documentation", "platform"], value: "custom" },
    });
    assert.equal(vm.state, updated);
    assert.equal(vm.busy, false);
    assert.equal(vm.reviewedHash, null);
    assert.equal(vm.pendingChoices.size, 0);
    assert.equal(vm.message, "Session draft updated. Profile file is unchanged.");
});

test("unapplied YAML and unreviewed saves are blocked before reaching the service", async () => {
    const vm = createProfileViewModel(() => assert.fail("blocked operations must not call the service"));
    vm.state = snapshot();
    vm.setYamlText("unapplied");
    assert.equal(await vm.act("edit", { keys: ["identity", "codename"], value: "new" }), false);
    assert.match(vm.error, /Apply your YAML edits/);
    vm.setYamlText(vm.state.text);
    assert.equal(await vm.act("save", { reviewedHash: vm.state.hash }), false);
    assert.equal(vm.state.text, "original");
    assert.equal(vm.busy, false);
});

test("rejected edits adopt the server snapshot without losing pending custom input or claiming success", async () => {
    const current = snapshot({ text: "another owner", hash: "current-hash", version: 2 });
    const vm = createProfileViewModel(async () => {
        throw Object.assign(new Error("Another panel updated this draft."), { state: current });
    });
    vm.state = snapshot();
    vm.setPendingChoice("documentation.platform", "my platform", false);
    assert.equal(await vm.act("edit", { keys: ["documentation", "platform"], value: "my platform" }), false);
    assert.equal(vm.state, current);
    assert.equal(vm.pendingChoices.get("documentation.platform").value, "my platform");
    assert.equal(vm.message, "");
    assert.match(vm.error, /Another panel/);
    assert.equal(vm.busy, false);
});

test("partial Save preserves the returned saved state and storage error without reporting completion", async () => {
    const saved = snapshot({ dirty: false, generation: { status: "updated" }, version: 2 });
    const vm = createProfileViewModel(async () => {
        throw Object.assign(new Error("Profile saved, but draft storage failed."), { state: saved });
    });
    vm.state = snapshot();
    vm.review(true);
    assert.equal(await vm.act("save", { reviewedHash: vm.reviewedHash }), false);
    assert.equal(vm.state, saved);
    assert.equal(vm.message, "");
    assert.match(vm.error, /draft storage failed/);
    assert.equal(vm.busy, false);
});

test("reloading a shared draft clears unapplied choices and approval only after a successful read", async () => {
    const current = snapshot({ text: "shared", hash: "shared-hash", version: 2 });
    const vm = createProfileViewModel(async () => current);
    vm.state = snapshot();
    vm.review(true);
    vm.setYamlText("unapplied");
    vm.setPendingChoice("documentation.platform", "custom", false);
    await vm.reloadView();
    assert.equal(vm.state, current);
    assert.equal(vm.pendingChoices.size, 0);
    assert.equal(vm.yamlChanged, false);
    assert.equal(vm.reviewedHash, null);
    assert.equal(vm.busy, false);
});

test("failed preference writes preserve acknowledged pins and expose the error", async () => {
    const vm = createProfileViewModel(async () => { throw new Error("storage unavailable"); });
    vm.pinned = ["yaml"];
    await vm.togglePin("compare");
    assert.deepEqual(vm.pinned, ["yaml"]);
    assert.equal(vm.error, "storage unavailable");
    assert.equal(vm.preferencesBusy, false);
});

test("the item editor validates pending input and applies only selected changes at its opening revision", async () => {
    const calls = [];
    const vm = createProfileViewModel(async (route, input) => {
        calls.push({ route, input });
        return snapshot({ version: 3 });
    });
    vm.state = snapshot();
    vm.beginItems({ keys: ["tech_stack", "frameworks"], items: ["one", "two"] });
    assert.equal(vm.addItem("two"), false);
    assert.equal(vm.addItem("line\nbreak"), false);
    vm.itemEntries.splice(0, 1);
    assert.equal(vm.addItem(" three "), true);
    assert.equal(await vm.applyItems("not added"), false);
    assert.equal(calls.length, 0);
    vm.state = snapshot({ version: 2 });
    assert.equal(await vm.applyItems(""), true);
    assert.deepEqual(calls, [{
        route: "edit-items",
        input: { version: 1, keys: ["tech_stack", "frameworks"], removedIndices: [0], items: ["three"] },
    }]);
});

test("the API client sends capability-authenticated JSON and preserves server recovery state", async () => {
    const calls = [];
    const saved = snapshot({ dirty: false });
    const request = createApiClient("test-capability", async (url, options) => {
        calls.push({ url, options });
        return { ok: false, json: async () => ({ message: "storage failed", state: saved }) };
    });
    await assert.rejects(request("save", { version: 1, reviewedHash: "exact-hash" }), error => {
        assert.equal(error.state, saved);
        assert.equal(error.message, "storage failed");
        return true;
    });
    assert.equal(calls[0].url, "/api/save");
    assert.equal(calls[0].options.method, "POST");
    assert.equal(calls[0].options.headers.Authorization, "Bearer test-capability");
    assert.equal(calls[0].options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0].options.body), { version: 1, reviewedHash: "exact-hash" });
    assert.ok(calls[0].options.signal instanceof AbortSignal);
});
