// TEST-ONLY entry points (M4 P4). Never re-exported by stages/index.ts and never imported by production code (enforced by
// test/workers/stages/source-scan.test.ts). They substitute the prepare step so tests can present forged or reused
// triggers; the guard still verifies every trigger with isReservedTrigger + consumeReservedTrigger before any call.
export { createStartGuardedForTests } from "./gate";
export { createTriggerStageForTests } from "./trigger";
