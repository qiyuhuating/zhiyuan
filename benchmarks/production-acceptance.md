# Zhiyuan runtime acceptance, 2026-11-29

Candidate: local uncommitted worktree, perf/arm64-retrieval, baseline 3249a959.
Environment: Android/Termux ARM64, Node 24.22.3, SQLite 3.54.1, Rust 1.100.0; CPU 6 for replay workloads.
Workspace dependencies installed in a separate staging directory with pnpm 9.15.9 and the unmodified frozen lockfile.

## Release checks

| Gate | Result |
| --- | --- |
| Core TypeScript compile and full suite | PASS: 143 files, 773 tests |
| Studio production client/server build, client/server typecheck and full suite | PASS: 48 files, 305 tests |
| CLI production build and full suite | PASS: 25 files, 91 tests |
| Git diff whitespace check | PASS |
| Frozen lockfile install | PASS |
| Goal process crash after work commit, before goal receipt | PASS: actual SIGKILL, recovered once, no duplicate revision |
| Goal process crash after receipt, before verification | PASS: actual SIGKILL, recovered once, no duplicate revision |
| 1,000-chapter deterministic state/memory replay | PASS: 1,000 facts, 1,000 summaries, 50 identities, 100 resolved hooks retained; persisted/reopened every 100 chapters |
| ARM64 native scan differential | PASS: 606 fixtures from prior validated experiment; native module remains experimental |

Fixes during acceptance: recent same-timestamp writes bypass timestamp-only caches; verified pages use complete hash on cold/recent files and block hashes on stable warm pages; recent metadata reads reuse decoded content by SHA-256; Studio daemon stop handler made async; CLI PID acquired atomically and released only after drain, signal handlers removed on exit.

## Local performance

| Metric | Result | Gate |
| --- | --- | --- |
| 20k-line artifact, 100 warm pages P95/P99 | 1.004/1.645 ms | P95 <=10 ms: PASS |
| Cold artifact index/verification | 107.925 ms | diagnostic |
| 24k fact / 600 update P50/P95 | 132.383/175.034 ms | diagnostic |
| 256-document unchanged retrieval P50/P95 | 6.865/13.645 ms | diagnostic |
| 256-document one-change retrieval P50/P95 | 14.862/29.972 ms | diagnostic |
| 1,000-chapter natural-GC replay, per-chapter yield | 4.831 s | deterministic only |
| Settlement P95 / retrieval P95, natural-GC replay | 5.458/18.471 ms | diagnostic |
| Event loop P99, natural-GC replay | 19.808 ms | <=10 ms: FAIL |
| Event loop P99, forced-GC batch-yield stress replay | 58.884 ms | <=10 ms: FAIL |
| Idle core scheduler CPU (10 seconds) | 0.0404% of one core | <=1%: PASS for this fixture only |
| Idle core scheduler RSS start/end | 82.570/82.570 MiB | diagnostic |
| Active session replay | 40 commits retained, 24 active vs 240 disk messages at turn 40 |
| Indexed restart, complete turn with local simulated provider | 363.355 ms vs 471.840 ms without checkpoint; zero full transcript reads | not a pure local recovery P95; gate not certified |
| Immutable context transform, 20 warm rebuilds | median 0.963 ms total vs 375.334 ms nonimmutable mode | not a complete assembly P95; gate not certified |
| Long-run memory | RSS 147.3–147.7 MiB after chapters 600–1000 in forced-GC fixture | no long-duration certification |

## Remaining release blockers

- Real model credentials not found in the current environment; no blinded WriterAgent quality evaluation or real model cost/latency certification.
- Windows x86-64 host offline; alternate x86-64 RemoteCommander account quota exhausted. No Windows/Tauri/WebView2 Release installation, visual interaction, x86-64 native differential or end-to-end native integration certification.
- Event-loop P99 exceeds target; no claim of production performance compliance.
- UI goal/plan interaction, full multi-queue/adaptive scheduler, dual context resource budgets, semantic/causal reasoning, and native storage integration remain incomplete relative to the design.
- Local user interaction P95, tool dispatch P95, complete context assembly P95, isolated warm session recovery P95 and long-duration memory gate not certified. Concurrent-edit and crash coverage is limited to tested cases.

Overall: source builds and deterministic regressions PASS; full production release gate NOT PASSED. No commit or push performed.

Replays: artifact-page-replay.mjs, fact-reducer-replay.mjs, story-index-replay.mjs, production-memory-replay.mjs (use --natural without --expose-gc for natural-GC mode), context-metrics-replay.mjs, active-session-replay.mjs, goal-crash-replay.mjs. Logs retained in the local user's home directory under .zhiyuan-*.log; isolated pnpm staging path in .zhiyuan-acceptance-path.
