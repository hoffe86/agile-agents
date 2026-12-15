export function createControl(document, tag) {
    const control = document.createElement({
        button: "fluent-button",
        input: "fluent-text-input",
        textarea: "fluent-textarea",
        checkbox: "fluent-checkbox",
    }[tag] ?? tag);
    if (tag === "input") control.setAttribute("value", "");
    return control;
}
