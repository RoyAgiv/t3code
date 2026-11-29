---
name: test-t3-app
description: Test T3 web UI in an isolated dev environment using the T3 preview panel or an authorized browser.
---

- Prefer T3 preview. If unavailable, use an independently authorized browser. Never bypass denials.
- Reuse healthy isolated dev server or run `vp run dev`. Use worktree’s ignored `.t3`. Never use live `~/.t3/userdata` or set `VITE_HTTP_URL`/`VITE_WS_URL`. Read actual ports and pairing URL from startup.
- For SQLite fixtures, follow [references/sqlite-fixtures.md](references/sqlite-fixtures.md). Stop server before writes.
- Call `preview_status`, then `preview_open` if needed. `preview_navigate` once. Inspect with `preview_snapshot` and interact in same tab. If token consumed, run `node apps/server/src/bin.ts pair`.
- Verify real UI behavior. Retain healthy server/tab. Stop only own processes. To share, run `vp run dev --share` and give user fresh, unconsumed full URL.
