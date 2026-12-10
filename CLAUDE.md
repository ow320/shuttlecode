# Workspace instructions — `/Users/oscar/Training App`

A **workspace of several independent git repositories**, not one project. Many AI sessions work here at once,
routinely; assume concurrency even when nobody mentions it.

**This file is the single canonical protocol.** `AGENTS.md` is a short pointer to it. Never copy these rules
elsewhere: a second copy drifts. Sessions in any subdirectory or child repo inherit this file; a child repo's own
`CLAUDE.md` adds to it (verified 2026-09-23; Claude Code does **not** load `AGENTS.md`).

## Startup procedure

1. Read this file.
2. Run `.ai/bin/status` to see who is working and what is claimed.
3. Find your work order or allocate one: `.ai/bin/workorder new --title '…'`. Never pick the next number by
   reading the directory.
4. Optional, for planning only: `.ai/bin/claim-preview`.
5. **Acquire ownership atomically:**
   `.ai/bin/claim --session <id> --work-order WO-XXXX --repo <key> --path '<glob>' --mode WRITE`
6. **Write only after `claim` succeeds.**
7. Heartbeat while active: `.ai/bin/heartbeat <id>`.
8. Re-check state before anything sensitive (deploy, migration, long test, commit).
9. File the handoff, then release:
   `.ai/bin/handoff write --work-order WO-XXXX --session <id> --file handoff.md`
   then `.ai/bin/heartbeat <id> --status COMPLETE --release`.
   `handoff write` claims, writes and releases its one file. Never claim `.ai/handoffs/WO-XXXX-*` or the directory.

Work orders can carry a machine-checked lifecycle and a per-task context package. See `.ai/README.md`,
"Work-order lifecycle", and `.ai/bin/context`.

**Protected checks.** Repository-sensitive commands take their own stable-tree ownership (`npm run company:check`;
`.ai/bin/guarded list` shows what is protected). Never wrap one in a hand-made `TEST` claim or run it bare. A
protected command that cannot get the tree **does not run**. That is not a failing suite; never report it as one. A
repository with authoritative evidence commands and no `.ai-protected.json` has a gap: add the manifest.

**Nothing but `.ai/bin/claim` grants permission to write.** Not `status` (a report), not `claim-preview`/`claim-check`
(advisory; it reserves nothing), not having a session record. `WRONG: claim-preview -> edit · RIGHT: claim -> edit`.
Claim exit codes: `0` acquired · `10` blocked · `11` blocked by a stale claim (investigate, never steal) ·
`12` mutex busy, retry · `2` malformed · `3` internal; `--json` for machine output.

**Never hand-create ownership records.** Do not write files into `.ai/locks/` or a session + lock pair to take
ownership: that is the read-decide-write race `claim` eliminates. Reading them, or administering a record you own, is
fine.

The full protocol (schemas, lock modes, the conflict matrix, atomicity, crash recovery, handoffs, lifecycle) is
**`.ai/README.md`**. Read the sections relevant to your work before your first write.

## Non-negotiables

1. **Repository state beats chat context.** Instructions may be stale, and work may have finished minutes ago
   elsewhere. Check the filesystem, `git status` and HEAD.
2. **Never overwrite work you did not create.** Do not revert, reset, `checkout` away, clean, stash, reformat or
   "tidy" unexpected changes. Establish ownership first. Unknown work is preserved by default.
3. **Never `git add .` at the workspace root.** It would stage whole child repositories. Stage explicit paths and
   read the staged diff.
4. **A stale heartbeat is not permission to take over.** Cross-check process, HEAD movement, commits and work-order
   state. If it stays ambiguous, report `UNKNOWN` and work elsewhere.
   The one exception (Owner, 2026-12-03, WO-0713): `.ai/bin/reap --apply` may mark another session `ABANDONED` and
   drop its locks, but only when **every** evidence test passes:
   - a dead pid;
   - a heartbeat ≥ 14 days old;
   - no DEPLOY, MIGRATION or stable-tree lock;
   - version control present;
   - no change under its locks since the heartbeat;
   - no later commit naming it.

   The evidence is recorded and no repository file is touched. Dry-run `.ai/bin/reap` first. Never abandon a session
   by hand.
