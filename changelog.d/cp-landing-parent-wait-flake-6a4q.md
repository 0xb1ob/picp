- Landing e2e: the real parent's operator prompt is sent as a `followUp` and must be accepted, so a startup CI wake
  that is already streaming no longer makes pi refuse it ("Agent is already processing") and time the test out.
