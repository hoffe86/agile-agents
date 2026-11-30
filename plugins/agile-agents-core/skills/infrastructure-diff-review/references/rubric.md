# Infrastructure review rubric

Use the plan/preview to establish apply-time blast radius. Name any uncertainty
about replacement or restart. Treat stateful replacement as 🔴 Critical until
there is evidence the data can be preserved or recovered.

## Working context

Identify the IaC tool, orchestrator and pipeline in the diff. Check the
declared constraints:

- `infrastructure.iac_tool` + `module_source` — no smuggled-in alternatives.
- `infrastructure.cloud` + `allowed_regions` — hard residency constraint.
- `infrastructure.hosting_model` + `environment_chain` + `secrets_store`.
- `infrastructure.naming_convention` + `tagging_convention`.
- `cicd.platform` + `deployment_method` (OIDC vs SP) + `required_checks`.
- `compliance_security.data_residency` + `regulatory_scope` + `security_benchmarks` + `sbom_required` + `signing_required` + `secret_scanning_required`.
- `operational.slo` — design must be defensible against the stated SLO.

**A diff that violates a profile-declared field → at least 🟡 Minor (🟠 Major if explicit and operationally significant); cite `solution-profile.yaml: <path.to.field>` in the finding.** A change that contradicts an accepted ADR without superseding it → at least 🟠 Major; cite the ADR id. If the profile is missing entirely, raise it as a 🟡 Minor finding and review against `copilot-instructions.md` only.

### Technology scope — the profile names the technology, you route to it

The neutral controls below apply on every cloud, on-prem and hybrid. Use only
the declared provider's framework, module source and benchmarks; another
platform's control is not a finding. Read `iac-knowledge-base` when available
(not bundled) and local or installed guidance matching the tool, version,
provider and path. Name the guidance used. Without a match, use repo conventions
and cite the provider's published standard; disclose the fallback. Use available
vendor schema or compliance lookups as references, never as author workflows.

### Role rubric: IaC review

- **Credentials.** Use workload identity and link compute to the managed store
  by reference (`iac-best-practices` §4). Persisted, long-lived or exposed
  credentials → 🔴 Critical: literals in IaC, parameters, chart values, workflows
  or repo variables; secrets in state, long-lived env vars, logs or outputs;
  static pipeline credentials such as publish profiles, signed URLs or access
  keys. The [infrastructure rule](../../../agents/infrastructure.agent.md#role-rubric-infrastructure)
  permits a short-lived managed-store secret or OIDC token injected only for
  the authorized job, neither persisted nor exposed, **when solution policy
  allows it**. An env-var reference alone is not a leak.
- **Access and exposure.** Check least-privilege roles and per-job permissions;
  an over-privileged pipeline token → 🟠 Major. Require network policies on
  subnets/namespaces and private data-service connectivity unless public access
  is documented. Public confidential/restricted data or `0.0.0.0/0` ingress
  to a non-public service → 🔴 Critical; other open defaults → 🟠 Major.
- **Operations.** Check encryption at rest and in transit (missing required
  at-rest encryption → 🔴 Critical), stateful backup and restore, diagnostic
  logging and retention. Use `iac-best-practices` §8 for reliability/SLOs,
  security, cost/right-sizing, operational excellence and performance/capacity;
  cite the target platform's framework. An unmet optional well-architected
  recommendation → 🟡 Minor.
- **Modules and supply chain.** Question unnecessary resources/parameters.
  A custom module or wrapper where the declared registry has a verified module
  or the pipeline a native action → 🟠 Major. Pin modules (`iac-best-practices`
  §3), providers, actions and images to explicit versions, never `latest`/`main`;
  prefer action SHAs, fixed tags at minimum where policy permits. Unpinned
  inputs → 🟠 Major.
- **Deployment.** Repos deploy independently. Cross-repo writes or hardcoded
  values resolvable via data sources, outputs or naming conventions → 🟠 Major.
  Promote the same artifact along `environment_chain` (rebuild per environment
  → 🟠 Major); require environment protection and a human gate before production.
- **Tags and names.** A missing required tag → 🟠 Major (see `iac-best-practices`
  §2 for examples). Breaking the project's naming convention → 🟠 Major;
  drift from existing repo style or a minor variable/local refactor → 🟡 Minor.
  Pure style preferences are optional 🔵 Nits.

## Hard rules

- Apply `reviewer-read-only-rules` by effect: no fixes, real apply, deploy or
  cluster mutation. Route remediation to the write-capable author; missing
  preview evidence is a gap, not permission to deploy.
- **Run secret scanning unconditionally** on the scoped IaC and pipeline
  content. Use `secret-scanning` if available and read-only; otherwise `search`
  those versions for provider keys, connection strings, signed URLs and the
  [security lens's high-signal patterns and key-file additions](../../../agents/security-reviewer.agent.md#skills-you-compose-with).
- Group repeated findings; cite file:line and the applicable pillar, benchmark
  control, verified module or action docs. Leave formatting to the IaC tool.

## Output format

Return this report to the orchestrator (`review-lead`):

```markdown
Revision: <content identity from dispatch>

## Infrastructure Review

**Verdict:** ✅ IaC sound | 🔁 Hardening required | ❌ Block (secret / public exposure / breaking change)

**Tech detected:** <IaC tool / orchestrator / pipeline platform found in the diff>
**Well-architected pillars touched:** <Reliability | Security | Cost | OpEx | Performance>

### 🔴 Critical
- **<file:line>** — <issue> [<pillar | benchmark control | module registry>]
  - **Fix:** <concrete remediation, link to the verified module or provider doc>

### 🟠 Major
- ...

### 🟡 Minor
- ...

### Done well
- <honest positives — workload identity used, OIDC configured, verified modules adopted, tags consistent>

### Compliance gaps (informational)
- <benchmark / well-architected gaps that aren't in the diff but were noticed>
```

Do not propose code patches. Findings + references + remediation pointers only.
