- pi planners get a `write_artifact` tool that writes only inside the job's artifact directory (parent directories
  created, any other path refused), so delivery:board and plan artifacts no longer depend on a model accepting shell
  heredoc writes; planners stay read-only for the repository.
