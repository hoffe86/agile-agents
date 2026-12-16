# Customization ownership

Three independent owners compose through the client's native mechanisms:

| Owner | Owns | Delivery |
|---|---|---|
| Harness | Roles, approvals, read-only review, evidence and general execution contracts | `agile-agents-core` |
| Solution | Technology, framework/provider/tracker conventions and actual check commands | Repository/path instructions, local skills and explicitly selected external plugins |
| User | Personal collaboration preferences and stricter consent | Optional native user instructions, skills or a personal plugin |

Core ships no solution recipes or personal defaults. Discover first; match task,
path, stack, version, provider and role. Respect directory/`applyTo` scope and
native delivery: availability proves neither invocation nor automatic injection.
There is no universal precedence. Personal preferences cannot waive safety,
approvals or solution constraints.

## Tool availability and role boundaries

`tools: ["*"]` exposes runtime/workspace/global tools. It registers no absent
server, grants no external authorization and bypasses no host restriction.
Reviewers remain read-only by effect; `capability-scout` remains proposal-only,
despite visible write tools. Independent review, approvals and human-only
operations remain binding.

Optional **[agentic-persona](https://github.com/hoffe86/agentic-persona)** owns its
packaging, activation and verification. Native user instructions require separate
opt-in; no personal package, user name or local path is required.

## Shared marketplace

`agentic-universe`, registered from `hoffe86/agile-agents`, discovers local
`agile-agents-core` plus optional external `agentic-persona` and `daily-briefing`.
Only core is implemented here. The external repository independently owns both
optional plugins; briefing uses its `plugins/daily-briefing` path.
Core neither vendors nor installs them.

The marketplace name is a native registration/install identifier, distinct from
repository and plugin names. See [installation](getting-started/installation.md)
for existing registrations.

The [native source format](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference#marketplacejson)
uses the external default branch, not local `metadata.pluginRoot`.
Listing versions describe upstream manifests; they are not commit pins.
Review source before installing/updating.

Offline checks validate external source shape, not availability or version
agreement; listing updates require live manifest verification. Local core
consistency/per-PR bump checks still apply. Catalog-only edits do not bump
unchanged core or its matching marketplace metadata.

## Install, update and remove

1. Inventory installed plugins and loose native files. The owner selects needed
   capabilities, checks source/license/version and approves the destination.
2. Use the client's documented install mechanism, or a process-local
   `--plugin-dir` mount for an isolated check. A plugin mount does not install
   arbitrary user instructions. Never alter global settings implicitly.
3. Before updating, record the installed version and preserve owned local edits.
   Update only the selected source; verify native discovery and actual behavior
   with its relevant checks. Static discovery alone is not model compliance.
4. Roll back using the saved version/revision and owned-file backup; verify again.
   If a source is unpublished, use a separately checked-out revision with a
   process-local mount rather than claiming a registry rollback exists.
5. Remove installed or loose copies only with explicit owner approval.
   **Removing a plugin's catalog listing does not uninstall existing plugins.**

## Evidence limits

The ten technical custom-eval scenarios use ordinary declared inputs, including
14 minimal synthetic skill/instruction files. They are test data, not a shipped
solution library. Offline checks do not prove personal-composition compliance
or automatic instruction injection. Role-wide live loading is not established.
Full RPI evaluation remains fail-closed `blocked_approval`.
