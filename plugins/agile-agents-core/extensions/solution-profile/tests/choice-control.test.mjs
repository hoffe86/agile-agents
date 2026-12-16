import { test } from "node:test";
import assert from "node:assert/strict";
import { createChoiceControl } from "../ui/choice-control.mjs";

function fixture(value = "") {
    const document = {
        createElement(tag) {
            return {
                tag, children: [], events: {},
                append(...children) { this.children.push(...children); },
                addEventListener(name, callback) { this.events[name] = callback; },
                setAttribute(name, value) { this[name] = value; },
                removeAttribute(name) { delete this[name]; },
                focus() { this.focused = true; },
            };
        },
    };
    const changes = [];
    const control = createChoiceControl({
        document, id: "field", label: "format", value, choices: ["madr", "nygard", "none"],
        onChange: next => changes.push(next),
    });
    return { ...control, changes };
}

test("choosing a predefined value updates the draft without showing custom input", () => {
    const { select, custom, changes } = fixture("madr");
    assert.equal(select.value, "madr");
    assert.equal(custom.hidden, true);
    select.value = "nygard";
    select.events.change();
    assert.deepEqual(changes, ["nygard"]);
    assert.equal(custom.hidden, true);
});

test("choosing custom reveals a labelled input and saves only the entered value", () => {
    const { select, custom, input, changes } = fixture("madr");
    select.value = "__custom__";
    select.events.change();
    assert.equal(custom.hidden, false);
    assert.equal(input.focused, true);
    assert.equal(custom.children[0].htmlFor, input.id);
    assert.deepEqual(changes, []);
    input.value = "my format";
    input.events.change();
    assert.deepEqual(changes, ["my format"]);
});

test("existing custom and legacy marker values are displayed without changing them", () => {
    for (const value of ["my format", "custom"]) {
        const { select, custom, input, changes } = fixture(value);
        assert.equal(select.value, "__custom__");
        assert.equal(custom.hidden, false);
        assert.equal(input.value, value);
        assert.deepEqual(changes, []);
    }
});

test("invalid custom values leave the draft unchanged and show an accessible error", () => {
    const { select, custom, input, changes } = fixture("madr");
    select.value = "__custom__";
    select.events.change();
    input.value = "  ";
    input.events.change();
    assert.deepEqual(changes, []);
    assert.equal(input["aria-invalid"], "true");
    const error = custom.children.find(child => child.id === input["aria-errormessage"]);
    assert.ok(error, "the input must reference its error");
    assert.equal(error.role, "alert");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /nonempty, single-line custom value/i);
    input.value = "bad\tvalue";
    input.events.change();
    assert.deepEqual(changes, []);
    input.value = "  my format  ";
    input.events.change();
    assert.deepEqual(changes, ["my format"]);
    assert.equal(error.hidden, true);
    assert.equal(input["aria-invalid"], undefined);
    assert.equal(input["aria-errormessage"], undefined);
});

for (const [description, character] of [
    ["C1 control", "\u0085"],
    ["Unicode line separator", "\u2028"],
    ["Unicode paragraph separator", "\u2029"],
]) {
    test(`custom input rejects a ${description} through the accessible error`, () => {
        const { custom, input, changes } = fixture("madr");
        input.value = `before${character}after`;
        input.events.change();
        assert.deepEqual(changes, []);
        assert.equal(input["aria-invalid"], "true");
        const error = custom.children.find(child => child.id === input["aria-errormessage"]);
        assert.ok(error);
        assert.equal(error.hidden, false);
        assert.match(error.textContent, /single-line custom value/i);
    });
}
