import "@fluentui/web-components/button.js";
import "@fluentui/web-components/text-input.js";
import "@fluentui/web-components/textarea.js";
import "@fluentui/web-components/checkbox.js";
import { setTheme } from "@fluentui/web-components/theme/set-theme.js";
import { webDarkTheme, webLightTheme } from "@fluentui/tokens";

const dark = matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;
function applyTheme() {
    const mode = root.dataset.colorMode;
    setTheme(mode === "dark" || (mode !== "light" && dark.matches) ? webDarkTheme : webLightTheme);
}
applyTheme();
dark.addEventListener("change", applyTheme);
new MutationObserver(applyTheme).observe(root, { attributes: true, attributeFilter: ["data-color-mode"] });
