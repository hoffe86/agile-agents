# Documentation

The documentation website (built from these files by [`site/`](site/README.md))
is organized into four sections:

- **Introduction** — [what Agile Agents is](introduction/index.md),
  [concepts and roles](introduction/concepts.md),
  [capabilities and limitations](introduction/capabilities.md)
- **Getting started** — [overview](getting-started/index.md),
  [installation](getting-started/installation.md),
  [bootstrap](getting-started/bootstrap.md),
  [first requirement](getting-started/first-requirement.md)
- **Flow** — [overview](flow/index.md), [research](flow/research.md),
  [plan and approvals](flow/plan.md), [implement](flow/implement.md),
  [review and completion](flow/review.md), [hand-offs](flow/handoffs.md),
  [budget checkpoints](flow/budget.md)
- **Evaluation** — [evaluation overview](../eval/README.md)

Reference material:

- [Plugin architecture](codebase/ARCHITECTURE.md) — how the host, plugin,
  solution and human decisions fit together
- [Agent and skill guide](codebase/STRUCTURE.md) — choose a role or method by
  purpose; every entry links to its shipped definition
- [Runtime and tools](codebase/STACK.md), [conventions](codebase/CONVENTIONS.md),
  [integrations](codebase/INTEGRATIONS.md), [verification and evaluation](codebase/TESTING.md)
  and [operating limits](codebase/CONCERNS.md)
