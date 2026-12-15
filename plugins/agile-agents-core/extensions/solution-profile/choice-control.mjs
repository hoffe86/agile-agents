export function createChoiceControl({ document, createElement = tag => document.createElement(tag), id, label, value, choices, pending, onPending = () => {}, onChange }) {
    const select = document.createElement("select");
    const custom = document.createElement("div");
    const customLabel = document.createElement("label");
    const input = createElement("input");
    const error = document.createElement("p");
    const current = value ?? "";
    const isCustom = !!pending || (current !== "" && !choices.includes(current));

    select.className = "choice-select";
    for (const [optionValue, text] of [
        ["", "Choose a value"],
        ...choices.map(choice => [choice, choice]),
        ["__custom__", "Custom…"],
    ]) {
        const option = document.createElement("option");
        option.value = optionValue;
        option.textContent = text;
        select.append(option);
    }
    select.value = isCustom ? "__custom__" : current;
    custom.hidden = !isCustom;
    customLabel.htmlFor = `${id}-custom`;
    customLabel.textContent = `Custom ${label}`;
    input.id = `${id}-custom`;
    input.className = "choice-input";
    input.type = "text";
    input.autocomplete = "off";
    input.value = pending?.value ?? (isCustom ? current : "");
    error.id = `${id}-custom-error`;
    error.className = "field-error";
    error.setAttribute("role", "alert");
    error.hidden = true;
    custom.append(customLabel, input, error);

    function clearError() {
        error.hidden = true;
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-errormessage");
    }

    function showError() {
        error.textContent = "Enter a nonempty, single-line custom value.";
        error.hidden = false;
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-errormessage", error.id);
    }

    if (pending?.invalid) showError();
    select.addEventListener("change", () => {
        clearError();
        custom.hidden = select.value !== "__custom__";
        if (custom.hidden) return onChange(select.value);
        onPending(input.value, false);
        input.focus();
    });
    input.addEventListener("input", () => onPending(input.value, !error.hidden));
    input.addEventListener("change", () => {
        const value = input.value.trim();
        if (!value || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(input.value)) {
            showError();
            onPending(input.value, true);
            return;
        }
        clearError();
        onPending(input.value, false);
        return onChange(value);
    });
    return { select, custom, input };
}
