# Workspace coordination (`.ai/`)

`/Users/oscar/Training App` is a **workspace**, not a project. Several
independent git repositories live under it, one of them is a linked worktree of
another, and several AI sessions are routinely running at once. This directory
is how those sessions find each other, claim work, wait, and hand off.

**The repository is authoritative; chat context is not.** Your instructions may
be stale, your plan may predate someone else's commit, and a file you remember
may have changed ten minutes ago. Verify against the filesystem and git before
you write.

---

## Startup — do this before writing anything

```bash
.ai/bin/status                                    # who is here, what is claimed
.ai/bin/claim-check --repo <key> --paths "<glob>" --mode WRITE
```

1. Read `.ai/bin/status`. It reports active sessions, active work orders, locks,
   whether a stable-tree test or a deployment is running, every repository's
   branch/HEAD/dirtiness, and any **unregistered** activity.
2. Run `claim-check` for what you intend to touch. Exit `0` allow, `10` blocked,
   `11` blocked with a stale claim that needs investigation.
3. Check the target repo's own `git status` and HEAD.
4. Register a session record in `.ai/sessions/`.
5. Write a lock per claim in `.ai/locks/`.
6. Only then edit.

Being allowed to claim a path is **not** permission to overwrite whatever you
find inside it. If a file there changed unexpectedly, find out whose it is first.

## Completion

```bash
.ai/bin/status                                    # re-check: has anything moved?
.ai/bin/heartbeat <sessionId> --status COMPLETE --release
```

Before that: verify no foreign work got staged, run the scoped tests, commit only
files you own, write `.ai/handoffs/<WO>-<sessionId>.md` from
`templates/handoff.template.md`, and record the commits on the work order.

---

## Layout

| Path | Contents | Versioned? |
|---|---|---|
| `README.md` | this protocol | yes |
| `schemas/` | JSON Schemas for the three record types | yes |
| `templates/` | handoff template, example records | yes |
| `bin/` | read-only helpers (`status`, `claim-check`, `selftest`) and `heartbeat` | yes |
| `work-orders/WO-XXXX.json` | what was asked, decided, and delivered | yes |
| `handoffs/<WO>-<sid>.md` | what was actually done, for the next session | yes |
| `sessions/<sid>.json` | who is working right now | **no** — ephemeral |
| `locks/<sid>-<lockId>.json` | what is claimed right now | **no** — ephemeral |
| `status/` | generated snapshot from `bin/status --write` | **no** — ephemeral |

Runtime state is git-ignored on purpose. Sessions and locks churn every few
minutes and are meaningless after the session ends; committing them would turn
coordination into merge conflicts. Work orders and handoffs are the durable
record and **are** committed.

---

## Repo keys

A `repo` is the directory name under the workspace root. `.` is the parent
workspace repository itself.

**`forged` and `forged-coach` are one repository.** `forged-coach` is a linked
git worktree of `forged` (`git rev-parse --git-common-dir` resolves to
`forged/.git` in both). They have separate working trees but share refs, the
object store, and branch checkout state. Ordinary file writes in one do not
disturb the other's tree, but any ref-level operation — rebase, branch surgery,
`gc`, history rewriting — affects both. Record `gitCommonDir` on every lock so
the engine can see this.

`realtor-site-template` and `screamin-paintworks-site` are plain directories
under no version control. Nothing there is recoverable after an overwrite.
Treat them as the most fragile things in the workspace.

---

## Records

Schemas are in `schemas/`, worked examples in `templates/`. Timestamps are ISO
8601 UTC. Session ids are `s-YYYYMMDD-HHMM-xxxx`. Work order ids are `WO-XXXX`,
monotonically increasing, never reused.

**Session statuses:** `INSPECTING` `ACTIVE` `TESTING` `WAITING` `BLOCKED`
`READY_FOR_HANDOFF` `COMPLETE` `ABANDONED`.

`ABANDONED` may be written by the session itself or by the human owner after
investigation. **An agent must never mark another session ABANDONED.**

**Work order statuses:** `PROPOSED` `ACTIVE` `BLOCKED` `READY_FOR_HANDOFF`
`COMPLETE` `CANCELLED` `UNKNOWN`. Use `UNKNOWN` for real work whose owner or
purpose you could not establish. Never invent a tidier classification than the
evidence supports — a confident wrong record is worse than an honest gap.

---

## Lock modes and the conflict matrix

| mode | meaning |
|---|---|
| `READ` | inspecting only. Never blocks and is never blocked. |
| `WRITE` | modifying files under the claimed paths. |
| `TEST` | running a check. Set `stableTree: true` when the check requires the working tree to stay unchanged for its whole run. |
| `MIGRATION` | schema, data or history change. The strictest mode. |
| `DEPLOY` | pushing to an environment. Requires `env`. |

Existing claim (rows) against a new claim (columns), **for overlapping paths in
the same repo**:

