import { unavailableReason } from "../domain/commands.mjs";

export function createProfileViewModel(request) {
    const vm = {
        state: undefined,
        busy: false,
        yamlChanged: false,
        reviewedHash: null,
        pendingChoices: new Map(),
        pinned: [],
        preferencesBusy: false,
        itemsField: undefined,
        itemsVersion: undefined,
        itemEntries: [],
        itemsError: "",
        message: "",
        error: "",
        onChange() {},
        context() {
            return {
                state: vm.state, busy: vm.busy, yamlChanged: vm.yamlChanged,
                reviewedHash: vm.reviewedHash, pendingCustom: vm.pendingChoices.keys().next().value,
            };
        },
        reason(id) { return unavailableReason(id, vm.context()); },
        setYamlText(text) {
            vm.yamlChanged = text !== vm.state.text;
            vm.review(false);
        },
        review(checked) {
            vm.reviewedHash = checked ? vm.state.hash : null;
            vm.onChange("controls");
        },
        setPendingChoice(key, value, invalid) {
            vm.pendingChoices.set(key, { value, invalid });
            vm.review(false);
        },
        beginItems(field) {
            vm.itemsField = field;
            vm.itemsVersion = vm.state.version;
            vm.itemEntries = field.items.map((value, index) => ({ value, index }));
            vm.itemsError = "";
        },
        addItem(input) {
            const value = input.trim();
            vm.itemsError = !value || /[\x00-\x1f\x7f]/.test(input) ? "Enter a nonempty, single-line item."
                : vm.itemEntries.some(entry => entry.value === value) ? "This item is already in the list." : "";
            if (vm.itemsError) return false;
            vm.itemEntries.push({ value });
            return true;
        },
        async applyItems(input) {
            if (input.trim()) {
                vm.itemsError = "Add the typed item with + before applying.";
                return false;
            }
            const kept = new Set(vm.itemEntries.map(entry => entry.index));
            const removedIndices = vm.itemsField.items.map((_, index) => index).filter(index => !kept.has(index));
            const items = vm.itemEntries.filter(entry => entry.index === undefined).map(entry => entry.value);
            if (!removedIndices.length && !items.length) return true;
            const updated = await vm.act("edit-items", {
                keys: vm.itemsField.keys, removedIndices, items, version: vm.itemsVersion,
            });
            if (!updated) vm.itemsError = vm.error;
            return updated;
        },
        async load() {
            vm.state = await request("state");
            vm.onChange("state");
        },
        async act(operation, data = {}) {
            if (vm.busy) return;
            const reason = operation === "save" ? vm.reason("confirm-save")
                : vm.yamlChanged && ["edit", "add-language", "add-model", "add-items", "edit-items", "set-command", "add-field", "remove-fields"].includes(operation)
                    ? "Apply your YAML edits to the draft before changing structured fields." : null;
            if (reason) {
                vm.error = reason;
                vm.onChange("controls");
                return false;
            }
            vm.busy = true;
            if (operation !== "save") vm.reviewedHash = null;
            vm.error = "";
            await vm.onChange("busy", operation);
            try {
                const next = await request(operation, { version: vm.state.version, ...data });
                if (next.hash !== vm.state.hash) vm.reviewedHash = null;
                vm.state = next;
                vm.yamlChanged = false;
                if (operation === "edit") vm.pendingChoices.delete(data.keys.join("."));
                if (operation === "reload") vm.pendingChoices.clear();
                vm.message = operation === "save"
                    ? `Profile saved and AGENTS.md regenerated.${next.backup ? ` Previous profile retained at ${next.backup}.` : ""}${next.generation?.backup ? ` Previous AGENTS.md retained at ${next.generation.backup}.` : ""}`
                    : operation === "reload" ? "Draft discarded; loaded current disk content."
                    : "Session draft updated. Profile file is unchanged.";
                vm.onChange("state");
                return true;
            } catch (error) {
                if (error.state) { vm.state = error.state; vm.yamlChanged = false; }
                vm.message = "";
                vm.error = error.message;
                vm.onChange(error.state ? "state" : "controls");
                return false;
            } finally {
                vm.busy = false;
                vm.onChange("idle");
            }
        },
        async reloadView() {
            if (vm.busy) return;
            vm.busy = true;
            vm.onChange("controls");
            try {
                vm.state = await request("state");
                vm.yamlChanged = false;
                vm.reviewedHash = null;
                vm.pendingChoices.clear();
                vm.error = "";
                vm.onChange("state");
            } catch (error) {
                vm.error = error.message;
            } finally {
                vm.busy = false;
                vm.onChange("controls");
            }
        },
        async compareDisk() {
            if (vm.busy) return;
            vm.busy = true;
            vm.onChange("controls");
            try {
                const disk = await request("disk");
                vm.message = disk.conflict ? "Disk changed since this draft began. Save will refuse to overwrite it." : "Disk still matches the draft's base.";
                return disk;
            } catch (error) {
                vm.error = error.message;
            } finally {
                vm.busy = false;
                vm.onChange("controls");
            }
        },
        async loadPins() {
            vm.pinned = (await request("preferences")).pinned;
            vm.onChange("pins");
        },
        async togglePin(id) {
            if (vm.preferencesBusy) return;
            vm.preferencesBusy = true;
            vm.error = "";
            vm.onChange("controls");
            try {
                const pinned = vm.pinned.includes(id) ? vm.pinned.filter(value => value !== id) : [...vm.pinned, id];
                vm.pinned = (await request("preferences", { pinned })).pinned;
                vm.message = "Toolbar pins saved for this workspace and session.";
                vm.onChange("pins");
            } catch (error) {
                vm.error = error.message;
            } finally {
                vm.preferencesBusy = false;
                vm.onChange("controls");
            }
        },
        async listModels() { return (await request("models")).models; },
    };
    return vm;
}
