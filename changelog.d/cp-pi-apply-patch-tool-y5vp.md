- pi implementers get an `apply_patch` tool for the standard `*** Begin Patch` envelope (Add/Update/Delete File,
  `*** Move to:`, `@@` hunks): all files apply or none does, a hunk mismatch names the file, the hunk and the missing
  lines, and every path, scratch names included, is held to the native implementer's scope (worktree only, no `.git`,
  no key path, no `exclude_paths`). Updated files keep their owner, group and mode (a group it cannot keep is refused);
  `undo_last_change` does not revert it, so apply the reverse patch.
