# Documentation site

This private package builds the static site from canonical `docs/` and `eval/`
Markdown. It adds no plugin-install requirements.
Never edit `.generated/`, `.docusaurus/` or `build/`.

## Local commands

Use Node 24 and npm 12. From the repository root:

```sh
npm ci --prefix docs/site --ignore-scripts --no-audit --no-fund
npm run build --prefix docs/site
npm run serve --prefix docs/site -- --port 3000
```

Open `http://127.0.0.1:3000/agile-agents/`. For live editing:
`npm start --prefix docs/site -- --port 3000`; restart after canonical-source
changes to regenerate the projection. Verify search with `build` then `serve`,
not the development server.

Docusaurus classic supplies components; colors are original. Search uses a
downloaded browser index, not hosted/AI search or a service worker. There is no
analytics, copied theme, animation framework or offline guarantee.

## Publication boundary

`publication.mjs` allowlists exact documents/assets. Start/build validates and
regenerates ignored `.generated/content/`, preserving `docs/` and `eval/`
prefixes. Run projection alone with `npm run project --prefix docs/site`.
Additions require allowlist changes; fixtures, inputs, run outputs,
dependencies and site internals remain excluded even if listed.

| Source | Published behavior |
|---|---|
| Links between published pages | Internal documentation links |
| Other repository targets | Validated GitHub file/directory URLs; edit links target canonical source |
| Markdown fragments, including unpublished files | Heading anchors checked |
| Non-Markdown fragments | Valid GitHub line references required |
| Links/images/reference definitions | CommonMark AST validation; fenced examples ignored |
| JSX-like prose, placeholders and raw HTML/comments | Literal text, never executable markup/navigation |
| Missing targets/anchors, unallowlisted images, symlinks or repository escapes | Build fails; Docusaurus also checks generated links |

The allowlist covers guides, plugin reference, canvas, ownership, mapping, ADRs
and selected evaluation docs. Diagrams pair PNG exports with editable Draw.io
sources. `eval/baselines.md` stays on GitHub because its rubric link is unresolved.

Dependencies are exact and locked. Projection reuses Docusaurus's unified/remark
stack. Search 0.52.3 supports Docusaurus 3/React 19 without an AI-search peer.
There is no separate site/browser test suite; repository checks cover agent behavior.

## Dependency advisories

Docusaurus 3.10.2 has build-time transitive advisories. Exact overrides select
patched releases:

| Package | Override | Advisory |
|---|---|---|
| `tinypool` | `2.2.0` | Critical prototype-pollution gadgets (GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr) |
| `serialize-javascript` | `7.1.4` | Low; affected `<=7.1.2` (7.1.4 is patched) |

Other advisories affect `uuid <11.1.1` (moderate, development-server `sockjs`,
outside its affected v3/v5/v6 buffer path) and `deepmerge` (low, no published fix).
Neither ships in static output. Do not use `npm audit fix --force`: it downgrades
Docusaurus. Reaudit upgrades; remove overrides when upstream uses fixed versions.

## Publishing to GitHub Pages

The [Pages workflow](../../.github/workflows/docs-site.yml) builds and validates
links on relevant PRs/pushes (`docs/`, `eval/`, `plugins/`, `.github/`, root
README/AGENTS) and weekly. Only a push/manual run on `main` deploys; PRs and
schedules do not. Successful build output becomes that run's Pages artifact.
A separate job has only `pages: write` and `id-token: write`; actions are SHA-pinned.

Site: `https://hoffe86.github.io/agile-agents/`. Keep these coordinates and
repository branch/reviewer policies aligned:

| File | Coordinates |
|---|---|
| `publication.mjs` | `repositoryUrl` for GitHub links; `sourceBranch` for source/edit links |
| `docusaurus.config.mjs` | `url` origin and `baseUrl` prefix; navbar reuses `repositoryUrl` |
| `.github/workflows/docs-site.yml` | Branch filters/deployment guards; match `github-pages` environment restrictions |

After repository, host, path or branch changes, check canonical/edit links,
prefixed assets and the Pages URL.
