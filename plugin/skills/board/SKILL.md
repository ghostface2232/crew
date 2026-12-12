---
name: board
description: Open the Crew status board, which shows live what Claude, Codex, and Antigravity are each doing. Use when the user asks to see the board, the crew's status, or what the other agents are doing.
---

# Open the status board

Served by the Crew daemon at http://127.0.0.1:47615 (or a fallback port if reserved).

1. Call the `crew` MCP `status` tool once to ensure the daemon is running and see what is active.
2. Show the board:
   - If you have Browser pane tools (in the Claude desktop app), run `crew board --url` and open that single-use, one-minute sign-in URL there at once; do not repeat it to the user or write it anywhere.
   - Otherwise run `crew board` to open it in the default browser.
3. Tell the user in one line what is active right now. Do not describe the page.
