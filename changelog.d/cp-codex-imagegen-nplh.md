- `cp_image` (opt-in, off by default) asks the Codex CLI for one fixed-preset image for a Codex job in an isolated
  turn, verifies the PNG and saves it under the job's `screenshots/`, counts its usage, and shows it in chat; pi and
  Claude jobs are refused with nothing spent (`docs/native-drivers.md` "Codex image generation").