- [Repository overview and commands](../README.md)
- [Customization ownership, activation and rollback](customization-ownership.md)
- [Generated AGENTS mapping](AGENTS-MD-MAPPING.md)
- [Solution-profile canvas](#solution-profile-canvas)
- [Architecture decisions](adr/)
- [Evaluation overview](../eval/README.md)
- [Custom-eval inputs and evidence limits](../eval/pipeline/custom-eval/README.md)

## Solution-profile canvas

`agile-agents-core` ships the optional
[Solution profile canvas](../plugins/agile-agents-core/extensions/solution-profile/)
through its native `extensions` manifest entry. Installing and enabling core
makes it discoverable in hosts that support Copilot runtime extensions and
canvas rendering. A skill alone does not grant those tools. Other clients keep
using the profile-interview skill; the canvas does not replace that interview.

The canvas edits `.github/solution-profile.yaml` in the active session's working
directory, never in the installed plugin. Templates and generators are read
from the plugin. Run the session from the solution root. Missing profiles start
as drafts; even `.github/` is created only on an explicit Save.

The sticky top toolbar contains field search, a **Views** menu for Fields, YAML
and Review changes, a searchable **Commands** picker, pinned action shortcuts, a
hamburger menu for secondary options, and **Save profile**. Commands invokes
only existing canvas actions, never shell commands or commands configured in the
profile. The hamburger menu includes pin controls;
pins are stored separately beside session drafts, scoped to the workspace and
session, and survive reopening the canvas. They do not change profile YAML or
generated guidance. **Save profile** opens a dialog with the configuration
checks and the exact diff; the profile is written only after errors are resolved
and that exact draft is approved there. **Review changes** shows the same diff
without approving it.

Commit convention, data classification, observability stack, CI/CD platform,
release strategy and deployment method, and documentation platform, framework,
diagram convention and ADR format offer suggested values or a custom value. Text
lists appear as tags with a **+** dialog for adding and removing items in the draft;
structured lists remain editable in YAML. Code localisation offers its supported
backend choices.
Field help explains the setting and lists available or suggested choices.

For primary languages, the **+** button at the end of the tag list opens a dialog with recommendations and
a custom-name option. An optional version is stored as text. Confirming appends
a correctly formatted language entry to the session draft without replacing
existing entries or comments; the YAML editor remains available for advanced edits.
Primary languages appear as one tag per language; hovering or focusing a tag
shows all of that entry's details.

Approved models also appear as tags. Their **+** button reads suggestions from the
current Copilot session's model catalog, including configured providers, or
accepts a custom model ID when discovery is unavailable or the model is absent.
Already-approved IDs cannot be added twice. Availability is not approval:
confirming appends one ID to the draft policy record only; it never switches
models, changes runtime settings or enforces the profile's approval list.

Command fields (quality-gate and smoke commands) are shown read-only in the form
and edited through **Edit command and args…** (or **Set command and args…** when empty),
a dialog with an executable, reorderable argument rows and a live preview.
Applying keeps the field's form — a string stays a string unless an argument
contains whitespace, and a list stays a list — and quotes arguments only when
YAML requires it.

Fields present in a profile but absent from the current template are hidden
from the form; the agent plugin no longer reads them. They are never removed
automatically: **Clean up unused fields** in the menu opens a dialog listing them
with their values, and removes the selected ones with their inline comments from
the session draft only.

Every template field is available in the canvas. Fields the profile lacks are
listed as *Not in profile*; **Add with template default** inserts the template's
entry, including its comments, at the template position in the draft.
Each field's guidance sits behind its help icon and appears on hover or keyboard
focus (Escape dismisses it); search still matches that guidance.

Consumers do not run npm or install dependencies. The YAML view uses the
locally bundled Monaco editor; if it cannot load, the plain YAML editor remains
available. Fluent UI Web Components supply buttons, text fields, text areas and
checkboxes. Fluent design tokens use the app's documented semantic colors and
typography, including live theme changes. The app's color mode also controls native
inputs and the YAML editor. Outside the app, Fluent's light/dark themes follow the
system preference. Native selects, number inputs and modal dialogs retain their
browser selection, numeric validation and
focus-management behavior, with Fluent token styling. The UI remains
framework-free and loads no CDN assets.

The canvas separates presentation, domain rules and services. Under the
extension's `solution-profile/` directory, `ui/` contains the View and its
DOM-free ViewModel: the View owns Fluent controls, dialogs and focus, while the
ViewModel owns draft state, approval and request workflows. `domain/` contains
profile validation, source-preserving YAML edits and command rules, without
filesystem or browser access. `services/` contains the browser API client and
the server-side HTTP, draft persistence, file access and generation adapters.

The host entry point remains `extension.mjs`; committed third-party assets and
notices live in `vendor/`, and checks live in `tests/`. Services depend on domain
rules, never the reverse. Only explicitly allowlisted browser modules are served;
moving a file into a folder does not make it public.

The committed bundles include Fluent UI, the locked YAML parser and Monaco,
with their licenses and third-party notices; the runtime
supplies the Copilot SDK. The extension requires Node.js 22+. Saving and
generating `AGENTS.md` also needs Bash and Python 3 on Unix, or PowerShell
(`pwsh`) on Windows.

For maintainers, rebuild only when the dependency or bundling inputs change:

```sh
npm ci --prefix scripts/solution-profile-canvas --ignore-scripts --no-bin-links
npm run build --prefix scripts/solution-profile-canvas
npm run check:bundle --prefix scripts/solution-profile-canvas
npm test --prefix scripts/solution-profile-canvas
```

`esbuild`, `yaml`, `monaco-editor`, `@fluentui/web-components` and its theme tokens
are pinned build dependencies under
`scripts/solution-profile-canvas/`, outside the distributed plugin. The build
replaces Monaco's embedded DOMPurify with the patched, locked override. Include the
generated bundles, assets and licenses in the same change; plugin installation does not build them.
`fluent-upstream.LICENSE` retains the upstream Fluent and FAST notices absent
from their npm archives; the build combines these with the packaged dependency
licenses in `fluent.LICENSE`.
CI tests the shipped files before installing build dependencies, then rejects
bundle drift on Linux and Windows. Packaging tests copy core outside this
checkout without `node_modules`, stub only the SDK connection, and exercise
opening, editing, saving and generation against an unrelated consumer directory.
They do not substitute for checking native discovery in a supported host.

The small [project loader](../.github/extensions/solution-profile/extension.mjs)
forwards to the same implementation for development in this repository. It is
not needed in consuming solutions. If an installed core also registers the
canvas here, use `extensionId: project:solution-profile` for the checkout or
`extensionId: plugin:agile-agents-core:solution-profile` for the installed release.
The build package's `.npmrc` disables binary
links for local builds; do not copy symlinks or `node_modules` into releases or
bypass the runtime's trust checks.

After installing or updating core, ask the default agent to reload extensions and open the
**Solution profile** canvas. Its native type is `solution-profile`; the only
agent-facing action, `status`, is read-only. No Copilot SDK package installation
is needed: the runtime supplies it.

On session restoration, the canvas serves its page before the SDK connection
finishes initializing; authenticated profile requests wait for that connection
and then reopen the existing session draft. Storage errors are reported without
discarding recovery data. The host must register the extension in the active
session before opening its canvas; a catalog entry alone is not live registration.

The **Fields** view starts with an **Overview** of the central solution facts
(project, engagement context and repository), gathered from several sections and
edited only there. Verification configuration and one tab per remaining section
follow; required values stay in their own sections, marked with `*`. Tabs show
field counts and an error
marker, support arrow/Home/End keys, and search narrows each tab to matches.
Tabs that do not fit a narrow canvas move into a **More** menu that carries their
counts and error markers and supports Up/Down/Home/End; the selected tab always stays visible.
Below each tab's header, related settings are grouped into boxed subsections by
their parent path (for example *test bar › lint*); a section's top-level settings
form **General**. A central switch (`enabled`, or an e2e `framework` of `none`)
leads its box; while it is off, its dependent settings are hidden unless they
have validation errors. A field with errors shows a red icon whose tooltip
lists the messages on hover or focus. Origin labels distinguish existing,
unknown, edited and unconfirmed template values. Read-only discovery suggests
only root language manifests and a `docs/` directory; it never infers commands,
compliance decisions or budgets. **YAML** supports missing/custom keys and manual
structure changes. Structured edits patch the selected source range without
reformatting other lines. Collection editors expose their original YAML,
including comments; preserve them when editing.

Edits persist in the session's artifact directory, keyed by the checkout path,
not the panel ID. **Apply YAML to draft** persists raw edits, even invalid ones;
unapplied text is only in the page and warns before leaving. Multiple panels
share a versioned draft. The profile remains unchanged until the user reviews
the current diff, approves both saving and derived `AGENTS.md` generation, and
clicks **Save profile**.

Draft writes use an exclusive lock in the artifact directory, including across
extension providers and processes. Locked or stale drafts reject edits rather
than overwrite another owner's work. Locks are never stolen. After an owner
crashes, stop all owners and reconcile the draft, profile and recovery files
before removing the abandoned `solution-profile-draft-<id>.json.lock`.

Save validates syntax, duplicate keys, required values, template-derived types,
selected enums, enabled check commands and the five E2E fields. Disabled checks
remain visible skips; missing smoke setup is a warning, not verified startup.
This is not a full profile-policy validator or permission to run the harness.
Unsupported anchors, aliases, explicit tags and YAML 1.1 require manual editing
outside the canvas. Invalid input stays recoverable in the draft.

Stale disk or panel revisions block writes. Save retains the previous file as
a sibling `solution-profile.yaml.canvas-backup-<id>` and uses an
exclusive replacement so a concurrent file is not overwritten. If recovery is
needed, the error names the retained file; inspect both before restoring.
Backups are not removed automatically. A crash may leave a
`solution-profile.yaml.canvas-lock`; inspect the file, backups and draft before
removing a genuinely abandoned lock. This is a local editor, not protection
against another process with filesystem access intentionally replacing parent
directories. Each panel serves only on loopback with a private capability,
origin checks and no external assets or requests. The capability stays in the
URL fragment and session storage; fragments are not sent in HTTP requests or
referrers. The client preserves the host-provided URL so native canvas loading
can complete. Treat full canvas URLs in host session history or diagnostics as
private access credentials; closing the panel or reloading the extension stops
the listener and invalidates that URL.

Saving runs only the [skill-bundled generator](AGENTS-MD-MAPPING.md#re-generation-policy)
with fixed arguments and a private parsed JSON snapshot, as required by ADR 0005.
The interpreter runs from a private working directory with checkout paths
excluded from executable lookup; Python helpers use isolated module loading.
It executes **no profile commands, installs, commits or deployments**.
`AGENTS.md` must be absent or have this generator's ownership marker; hand-maintained,
linked or concurrently changed files are preserved. Previous generated content
is retained in an `AGENTS.md.canvas-backup-<id>` file. This repository ignores
these recovery files. Consumers should add `.github/solution-profile.yaml.canvas-*`
and `AGENTS.md.canvas-*` to their own ignore rules; the canvas does not change
their `.gitignore`.

The two writes are not a transaction. If generation fails, the profile remains
saved, the UI reports the failure and the session retains it across reloads.
Resolve the cause, review again and click Save to retry generation; do not
relabel hand-maintained instructions to bypass the ownership check.
If draft storage fails after the profile is saved, keep the owning view open,
restore storage and retry there. That view retains the draft lock until its
saved state is durable; other owners cannot replace it with older metadata.
Closing a panel stops its listener; reopening or reloading the extension
restores its saved session draft. To turn off the canvas, close its panels and
disable that extension in the host, or disable/uninstall core deliberately,
then reload extensions. The profile and recovery files remain untouched.
