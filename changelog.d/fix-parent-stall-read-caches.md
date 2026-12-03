- The parent no longer freezes for seconds to minutes per tick when many jobs or PRs are open. The job ledger, the
  fleet file and every mandate file are now parsed and schema-checked once per change instead of on every read (the
  mandate authority paths read the whole ledger per job and per grant, and re-read 1,500+ mandate files several times
  per job). Reads stay fresh: each one checks the file's inode, size and change times. Shared cached reads are
  deep-frozen; `readJobsDocument`, `FleetStore.read/get/list` and `MandateStore.get/list` still hand out private copies.
  On a home with 2,220 jobs, startup went from 30 s to 2.6 s and the worst tick block from minutes to about 4 s.
