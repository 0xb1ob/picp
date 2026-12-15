# Project observations

Use `cp_memory` with `project` set to a registered project for all curation actions. For example,
`{"action":"capture","project":"demo","lesson":"Inventory fixture resets need a new seed"}` records a candidate.
Review it with `{"action":"curate","project":"demo"}`. Promote with the candidate and checkable evidence or reject it.
The parent owns that decision. Omit project to keep using the home store. Inspect from the parent TUI with
`/memory project demo status`, `/memory project demo curate` or `/memory project demo audit`.

An ordinary worker can include a one-line `learning_proposal` (up to 180 characters) in `report_result`.
Intake assigns the worker's own project and generation. A repeated intake cannot append a second proposal for that
generation. A proposal adds a candidate without starting a new model request or changing the task.

The store lives under `data/project-knowledge/<project>/` in the runtime root. Each project has its own candidate,
learning, archive and curation files and limits. Reuse a registered name only for the same project.
Only matching, journaled promotions enter the common worker brief, at most three lines within 1 KiB.
Retired, rejected, stale and expired lessons are ineligible. Use ISO calendar dates for explicit project expiry.
An expiry condition that cannot be verified locally is excluded from automatic delivery.
Keep durable requirements in the project's tracked instructions. Feature decisions stay scoped to their participating jobs.