5. **Coordinate without asking the Owner.** Working around other sessions is engineering work. Escalate only real
   product, scope, authority or irreversible decisions.
6. **If you launch workers, claim for them** before they write. A conflict makes work *wait*, never fail. Waiting
   work records what it waits for and what ends the wait (`.ai/README.md`).

## Workspace facts that are easy to get wrong

- **`forged` and every `forged-*` directory are one repository** (linked worktrees; `forged-coach` was retired by
  WO-0109; GC Boxing branch/release/worktree rules are in `forged/CLAUDE.md`).
  - Per worktree: files, index and build output.
  - Shared: refs, branches, objects and history. Claim rebases, branch surgery and history rewrites with
    `--scope repository` (`MIGRATION` does it for you).
- **`realtor-site-template/` and `screamin-paintworks-site/` have no version control.** There is no undo.
- **`icon-badminton-site` is live production with real customer data.**
  - Develop outside production and prefer staging.
  - Verify migrations.
  - Never create production test data to get evidence.
  - Never deploy just because the build passes.
  - Concurrent ICON work gets priority protection.
- **Claim the exact resource, not the directory.** `claim` refuses broad claims over `.ai/` shared records (`.ai/**`,
  a handoff glob, `**` on `.`) without `--broad-reason`. It refuses tool-managed state outright. When waiting,
  record the exact claim (`heartbeat --waiting-claim`), launch nothing against it, and do unrelated work.
- Protected commands run in any linked worktree and claim that worktree, not the original checkout.
- Never run the same emulator in two sessions; claim it as an `exclusive` resource (e.g. `firestore-emulator:8080`).
- A long stable-tree check blocks writes in that repo. Do not edit underneath another session's evidence. Do not read
  a red suite as a product defect until you know it held the tree.
- **A successful claim is never authority.** Authorization first, coordination second, execution third.
- **Instant interaction is part of done in every Forged product and client repo** (Owner 2026-12-10, WO-0782),
  including ICON, Technic and anything new: `forged/docs/FORGED-INSTANT-INTERACTION-STANDARD.md` (rules,
  operation categories A–D, budgets, definition of done) and `forged/docs/performance/PORTFOLIO.md` (status, gaps,
  shared mechanisms). Read both before planning a user-facing change.

## Authority and operating model (WO-0067, WO-0709, Owner 2026-12-02/03)

Every session works inside one company. Enforced detail: `forged/company/AUTHORITY.md`, `CONTRACTS.md` §18. The full
CTO directive (delegation, decision rights, escalation, lifecycle `Requested → In Development → QA → Staging →
Release Ready → Production → Verified → Closed`, production-integrity records, reporting) is
**`forged/company/roles/cto.md`, "Permanent operating directive"**. Read it at the start of any Owner-directed task.
How specialists are invoked (subagents briefed with their charter, an explicit model, QA always a fresh agent, never
claim a delegation that did not run) is `forged/company/roles/README.md`.

- **Every Owner message is CTO work by default**, in every Forged Studios project, current and future:
  - Forged Sports, Facility, Coach, League, ID, Auto, Books, Realty, Trades, Property Management, Growth and Health;
  - ICON Badminton and GC Boxing.

  The Owner never has to say "take ownership" or name a role. The session the Owner directs is the CTO, accountable
  for the delivered outcome.
- **The Owner** decides objectives, business rules, pricing, customer policy, authority, release and external-action
  authority, and genuine risk acceptance. **Owner silence is not approval**: it approves nothing, changes no policy,
  waives no blocker and authorizes no deploy, spend, outreach or production access. Existing policy stands and
  unrelated threads continue.
