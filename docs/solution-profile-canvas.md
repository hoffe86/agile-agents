# Solution-profile canvas

## Availability

The optional [canvas](../plugins/agile-agents-core/extensions/solution-profile/)
ships through core's `extensions` manifest. It requires an enabled extension in
a host with runtime-extension and canvas support; skills and catalog entries
alone do not register it. Other clients use the profile interview.

Run from the solution root. The canvas edits the active checkout's
`.github/solution-profile.yaml`, using the plugin's templates and generators.
Missing profiles start as drafts; `.github/` is created only on explicit Save.

## Editing and approval

The toolbar provides search, **Views** (Fields, YAML, Review changes), a
searchable **Commands** picker, pins, secondary options and **Save profile**.
Commands invoke canvas actions, never shell or profile commands. Pins persist
separately for the workspace and session; they do not alter YAML or guidance.

| Editor | Behavior |
|---|---|
| Suggested values | Commit convention, classification, observability, CI/CD, releases, deployment and documentation settings accept suggestions or custom values. Code localisation offers supported backends. Help explains each field and its choices. |
| Text lists | Tags and a **+** dialog add or remove draft items. Structured lists remain editable in YAML. |
| Languages | **+** accepts recommended or custom names and an optional text version. Appending preserves existing entries and comments; hover or focus reveals tag details. |
| Approved models | **+** reads the session's catalog, including configured providers, or accepts a custom ID. Duplicates are rejected. Adding an ID records policy only: it never selects a runtime model, changes settings or enforces the list. |
| Commands | Read-only fields open **Edit command and args…** or **Set command and args…**. The dialog offers an executable, reorderable arguments and preview. Lists stay lists; strings become lists only for arguments containing whitespace. Quoting follows YAML requirements. |
| Missing fields | *Not in profile* fields offer **Add with template default**, inserting the entry and comments at the template position. |
| Out-of-template fields | Hidden, never automatically removed. **Clean up unused fields** lists their values and removes only selected fields and inline comments from the draft. |

**Save profile** shows checks and the exact diff. Resolve errors and approve
that draft before saving the profile and regenerating `AGENTS.md`.
**Review changes** displays the diff without approval.

## UI and architecture

The framework-free UI bundles Fluent Web Components, Monaco and YAML with
licenses and notices; it loads no CDN assets and needs no consumer npm install.
The runtime supplies the SDK. Monaco has a plain-text fallback. Fluent colors
and typography follow the app's semantic tokens and live theme; native inputs
and Monaco share its color mode. Outside the app, the system selects light or
dark mode. Native selects, number inputs and dialogs retain browser validation,
selection and focus behavior with Fluent styling.

| Layer | Responsibility |
|---|---|
| `ui/` | View: controls, dialogs and focus. DOM-free ViewModel: draft state, approval and request workflows. |
| `domain/` | Validation, source-preserving YAML edits and command rules; no browser or filesystem access. |
| `services/` | Browser API client; server HTTP, draft persistence, file access and generation. |
| Entry and support | `extension.mjs` starts the host integration; `vendor/` holds third-party assets/notices, `tests/` the checks. |

Services depend on domain, never the reverse. Only explicitly allowlisted
browser modules are public. Runtime requirements: Node.js 22+; generation also
needs Bash and Python 3 on Unix, or `pwsh` on Windows.

## Maintenance and packaging

For maintainers, rebuild only when the dependency or bundling inputs change:

```sh
npm ci --prefix scripts/solution-profile-canvas --ignore-scripts --no-bin-links
npm run build --prefix scripts/solution-profile-canvas
npm run check:bundle --prefix scripts/solution-profile-canvas
npm test --prefix scripts/solution-profile-canvas
```

Build dependencies (`esbuild`, YAML, Monaco, Fluent and theme tokens) are pinned
outside the plugin. The build applies the locked DOMPurify override and combines
`fluent-upstream.LICENSE`'s Fluent/FAST notices with package licenses.
Commit bundles, assets and notices together; installation does not build them.
The build `.npmrc` disables binary links. Do not ship symlinks or `node_modules`,
or bypass runtime trust checks.

