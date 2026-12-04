# Workspace instructions — `/Users/oscar/Training App`

This directory is a **workspace containing several independent git
repositories**, not a single project. Multiple AI sessions work here at the same
time, routinely. Assume concurrency even when nobody mentions it.

**This file is the single canonical protocol for this workspace.** `AGENTS.md`
at the root is a short pointer to it, not a second copy — do not duplicate these
rules into that file or anywhere else. A second copy drifts, and then the two
quietly disagree.

These instructions are inherited by sessions started in any subdirectory,
including inside a child repository. (Verified 2026-09-23: a session started in a
child repo loads this file; a child repo's own `CLAUDE.md` adds to it rather than
replacing it. Claude Code does **not** load `AGENTS.md` — also verified.)

## Startup procedure

1. Read this file.
2. `.ai/bin/status` — who else is working here, and what is claimed.
3. Identify the work order you are working under, or allocate one:
   `.ai/bin/workorder new --title '<what you are doing>'`. Do not pick the next
   number by reading the directory — two agents doing that at the same instant
   both pick it.
4. *Optional, for planning only:* `.ai/bin/claim-preview` to see whether paths
   currently look free.
5. **Acquire ownership atomically:**

   ```bash
   .ai/bin/claim --session <id> --work-order WO-XXXX \
                 --repo <key> --path '<glob>' --mode WRITE
   ```

6. **Only after `claim` returns success may you write.**
7. Heartbeat while active: `.ai/bin/heartbeat <id>`.
8. Re-check before anything sensitive — a deploy, a migration, a long test, a
   commit. State moves under you.
9. File your handoff, then release:

   ```bash
   .ai/bin/handoff write --work-order WO-XXXX --session <id> --file handoff.md
   .ai/bin/heartbeat <id> --status COMPLETE --release
   ```

   `handoff write` claims the one file it is about to create, writes it
   atomically, records it on the work order and hands that claim straight back.
   Do **not** claim `.ai/handoffs/WO-XXXX-*` or the directory: a pattern
   reserves other sessions' handoffs along with your own, and holds up work it
   has no reason to touch.

### Running a check that compares the repository against itself

Do not wrap it in a `TEST` claim by hand, and do not run it bare. Repository-
sensitive commands take their own stable-tree ownership:

```bash
npm run company:check        # already protected; claims, runs, verifies, releases
.ai/bin/guarded list         # what is protected in this repository, and what is not
```

A protected command that cannot get the tree **does not run**, and says so.
That is not a failing suite and must never be reported as one — no result was
produced. `.ai/README.md` has the exit-code contract and the manifest format.
If a repository has commands that produce authoritative evidence and no
`.ai-protected.json`, that is the gap; add the manifest rather than a habit.

### What does *not* grant permission to write

- **`.ai/bin/status`** — a report. Grants nothing.
- **`.ai/bin/claim-preview`** (and its deprecated alias `.ai/bin/claim-check`) —
  advisory. It says whether a claim *looks* free at one instant and reserves
  nothing. Another session can take those exact paths a millisecond later.
- **Having a session record** — registration is not ownership.
- **Hand-writing a file into `.ai/locks/`** — see the prohibition below.

Only a successful `.ai/bin/claim` grants ownership.

```
WRONG:  claim-preview  ->  edit files
RIGHT:  claim          ->  edit files
```

Exit codes: `0` acquired · `10` blocked · `11` blocked by a stale claim
(investigate, never steal) · `12` coordination mutex busy, retry · `2` malformed
request · `3` internal error. Add `--json` for machine-readable output.

### Never hand-create ownership records

Do **not** create files in `.ai/locks/`, and do not write a session + lock pair
by hand, in order to take ownership. Doing so is exactly the read-decide-write
sequence that lets two agents both conclude the same paths are free — the race
that `.ai/bin/claim` was built to eliminate. Manual creation is not a supported
acquisition path.

*Reading* those files, or editing a record you already own for administrative
reasons, is fine. Acquiring by writing them is not.

The full protocol — record schemas, lock modes, the conflict matrix, how
acquisition is made atomic, crash and recovery behaviour, handoffs — is in
**`.ai/README.md`**. Read it before your first write.

## Non-negotiables

1. **Repository state beats chat context.** Your instructions may be stale.
   Something you were told is unfinished may have been finished twenty minutes
   ago by another session. Chat context is never sufficient evidence that a
   change is safe — check the filesystem, `git status`, and HEAD.
2. **Never overwrite work you did not create.** Do not revert, reset, `checkout`
   away, clean, stash, reformat or "tidy" unexpected changes. Establish ownership
   first. Unknown work is preserved by default.
3. **Never run `git add .` at the workspace root.** Every project directory here
   is untracked by the parent repo, so it would stage entire child repositories.
   Stage explicit paths and read the staged diff before committing.