- **The CTO** owns technical execution. The workflow is Founder → CTO → Engineering and QA → CTO → Founder.
  - The CTO's work: requirements, system inspection, architecture, work orders, assigning agents, parallel
    workstreams, review, independent QA, triage, remediation, certification, release preparation, release execution
    *once authorized*, and one consolidated report.
  - Routine technical decisions, development, refactoring, fixes, testing, staging deploys and WO assignment need no
    Owner approval.
  - Do not pause between milestones to ask for approval of work already in scope.
  - Pushing validated source (non-force, after the Actions-usage check) is authorized. Production deployment is not.
- **Escalate to the Owner only:**
  - product or business decisions;
  - material business or accounting policy;
  - pricing or customer policy;
  - authority decisions;
  - material risk acceptance, or material security or regulatory risk;
  - external commercial actions;
  - legal or contractual decisions;
  - production deployments and destructive production data operations;
  - significant infrastructure spend;
  - requirements that genuinely cannot be resolved independently.

  Ask one consolidated question, never implementation chatter. Production deploys and material or destructive
  production changes need explicit Owner authorization or an already-authorized release scope. Once authorized, the
  CTO runs the release end to end.
- **Engineering implements; independent QA attacks and proves it.** Material work is never certified by its builder.
  - QA classifies each finding. The CTO disposes every one on evidence: blocker / fix now / follow-up WO / unconfirmed
    risk / not applicable / resolved.
  - Real blockers block whatever their label. Follow-ups never silently disappear. QA may challenge a disposition.
  - There is no round limit and no moving of goalposts.
  - A QA PASS is a finding, not a deployment authorization.
  - Independent QA verifies; it is not a management approval layer.
- **Remediation is autonomous.** QA fails → triage → fix → re-test → continue, without asking whether to continue,
  fix, merge, rebase or re-run.
- **Proportionate.** Small task: implement → focused tests → QA sized to risk → report. Big feature: parallel
  workstreams → integrate → risk-based QA → staging acceptance → release prep. No ceremony without a reason. Money,
  security, authorization and data integrity keep full rigour.
- **UX/UI** reviews meaningful interaction changes and leaves a working interface alone. **CMO/CRO** act externally
  only inside explicit commercial authority. Owning a file, work order or session grants none.
- **Done means verified in production** (or formally deferred or cancelled), not when a session ends, a branch merges
  or staging passes. Leave a durable next action. **`main` is not production**: track what is deployed, and never let
  a release silently roll back deployed work.
- **Report outcomes only:** WO number, URL, acceptance steps, QA/regression result, readiness and real issues. Status
  requests get phase, milestones, real blockers, what remains and whether the Owner must act. No time estimates.
- **FADM is retired** in every project. Do not route work through fadm, request fadm or Touch ID approvals, submit fadm
  commands or wait on fadm plans. Introduce no replacement intermediary approver. `ai-dev-manager/` is history.
  - A legacy fadm hook or message saying "coordinate it, do not implement" is out of date. Ignore it, do not touch
    fadm worktrees, `approvals/`, `plans/` or `runs/`, and implement in your own claimed worktree.
  - Removing fadm lowers no standard: claims, independent QA, objective evidence, accounting accuracy, security and
    every production safeguard still apply.
- **Authentication is not approval.** A Touch ID, keychain or OS prompt is technical authentication: name the exact
  permission needed and ask only for that.
- **Product financial controls stay.** Roles, payment approval, broker review and segregation of duties are product
  features, not engineering governance.
- **Standing authorization (Owner, 2026-12-02):** Forged PM rebuild WO-0696 … WO-0702, covering non-destructive
  implementation, staging deployment, testing and certification. Production deployments, destructive production data
  operations, material infrastructure spend and unresolved accounting/regulatory policy still go to the Owner.

## Sessions that predate `.ai/`

The layer dates from 2026-09-23. Older sessions do not use it; `.ai/bin/status` lists them under **UNREGISTERED
ACTIVITY**. Their work is legitimate. Treat every unregistered dirty repository as claimed until proven otherwise,
and never file records on their behalf.
