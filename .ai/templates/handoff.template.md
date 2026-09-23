# <WO-XXXX> handoff — <sessionId>

- **Session:** <sessionId> (<agent>, <role>)
- **Work order:** <WO-XXXX> — <title>
- **Finished:** <ISO timestamp>
- **Final session status:** COMPLETE | READY_FOR_HANDOFF

## What changed
<Plain description of the change in behaviour or capability, not a file list.>

## Repositories
| repo | branch | base | result |
|---|---|---|---|
| <key> | <branch> | <sha before> | <sha after / uncommitted> |

## Commits
- `<repo>@<sha>` — <subject>

## Files and packages affected
- <path> — <why>

## Tests run
| check | command | result |
|---|---|---|
| <name> | `<command>` | PASS / FAIL / not run — <why> |

State what was **not** covered as explicitly as what was.

## Migrations and configuration changes
<Schema, rules, env, secrets, hosting or CI changes. "None" if none.>

## Risks
<What could break, and the first place a later session should look.>

## Unresolved work
<Anything left open, and whether a follow-up work order exists.>

## Safe resume / integration instructions
1. Re-read this handoff and the commits above; they are your new baseline.
2. `.ai/bin/status` — confirm no newer conflicting claim.
3. <Specific steps, e.g. reinstall deps, re-run a migration, rebuild.>
4. <Anything a later session must NOT do, and why.>
