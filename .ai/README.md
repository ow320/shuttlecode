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
.ai/bin/claim --session <id> --work-order WO-XXXX \
              --repo <key> --path '<glob>' --mode WRITE
```

1. Read `.ai/bin/status`. It reports active sessions, active work orders, locks,
   whether a stable-tree test or a deployment is running, every repository's
   branch/HEAD/dirtiness, and any **unregistered** activity.
2. Work out your task and its work order.
3. Run `.ai/bin/claim`. It registers your session and takes your locks as one
   atomic transaction. **Exit 0 is the only thing that permits you to write.**
   A new session is given an **owner token**, printed once; keep it if a process
   other than you or your descendants will ever claim under that session
   (see *Session ownership* below). Under Claude Code the session is also
   **anchored** to your Claude Code process, so your later shells prove
   ownership without the token (*Session anchor*, below).
4. Check the target repo's own `git status` and HEAD before editing.
5. Edit. Heartbeat while you work.
6. Release at completion or handoff.

### `claim` grants ownership. Nothing else does.

`claim-preview` answers a read-only question — *would this look safe right
now?* — and **reserves nothing**. Between its answer and your first edit,
another session can take the same paths. It is useful for planning, for
reporting, and for deciding what to do while blocked. It is not permission.
Neither is `status`, and neither is having a session record.

```
WRONG:  claim-preview  ->  edit files
RIGHT:  claim          ->  edit files
```

`claim-check` is a deprecated alias of `claim-preview`. It forwards its
arguments and exit codes unchanged and prints a deprecation notice on stderr.
It was renamed because the old name reads like an authorisation command.

### Never hand-create ownership records

Do **not** write files into `.ai/locks/`, and do not create a session + lock
pair by hand, in order to take ownership. That is precisely the
read-decide-write sequence that lets two agents both conclude the same paths
are free — the race `claim` exists to eliminate. Manual creation is not a
supported acquisition path, and a hand-written lock will not have been
evaluated against anything.

Reading those files to understand the current state is fine, and so is editing
a record you already own for administrative reasons. Acquiring by writing them
is not.

Being allowed to claim a path is **not** permission to overwrite whatever you
find inside it. If a file there changed unexpectedly, find out whose it is first.

## Completion

```bash
.ai/bin/status                                    # re-check: has anything moved?
.ai/bin/heartbeat <sessionId> --status COMPLETE --release
# or, to drop ownership without ending the session:
.ai/bin/claim --session <sessionId> --release-all
```

Before that: verify no foreign work got staged, run the scoped tests, commit only
files you own, file your handoff, and record the commits on the work order.

### Handoffs are a resource each, not a shared directory

A handoff's name is derived from the work order and the session, both known
from the start, so the writer can claim the exact file it is going to create:

```bash
.ai/bin/handoff path  --work-order WO-0016 --session <id>   # .ai/handoffs/WO-0016-<id>.md
.ai/bin/handoff write --work-order WO-0016 --session <id> --file handoff.md
```

`write` is the whole lifecycle: claim that one file, write it through a temp
file and a rename so no reader sees half of it, record it on the work order,
and hand the claim straight back. Everything else the session owns is
untouched. A second write of the same handoff is refused (exit `5`) rather than
overwriting evidence — a correction is a new record, `--attempt N` if it belongs
to the same work and session. Content comes from `--file`, or on stdin, and
`templates/handoff.template.md` is the shape.

**Do not claim `.ai/handoffs/WO-XXXX-*`, and never the directory.** A pattern
reserves other sessions' handoffs along with yours. Since WO-0067 `claim` refuses
it (see *Narrow ownership of this layer's own files* below). Two sessions filing
different handoffs must not wait for each other; two aiming at the same file
still must, and do, because they claim the same path. A work order can have
more than one handoff — a second session resumed it, or a run had a second
attempt — and those are different records of different work, so they do not
contend either.

The work-order record itself *is* shared. `handoff write` and `workorder set`
update it inside the coordination mutex: the record is re-read and rewritten in
one critical section a few milliseconds long, so two sessions recording their
own results cannot lose each other's. That is deliberately not a claim — a
claim on a record would be held for the length of a session, and everything
else wanting a different field of it would wait that long.

### Narrow ownership of this layer's own files (WO-0067)

The parent repository `.` holds this layer's state, and a claim there is
judged before any conflict is looked at:

- **Tool-managed state is never claimed.** A `WRITE`/`TEST`/`MIGRATION`/`DEPLOY`
  pattern that **can match** anything inside `.ai/sessions`, `.ai/locks`,
  `.ai/runtime`, `.ai/certifications` or `.ai/status` is `INVALID` (exit `2`),
  whatever reason is given: only `claim`, `heartbeat` and `guarded` write there,
  under the mutex. It is judged on what the pattern can match, segment by
  segment and after brace expansion — `.ai/lock?/*`, `.ai/[l]ocks/x`,
  `{.ai/locks/x,foo}`, `.ai/*/s-1.json`, `.a*/locks/x` and `**/*.json` are all
  refused — not on its literal head (QA-WO67-10). The only patterns that may
  cover it are the whole layer and the whole repository — `.ai/**`, `.ai`, `*` and
  `**` (QA-WO67-15: a literal path claims its subtree) — and
  those are BROAD (below).
- **Shared records are claimed one file at a time.** An exact handoff or
  work-order file is fine. A pattern that covers `.ai/handoffs` or
  `.ai/work-orders` — `.ai/**`, `.ai/handoffs/WO-0010-*`, `**` on `.`, or no
  `--path` at all on `.` — is **BROAD** and is `INVALID` unless the claim says
  why: `--broad-reason '<why>'` (or `broadReason=` in `--claim`, `broadReason`
  in `--request-json`). The reason is stored on the lock and `status` prints it.
- `READ` is never judged: it blocks nobody.
- A governance change that needs one policy file claims that file
  (`.ai/README.md`), not the directory. `claim-preview` answers the same way.

Locks already on disk are not re-judged; this is a claim-time rule like the
spelling rules above.

---

## Layout

| Path | Contents | Versioned? |
|---|---|---|
| `README.md` | this protocol | yes |
| `schemas/` | JSON Schemas for the three record types | yes |
| `templates/` | handoff template, example records | yes |
| `bin/` | `claim` (the only way to acquire ownership), `status`, `claim-preview`, `claim-check` (deprecated alias), `heartbeat`, `workorder`, `handoff`, `guarded`, `selftest`, `racetest` | yes |
| `work-orders/WO-XXXX.json` | what was asked, decided, and delivered | yes |
| `handoffs/<WO>-<sid>.md` | what was actually done, for the next session | yes |
| `certifications/<ts>-<repo>-<cmd>.json` | provenance for one protected run: what it held, and whether the tree held still | **no** — ephemeral |
| `sessions/<sid>.json` | who is working right now | **no** — ephemeral |
| `locks/<sid>-<lockId>.json` | what is claimed right now | **no** — ephemeral |
| `status/` | generated snapshot from `bin/status --write` | **no** — ephemeral |
| `runtime/` | the coordination mutex while a claim is in flight | **no** — ephemeral |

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
`forged/.git` in both). `claim` records `gitCommonDir` on every lock so the
engine can see this.

What is **shared** between linked worktrees, and therefore contended:

- refs and branches (and a branch can be checked out in only one worktree)
- the object database, `packed-refs`, reflogs, history
- repository config, hooks, remotes, stash

What is **worktree-local**, and therefore not contended:

- the working tree's files
- that worktree's index and `HEAD`
- build output and installed dependencies (`node_modules`, `.next`, `out`, `dist`)

So two sessions writing files in two worktrees of one repository do **not**
conflict — that would be inventing a conflict. But anything touching shared
state does. Express that with `scope`:

| `scope` | covers | conflicts |
|---|---|---|
| `worktree` (default) | files in one working tree | only within that repo key, on overlapping paths |
| `repository` | refs, branches, object database, history | across every linked worktree, regardless of paths |

`MIGRATION` defaults to `repository`. Set `scope=repository` by hand for any
other operation that touches shared state — a rebase, a branch move, a `gc`.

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

`ABANDONED` may be written by the session itself, by the human owner after
investigation, or by `.ai/bin/reap --apply` (Owner protocol amendment,
2026-12-03, WO-0713). **An agent must never mark another session ABANDONED by
hand or by any other means.** `reap` abandons a session only when every one
of its evidence tests passes:

- the recorded pid is dead;
- the heartbeat is at least 14 days old (the threshold can be raised, never lowered);
- the session holds no DEPLOY, MIGRATION or stable-tree lock;
- every locked path is under version control or gone;
- no working-tree change under its locks is newer than its heartbeat;
- no commit on that HEAD since then names its session or work order.

Each test is re-run under the coordination mutex before the record changes.
The evidence goes into the session's `abandonment` field and into
`runtime/reap-log.jsonl`. Only ownership records change; repository files,
including uncommitted work, are never touched and stay protected by "never
overwrite work you did not create". Anything short of full evidence stays
`UNKNOWN`. `.ai/bin/reaptest` (run by `selftest`) holds the adversarial cases.

`COMPLETE` and `ABANDONED` are final. `claim` refuses to act under a session in
either status (`SESSION_TERMINAL`, exit `14`) instead of quietly setting it back
to `ACTIVE` — which is how a finished session's forgotten lock used to come back
to life. Start a new session instead. A claim otherwise keeps the session's own
status: a `WAITING`/`BLOCKED` session that acquires becomes `ACTIVE` (and its
`waitingOn` is cleared), anything else — `TESTING`, `INSPECTING`,
`READY_FOR_HANDOFF` — stays as the session last said, unless `--status` is given.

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
  Two sessions must never run the same emulator at once. **A resource ending in
  `:<port>` also conflicts with any other resource on that port, whatever it is
  called** — one session's `firestore-emulator:8080` and another's
  `firebase-emulator:8080` are one emulator, and matching only identical strings
  made that collision invisible. Name ports in your exclusives and the spelling
  stops mattering.
- **Linked worktrees.** A `MIGRATION` in one worktree conflicts with any claim in
  another worktree of the same repository.

**Path overlap is deliberately conservative.** Two patterns are compared by
their *head* — the literal text before the first wildcard. Every path a glob can
match begins with its head, so heads that diverge mean the patterns can share no
path at all; heads where one is a prefix of the other are treated as
overlapping even when a full glob match would not be, which is why `src/*.ts`
still conflicts with `src/booking/**`. A pattern with no wildcard is a path: it
covers that file, or that directory's subtree, so `app/foo` does not cover
`app/foobar.ts`. Over-blocking costs a delay; under-blocking costs someone's
work. Claim the narrowest paths you actually need.

That argument only holds if one file cannot be spelled two ways, so before the
head is taken every pattern is **normalised**:

- `//` collapses, and `.` segments and a leading `./` drop;
- an **absolute** pattern is rewritten relative to the claimed repository when
  it spells a path inside it (`<workspace>/forged/company/lib/x.mjs` with
  `--repo forged` *is* `company/lib/x.mjs`, and is stored that way); any other
  absolute pattern — including `/company/...`, which is not a repo-relative
  spelling — is refused as `INVALID`;
- **any `..` in the pattern text is refused** as `INVALID` — written out
  (`docs/../company/lib/x`), half-written with a brace supplying the separator
  (`z{/,}../x`), or part of a name (`v1..2`, the `..?*` idiom). Name the path
  without it, or claim the directory. Dots inside a bracket class are exempt
  (`app/[...slug]/**` is fine): each class is one character, judged below.
  Every narrower rule tried before this one had a bypass, so the rule is the
  blunt one;
- **unbalanced** braces or brackets — a `{` or `[` that never closes, a stray
  `}` or `]` — are refused as `INVALID`. This is also what stops a `--paths`
  list with an unclosed brace (`a{,company/lib/**`) from being read as one
  pattern;
- as a second belt, braces are **expanded** (nested, single-item `{x}`
  included, at most 64 alternatives — more is `INVALID`, split the claim), each
  alternative is resolved (`.` dropped, `..` popped), and it must still begin
  with the pattern's literal head; a segment that could match exactly `..`
  through a class, extglob or escape is refused outright. A class counts as able
  to produce a `.` if it lists one, spans one in a range, is negated
  (`[!x]`, `[^]]`), or uses any POSIX/collating class (`[[:punct:]]`,
  `[[:graph:]]`, `[[.x.]]`) — deciding which of those truly exclude `.` is
  dialect-modelling this deliberately avoids. This belt also judges locks
  already on disk, which never passed the claim-time rules. `*` and `?` are
  taken never to match the special `.`/`..` entries, as in git pathspecs, zsh,
  minimatch and bash with `globskipdots`. Everyday patterns are unaffected:
  `**/*.{ts,tsx}`, `package{,-lock}.json`, `.env.{local,staging}`,
  `*.test.[jt]s`, `app/[id].tsx`, `app/[...slug]/**`, `logo@(2x|3x).png`,
  `src/.*`, and Next.js optional segments `app/[[id]]/…`, `app/[[...slug]]/…`
  (read as names, not as a class holding a collating symbol). Look-alike dots
  (fullwidth `．．`, `‥`) are ordinary names, not `..`, on this volume. Note
  that the Mac's own `/bin/bash` 3.2 *does* expand `.*` to include `.` and `..`:
  a claim pattern is a declaration compared by the rules above, never something
  to hand to a shell glob, and a shell glob is never a claim scope;
- **a comma separates patterns, everywhere**: `--path 'apps/**,packages/**'` is
  two patterns and is stored as two, exactly like `--paths`. Commas inside a
  brace list do not split (`*.{json,md}` is one). Locks written before this —
  which stored such a value as ONE string and so enforced only its first entry
  — are read as the list they were meant to be (split at top-level commas, or
  at every comma if the braces do not balance); the files are interpreted, never
  rewritten. A file whose *name* contains a comma must be claimed with the
  comma escaped (`--path 'a\,b.txt'`) or through its directory. Only brace
  lists protect a comma: one inside a bracket class (`[,x]`) **does** split, so
  write such a class differently or claim the directory. A list that splits to
  nothing (`--path ','`, `--paths ' , '`) is `INVALID` — the whole-repository
  default applies only when no path flag is given at all. `guarded` splits a
  manifest's `paths` the same way, so its tree digest covers exactly the
  patterns its claim holds;
- heads are compared **case-insensitively**, and in Unicode NFC, because the
  workspace volume is APFS with default options, which is case- and
  normalisation-insensitive: `Company/lib/x` and `company/lib/x` are one file.
  On a case-sensitive volume this over-blocks, which is the safe direction.

What counts as a wildcard is a statement about the dialects in use here, not
about every conceivable one: `*`, `?`, `[`, brace alternation `{`, negation `!`,
and extglob `+(` / `@(`. Braces are **not** expanded — `{` simply ends the
head, so `company/{lib,other}/x` is compared as `company/`: conservative, never
under-blocking. A bare `(` stays literal so that Next.js route groups like
`app/(marketing)/**` keep their full head. Until WO-0022 none of this happened,
and `Company/lib/x.mjs`, `docs/../company/lib/x.mjs` and `company//lib/x.mjs`
were all acquired while `company/lib/**` was held.

Until WO-0016 the head was truncated back to its directory, so every pattern in
one directory conflicted with every other and `.ai/handoffs/WO-0010-*` blocked
`.ai/handoffs/WO-0011-*`. `AI_PATH_OVERLAP=legacy` still reaches that rule, for
the tests that have to be shown failing against it; nothing else sets it.

### When you are blocked

Set your session `status` to `WAITING` (or `BLOCKED`) and fill in `waitingOn`
with the conflicting session, the paths, the reason, and a concrete
`resumeWhen`. Then do something useful that does not touch the tree: read code,
design tests, plan the migration, work in genuinely unrelated paths.

**WAITING_ON_CONCURRENT_WORK means exactly this:** nothing was written to the
contested resource, nothing was launched against it, and the session may keep
working on resources it can genuinely claim. Name the claim you are waiting to
make with `heartbeat --waiting-claim 'repo=<key>;mode=<MODE>;paths=<glob>'`
(WO-0067). With it on record, claiming *unrelated* work leaves the session
`WAITING` and its `waitingOn` intact — the wait does not vanish because you
found something else to do — and only a claim that covers the named one
resumes it (`ACTIVE`, `waitingOn` cleared, same session id, work order, owner
token and every lock already held). A `waitingOn` without `claim` resumes on
any acquisition, as it always did.

Re-check `.ai/bin/status` periodically. When the blocking session reaches
`COMPLETE` or `READY_FOR_HANDOFF`, read its handoff and its commits, refresh your
understanding of the code, re-evaluate your plan against what actually landed,
and then resume. **Their finished work is your new baseline** — do not carry on
from assumptions you formed before it. Resuming is your job, not the owner's.

---

## Atomic acquisition

Ownership is acquired by `.ai/bin/claim`, never by writing files into
`.ai/locks/` by hand.

### The primitive

`mkdir(2)`. POSIX requires directory creation to be atomic and to fail with
`EEXIST` if the name exists, so among any number of simultaneous contenders
exactly one `mkdir` succeeds. Node surfaces that as `fs.mkdirSync` throwing
`EEXIST`. This workspace is on a local APFS volume, where the guarantee holds.
It would **not** hold over NFSv2 or some SMB mounts — if this tree is ever moved
onto a network filesystem, this assumption has to be re-checked.

The winner of that `mkdir` owns `.ai/runtime/claim-mutex/` and, inside it, does
the whole transition: read current state, evaluate every requested claim, write
the session record and the lock files, release. Because the evaluation and the
commit happen under the same mutex, the losing contender cannot observe the
stale "looks free" state that the naive read-decide-write sequence exposes.

A single global mutex is used rather than one lock file per path because
conflict detection is **relational** — overlapping globs, shared environments,
exclusive resources, linked worktrees — and does not reduce to a single
canonical filename that contenders could race on individually.

The same mutex covers every other coordination-state transition: `claim
--release`, `heartbeat` (including `--release`), `handoff write`'s release, and
work-order updates. The critical section reads `.ai/` and performs a few renames. Nothing else. Repo
discovery, which spawns `git`, happens *before* the mutex is taken. **Never hold
the mutex across a build, a test, an edit or a deploy** — it exists only for
coordination-state transitions, and is held for roughly a millisecond.

### Writes are crash-safe

Every record is written to a temp file and moved into place with `rename(2)`,
which is atomic: a reader sees the old file or the complete new one, never a
half-written one. That includes `heartbeat`, which until WO-0022 rewrote
session and lock files in place, outside the mutex: a heartbeat that had just
read a lock could write it back after `claim --release` removed it. It now runs
under the mutex and refreshes only locks that still exist, so a released lock
stays released; if the mutex is busy it exits `12` having written nothing. Temp names end in `.tmp-…` so that a remnant left by a crash
is invisible to readers, which only consider files ending in `.json`.

### All-or-nothing

One `claim` call can request several paths, in several repositories. If any one
of them conflicts, **none** are acquired. A blocked claim writes nothing, so a
session can never end up holding the uncontended half of a transaction it did
not win. Locks acquired together share a `txId`.

That holds for I/O failures too. The commit writes one file at a time, so a
full disk on the second rename used to leave the first lock on disk with no
session record behind it. Now every file the transaction wrote is recorded with
what was there before, and on any failure — still holding the mutex, so no
reader sees the intermediate state — each new file is removed and each replaced
file gets its previous bytes back. The result is `INTERNAL_ERROR` with
`rolledBack: true`, or `rolledBack: false` plus `rollbackErrors` naming the
files a human must look at.

### Idempotency

`lockId` is derived from the content of the claim — repo, mode, paths, env,
scope, exclusive resources. Re-claiming exactly what you already own maps to the
same file, refreshes it, and returns `ALREADY_OWNED` with exit 0. (Stored paths
are kept as written, so `lockId`s of existing locks do not change; normalisation
applies to comparison.) No duplicate
lock is created. Claiming *more* is evaluated as a new claim (your own locks
never block you). Giving ownership back is always explicit: `--release <lockId>`
or `--release-all`.

### Exit codes

| code | result | meaning |
|---|---|---|
| `0` | `ACQUIRED` / `ALREADY_OWNED` | ownership held; you may write |
| `10` | `BLOCKED` | a live conflicting claim; wait or work elsewhere |
| `11` | `BLOCKED_STALE_UNVERIFIED` | conflicting claim is stale; investigate, never steal |
| `12` | `MUTEX_BUSY` | another session is mid-transition; retry shortly |
| `13` | `SESSION_NOT_OWNED` | the session belongs to another live process; use your own, or prove ownership |
| `14` | `SESSION_TERMINAL` | the session is `COMPLETE`/`ABANDONED`; start a new one |
| `2` | `INVALID` | malformed request, unknown work order, repo, mode or scope, or an unresolvable path |
| `3` | `INTERNAL_ERROR` | filesystem or schema failure; `rolledBack` says whether everything was undone |

### Session ownership

A session id is a name, not a credential. Until WO-0022 a second process that
named an existing session *was* that session: its own locks never blocked it,
so it acquired overlapping paths, and it overwrote the recorded pid. Now a claim
under an **existing** session must come from its owner, recognised in order by:

1. the recorded pid is not alive, or was recycled (the live process with that
   number started after the pid was recorded) — nothing to protect; resuming
   after a restart works exactly as before;
2. the recorded pid is the calling process itself, or its **direct parent** — a
   dispatcher that spawns `claim` itself;
3. the **owner token**: `--owner-token <t>` or env `AI_SESSION_TOKEN`;
4. (`ownershipRule: 3`) the session's live **anchor** is an ancestor of the
   caller — see *Session anchor* below.

The rule a session lives under is **stamped on it when it is created**:
sessions created now carry `ownershipRule: 3` (rule 2 plus the anchor; with no
anchor recorded the two are identical). A session without that field —
created before it existed, with or without an owner token — also accepts, as
it always did, `--pid` equal to the recorded pid and the recorded pid being
**any ancestor** of the caller. It is never upgraded in place: tightening the
rule under a live session locked one out of its own record mid-work (WO-0023's
session, created under the first version of this rule, got `SESSION_NOT_OWNED`
from its own shell). A session with `ownershipRule: 2` accepts neither: `--pid` is something any caller can type, and ancestry cannot tell one
agent from another — every shell and every subagent of one Claude CLI process
descends from that process, so "my ancestor registered this session" is true of
all of them. For a tokened session registered with `--pid <your CLI process>`,
that means your own later `claim`, `handoff write`, nested `guarded` and
`heartbeat --release` run from a shell must carry the token
(`AI_SESSION_TOKEN=<t> .ai/bin/...` or `--owner-token <t>`).

**Protection needs `--pid` or an anchor.** A session registered without `--pid`
records the pid of the short-lived `claim` process, which is gone a millisecond
later, so — unless it has a live anchor — rule 1 always applies and the session
has no ownership protection at all, exactly the behaviour before WO-0022. `--pid 1` (or less) is refused: launchd is
alive forever and an ancestor of everything.

Anything else is `SESSION_NOT_OWNED` (exit `13`), and nothing is written. The
token is minted when the session is created, printed once (and returned as
`ownerToken` in `--json`); pass `--owner-token` at creation to choose it. An
`AI_SESSION_TOKEN` inherited from a parent is proof for an **existing** session
only — it never becomes a new session's token. Only the token's sha256 is
stored, as `ownerTokenHash`. A live recorded pid is never replaced by a later
claim. This guards against accidental reuse — a copied command line, a stale
environment variable — and is **not** a security boundary.

#### Session anchor (WO-0775, `ownershipRule: 3`)

Claude Code runs every Bash tool call in a fresh, short-lived shell, so the pid
`claim` records dies at once and, before WO-0775, only the one-time token could
prove ownership afterwards — lost on context compaction, which left a CTO unable
to record work-order events, statuses or closures. `claim` (new session) now
also records `anchor: { pid, startedAt, fingerprint, runtime }`: the **nearest
ancestor that is a Claude Code runtime** (an executable named exactly `claude`
inside a `claude-code*` install, `…/bin/claude`, or a native
`~/.local/share/claude/versions/<v>`; never the `Claude` desktop app). None
found (another agent runtime, `AI_SESSION_ANCHOR=off`): no anchor, behaviour as
rule 2.

- **Proof `anchor`**: the anchor pid is alive, is the same process (start time
  within 5 s, same command fingerprint — a recycled pid fails), and is the
  caller's **nearest** runtime ancestor. A runtime in between — a nested Claude
  Code (`claude -p` dispatched from a Bash call, `company/dispatch.mjs`) or
  anything merely named like one — is another session and is refused. The
  barrier is deliberately looser than what may be recorded: any ancestor whose
  command basename is `claude`/`claude.exe` (bare or any path), or whose path
  contains `/claude-code` or `/.local/share/claude/versions/`, is a boundary.
  **Limit:** macOS `ps` reports argv[0], so a launcher that spawns a nested
  runtime with argv0 renamed is invisible to the barrier. Dispatchers
  (`company/dispatch.mjs`, launchers) must never rename the child's argv0.
  Recording uses the same barrier: a session records an anchor only if its
  nearest boundary is a recordable runtime; under a nested runtime seen only as
  bare `claude`/`claude.exe` it records none (the token is its proof), never the
  outer runtime.
- **Per process, not per conversation.** The anchor is the Claude Code
  *process*, which can outlive a conversation: `/clear` (or any new
  conversation in the same process) keeps the process, so the new conversation
  inherits the previous one's sessions at routine scope. End sessions
  (`heartbeat --status COMPLETE --release`) before starting unrelated work in
  the same process.
- **Delegates.** Every shell, tool call and **subagent** of one Claude Code
  session descends from that one process and therefore passes as the session.
  Subagents are that session's delegates; the anchor cannot tell them apart. A
  different Claude Code session runs under a different process and is refused.
- **Routine administration only (CTO decision, WO-0775).** Because an author
  and its QA can share one Claude Code process, anchor proof must not decide
  independence. In `workorder` it authorizes only: events `note`,
  `checkpoint`, `usage`, `deployed`; `evidence` (a check run by the tool, or
  staging evidence); transitions to `BLOCKED`, `PAUSED`, `FAILED`,
  `ROLLED_BACK`, `AWAITING_PRODUCTION_APPROVAL`, `DEPLOYED`,
  `PRODUCTION_VERIFIED`; `CLOSED` only from `PRODUCTION_VERIFIED`; `CANCELLED`
  only with no open findings and not from `REPAIR_REQUIRED` (so it is allowed,
  e.g., during `VERIFYING` before any finding is recorded).
  **WO-0777 (Owner 2026-12-10)** adds the author's own steps and Owner-signed or evidential records, none of which
  judges: `plan`; transitions to `PLANNED`, `EXECUTING`, `VERIFYING`; the event `owner-chat-approval` (evidence, never
  authority); `owner-decision` **only with `--approval-token`** (the Owner's signature, verified before it is written,
  is the authority); and `DEPLOYING` **only when its gate authorizes it with a verified Owner signature** (an unsigned
  legacy approval still needs the token).
  Everything else — events `finding`, `disposition`, `assigned`, `certificate`, `verified`, an unsigned
  `owner-decision`; transitions to `REPAIR_REQUIRED`, `CERTIFIED`, and anything new (fail closed) — needs the owner
  token (or self/parent proof), and an anchor-only caller is told exactly that. `claim`, release and
  `heartbeat` accept the anchor. Every lifecycle event records how its writer
  proved the session (`proof`: token/self/parent/pid/ancestry/anchor; absent
  on events written before WO-0775).
- `reap` treats a live anchor pid like a live recorded pid (E3: UNKNOWN), and
  `status` counts anchor processes as registered, not unregistered activity.
- **While the anchor lives**, a dead recorded pid no longer opens the session
  (rule 1 is suspended): a caller outside the anchor gets `SESSION_NOT_OWNED`.
- **Anchor dies** (app or CLI restart): anchor proof fails closed. The token
  still works, and a token-proven `claim` or `heartbeat` re-anchors the session
  to the caller's runtime.
- **`--pid` keeps pid ownership.** A session created with `--pid` (a
  dispatcher), or one whose recorded pid is still alive, gets no anchor: it
  would open the session to every process under the caller's runtime.
- **Upgrade, never adoption.** Only a call that proved ownership by token, self
  or parent may add an anchor to an existing rule-2 session (stamping it
  rule 3), and never replaces an anchor that is still alive. A dead recorded
  pid proves nothing, so it never anchors anything. A session that has lost its
  token and has no live anchor stays as it is: **start a new session** and
  record the work under it. Pre-rule-2 sessions are never anchored.

The same ownership is required to **give** the session's ownership back, end
it, or say anything about it: `claim --release`/`--release-all`, and any
`heartbeat` beyond a bare refresh — `--release`, `--status`, `--notes`, the
waiting flags (the owner of a finished session may still release what it left
behind). A plain `heartbeat <id>` refresh is not checked, so anything may keep a
session from looking stale, but only its owner may change what it says. A
`COMPLETE`/`ABANDONED` session is never moved back to a working status by
`heartbeat` either (`SESSION_TERMINAL`, exit `14`).

`--json` emits the same information as a machine-readable object, so a
dispatcher never has to parse prose.

`claim-preview` validates paths exactly as `claim` does — it answers `INVALID`
(exit `2`) for every pattern `claim` would refuse, and compares the same
canonical paths. In `--paths a,b` and `--claim 'paths=a,b'`, commas inside a
brace list do not split: `--paths '*.{json,md},src/**'` is two patterns.

### If a session crashes

| when it dies | what remains | what happens next |
|---|---|---|
| before `claim` | nothing | no ownership was ever created |
| holding the mutex | `.ai/runtime/claim-mutex/` | see mutex recovery below |
| mid-write | a `.tmp-…` remnant | invisible to readers; no partial ownership |
| after acquiring | its session and locks | they stay, and go stale under the normal heartbeat rules — **never auto-deleted** |

### Mutex recovery

A mutex is **never** cleared because time passed. It is cleared only when all of
these hold: the owner record is readable, it names *this* host, it names a pid
that is provably gone, and the mutex is older than `AI_MUTEX_STALE_SECONDS`
(default 120). Anything else — an unreadable owner record, another host, a live
pid, a young mutex — returns `MUTEX_BUSY` and leaves it alone.

The recovery itself is race-safe: the recovering contender `rename`s the mutex
directory to a tombstone before deleting it, and `rename` fails for everyone who
loses, so only one contender ever clears it. A claim that recovered a mutex says
so in its output.

## Heartbeats and stale sessions

Refresh while you work:

```bash
.ai/bin/heartbeat <sessionId>                 # also refreshes your own locks
.ai/bin/heartbeat <sessionId> --status TESTING
.ai/bin/heartbeat <sessionId> --json          # for a dispatcher
```

While you are waiting on someone else, say so and say what would end it — a
reader of `status`, or a dispatcher deciding what to resume, should not have to
infer it:

```bash
.ai/bin/heartbeat <sessionId> --status WAITING \
  --waiting-reason 'forged:company/** is held by WO-0004' \
  --waiting-sessions s-20260923-0246-3c1a --waiting-locks <lock file> \
  --resume-when 'that lock is gone and .ai/bin/claim acquires'
```

Any status that is not `WAITING` or `BLOCKED` clears `waitingOn`, so a record
cannot go on claiming to be stuck after the session went back to work.

A heartbeat older than `AI_STALE_MINUTES` (default 20) marks a session
`STALE_UNVERIFIED`; `claim` returns `BLOCKED_STALE_UNVERIFIED` and
`claim-preview` returns `WOULD_BLOCK_STALE_UNVERIFIED`.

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
itself (or, for `ABANDONED`, `reap`'s recorded evidence; see Records). Everything else blocks until a human decides. If the evidence stays
ambiguous, report `UNKNOWN`/stalled and work elsewhere. **Unknown work is
preserved by default.**

---

## The work-order register

Work orders live in `.ai/work-orders/WO-NNNN.json` and are versioned. Writing one
by hand is fine — it describes work, it does not grant ownership. What is *not*
safe by hand is choosing the number: "read the directory, take the next one" is
read-decide-write, and two agents doing it at the same instant both pick
`WO-0009`. `bin/workorder` allocates under the coordination mutex and creates the
file with `O_EXCL`, so a number is taken by creating it, never by deciding it is
free.

```bash
.ai/bin/workorder new --title 'Thing to do' [--external forged-company:WO-0012:software-engineer]
.ai/bin/workorder find --external forged-company:WO-0012:software-engineer
.ai/bin/workorder list [--status BLOCKED]
.ai/bin/workorder show WO-0008
.ai/bin/workorder set WO-0008 --status BLOCKED --waiting-json - [--clear-waiting]
```

`--external system:id[:role]` is for a system with its own numbering — the Forged
company's `company/state/work-orders/` is a separate `WO-NNNN` space. `new
--external` is **idempotent per unit of work**: a retried dispatch finds the
record it already made instead of taking a second number. A unit that reached
`COMPLETE` or `CANCELLED` is not reopened; a later dispatch of the same name is
new work and gets a new number.

Exit codes: `0` ok · `4` no such record · `12` mutex busy, retry · `2` malformed
· `3` internal.

## Work-order lifecycle (WO-0716)

A work order can carry a machine-checked lifecycle, an append-only,
hash-chained event log at `.ai/work-orders/WO-NNNN.events.jsonl`. Its state is
**replayed** from the log. The `lifecycle` block in the JSON record is only a
cache, and `status` is derived from it. Once a log exists, `set --status` is
refused.

```
REQUESTED -> PLANNED -> EXECUTING -> VERIFYING -> CERTIFIED -> AWAITING_PRODUCTION_APPROVAL
                          ^    VERIFYING -> REPAIR_REQUIRED -> EXECUTING
CERTIFIED -> CLOSED (nothing deployed, --reason)
AWAITING_PRODUCTION_APPROVAL -> DEPLOYING -> DEPLOYED -> PRODUCTION_VERIFIED -> CLOSED
any open state -> BLOCKED | PAUSED (--reason; resume only to the state held before) | FAILED | CANCELLED
DEPLOYING | DEPLOYED | PRODUCTION_VERIFIED -> ROLLED_BACK
```

| To | Requires (checked by the tool, not asserted by an agent) |
|---|---|
| PLANNED | `workorder plan` recorded numbered acceptance criteria (hashed) and a risk tier |
| VERIFYING | `--head <40-hex sha>` of the work under verification |
| REPAIR_REQUIRED | at least one open `finding` (each cites a criterion and a `path:line`) |
| CERTIFIED | a `certificate` event bound to the current head, AC hash and policy version, citing `evidence` events. Every cited check must have run **at that head**, through `workorder evidence -- <cmd>`, with outcome PASS on a tree with no uncommitted tracked changes. These never pass:

- a non-zero exit;
- skipped or todo tests, including a `# SKIP`/`# TODO` directive anywhere on a line and the `SKIPPED` marker;
- zero tests or empty output;
- exit 21 (NOT RUN);
- a command that cannot start.

No open findings. For standard and critical work, the certifying session and every reviewer differ from every session that moved the work to EXECUTING. Every reviewer must have written to this work order itself. The certifier and every reviewer must be named in an `assigned` event (role QA or REVIEWER), written before the certificate by the planner (the session that recorded the current plan), who must be neither the assignee nor an author. In practice the CTO session plans and assigns, an engineer session moves the work to EXECUTING, and a QA session certifies. Critical work also needs a QA PASS review |
| AWAITING_PRODUCTION_APPROVAL | staging evidence for the certified sha (required for critical work), or `--reason` why there is no staging |
| DEPLOYING | an `owner-decision` carrying the Owner's signed approval token (WO-0737; APPROVE_PRODUCTION, the Owner's quoted words) for exactly the certified sha, project and environment. The transition must state `--project` and `--environment`. It must not be expired, must not predate the certificate, and is **single use** |
| DEPLOYED / PRODUCTION_VERIFIED | `deployed` and `verified` events for the approved sha, project and environment, recorded after the transition they support; the verification outcome must be PASS |

Every write names `--session`, a registered, non-terminal session, and must
**prove** it is that session: its owner token (`AI_SESSION_TOKEN` or
`--owner-token`), being its live process or that process's child, or — for
routine administration only — running under its live Claude Code anchor
(*Session anchor*). A session whose process
and anchor have died cannot be written as without its token. Risk can only
rise on a replan. `--key` makes a write
idempotent: a retry finds the event it already made. After every append, the
record stores an anchor: the sequence number and hash of the last line. A log
that fails verification is refused with exit `5`. That covers an edited line,
a broken chain, a torn write, a tail that no longer matches its anchor, and a
truncation, or an anchor deleted from a record whose log continues past the
anchor epoch (2026-12-04T00:28:22Z; older logs may lack one)
and nothing is appended. A refused transition exits `6`. Legacy records enter
the lifecycle on their first event. A `PROPOSED` record starts at REQUESTED.
Any other record starts at its mapped state, marked `unverifiedStart`, because
its history was never checked.

**Planner is not the author (WO-0732, lesson L-001).** The session that recorded the current plan is the planner (the CTO).
For standard and critical work, `transition --to EXECUTING` is refused when the transitioning session is the planner, or was
assigned QA/REVIEWER on the work order; a different session must execute, or the plan must be re-recorded by another session
first. Routine work is allowed and the event carries `data.warning`. `assigned` events are validated **when written**: a plan
must exist, the writer must be the planner and not an author, the assignee must not be the planner, and a QA/REVIEWER assignee
must not be an author (ENGINEER assignees are expected to become the author). Standard and critical work refuse (exit `2`);
routine work records a warning. `enginecert` re-checks recorded transitions with these rules; a planner=author EXECUTING
recorded before `PLANNER_RULE_EPOCH` (WO-0727, WO-0728) stays in the log and is reported as "historical planner=author", not failed.

**Recovery re-plan.** `plan` is refused after PLANNED unless `--recovery-approval N` names an `owner-decision` event N on that
work order with `decision: AUTHORIZE_CERTIFICATION_RECOVERY` and `scope` equal to the work-order id. The writer must not be an
author, and N may be used by one plan only. The `planned` event records `recovery: true, approval: N`; the state does not change,
all earlier events stay, authors are kept, and certification rules are unchanged: the same criteria hash keeps existing evidence
and certificates valid, a changed hash invalidates them as before. Certificate rules did not change, so `POLICY_VERSION` stays
`engine-lifecycle@2`.

**Owner approvals are signed (WO-0737).** An `owner-decision` authorizes DEPLOYING or a recovery re-plan only if it
carries an approval token from `.ai/bin/owner-approve`. The Owner runs that command in their own terminal, and it needs
the Owner's passphrase. The token is ed25519-signed, verifies under the key pinned in `.ai/bin/owner-approve.pub`, and
is bound to:

- the work order;
- the kind (`APPROVE_PRODUCTION` or `AUTHORIZE_CERTIFICATION_RECOVERY`);
- the sha, project and environment (production only);
- an expiry of at most 7 days;
- a single-use nonce.

A session records it with `workorder event WO --type owner-decision --approval-token <token|file> --session <id>`. The
decision fields are taken from the token. An `owner-decision` written without a token is still recorded, but it is
refused as authorization, and the refusal message names the Owner's commands.

- First time only, in the Owner's terminal: `.ai/bin/owner-approve setup`.
- Each approval: `.ai/bin/owner-approve production --work-order WO --sha <sha>` or `… recovery --work-order WO`.
- Transitions recorded before `OWNER_AUTH_EPOCH` are reported as historical on replay.

The forged deploy gate verifies the same token against `forged/scripts/deploy/owner-approval.pub`. Design and limits:
`forged/docs/engineering-engine/owner-approval-authenticity.md`.

**One-touch and conditional approvals (WO-0774).** Additions; the passphrase path above is unchanged. One-touch (Touch ID)
is **optional**; it is not required for anything. The routine flow is the standing release delegation below.

- A `foa2` token is signed by the Owner's Secure Enclave key (Touch ID per signature, no password fallback) and verifies
  under `.ai/bin/owner-approve-p256.pub`, committed at HEAD like the other pin. A session asks for one with
  `.ai/bin/owner-approve request production|conditional|recovery …`; the Owner touches the sensor. One-time:
  `.ai/bin/owner-approve setup-touch` (the Owner).
- `APPROVE_PRODUCTION_CONDITIONAL` (either envelope) authorizes DEPLOYING of a certified head S, with no new signature, only
  if S descends from the signed `baseSha`, every path changed `baseSha..S` is inside `allowPaths` (if given) and outside
  every deny class of `.ai/bin/owner-approve-scope.json` (committed), the current certificate for S is by a non-author with
  a non-author QA PASS review, the move to AWAITING_PRODUCTION_APPROVAL cites staging evidence for S, the approval is
  unexpired and unrevoked, and fewer than `maxReleases` DEPLOYING transitions used its nonce. The work order must be
  planned with `--repo`. The DEPLOYING transition records `authorization` (kind, key, nonce, scope, the evidence of each
  condition) and DEPLOYED is checked against its `releaseSha`.
- `owner-revocation` events (`workorder event WO --type owner-revocation`, or `owner-approve revoke`) may be written by any
  session: with a `nonce` they revoke that approval, without one every approval of the work order issued before the event
  (or up to the 5-minute clock skew after it).
- QA774 hardening:
  - Every token's payload must be in canonical form (`JSON.stringify` of itself: no duplicate keys, whitespace or escapes).
  - foa2 signatures must be low-S.
  - A conditional release needs its certifier and QA reviewer assigned by the planner before the certificate, at any
    risk tier.
  - A session's quote recorded next to a token without signed words becomes `sessionNote`.

**Standing release delegation and chat approval (WO-0774 revision, Owner decision 2026-12-10; widened by WO-0804,
Owner decision 2026-12-11: "Approved for all, sign every 90 days").** This is the release flow. The delegation covers
**every** release of the projects it lists, money and security changes included; the Owner approves each release by
saying "Approved" in chat. Chat words cannot be
verified cryptographically, so the authority comes from a delegation signed once, and every release is still checked
mechanically.

- **Sign** (Owner, own terminal, workspace root, one passphrase, at most once per 90 days):
  `.ai/bin/owner-approve delegate --projects forged-all --days 90`. This produces a `DELEGATE_PRODUCTION_RELEASES`
  token, signed with the **passphrase key only** (`foa1`). More than 90 days is refused at issue and at verification.
  - The token signs an explicit `projects` list. `forged-all` expands from `delegation.forgedAll` in
    `.ai/bin/owner-approve-scope.json`.
  - It also signs the sha256 of that committed scope config. **Any change to the scope config, including adding a
    project, invalidates every delegation** until the Owner signs again.
  - The token is installed at `.ai/owner-delegation/delegations/<nonce>.token`.
- **Record** on each work order to be released:
  `workorder event WO-N --type owner-decision --approval-token .ai/owner-delegation/delegations/<nonce>.token --session <id>`.
  Record the Owner's chat words too:
  `.ai/bin/owner-approve record-chat --work-order WO-N --sha S --quote "<exact words>" --session <id> [--condition "…"]`
  (WO-0804: `--sha` is required and is the exact release commit).
  This writes an `owner-chat-approval` event. It is **evidence, not authority**: it authorizes nothing alone, but a
  delegated release requires one.
- **DEPLOYING** `--approval <delegation event> --project P --environment production` is allowed only if all of these
  hold:
  - the signature verifies under the pinned key;
  - the delegation is unexpired;
  - it is unrevoked;
  - P is listed in the delegation and is a delegation target of the scope config (`delegation.projects`: forged-sports,
    icon-badminton, forged-league-production (League), oscar-web-studio (Growth); `forgedAll` lists all four);
  - the scope sha256 matches;
  - an independent QA PASS for exactly the certified sha S, not overturned: no open finding, and no FAIL certificate or
    FAIL review for S (conditional approvals too). Independent means (WO-0777) **either** the certifier and the QA
    reviewer were assigned QA/REVIEWER by a planner who is not an author, **or** the certificate was written with the QA
    session's **own owner token** (`proof: token`; anchor, pid and ancestry are shared by every agent of one Claude
    Code process and never count) by a session that is neither an author nor the planner and wrote nothing on the work
    order with anchor proof, the QA reviewer being that session or one that wrote here with token proof. **Both are
    procedural, not cryptographic** (WO-0777 QA F5): any process can mint a token session with `claim`, so one agent
    can satisfy either rule by itself. The token rule is a hygiene barrier, not proof that another agent did the QA;
  - (WO-0804) the certificate's **`financialImpact`** and **`securityImpact`** (`none` | `present`) are **recorded** in
    the DEPLOYING authorization (`present` on any certificate for S from the cited one on wins; none recorded is
    `unattested`). They no longer refuse (until WO-0804, anything but `none` did);
  - staging evidence for exactly S is cited by the move to AWAITING_PRODUCTION_APPROVAL;
  - the work order's `--repo` is P's repository: its effective origin (`git ls-remote --get-url origin`) and raw
    `remote.origin.url` match `delegation.projects.<P>.originPattern`. No `url.*.insteadOf` or `pushInsteadOf` rule,
    in any config scope, may rewrite them. Tags are read from the pinned `originUrl`, never from the remote name;
  - S contains, and is not, P's newest release: the newest tag that matches the strict `releaseTagPattern`, is annotated
    and is confirmed on origin (rc, candidate, lightweight and local-only tags never count);
  - (WO-0804) no path list refuses, except the **destructive class** (WO-0804 QA F2): a data migration or backfill
    (`**/migrations/**`, `**/*migrat*`, `**/*backfill*`, plus the scope config's `migrations` entries) changed since
    that tag needs a per-release Owner approval. Other changed paths are only counted in the audit. (WO-0809) Counted
    only over paths P deploys or runs (`destructiveScope`, case-sensitive, mirrored by forged `release-approval.mjs`):
    every project skips `docs/**/*.md`, `qa/reports/**` and test files (`*.test.*`, `*.spec.*`); a forged project also
    skips the other products' trees of the monorepo (forged-sports: Property Management, Growth and League;
    forged-league-production: Property Management and Growth; oscar-web-studio: League only, because Property
    Management deploys into oscar-web-studio and is never a delegated release; each tree is `apps/<p>*/**`,
    `packages/<p>*/**`, `scripts/<p>/**`, `infra/<p>/**`). icon-badminton always counts `qa/browser/**` (its ship runs
    production-smoke specs against production). Everything else still refuses; the skipped migration-named paths are
    recorded (`destructiveNotCounted`). Residual risk, QA only: a skipped file imported by deployed code is bundled;
  - (WO-0804 QA F1) no Firestore TTL policy changes between that tag and S, unless an Owner-signed `APPROVE_PRODUCTION`
    for exactly S and P whose signed words name TTL is recorded on the work order. Checked here, in the lifecycle (a
    release does not ship this code, so it cannot drop the check together with the change), over every indexes file
    any tracked `firebase*.json` names (all database entries), every tracked `firestore*.indexes*.json`, and (forged
    QA FU-1/R1/R2: a deploy can name any file, and firebase-tools reads configs and indexes as cjson with any
    extension) two content rules: (1) **every file changed since the base**, any extension, whose text could hold a
    TTL policy (it contains `fieldOverrides`, any case, after decoding JSON `\uXXXX` escapes, in the raw text or with
    comments removed, regardless of quotes or as cjson removes them) is parsed as cjson at both sides; it must parse and its
    TTL policies must be identical (new or removed policies count); (2) the union of TTL policies in the
    indexes files the deploy configs name (every `firebase*.json` and every changed file that is a config with a
    `firestore` entry, any name) must be the same at the base and at S. Refused as unknowable: such a file that does not
    parse, a changed config that cannot be parsed or names an untracked indexes file. Older problems are recorded
    (`ttl.unresolved`). A bare `ttl:` key in code or docs is out of scope. (WO-0809, QA F1) Rule (1) still reads every changed
    file that mentions `fieldOverrides`. A source or markdown file (`.js .mjs .cjs .jsx .ts .mts .cts .tsx .sh .md`)
    that is not the pinned config or indexes file nor a path a parsed config names is excused only when firebase-tools'
    own reading (the cjson 0.3.3 exact port) cannot parse it as JSON (code or prose; QA B1: a text the two readers
    disagree on still refuses). (WO-0819) A changed path that is a symlink, or any file the rule reads that is
    tracked but cannot be read (oversized), refuses: firebase-tools and deploy steps follow a symlink to content the
    release does not hold, and an unreadable file is never read as "no policies". The pinned config and indexes
    file(s) must be tracked regular files at S (not a symlink, not under a symlinked directory). Fail closed by design:
    a changed non-TTL symlink or a changed file over 64 MB also needs a per-release approval (neither repo has one today); if it parses, its TTL policies count like any indexes file (it could be copied over
    the pinned file by a deploy step, or named by an unchanged config that is not parsed). Every other file (`.json`,
    `.txt`, no extension, ...) that mentions `fieldOverrides` and does not parse still refuses (fail closed). A TTL
    policy obfuscated in code (split strings, encoding) is caught only by QA. A changed file that
    firebase-tools would read as a config with a `firestore` entry but the string-aware reader cannot confirm refuses. (QA T1) Every such parse reads the text twice, with an
    exact port of firebase-tools' cjson 0.3.3 `decomment` (which mistakes `"x\\"` for an unclosed string and strips
    "comments" inside real strings) and with a string-aware reader; the two must agree or the release is refused, and
    TTL policies are taken from the cjson reading (what firebase-tools deploys). A TTL change or delete run by a script
    or command is not detected here; QA covers it. (QA B1) No file is skipped as binary (cjson strips a NUL inside a
    comment); a string `firestore` value (the pointer form firebase-tools loads and unwraps) is followed;
  - (WO-0804 QA B1) the project's pinned Firebase config at S, read as above, deploys Firestore indexes only from its
    pinned file(s), with no pointer form: icon-badminton `firebase.json` → `firestore.indexes.json`; forged-sports
    `firebase.json` → `infra/firestore.indexes.json`; forged-league-production `infra/league/firebase.json` →
    `infra/league/firestore.indexes.json`; oscar-web-studio `infra/growth/firebase.deploy.json` →
    `infra/growth/firestore.indexes.json` (every database entry). Unreadable, no firestore entry, an entry with no
    indexes path or another path, or a project with no pin refuses (`FIRESTORE_PINS` in `_lifecycle.cjs`);
  - an `owner-chat-approval` for WO-N names exactly S (WO-0804: the chat "Approved" is the per-release approval; a
    record with no sha or for an ancestor of S does not count). A work-order `owner-revocation` voids earlier chat
    records; one naming the delegation's nonce revokes the delegation.

  For forged-sports, the forged deploy gate re-checks all of this independently. For icon-badminton (WO-0777),
  `scripts/production-approval-gate.mjs` re-checks it independently in every ICON release tool (below).
- **Fallback.** Anything else is refused, and the refusal names the per-release
  `owner-approve production --work-order WO-N --sha S`. That path is unchanged. Outside the delegation it is always
  needed for destructive production data operations (a Firestore TTL policy: its signed words name TTL; data
  migrations/backfills) and for infrastructure spend. The scope config's deny lists (`projects`) now bound
  `APPROVE_PRODUCTION_CONDITIONAL` approvals only; a scope config without them refuses every conditional approval.
- **Revoke** (any session, unsigned, immediate):
  `.ai/bin/owner-approve revoke-delegation (--nonce N | --all) --reason "…"`. This appends to
  `.ai/owner-delegation/revocations.jsonl`. Commit that file: once committed, a working copy that does not extend the
  committed one (deleted or rewritten) refuses every delegation. A malformed log also refuses every delegation. Re-enabling needs a new signed delegation.
- **Status** (read-only): `.ai/bin/owner-approve status [--json]` shows projects, expiry, days left and whether the
  delegation is revoked. **Renew** with the same `delegate` command before expiry.
- **Residual risk** (accepted by the Owner, widened 2026-12-11): an agent could release a certified sha, money and
  security changes included, without the Owner's chat word. It is bounded by independent QA (procedural, below),
  staging, the no-rollback check, the 90-day expiry, revocation and the audit recorded on the DEPLOYING transition. Design:
  `forged/docs/engineering-engine/owner-approval-authenticity.md` §9.

**The release, step by step (WO-0777, WO-0804).** No Terminal, no Touch ID, no separate approver: the Owner types
"Approved"; the CTO's Claude Code session (anchor proof, no token) does the rest; a QA agent, briefed and launched as
QA, with its own registered session and token, certifies. That separation is procedural: the tooling cannot prove
that the QA session is a different agent (below).

1. CTO (anchor): `workorder plan WO-N --ac-file … --risk routine --repo <checkout> --session <cto>`, then `PLANNED`,
   `EXECUTING`, the work, `VERIFYING --head S`.
2. QA (its own session, `AI_SESSION_TOKEN`): check evidence, then
   `workorder event WO-N --type certificate --data-json '{"verdict":"PASS","head":"S","acHash":"…","evidence":[…],
   "reviews":[{"session":"<qa>","role":"QA","verdict":"PASS"}],"financialImpact":"none|present","securityImpact":"none|present"}'`,
   then `CERTIFIED`.
3. CTO (anchor): staging deploy + `workorder evidence WO-N --kind staging --sha S --ref <tag>`,
   `AWAITING_PRODUCTION_APPROVAL --staging-evidence <seq>`, record the delegation
   (`--type owner-decision --approval-token .ai/owner-delegation/delegations/<nonce>.token`), record the Owner's
   "Approved" for exactly S (`owner-approve record-chat --sha S`), `DEPLOYING --approval <seq> --project P --environment production`.
4. CTO: the project's release tool (forged `npm run deploy:production`, ICON `npm run ship`) re-verifies everything and
   deploys; then `deployed`, `DEPLOYED`, `verified`, `PRODUCTION_VERIFIED`.

**What the tooling proves, and what it does not (WO-0777, corrected after QA F5).** Authority comes only from (1) the
Owner's signature — a per-release token or the 90-day delegation, which also signs the scope config's sha256 (so the
list of delegable projects cannot change without the Owner) — plus (2) an independent QA certificate for the exact
sha (its impact attestations recorded, WO-0804), plus (3) staging evidence for the exact sha with its tag on origin,
plus (4) the exact sha contains the newest release on the canonical origin (no rollback). The release tools re-check
(1)–(4) themselves. What anchor proof gained are records that judge nothing (the author's own
steps, the chat words) or that carry the Owner's verified signature.

**Independence of QA is procedural, not cryptographic.** Any process can mint a token session with `claim`. QA
reproduced it: from one Claude Code process, the CTO session did plan/PLANNED/EXECUTING/VERIFYING with anchor proof
and a second, freshly minted session wrote a token-proved certificate that the delegation would accept as
independent. One agent can therefore satisfy every machine-checked condition of a delegated release (a minted QA
session, the anchor chat record, a staging tag it pushes). The token rule stays as a hygiene barrier (QA writes
under its own credential and keeps its writes apart from the author's); it is not proof that a different agent did
the QA. What actually bounds a delegated release is the Owner's signature, staging, the no-rollback check, revocation
and the 90-day expiry (WO-0804 removed the path deny list and the attestation refusal from the delegation). The chat
word stays unverified: that is the residual risk the Owner accepted on 2026-12-10 and widened on 2026-12-11.

**`ensure-claim` (WO-0777).** Scripts take or confirm a claim with `.ai/bin/ensure-claim <claim arguments>`: exit 0
iff the claim is held (`ACQUIRED` or `ALREADY_OWNED`), otherwise claim's own exit code (3 when unclear). It decides
on claim's JSON, never on text: a release script that grepped for `ACQUIRED` refused when the session already held
its DEPLOY claim. ICON's `npm run ship` takes its production DEPLOY claim through it.

**Release-tool integration contract (WO-0777, every Forged product).** A product's production release tool must refuse
to deploy unless all of these hold. forged-sports (`scripts/deploy/deploy.mjs` + `release-approval.mjs`) and ICON
(`scripts/production-approval-gate.mjs`) implement it; reuse ICON's gate as the template (it is self-contained).
- Input: the release work order (`--work-order` or the product's env variable) and HEAD; a clean tree.
- The work order is in `DEPLOYING` and its transition's `authorization` names exactly HEAD, the project and
  `production`. Read it with `.ai/bin/workorder state|events WO-N --json` and the revocations with
  `.ai/bin/workorder delegations --json`, with `AI_DIR`/`AI_WORKSPACE_ROOT` pinned to the workspace, and the workspace
  `.ai/bin` clean at its committed HEAD.
- The Owner signature verifies under the product's **own** pinned key read from its newest release on the canonical
  origin (bootstrap: the workspace's committed `.ai/bin/owner-approve.pub`), never from an environment variable.
- Per-release token: kind, work order, sha, project, environment, expiry, revocations. Delegation: projects
  (`forged-all` via `forgedAll`), environment, expiry (at most 90 days), revocation log and work-order revocations,
  scope sha256 of the workspace's **committed** scope config, the certificate rules above (independence, no
  certificate or finding recorded after DEPLOYING; `financialImpact`/`securityImpact` recorded in the audit, not
  refused, WO-0804), staging evidence with its tag on the canonical origin at HEAD, the chat record, and that HEAD
  contains the newest strict, annotated release tag on the canonical origin (the project's entry in
  `delegation.projects`). No path deny check on the delegation path (WO-0804).
- On **both** paths: refuse a change to a Firestore TTL policy (`fieldOverrides[].ttl` in `firestore.indexes.json`)
  since the release base unless the work order carries an Owner-signed decision naming TTL (a TTL policy bulk-deletes
  data); refuse when deployed configuration that git cannot see (ICON: the gitignored functions env file) differs from
  its committed digest; and refuse a hosting artifact not built from HEAD.
- Run every child process with `GIT_*` and `NODE_OPTIONS` removed from the environment, call git by absolute path,
  and refuse when `AI_DIR`/`AI_WORKSPACE_ROOT` point anywhere but the workspace the checkout belongs to.
- Release tags and staging tags come from the pinned canonical URL; refuse url rewrite rules and a foreign origin;
  network lookups time out and fail closed.
- Run the gate before any production change, again immediately before the deploy, and from the deploy tool's own
  hooks (e.g. firebase.json `predeploy`) so a hand-typed deploy is refused. Staging is never gated.
- Where each product stands (forged repository, 2026-12-10):
  - **Gated and delegable:** forged-sports (GC Boxing, and the Coach and Facility hosting targets that ship inside it:
    `npm run deploy:production`) and icon-badminton (`npm run ship`, `scripts/occupancy-release-functions.mjs`).
  - **Own production release tool, not yet delegable or gated:** Forged League (`scripts/league/production.sh`, project
    forged-league-production), Forged Growth (`scripts/growth/deploy.sh`), Forged Property Management
    (`scripts/property-management/deploy.sh`, released through `pm-release` with the Owner's approval). Each needs a
    follow-up work order: add the project to `delegation.projects` and `forgedAll` (a scope change: the Owner re-signs
    once) and wire the gate into its tool per this contract. Until then they stay on their existing per-release Owner
    approval.
  - **No production release tool of their own found** (nothing to gate): Forged ID, Auto, Books, Realty, Trades and
    Health.

**Protected paths (WO-0721).** The gate is opt-in per work order: without `--repo` on the plan, it does not apply. Plan with `--repo <path>` and the lifecycle records
the repository HEAD as `base` when work first moves to EXECUTING. At CERTIFIED it
lists the files changed in `base..head` (renames list both paths; globs match case-insensitively). If the base cannot be read, EXECUTING is refused. Moving to EXECUTING before the first commit of the work is what makes the base true. If any of them is protected, the
certificate must list each one in `protectedPathsReviewed`, and a non-author must
certify and review it. If the changed files cannot be listed, certification is
refused. Protected paths are:

- test discovery and runner config (`**/vitest.config.*`, `**/vitest.workspace.*`, `**/jest.config.*`, `**/playwright.config.*`);
- CI (`.github/workflows/**`), deploy scripts (`scripts/deploy/**`) and `firebase.json`;
- `**/package.json` and `.ai-protected.json`;
- coordination tooling (`.ai/bin/**`, `.ai/schemas/**`) and every `CLAUDE.md`;
- any `protectedPaths` the repository's `.ai-protected.json` adds.

`workorder state` reports `certStale` when the repository HEAD has moved past the
certified head.

Untracked files do not block evidence. Shared checkouts always carry untracked
records, so evidence only reports their count.

Limits, stated plainly. These records are files under `.ai/`. Separate sessions
prove separate identities, not separate minds. One actor running the CTO,
engineer and QA sessions can still collude, so independence rests on QA
being a fresh agent briefed without the engineer's reasoning. A session that
edits the log *and* its anchor together, or that steals another session's
token, is not stopped. The chain and anchor make tampering detectable and
deliberate, not impossible. An `owner-decision`, a `deployed` and a `verified`
event are written by the session that heard the Owner or ran the deploy, so
those records are only as honest as that session. Since WO-0737 an
`owner-decision` authorizes only with the Owner's signature, but a session that
can edit the verifier or the pinned key is not stopped by it. Evidence proves what a command printed and
returned, not that the command was the right one; choosing the checks is a
review question.

```bash
.ai/bin/workorder plan WO-0008 --ac-file ac.md --risk standard --session s-...
.ai/bin/workorder transition WO-0008 --to EXECUTING --session s-...
.ai/bin/workorder evidence WO-0008 --name unit --session s-... --cwd forged -- npm test
.ai/bin/workorder state WO-0008
```

`.ai/bin/wotest` holds the adversarial cases and is run by `selftest`.

**Context package (WO-0718).** `.ai/bin/context WO-0008 [--budget 12] [--out f]`
assembles one compact file to start or resume work from:

- the objective, acceptance criteria and risk;
- the replayed state, open findings, the last checkpoint and recent events;
- the claimed scope and dependencies;
- the last handoff;
- a repo-map slice for the claimed paths.

It stays within a byte budget and refuses with exit `5` if the log fails
verification. Hand it to an agent instead of letting the agent rediscover the
work order. `.ai/bin/contexttest` holds its tests.

## Claim gate hook (WO-0723, WO-0727)

`.ai/bin/claimgate` is a Claude Code `PreToolUse` hook on `Edit|Write|MultiEdit|NotebookEdit`. When the target,
after `realpath`, is inside the workspace and no active `WRITE`/`MIGRATION` claim covers it, the hook tells the
agent so in one line, including the `claim` command to run. Tool-managed state (`.ai/sessions`, `locks`,
`runtime`, `certifications`, `status`) and anything outside the workspace are silent. A lock whose session has
not heartbeated in 24 h is not cover; the warning names it. Identical warnings (same Claude session, file and
reason) repeat at most once per 30 min (`CLAIMGATE_REPEAT_MINUTES`). It reads locks and nothing else and adds
about 50 ms. It is advisory: `claim` is still the only thing that grants permission to write.

Installed 2026-12-04 in the Owner's `~/.claude/settings.json`, **warn mode only** (Owner approval). The command
pins `CLAIMGATE_MODE=warn`, so an inherited environment cannot make it block. Block mode needs a new Owner
decision.

```bash
.ai/bin/claimgate-install --check      # INSTALLED, warn mode | NOT INSTALLED | PROBLEM (duplicates, mode, path)
.ai/bin/claimgate-install              # idempotent: a second run changes nothing
.ai/bin/claimgate-install --uninstall  # rollback: removes only claimgate entries
```

Every change writes `~/.claude/settings.json.bak-claimgate-<timestamp>` first and keeps every other key and hook.
A manual rollback is to restore the newest such backup. The hook takes effect in sessions started after the
change. Tests: `.ai/bin/claimgatetest`.

## Using this layer from a dispatcher

An orchestrator that launches workers must obtain ownership *for* them, rather
than instructing them to remember to claim. The contract:

1. **Register the unit** — `workorder new --external <your system>:<your id>:<role>`.
   Idempotent, so a retry does not fork the register.
2. **Claim before launching**, with `--pid <the long-lived process>`. Without
   `--pid` the session record stores the pid of the `claim` process, which is
   gone a millisecond later, and every later liveness check on it is meaningless
   — including the session-ownership check, which then protects nothing.
3. **Read the exit code, not the prose.** `0` acquired · `10` blocked · `11`
   blocked by a stale claim · `12` mutex busy · `13` session owned by another
   live process · `14` session already finished · `2` malformed · `3` internal.
   Keep the `ownerToken` a new session returns if a process that is not the
   `--pid` you named will claim under it later.
   `--json` gives the same information as an object.
4. **A conflict is a wait, not a failure.** Record it on the work order with
   `workorder set --status BLOCKED --waiting-json -`, including `resumeWhen`, and
   launch nothing. `10`, `11` and `12` all mean "not now"; `2`, `3`, `13` and
   `14` are the orchestrator's own fault.
5. **Heartbeat while a worker runs**, well inside `AI_STALE_MINUTES`.
6. **Declare a stable tree** for a suite that needs one: a second `TEST` claim
   with `stableTree: true` for the duration, released when it ends.
7. **Release on every ordinary end.** A claim held by a process that is gone
   blocks the next session for the whole stale window, and then blocks it again,
   because stale never means free. The one case worth holding is a crash that may
   have left unjudged work in the tree — and then a *person* releases it.
8. **Never steal.** There is no supported path that reaps, clears or takes over
   another session's claim, and an orchestrator must not invent one.

Re-attempting is how a wait ends: eligibility checks (is the lock gone? has the
dependency reached handoff?) say when it is worth trying, and the atomic claim
decides. Nothing may conclude "it is free" from the absence of a lock file.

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

## A suite protects its own evidence

A check that compares the repository against itself — *head is X*, *nothing
under `qa/` changed between A and B*, *the protected set is exactly these
files* — is only measuring something if the repository holds still while it
runs. In this workspace it often does not, and the results were not merely
noisy: **every suite failure across WO-0014, WO-0015 and WO-0016 turned out to
be a suite losing its evidence to a concurrent write**, and each one cost
somebody an investigation into a product defect that was never there.

The mechanism was always here — `TEST` with `stableTree`, which makes writers
wait. What was missing is that commands did not take it for themselves, so the
protection depended on a person remembering, and forgetting produced a red
suite rather than a warning.

### The invariant

> A suite may claim repository-consistency evidence only if it held stable-tree
> ownership of every path that evidence depends on, for the whole run.

If it cannot hold that, **it does not run**. A blocked suite is not a failed
suite, and nothing downstream may read it as one.

### How

```bash
.ai/bin/guarded run company:check     # acquire, run, verify, record, release
.ai/bin/guarded list                  # what is protected here, and what is not
.ai/bin/guarded scope company:check   # the resolved claim, without running
```

`guarded` is not a second lock engine. Every acquisition it performs is a real
`.ai/bin/claim` subprocess and every release is a real one; it adds the
lifecycle around them:

| step | what happens |
|---|---|
| resolve | read `<repo>/.ai-protected.json` — the manifest lives with the commands, because `.ai/` has no business knowing one project's command list. In a **linked worktree** of the repository the manifest names (same git common dir), the command runs there and every claim spelled with the manifest's repo key is taken on the worktree's own key — the tree the suite reads (WO-0067; before it, every protected command refused to run in any worktree but the original checkout). A different repository carrying a copied manifest is still refused |
| reuse | if the calling session is live (not `COMPLETE`/`ABANDONED` — a finished session's leftover lock binds nobody, so it is not coverage) and already owns a wide enough `TEST`/`stableTree` claim, use it. No deadlock, no duplicate lock, and it is **not** released afterwards — it is the caller's. The caller's session is marked `TESTING` for the run and handed back in the status (and `waitingOn`) it had, and its recorded pid is left alone |
| acquire | otherwise claim the delta, atomically. Blocked means the suite does not run |
| baseline | record HEAD and a content digest of the protected paths |
| run | the command, with `AI_SESSION_ID` in its environment so a nested protected command sees the ownership — and, for a session the run minted itself, its `AI_SESSION_TOKEN`, so a nested command can widen the claim |
| heartbeat | every five minutes, well inside the stale window |
| verify | recompute HEAD and the digest. If anything moved, **withhold certification** however green the suite went. If either end could not be *measured* — git failed, the directory is not a repository — that is not "unchanged": the run is not certified either (`verified: false`) |
| record | `certifications/` gets the provenance: claim, scope, starting and ending head, counts, and whether the tree held |
| release | in `finally`, and only the locks this run created |

A manifest entry declares its own scope and, just as importantly, *why*. A
command that does not depend on repository stability stays concurrent and says
so: serialising it would cost other sessions time and buy no evidence.

### Exit codes

| code | meaning |
|---|---|
| `0` | ran; the command succeeded. Certified, when protected |
| `20` | `WAITING_ON_CONCURRENT_WORK` — did not run; a live claim holds the scope |
| `21` | `BLOCKED_STALE_UNVERIFIED` — did not run; investigate, never steal |
| `22` | `COORDINATION_UNAVAILABLE` — did not run; mutex or engine failure |
| `23` | `INVALID` — did not run; bad manifest or request. Also `SESSION_NOT_OWNED` (`AI_SESSION_ID` names a session owned by another live process: export its `AI_SESSION_TOKEN`, or unset `AI_SESSION_ID`) and `SESSION_TERMINAL` (it is finished), reported under those `result` names |
| `24` | `COORDINATION_INVARIANT_VIOLATION` — ran, but the scope moved, **or could not be measured** at the start or the end (`verified: false`, `movedDuringRun[].what = "unverifiable"`). Not certified either way |
| `25` | `INTERRUPTED` — no result |
| anything else | ran; the command failed. A genuine red result — the child's own code, passed through unchanged |

`20`–`25` is the guard's band; every other code is the command speaking.

Machine consumers read `result` from `--json`, not the code: a child process is
free to exit `20` for its own reasons, and only the JSON says whether tests ran.

### Interrupt, mutation, exclusive resources

On Ctrl-C a **non-mutating** runner releases its claim; a runner declared
`nonMutating: false` **keeps** it and marks the session `BLOCKED` with the
reason, because a half-finished mutating run whose restoration nobody verified
is exactly the state a second writer must not walk into.

Mutation suites need reading carefully rather than filing under "QA, therefore
read-only". Measured for Forged's: `company/tests/mutation-harness.mjs` copies
the module under test into `os.tmpdir()` and mutates the copy, so it needs
`TEST`/`stableTree` over the *source* — a differential against a moving
original measures nothing — and does **not** need `WRITE` on any tracked path.
A harness that mutated tracked files in place would need both, plus explicit
restoration validation before release.

Stable-tree ownership never replaces an exclusive resource. Two suites can
each hold a consistent tree and still collide on `firestore-emulator:8080`, so
a suite that needs the emulator declares both.

### What it is not

A successful claim says no coordinating session will write these paths while
you read them. It says **nothing** about whether your role was allowed to run
this at all. Authorization first, coordination second, execution third — never
coordination as a substitute for the first. `guarded` reads no authority
record and branches on no role; the role reaches the provenance record as a
label and nothing else.

Two honest limits. The protection binds sessions that go through
`.ai/bin/claim`; a process that writes without claiming is not stopped by it —
it is *detected*, by the invariant check, which then refuses to certify. And
`AI_GUARDED=off` runs the command with no claim at all, under a banner, writing
no record: it is a falsification affordance of the same kind as
`AI_PATH_OVERLAP=legacy`, so that a test claiming writers now wait can be shown
failing against the behaviour it replaced. Nothing else may set either.

### Known limits

Stated so nobody has to rediscover them:

- **The workspace repo `.` can alias a child repository's files.** A claim on
  repo `.` for `forged/company/lib/x.mjs` and a claim on repo `forged` for
  `company/lib/**` name the same file, and the engine does not see it: paths
  are compared within one repo key, and child repositories are untracked
  directories of `.`. Claim a child repository's files under its own key.
- **An `AI_SESSION_ID` with no session record** is taken as the caller's
  session by `guarded`: the run creates it, marks it `TESTING`, and — since it
  is not the run's own ephemeral session — leaves it there when it ends. Unset
  `AI_SESSION_ID` unless it names a session you registered.
- **The pid-recycling test on older records is a heuristic.** A live pid counts
  as the owner only if its process started no later than when the pid was
  recorded (`pidRecordedAt`, or `startedAt` on records written before that
  field). A record whose pid was changed by a later `--pid` without
  `pidRecordedAt` reads as recycled, and therefore unprotected.

---

## Verification

```bash
.ai/bin/selftest                   # everything: 87 cases + the race scenarios
.ai/bin/selftest --no-race         # decision logic only, ~30s
.ai/bin/racetest --races 1000      # scale the headline race
.ai/bin/racetest --sabotage        # falsification: non-atomic acquirer
.ai/bin/racetest --legacy-overlap  # falsification: superseded path-overlap rule
.ai/bin/racetest --no-guard        # falsification: suites with no stable-tree claim
```

Four suites:

1. **Conflict engine** — 14 cases over the decision logic.
2. **Claim transactions** — 49 cases over atomicity, idempotency, malformed
   input, mutex contention and recovery, crash remnants, handoff granularity,
   the advisory/acquisition boundary, rollback on an I/O failure mid-commit
   (rename, write, and the mutex's own owner record), session ownership and its
   limits (ancestry, `--pid 1`, release, ending and status changes, the
   per-session ownership rule), finished sessions,
   heartbeat atomicity, path spelling (case, `..`, braces, absolute paths,
   segments that expand to `..`, and the everyday patterns that must stay
   usable), older locks with brace patterns and comma-joined lists, path lists
   that name nothing, and preview/claim agreement.
3. **Guarded suites** — 24 cases driving the real `.ai/bin/guarded` against a
   throwaway workspace with its own git repository and manifest: free tree,
   overlapping writer, unrelated writer, genuine failure, interrupt (both
   mutation shapes), nested sufficient and insufficient claims, compatible
   readers, exclusive resources, tree movement mid-run, the concurrent
   declaration, `AI_GUARDED=off`, role-neutrality, provenance, the exit-code
   contract, heartbeating, containment, an unmeasurable tree, handing the
   caller's session status back, refusing a finished caller's lock as
   coverage, nesting inside a run's own session, and digesting a comma-listed
   scope as claimed.
4. **Multi-process races** — real concurrent OS processes, across 12 scenarios:
   eleven through a tight barrier, and one (**M**) an interleaving in time
   between a running protected suite and a writer trying to get in.

Everything runs against throwaway fixtures in a temp directory, never touches
live coordination state, and never modifies an application repository. The real
workspace root is read (read-only) so that repo keys and worktree topology are
genuine.

**The suites can fail.** The conflict engine suite contains cases expected to
allow *and* cases expected to block, so an engine stuck in either direction
fails. And there are three falsification controls, each of which must go **red**:

| control | swaps in | must break |
|---|---|---|
| `--sabotage` | a deliberately non-atomic acquirer — the read-decide-write sequence this system replaced | double winners appear |
| `--legacy-overlap` | the real acquirer, run through the path-overlap rule WO-0016 replaced | scenario L: two unrelated handoffs serialise |
| `--no-guard` | protected suites run with no stable-tree claim, as every certification command did before WO-0020 | scenario M: a writer walks into a running suite |

If a control ever passes, the harness has stopped proving anything and must be
fixed before its green results mean anything.

---

## Instruction surfaces

There is **one** canonical protocol: `CLAUDE.md` at the workspace root, with the
detail in this file. Everything else that an agent might read must be a pointer
to it, never a copy.

| file | role |
|---|---|
| `CLAUDE.md` | canonical. Loaded automatically by Claude Code in this directory and every subdirectory, including inside child repositories. |
| `.ai/README.md` | the detailed protocol `CLAUDE.md` refers to. |
| `AGENTS.md` | a short pointer for agent runtimes that look for that filename. Carries the five hard invariants so a consumer that never opens `CLAUDE.md` still cannot acquire ownership incorrectly. **Not** a copy of the protocol. |

Verified 2026-09-23: Claude Code loads `CLAUDE.md` and does **not** load
`AGENTS.md`, in the same directory, with both present.

`AGENTS.md` began as a copy of `CLAUDE.md` and was stale within fifteen minutes
— it still described a manual lock-writing workflow that had already been
replaced. If a new agent runtime needs an entry point, add a pointer of the same
shape. Do not add a second copy of the rules, and do not place full copies of
the protocol into child repositories.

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
