# SpotBoard - Chrome Extension

> **Dev/bug work runs the ai-dev-kit loop.** For any code change or bug: use `/plan` then `/deliver`. **`AGENTS.md` is already in your context** (the `@AGENTS.md` import below): do not open it again with a file read; read it once only if nothing from it is in context. **GitHub Issues is the change record — not `BUGS.md`.** Non-dev routines (metrics, tester feedback, CWS submission prep) still use the skills in `spotboard-private/.claude/` from that folder.

@AGENTS.md

## Order of authority (ai-dev-kit shim; applies even if AGENTS.md is missing)

- **The human's explicit instruction comes first.** It outranks skills, agents, the CPO, project docs and any brief the human pastes.
- **Default: full autonomy.** Take a change from understanding to verified delivery without asking permission for ordinary technical decisions. A failed test or plain uncertainty is something to resolve, not a reason to ask.
- **An explicit restriction narrows that** ("assess only", "diagnosis only", "plan but don't implement", "approve first") until the human lifts it. Allowed: read, reproduce in a throwaway environment, verify read-only, research, report. Not allowed: source edits, builds, commits, branches, issue/board updates, merges, pushes, releases, unless the human names them. An approved diagnosis or plan is not approval to implement.
- **Valid stops:** a restriction, a strategic decision that is the human's, genuine taste, a material blocker you cannot resolve yourself, and the final push/close approval. Push, publish, release, spending and sending private code or data outside need the human's explicit say-so (the ChatGPT pass is pre-approved: AGENTS.md §4).
- If `AGENTS.md` did not load (nothing from it is in your context), say so in your first reply and work from this block. Canonical text: kit `templates/AGENTS.md` §4; if the two differ, follow the more restrictive.
- **SpotBoard additions:** run `/plan` through implementation and verification to a build ready for the owner's approval. Material risk is a valid stop. Work on `main`; no branches or PRs unless the owner approves a concrete exception. If scope is unclear, ask one concise question.

Chrome extension that captures live website sections (news, deals, scores) into a personal dashboard. Manual refresh model — designed for 2-3 daily check-ins.

**Private docs** (PRD, backlog, learnings, metrics): `C:\apps\spotboard-private\` — read CONTEXT.md there first every session. (Reference only for dev work — read by absolute path, don't run dev sessions from there.)

---

## Architecture

**Tech**: Vanilla JS + TypeScript + React (popup only) · Manifest V3

**Key files**:

| File                             | Role                                                           |
| -------------------------------- | -------------------------------------------------------------- |
| `src/background.ts`              | Service worker → compiles to `dist/assets/`                    |
| `src/content.ts`                 | Content script (capture, DOM cleanup, preview)                 |
| `src/App.tsx`                    | Popup UI (React)                                               |
| `src/utils/dom-cleanup.ts`       | Shared cleanup functions (source of truth)                     |
| `public/dashboard.js`            | Dashboard logic — loaded directly, NOT compiled                |
| `public/dashboard.html`          | Dashboard page — loads ga4.js, dashboard.js, refresh-engine.js |
| `public/utils/refresh-engine.js` | 3-tier refresh fallback — loaded directly                      |
| `public/ga4.js`                  | GA4 analytics                                                  |
| `public/utils/constants.js`      | Shared constants (GA4 credentials)         |
| `scripts/build-shared.js`        | esbuild pre-build for dom-cleanup.ts → IIFE                    |

**NEVER edit** `dist/` — build output only.

**Build**: `node scripts/build-shared.js && tsc -b && vite build`

**Dev**: `npm start`

---

## Storage Model

- **Chrome Sync** (`comp-{uuid}`): Metadata — URL, selector, label, fingerprint, excludedSelectors, positionBased, pauseRefresh, lastAttemptAt, lastSuccessAt, lastOutcome, lastErrorCode, lastErrorAt
- **Chrome Local** (`{uuid}`): HTML content — device-specific, default ~10MB quota (no `unlimitedStorage` permission requested)

**Critical**: ALL code paths writing to `chrome.storage.sync` MUST spread ALL fields — partial writes silently strip metadata. Refresh outcomes go through `persistRefreshOutcomes()` (refresh-engine.js): it re-reads the stored record and writes only refresh-owned fields — never hand-type a field list in a refresh path (#116).

---

## Refresh Tiers

1. Direct fetch (~70% of sites, fastest)
2. Background tab with Page Visibility API spoofing (~20%)
3. Active tab refresh (guaranteed fallback, 2-3s flash)

When adding HTML enrichment (data attributes, classes), apply it in **all three paths** — see `refresh-engine.js`.

---

## Code Style

- ES6+, no semicolons, 2-space indent
- Descriptive variable names, comments for non-obvious logic only
- `const DEBUG = false` in constants.js / background.ts — gate verbose logs with `if (DEBUG)`

---

## Tool Preferences

- Use native `Read` / `Edit` / `Grep` / `Glob` tools for file operations
- **Browser/DOM debugging**: Use `evaluate_script` on specific elements, not full-page `take_snapshot`

---

## Git

- Public repo — no API keys, no strategy docs, no private docs
- Work on `main`. A branch exists only as an owner-approved exception (see Order of authority); name it `feature/`, `fix/` or `refactor/`
- Commits focused and atomic · Version tags: `v1.x.x`
- Dev traffic filter: GA4 events send `user_id: "owner"` (v1.3.1+) — filter in BigQuery with `WHERE user_id != 'owner'`
