- `/doctor`'s pi compatibility probe no longer reports an error when its temporary folder cannot be removed because a
  slow pi child is still writing to it (`ENOTEMPTY`). Cleanup retries briefly, then leaves the folder to the OS. On a
  stalled host this false error made auto-update roll back a good commit and never retry it.
