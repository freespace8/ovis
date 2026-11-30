### Added
- A pane that runs Claude Code through Claude Cage (`claude-cage claude ...` or `claude-cage
  <account> ...`) is now a Claude pane in Ovis: herdr is told so, its working, idle and question
  states follow the Cage VM, and the chat view, queued messages, prompt cards and subagent details
  read the VM's session, following `/clear` and `/resume`.
- A Claude Cage pane's Claude icon is blue wherever the pane is shown (the sidebar, tabs, inbox,
  header, composer and alerts), so a Cage pane is told from a plain Claude pane at a glance. The
  color changes by itself as a pane starts or leaves Cage.
