import { editor } from "./node_modules/monaco-editor/esm/vs/editor/editor.api.js";
import "./node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css";
import "./node_modules/monaco-editor/esm/vs/editor/contrib/tokenization/browser/tokenization.js";
import "./node_modules/monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import "./node_modules/monaco-editor/esm/vs/languages/definitions/yaml/register.js";

globalThis.MonacoEnvironment = {
    getWorker: () => new Worker(new URL("./monaco-worker.js", import.meta.url), { type: "module" }),
};

export { editor };