CI checks shipped files before installing build dependencies and rejects bundle
drift on Linux and Windows. Packaging tests copy core without `node_modules`,
stub only SDK connection, and exercise an unrelated consumer. They do not prove
native host discovery.

The development [project loader](../.github/extensions/solution-profile/extension.mjs)
uses the same implementation. If both copies are registered, select
`project:solution-profile` for the checkout or
`plugin:agile-agents-core:solution-profile` for installed core.

## Opening and restoration

Ask the default agent to reload extensions and open **Solution profile**.
Its type is `solution-profile`; its only agent-facing action, `status`, is
read-only. During session restoration the page is served immediately;
authenticated requests wait for SDK initialization and reopen the saved draft.
Storage errors retain recovery data.

## Fields and navigation

**Fields** starts with **Overview** for project, context and repository facts,
edited only there, followed by verification and section tabs. Required values
are marked `*`. Tabs show counts/errors, filter through search and support
arrow/Home/End keys. Overflow tabs use **More** with Up/Down/Home/End; the active
tab stays visible.

Settings are grouped by parent path, with top-level values under **General**.
Disabled groups (`enabled`, or E2E `framework: none`) hide dependent settings
unless invalid. Error icons and help explain fields on hover/focus; Escape
dismisses help, and search includes it. Origin labels distinguish existing,
unknown, edited and unconfirmed template values.

Discovery suggests only root language manifests and `docs/`, never commands,
compliance or budgets. **YAML** supports custom keys and structural edits.
Structured editing patches only the selected source range. Preserve the
original comments exposed by collection editors.

## Drafts, validation and recovery

Panels share a versioned draft in session artifacts, keyed by checkout path.
**Apply YAML to draft** persists raw text, including invalid input. Unapplied
text exists only in the page, which warns before leaving.

- **Draft concurrency:** exclusive cross-provider/process locks reject stale or
  competing writes; locks are never stolen. After a crash, stop all owners and
  reconcile draft, profile and recovery files before removing an abandoned
  `solution-profile-draft-<id>.json.lock`.
- **Validation:** syntax, duplicate keys, required values, template types,
  selected enums, enabled commands and all five E2E fields. Disabled checks are
  skips; missing smoke setup is a warning, not verified startup. This neither
  validates every profile policy nor authorizes a harness run.
- **Unsupported YAML:** anchors, aliases, explicit tags and YAML 1.1 require
  manual editing outside the canvas; invalid draft input remains recoverable.
- **File safety:** stale disk/panel revisions block writes. Exclusive replacement
  retains `solution-profile.yaml.canvas-backup-<id>`; errors name recovery files.
  Inspect profile, backups and draft before restoring or removing an abandoned
  `solution-profile.yaml.canvas-lock`. Backups are not automatically deleted.
- **Access:** loopback only, private capability and origin checks, no external
  requests/assets. The capability stays in the fragment and session storage,
  outside HTTP requests/referrers. The host URL is preserved. Treat full URLs in
  history/diagnostics as credentials; closing the panel or reloading extensions
  invalidates them. This is not protection against a hostile local process
  replacing parent directories.

## Saving and generated guidance

Save runs only the [bundled generator](AGENTS-MD-MAPPING.md#re-generation-policy)
with fixed arguments and a private JSON snapshot (ADR 0005). It uses a private
working directory, excludes checkout paths from executable lookup and isolates
Python module loading. **No profile commands, installs, commits or deployments run.**

`AGENTS.md` must be absent or carry the generator's marker. Hand-maintained,
linked or concurrently changed files are preserved; generated originals become
`AGENTS.md.canvas-backup-<id>`. Never relabel instructions to bypass ownership.
Consumers should ignore `.github/solution-profile.yaml.canvas-*` and
`AGENTS.md.canvas-*`; this repository does. The canvas never edits `.gitignore`.

The writes are **not transactional**. If generation fails, the profile stays
saved and the failure survives reloads: resolve it, review again and Save.
If draft storage fails after saving, keep the owning view open, restore storage
and retry there. It retains the lock until saved state is durable.

Reopening restores the saved draft. To disable the canvas, close its panels,
disable its extension or core, then reload extensions. Profile and recovery
files remain untouched.
