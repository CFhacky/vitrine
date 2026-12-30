# Drill failure

- Source revision `e38fe79b295e8ef544b8bd15f2a180024500fe81`
- Command `node --experimental-strip-types --test waiting-imports.test.ts` (Node v24.24.0)
- Exit code 1 · 7 tests · 6 passed · 1 failed · 0 skipped
- Failing test `recovery drill: reject repeated selections without rejecting distinct printed releases`
- `AssertionError [ERR_ASSERTION]: Missing expected exception.` at `waiting-imports.test.ts:93:12`