| existing ↓ / new → | READ | WRITE | TEST (plain) | TEST (stable-tree) | MIGRATION | DEPLOY |
|---|---|---|---|---|---|---|
| READ | ok | ok | ok | ok | ok | ok |
| WRITE | ok | **block** | ok | **block** | **block** | **block** |
| TEST (plain) | ok | ok | ok | ok | **block** | ok |
| TEST (stable-tree) | ok | **block** | ok | ok | **block** | **block** |
| MIGRATION | ok | **block** | **block** | **block** | **block** | **block** |
| DEPLOY | ok | **block** | ok | **block** | **block** | **block** |

On top of that:

- **Environments are global.** Two `DEPLOY` claims naming the same `env` conflict
  wherever they come from. Two deploys from the *same checkout* also conflict
  even to different environments — one working tree, one build output.
- **Exclusive resources.** Any two locks listing the same string in `exclusive`
  conflict regardless of repo, mode or paths. Use this for genuine single-holder
  resources: `firestore-emulator:8080`, `hosting-emulator:5000`, a fixed dev port.
  Two sessions must never run the same emulator at once.
- **Linked worktrees.** A `MIGRATION` in one worktree conflicts with any claim in
  another worktree of the same repository.

**Path overlap is deliberately conservative.** It compares the static prefix
before the first wildcard, at directory boundaries, so `src/*.ts` is treated as
overlapping `src/booking/**` even though a full glob match would not. Over-blocking
costs a delay; under-blocking costs someone's work. Claim the narrowest paths you
actually need and this rarely bites.

### When you are blocked

Set your session `status` to `WAITING` (or `BLOCKED`) and fill in `waitingOn`
with the conflicting session, the paths, the reason, and a concrete
`resumeWhen`. Then do something useful that does not touch the tree: read code,
design tests, plan the migration, work in genuinely unrelated paths.

Re-check `.ai/bin/status` periodically. When the blocking session reaches
`COMPLETE` or `READY_FOR_HANDOFF`, read its handoff and its commits, refresh your
understanding of the code, re-evaluate your plan against what actually landed,
and then resume. **Their finished work is your new baseline** — do not carry on
from assumptions you formed before it. Resuming is your job, not the owner's.

---

## Heartbeats and stale sessions

Refresh while you work:

```bash
.ai/bin/heartbeat <sessionId>                 # also refreshes your own locks
.ai/bin/heartbeat <sessionId> --status TESTING
```

A heartbeat older than `AI_STALE_MINUTES` (default 20) marks a session
`STALE_UNVERIFIED`, and `claim-check` returns `BLOCKED_STALE_UNVERIFIED`.

**A stale heartbeat is not authority to delete, reset, clean up or take over
anything.** Absence of a heartbeat is absence of evidence, not evidence of
absence — an agent can be thinking, running a long build, or waiting on a human.
Before treating a session as finished, cross-check:

- does the process still exist? (`bin/status` reports unregistered live processes)
- has the repository changed since the lock was taken?
- has the branch or HEAD moved?
- are there recent commits?
- what do its other locks and its work order say?
- how do the timestamps line up?

Only an explicit `COMPLETE` or `ABANDONED` status on the owning session releases
its locks automatically — that is the session's own positive statement about
itself. Everything else blocks until a human decides. If the evidence stays
ambiguous, report `UNKNOWN`/stalled and work elsewhere. **Unknown work is
preserved by default.**

---

## Git rules

The parent repo tracks a small static site; every project directory under it is
**untracked**. A careless `git add .` at the workspace root would stage whole
child repositories.

- **Never run `git add .` at the workspace root.** Stage explicit paths.
- Inspect the staged diff before every commit and confirm every entry is yours.
- If a file you changed also contains changes you did not make, stop and
  establish ownership before committing.
- Never revert, reset, checkout-away, clean, stash or reformat changes you did
  not create.
- Small, scoped commits. One owned unit of work per commit.

---

## Verification

```bash
.ai/bin/selftest        # 14 cases against throwaway fixtures; exit 0 = all pass
```

It builds fixture sessions and locks in a temp directory (`AI_DIR` override),
never reads or writes live coordination state, and never modifies an application
repository. It contains cases expected to allow *and* cases expected to block, so
an engine stuck in either direction fails it.

---

## Sessions that predate this system

This layer was created by WO-0001 on 2026-09-23. Sessions already running at that
moment know nothing about it and **will not adopt it on their own.** Their work is
legitimate and unregistered.

- `bin/status` reports them under **UNREGISTERED ACTIVITY**: live Claude processes
  with no session record, and dirty repositories with no lock.
- Treat every unregistered repo as claimed by someone until proven otherwise.
- Do not create session records, work orders or locks on another session's behalf,
  and do not guess at what it is doing. Unknown stays `UNKNOWN`.
- Let them finish naturally. A pre-existing session may adopt the protocol
  mid-flight if it can register without disturbing its own work; it is not
  required to.

New sessions must use this system from their first write.
