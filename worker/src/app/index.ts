// M5 application shell: composition root and the queue()/scheduled() entrypoints.
export { buildAppDeps, LIVE_TRANSPORT_WIRED } from "./compose";
export type { AppDeps, AppInjected, LogRecord, LogSink } from "./compose";
export { handleQueueBatch, runQueueBatch, QUEUE_NAMES } from "./queue";
export { handleScheduled, runScheduled, CRONS } from "./scheduled";
export { handleSearchDeadLetter, handleNutritionDeadLetter } from "./dlq";
