- Codex fixes slice 8: a contradictory ship contract is now refused before any gate reviewer or lease, with one `conflicting_acceptance` decision.
  - What counts as a contradiction:
    - the frozen task, its governing addenda, an attachment a task line names as governing, or the gated plan declares more than one PR;
    - a gated plan does not declare exactly a file or check command that its frozen slice requires (the research task, addenda and governing attachments, plus the ship's own task and addenda).
  - Where the decision is raised:
    - `cp_gate`, and the pipeline through it, raises the decision at the gate's shared entry before spawning a reviewer.
    - A gate recovery checks its pinned plan against its pinned task before the single claim is spent.
    - Dispatch enforces it again; a replay, and a dependent ship that adds no conflict of its own, reuse that decision.
  - What an approval covers: only an operator-quote `approve` admits those exact inputs; revised inputs need their own decision. A checkpoint-backed ship request that adds attachments is refused before lease; its approval covers only the approved inputs.
  - Parsing:
    - A count negated directly before it ("not three PRs") is not a declaration; lower bounds ("more than three PRs", "no fewer than three PRs") are.
    - Checks keep their whole command (`npm run typecheck`), including plain lines under a markdown `# Test plan`.
    - `# File list` headings and a bullet with a description after its path (`src/x.ts — why`) count as declared targets.
  - An excluded required path, in the task or only in a governing addendum, returns the split remedy before lease.

  Migration: none. Rollback: revert.
