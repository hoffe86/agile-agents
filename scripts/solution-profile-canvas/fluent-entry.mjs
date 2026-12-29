import "@fluentui/web-components/button.js";
import "@fluentui/web-components/text-input.js";
import "@fluentui/web-components/textarea.js";
import "@fluentui/web-components/checkbox.js";
import { setTheme } from "@fluentui/web-components/theme/set-theme.js";
import { webDarkTheme, webLightTheme } from "@fluentui/tokens";

const dark = matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;
const appTokens = {
    "--background-color-default": ["colorNeutralBackground1", "colorNeutralBackground2", "colorNeutralBackground3"],
    "--text-color-default": ["colorNeutralForeground1", "colorNeutralForeground1Hover", "colorNeutralForeground1Pressed"],
    "--text-color-muted": ["colorNeutralForeground2", "colorNeutralForeground2Hover", "colorNeutralForeground2Pressed", "colorNeutralForeground3", "colorNeutralForeground4"],
    "--border-color-default": ["colorNeutralStroke1", "colorNeutralStroke2", "colorNeutralStrokeAccessible"],
    "--color-focus-outline": ["colorStrokeFocus2"],
    "--color-white": ["colorNeutralForegroundOnBrand", "colorNeutralForegroundInverted"],
    "--true-color-blue": ["colorBrandBackground", "colorCompoundBrandBackground", "colorBrandForeground1", "colorBrandForegroundLink", "colorCompoundBrandStroke"],
    "--true-color-blue-muted": ["colorBrandBackground2"],
    "--true-color-red": ["colorPaletteRedForeground1", "colorPaletteRedBorder2"],
    "--true-color-red-muted": ["colorPaletteRedBackground1"],
    "--font-sans": ["fontFamilyBase"],
    "--font-mono": ["fontFamilyMonospace"],
    "--font-weight-semibold": ["fontWeightSemibold"],
    "--text-body-medium": ["fontSizeBase300"],
    "--leading-body-medium": ["lineHeightBase300"],
    "--profile-neutral-hover": ["colorNeutralBackground1Hover", "colorNeutralBackground2Hover", "colorNeutralBackground3Hover", "colorSubtleBackgroundHover"],
    "--profile-neutral-pressed": ["colorNeutralBackground1Pressed", "colorNeutralBackground2Pressed", "colorNeutralBackground3Pressed", "colorSubtleBackgroundPressed"],
    "--profile-brand-hover": ["colorBrandBackgroundHover", "colorCompoundBrandBackgroundHover", "colorCompoundBrandStrokeHover"],
    "--profile-brand-pressed": ["colorBrandBackgroundPressed", "colorCompoundBrandBackgroundPressed", "colorCompoundBrandStrokePressed"],
};
function withAppTokens(base) {
    const theme = { ...base };
    for (const [variable, tokens] of Object.entries(appTokens)) {
        for (const token of tokens) theme[token] = `var(${variable}, ${base[token]})`;
    }
    return theme;
}
const themes = { light: withAppTokens(webLightTheme), dark: withAppTokens(webDarkTheme) };

export const themeChangeEvent = "profile-theme-change";
export function getColorMode() {
    const mode = [root.dataset.colorMode, document.body.dataset.colorMode]
        .find(value => value === "light" || value === "dark");
    return mode ?? (dark.matches ? "dark" : "light");
}
function applyTheme() {
    const mode = getColorMode();
    setTheme(themes[mode]);
    root.style.colorScheme = mode;
    root.dispatchEvent(new Event(themeChangeEvent));
}
applyTheme();
dark.addEventListener("change", applyTheme);
const observer = new MutationObserver(applyTheme);
observer.observe(root, { attributes: true, attributeFilter: ["data-color-mode"] });
observer.observe(document.body, { attributes: true, attributeFilter: ["data-color-mode"] });
