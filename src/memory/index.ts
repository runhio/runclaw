/** Public API of the memory module — used by agent.ts and dispatcher.ts. */

export { appendDailyEntry, consolidate } from './daily.js';
export { readGlobalMemory, readRecentSummaries, writeGlobalMemory } from './global.js';
