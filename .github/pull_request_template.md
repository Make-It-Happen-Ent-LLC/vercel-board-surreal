<!-- Title: `<type>(<area>): <what it does>`, imperative, about 60 characters.
     Types: feat, fix, perf, refactor, docs, test, chore. Append `!` when it breaks someone. -->

<!-- One line on what this does and for whom, opening with the link to the board
     thread, Slack thread, or issue it came from when there is one. -->

- **Users:** none | the new or changed command, flag, output, or SDK call; "breaking" if it is.
- **Protocol / backends:** none | new or changed routes and methods, what a backend must implement, conformance checks added.
- **Performance / I/O:** none | what each affected call now costs: board reads and writes, platform calls, polling, payload size.
- **Tests:** what's covered and at what level (the CLI as a subprocess, an in-process board, the real API), and what's faked and why.

<!-- Add `### Users` / `### Protocol / backends` only when the bullets above need more
     than one line, and `### Open` for tradeoffs or follow-ups a reviewer must not miss.
     Nothing else. Evidence is code or a real run's output, never retyped prose. -->
