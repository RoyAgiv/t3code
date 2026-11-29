---
name: test-t3-mobile
description: Build, pair and test the T3 mobile app on an authorized simulator or device.
---

- Call `device_list`, then `device_open` for selected host/device. Follow `quickStart` using exact `agentDevice.command` and all `targetArgs`. Inspect via `device_screenshot`. Use only independently authorized fallbacks.
- Reuse isolated backend or run `vp run dev` with worktree `.t3`. Never use live `~/.t3/userdata`. Follow [SQLite fixture guidance](../test-t3-app/references/sqlite-fixtures.md). Stop backend before fixture writes.
- Run `node scripts/mobile-native-client.ts ensure <ios|android> <device-id>` (build if needed unless prohibited), then `vp run dev:client` in `apps/mobile`. Ensure device reaches Metro and backend. Via AgentDevice, `open com.t3tools.t3code.dev <url>`.
- Pair using `.agents/skills/test-t3-mobile/scripts/pair-client.sh <server-port> <base-dir> <device-reachable-backend-origin> "$agent_device_command" "${agent_device_target_args[@]}"`. Use iOS `http://127.0.0.1:<server-port>`, or Android `http://10.0.2.2:<server-port>` locally. For remote backend, use reachable origin.
- Exercise and verify real UI. Retain healthy resources for follow-up. Teardown removes only disposable connections, calls `device_close` and stops only own processes.
