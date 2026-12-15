export function createControl(document, tag) {
    return document.createElement({
        button: "fluent-button",
        input: "fluent-text-input",
        textarea: "fluent-textarea",
        checkbox: "fluent-checkbox",
    }[tag] ?? tag);
}
