# Workspace agent instructions

**The canonical instructions for this workspace are in [`./CLAUDE.md`](./CLAUDE.md).**
Read that file before you modify anything here. It is the single source of truth
for the coordination protocol.

This file is deliberately tiny. It exists only so that agents which look for
`AGENTS.md` are sent to the same protocol as everyone else. **Do not copy the
protocol into this file** — a second copy drifts out of date and then quietly
contradicts the first. That has already happened once here.

---

## If you read nothing else

This workspace holds several independent git repositories and several AI
sessions work in them at the same time. Coordination is mandatory, and these
five rules hold even if you never open `CLAUDE.md`:

1. **Run `.ai/bin/status` first.** It shows who else is working and what is
   claimed.

2. **Acquire ownership with `.ai/bin/claim` before you edit any file.**

   ```bash
   .ai/bin/claim --session <id> --work-order WO-XXXX \
                 --repo <key> --path '<glob>' --mode WRITE
   ```

   Exit `0` is the only thing that permits you to write. `10` blocked, `11`
   blocked by a stale claim (investigate, never steal), `12` retry shortly,
   `2` malformed, `3` internal error.

3. **`.ai/bin/claim-preview` is advisory and grants nothing.** It reports
   whether a claim *looks* free at one instant and reserves no paths. The same
   is true of `.ai/bin/status`, and of merely having a session record.
   (`.ai/bin/claim-check` is a deprecated alias of `claim-preview`.)

4. **Never hand-create files in `.ai/locks/` or `.ai/sessions/` to obtain
   ownership.** Writing those files yourself is read-decide-write: two agents
   doing it at once both believe they won. `.ai/bin/claim` exists precisely to
   make that impossible, and it is the only supported path. Reading those files
   to understand the current state is fine.

5. **Never overwrite work you did not create**, and never run `git add .` at the
   workspace root — every project directory here is untracked by the parent
   repo, so it would stage whole child repositories.

Everything else — record schemas, lock modes, the conflict matrix, heartbeats,
crash and recovery behaviour, handoffs, and the facts about this workspace that
are easy to get wrong — is in [`./CLAUDE.md`](./CLAUDE.md). Go read it.
