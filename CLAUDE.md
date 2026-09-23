# Workspace instructions — `/Users/oscar/Training App`

This directory is a **workspace containing several independent git
repositories**, not a single project. Multiple AI sessions work here at the same
time, routinely. Assume concurrency even when nobody mentions it.

These instructions are inherited by sessions started in any subdirectory,
including inside a child repository. (Verified 2026-09-23: a session started in a
child repo loads this file; a child repo's own `CLAUDE.md` adds to it rather than
replacing it.)

## Before you write anything

```bash
.ai/bin/status                                    # 1. who else is here
                                                  # 2. work out your task / work order
.ai/bin/claim --session <id> --work-order WO-XXXX \
              --repo <key> --path '<glob>' --mode WRITE
```

`claim` registers your session and takes your locks in one atomic transaction.
**Exit 0 is the only thing that permits you to write.** Then edit, heartbeat
while you work (`.ai/bin/heartbeat <id>`), and release at completion or handoff
(`.ai/bin/heartbeat <id> --status COMPLETE --release`).

`.ai/bin/claim-check` answers a read-only question — *would this look safe right
now?* — and **reserves nothing**. Passing it is not permission to write; between
its answer and your first edit another session can take the same paths. Use it
for planning and for deciding what to do while blocked, never as a green light.

```
WRONG:  claim-check  ->  edit files
RIGHT:  claim        ->  edit files
```

Exit codes: `0` acquired · `10` blocked · `11` blocked by a stale claim
(investigate, never steal) · `12` coordination mutex busy, retry · `2` malformed
request · `3` internal error. Add `--json` for machine-readable output.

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
   report `UNKNOWN` and work elsewhere.
5. **Coordinate without asking the owner.** Detecting and working around other
   sessions is engineering work, not a question for a human. Escalate only real
   product, scope, authority or irreversible decisions.

## Workspace facts that are easy to get wrong

- **`forged` and `forged-coach` are one repository.** `forged-coach` is a linked
  git worktree of `forged`. Working tree files, the index and build output are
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
- Two sessions must never run the same emulator at once. Claim it as an
  `exclusive` resource on your lock (e.g. `firestore-emulator:8080`).
- A long-running check that needs a stable working tree (emulator suites,
  integration runs, release certification) blocks writes in that repo. Do not
  invalidate another session's test evidence by editing underneath it.

## Sessions that predate `.ai/`

The coordination layer was created 2026-09-23. Sessions already running then do
not use it and will not adopt it on their own. `.ai/bin/status` lists them under
**UNREGISTERED ACTIVITY**. Their work is legitimate — treat every unregistered
dirty repository as claimed by someone until proven otherwise, and never file
records on their behalf.
