export function createChoiceControl({ document, id, label, value, choices, onChange }) {
    const select = document.createElement("select");
    const custom = document.createElement("div");
    const customLabel = document.createElement("label");
    const input = document.createElement("input");
    const error = document.createElement("p");
    const current = value ?? "";
    const isCustom = current !== "" && !choices.includes(current);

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
    input.value = isCustom ? current : "";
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

    select.addEventListener("change", () => {
        clearError();
        custom.hidden = select.value !== "__custom__";
        if (custom.hidden) return onChange(select.value);
        input.focus();
    });
    input.addEventListener("change", () => {
        const value = input.value.trim();
        if (!value || /[\x00-\x1f\x7f]/.test(input.value)) {
            error.textContent = "Enter a nonempty, single-line custom value.";
            error.hidden = false;
            input.setAttribute("aria-invalid", "true");
            input.setAttribute("aria-errormessage", error.id);
            return;
        }
        clearError();
        onChange(value);
    });
    return { select, custom, input };
}