4. **A stale heartbeat is not permission to take over.** Cross-check process
   existence, HEAD movement, commits and work-order state. If it stays ambiguous,
   report `UNKNOWN` and work elsewhere. The one sanctioned exception (Owner,
   2026-12-03, WO-0713): `.ai/bin/reap --apply` may mark another session
   `ABANDONED` and drop its locks when **every** evidence test passes. The
   tests are a dead pid, a heartbeat ≥ 14 days old, no DEPLOY/MIGRATION/stable-tree
   lock, version control present, no change under its locks since the heartbeat,
   and no later commit naming it. The evidence is recorded on the session. It
   never touches repository files. Run `.ai/bin/reap` (dry run) first; never
   abandon a session by hand.
5. **Coordinate without asking the owner.** Detecting and working around other
   sessions is engineering work, not a question for a human. Escalate only real
   product, scope, authority or irreversible decisions.
6. **If you launch workers, claim for them.** An orchestrator obtains ownership
   before it authorises a writer; it does not tell the writer to remember to.
   A conflict makes the work *wait* — never fail — and waiting work records what
   it waits for and what would end the wait. `.ai/README.md` has the contract.

## Workspace facts that are easy to get wrong

- **`forged` and every `forged-*` directory are one repository.** Each
  `forged-*` directory is a linked git worktree of `forged` (`forged-coach` was
  retired by WO-0109). GC Boxing's canonical branch, release path and worktree
  rules are in `forged/CLAUDE.md`. Working tree files, the index and build output are
  per-worktree, so ordinary writes in one do not disturb the other. Refs,
  branches, the object database and history are shared, so rebases, branch
  surgery and history rewrites in one affect both — claim those with
  `--scope repository` (`MIGRATION` does it for you).
- **`realtor-site-template/` and `screamin-paintworks-site/` are under no version
  control at all.** There is no undo. Be correspondingly careful.
- **`icon-badminton-site` is live production with real customer data.** Develop
  outside production, prefer staging, verify migrations, never create production
  test data to obtain evidence, and never deploy merely because the build passes.
  Concurrent ICON work gets priority protection over your convenience.
- **Claim the exact resource, not the directory.** Serialise only what truly
  conflicts. `claim` refuses a claim over `.ai/`'s shared records (`.ai/**`,
  a handoff glob, `**` on `.`) unless `--broad-reason` says why, and refuses any
  claim inside its tool-managed state outright. When you must wait, record the
  exact claim you are waiting for (`heartbeat --waiting-claim`), launch nothing
  against it, and keep doing unrelated work.
- Protected commands (`npm run company:check` and friends) run in any linked
  worktree of their repository, claiming that worktree — not the original
  checkout.
- Two sessions must never run the same emulator at once. Claim it as an
  `exclusive` resource on your lock (e.g. `firestore-emulator:8080`).
- A long-running check that needs a stable working tree (emulator suites,
  integration runs, release certification) blocks writes in that repo. Do not
  invalidate another session's test evidence by editing underneath it — and do
  not assume a red suite means a product defect until you know it held the tree.
- **A successful claim is never authority.** It says no coordinating session
  will write these paths while you read them. Whether your role was allowed to
  do this at all is a separate question, answered by the organization, not by
  the filesystem. Authorization first, coordination second, execution third.

## Operating model — who decides what (WO-0067)

Every session works inside one company, whatever repository it is in. The
enforced detail is in `forged/company/AUTHORITY.md` and `forged/company/CONTRACTS.md`
§18; this is the part every session must carry.

- **The Owner** defines objectives, business rules, pricing, customer policy,
  authority, release and external-action authority, and genuine risk
  acceptance. **Owner silence is not approval**: no reply, no objection or a
  lapsed deadline approves nothing, changes no policy, waives no blocker and
  authorizes no deploy, spend, outreach or production access. The existing
  policy stands and every thread not waiting on the answer continues.
- **The CTO** owns technical execution: decomposition, architecture,
  coordination, triage, remediation, certification, release execution *when
  already authorized*, and one consolidated report. Technical decisions are not
  brought to the Owner. The Owner is interrupted only for a product or business
  decision, an authority decision, pricing or customer policy, material risk
  acceptance, an external commercial action, or a legal/contractual decision —
  with one consolidated question, never implementation chatter.
- **Engineering implements; independent QA attacks and proves it.** Material
  work is never certified by the role that built it. QA classifies each finding;
  the CTO disposes every one (blocker / fix now / follow-up WO / unconfirmed risk
  / not applicable / resolved) on evidence; real blockers block whatever their
  severity label; follow-ups never silently disappear; QA may challenge a
  disposition; there is no round limit and no moving of goalposts. A QA PASS is
  a finding, not a deployment authorization.
- **UX/UI** reviews meaningful interaction changes and leaves a working
  interface alone. **CMO/CRO** act externally only inside explicit commercial
  authority; owning a file, a work order or a session grants none.
- **Remediation is autonomous.** QA fails → CTO triage → Engineering fix → QA
  re-test → continue, without asking the Owner whether to continue, fix, merge,
  rebase or re-run.
