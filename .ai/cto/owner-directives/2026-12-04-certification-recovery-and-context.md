# Owner directive, 2026-12-04 (verbatim, as received by CTO session 26ddf38d)

Approved: resolve WO-0727 and WO-0728 through an explicitly owner-authorized, independent plan revalidation and certification recovery process.
Do not redo both work orders from scratch unless independent revalidation identifies a substantive reason to do so.

1. Certification recovery
I authorize a fresh CTO planning session to independently inspect and revalidate the existing plans, acceptance criteria, implementation scope and recorded evidence for WO-0727 and WO-0728.
This authorization is specifically for resolving these two held work orders.
Requirements:
* Preserve the original planner-author violation in the immutable work-order history.
* Do not rewrite, delete, backdate or conceal previous events.
* Record this as an explicit owner-authorized recovery exception.
* Do not represent the original process as having been compliant.
* The new planner must independently assess the business requirements and acceptance criteria rather than merely rubber-stamp the completed implementation.
* Preserve existing independent QA findings and regression evidence.
* Reuse valid existing QA evidence where its source revision, scope and acceptance criteria remain applicable.
* Require additional review only for genuinely uncovered requirements, changed implementation or invalidated evidence.
* Complete formal certification through an authorized mechanism without weakening the general lifecycle policy.
If the existing lifecycle cannot represent an authorized recovery exception safely, do not bypass it. Use the smallest compliant recovery procedure available.
No production deployment is authorized.

2. Prevent recurrence
Lesson L-001 should become an executable safeguard rather than relying only on contextual instructions.
Prevent incompatible planner and author assignments before implementation begins.
The system should identify invalid role assignments during work-order planning or session assignment, not after implementation and QA have already consumed resources.
Apply the protection proportionately to the work order's required certification tier.
Do not create separate expensive planning agents for routine work where the applicable policy does not require them.

3. Immediate priority: CTO context efficiency
The efficiency review has identified the long-running CTO session itself as the largest source of overhead.
The reported approximately 298k tokens of context across 298 calls is unacceptable as a recurring operating pattern for a personal Claude subscription.
Prioritize context lifecycle management over additional orchestration features.
Implement the smallest effective solution using existing Forged infrastructure and native Claude Code capabilities.
The CTO's identity, authority, knowledge and execution continuity must persist independently of any individual conversation.
Evaluate and implement:
* Compact CTO session initialization.
* Task-specific context retrieval.
* Persistent operational state.
* Concise execution checkpoints.
* Session renewal at appropriate task boundaries.
* Recovery without repeated repository scans.
* Selective loading of relevant policies and lessons.
* External storage of detailed historical logs.
* Avoidance of unrelated work-order history in active context.
Do not automatically reload the full research registry, engineering documentation or historical conversation into every new session.
A fresh CTO session should receive only the minimum information needed to understand its responsibilities, current objective, relevant constraints, active work and available retrieval mechanisms.

4. Context resource governance
Establish conservative, configurable context budgets using available measurements.
Avoid arbitrary hard limits that interrupt critical work unsafely.
When context growth becomes disproportionate to the active objective:
1. Complete or safely checkpoint the current operation.
2. Persist relevant decisions, evidence and outstanding actions.
3. Compact or renew the session using supported mechanisms.
4. Continue from the verified checkpoint.
Compare native context compaction against fresh-session recovery to determine which is more efficient without compromising continuity.
Do not assume that raw token counts precisely correspond to subscription consumption.

5. Agent initialization efficiency
The reported minimum fresh-agent initialization overhead of approximately 27k tokens also warrants improvement.
Inspect which instructions, tools, context and project information contribute to this overhead.
Identify what is controllable and what is provider-imposed.
Reduce avoidable initialization context where practical.
Continue requiring explicit model selection for every agent invocation.
Default to the smallest competent team.
Reuse an existing reviewer for targeted remediation checks where independence remains intact and its retained context is still efficient.
Avoid separate agents whose only purpose is to write certificates or restate existing evidence.

6. Remaining deployment safeguards
Complete certification recovery for WO-0727 and WO-0728.
Retain WO-0731 and prioritize its remaining deployment safety issues according to operational risk.
Before the first authorized gated production release, ensure that interrupted deployments cannot continue uncontrolled and that partial-release records accurately distinguish between actual production mutations and predeployment refusals.
Prepare the transition to mandatory deployment-gate enforcement following successful real-world validation.
Do not allow the legacy deployment mechanism to bypass my existing production authorization requirements, regardless of the transition date.

7. Subscription conservation
With 62% of the reported weekly allowance already used, conserve resources for other Forged projects and operational needs.
Do not initiate another extensive research phase, broad AI-driven benchmark or large parallel review exercise.
Defer ForgedBench, additional framework research, advanced orchestration and dashboard development until the immediate context-efficiency improvements are operational.
Use existing logs and deterministic measurements wherever possible.
Checkpoint and pause discretionary work if necessary.

8. Reporting
Provide a concise consolidated report covering:
* Certification recovery outcome.
* Planner-author prevention safeguard.
* CTO context-efficiency improvements.
* Before-and-after context measurements where available.
* Agent initialization findings.
* Remaining deployment safety issues.
* Any genuine owner decisions.
Avoid lengthy reports and unnecessary agent invocations.
The objective is to make Forged materially less expensive to operate while retaining its independent certification, security, production governance and CTO-led autonomy.
Proceed autonomously within existing authority.
