export const commands = [
    { id: "form", label: "Fields", group: "Views", view: true },
    { id: "yaml", label: "YAML", group: "Views", view: true },
    { id: "changes", label: "Review changes", group: "Views", view: true },
    { id: "apply-yaml", label: "Apply YAML to draft", group: "Draft" },
    { id: "save", label: "Save profile", group: "Draft" },
    { id: "compare", label: "Compare with disk", group: "Disk and recovery" },
    { id: "reload-view", label: "Reload view", group: "Disk and recovery" },
    { id: "discard", label: "Discard draft and reload disk", group: "Disk and recovery", danger: true },
];

export function unavailableReason(id, { state, busy, yamlChanged, reviewedHash }) {
    if (!state) return "Wait for the profile to load.";
    if (busy) return "Wait for the current operation to finish.";
    if (id === "apply-yaml") return yamlChanged ? "" : "There are no unapplied YAML edits.";
    if (id !== "save") return "";
    if (yamlChanged) return "Apply your YAML edits to the draft first.";
    if (state.errors.length) return "Resolve configuration errors before saving.";
    if (!state.dirty && !["failed", "pending"].includes(state.generation?.status))
        return "Profile matches the saved snapshot.";
    if (reviewedHash !== state.hash) return "Review the exact diff and approve it to enable Save.";
    return "";
}

export function normalizePreferences(input) {
    const allowed = commands.filter(command => command.id !== "save").map(command => command.id);
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).length !== 1 || !Array.isArray(input.pinned) ||
        input.pinned.length > allowed.length || input.pinned.some(id => !allowed.includes(id)))
        throw new TypeError("Preferences must contain only pinned canvas action IDs; Save is always visible.");
    return { pinned: [...new Set(input.pinned)] };
}