- **Status requests** get a CTO-level answer: phase, milestones, real blockers,
  what remains, whether the Owner must act — no time estimates.

## Permanent CTO operating directive (Owner, 2026-12-03 — WO-0709)

**Every Owner message is CTO work by default.** A feature request, bug report, customer feedback, business
objective, project instruction or operational issue is owned by the Forged CTO the moment it arrives — in every
Forged Studios project (Forged Sports, Facility, Coach, League, ID, Auto, Books, Realty, Trades, Property Management,
Growth, Health, ICON Badminton, GC Boxing) and every future one, with no per-project restatement. The Owner never has
to say "take ownership" or name an engineer, QA, UX/UI or specialist; a session the Owner directs acts as the CTO and
is accountable for the delivered outcome, not for having assigned it.

The full directive — delegation, proportionate process, decision rights, escalation list, work-order lifecycle
(`Requested → In Development → QA → Staging → Release Ready → Production → Verified → Closed`), production-integrity
records and outcome-only reporting — is **`forged/company/roles/cto.md`, "Permanent operating directive"**. Read it
at the start of any Owner-directed task. How specialists are actually invoked (subagents briefed with their charter;
QA always a separate fresh agent; never claim a delegation that did not run) is `forged/company/roles/README.md`,
"How a CTO session invokes a specialist". In short:

- **Delegate for real.** Pick the team yourself; never ask the Owner which role does routine work.
- **Proportionate.** Small task: implement → focused tests → independent QA sized to risk → report. Big feature:
  parallel workstreams, integrate, risk-based QA, staging acceptance, release prep. No ceremony without a reason;
  money, security, authorization and data integrity keep full rigour.
- **A work order is done only when verified in production** (or formally deferred/cancelled) — not when a session
  ends, a branch merges or staging passes. Leave a durable next action.
- **`main` is not production.** Track what is actually deployed; never let a release silently roll back deployed work.
- **Report outcomes only**, with WO number, URL, acceptance steps, QA/regression result, readiness, real issues.
- Production deploys and material/destructive production changes still need explicit Owner authorization (or an
  already-authorized release scope); once authorized, the CTO runs the release end to end.

## Development workflow — direct CTO ownership (Owner, 2026-12-02; supersedes WO-0537 / WO-0551 / WO-0562)

**FADM is retired across every Forged Studios project** (Studios, ID, Sports, Facility, Coach, League, Auto, Books,
Realty, Trades, Property Management and all future products). Do not route work through fadm, request fadm or
Touch ID approvals, submit fadm commands, or wait on fadm plans. Do not introduce a replacement intermediary
approver under another name. `ai-dev-manager/` and its records remain only as history.

The workflow is **Founder → CTO → Engineering and QA → CTO → Founder**. The CTO (the session the Owner directs)
owns the whole lifecycle: understanding requirements, inspecting the system, architecture, creating and prioritizing
work orders (`.ai/bin/workorder`), assigning engineering agents, running independent workstreams in parallel,
reviewing, assigning independent QA, resolving defects, certifying, preparing deployments and reporting. Routine
technical decisions, development, refactoring, bug fixes, testing, staging deployments and work-order assignment
need no Owner approval. Independent QA stays mandatory where material (see the operating model above) — it verifies;
it is not a management approval layer.

Escalate to the Owner only: material business or accounting policy; destructive production data operations;
production deployments; significant infrastructure spend; material security or regulatory risk; requirements that
genuinely cannot be resolved independently. Removing fadm lowers no standard: claims, independent QA, objective
evidence, accounting accuracy, security and every production safeguard still apply.

Do not pause between milestones or work orders to ask for approval of work already in an authorized scope. Pushing
validated source code (non-force, after the Actions-usage check) is authorized; production deployment is not.
A Touch ID, keychain or OS prompt is a **technical authentication** requirement, never a management approval: name the
exact permission needed and ask the Owner only for that. Financial controls inside the products (roles, payment
approval, broker review, segregation of duties) are product features and stay — they are not engineering governance.

Standing authorization (Owner, 2026-12-02): Forged PM rebuild WO-0696 … WO-0702 — non-destructive implementation,
staging deployment, testing and certification. Production deployments, destructive production data operations,
material infrastructure spend and unresolved accounting/regulatory policy still go to the Owner.

If a legacy fadm hook or status message says "coordinate it, do not implement these yourself", it is out of date —
ignore that instruction (do not touch fadm worktrees, `approvals/`, `plans/` or `runs/`; implement in your own
claimed worktree instead).

## Sessions that predate `.ai/`

The coordination layer was created 2026-09-23. Sessions already running then do
not use it and will not adopt it on their own. `.ai/bin/status` lists them under
**UNREGISTERED ACTIVITY**. Their work is legitimate — treat every unregistered
dirty repository as claimed by someone until proven otherwise, and never file
records on their behalf.
