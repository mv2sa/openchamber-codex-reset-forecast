# Copilot Review Instructions

Focus on correctness, host-service safety, and packaging invariants:

- **Committed bundle:** Because OpenChamber installs this extension directly from GitHub without running a build step, any PR editing `src/*.ts` must include the matching rebuilt `service/main.js` produced by `bun run check`.
- **Host service boundaries:** `service/main.js` runs unsandboxed under the host user's account. Flag any new network endpoints outside `codex-reset.com/api/forecast`, credential/session access, background timers, shell execution, or writes outside OpenChamber's private extension data directory.
- **Rate-limit and expiry guarantees:** Preserve the per-minute request cap, `Retry-After` handling, 15-minute freshness gate, 24-hour saved-forecast expiry, and fail-closed `Retry: Time unknown` behavior. Never persist raw tracker responses or post text to disk.
- **Privacy and data terms:** Tests and screenshots in `docs/screenshots/` must use synthetic data only, and packaged ZIPs (`scripts/package.py`) must exclude forecast data and screenshots.
