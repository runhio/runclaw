/**
 * Scheduler type definitions.
 *
 * ScheduledTask — a single scheduled job persisted to disk.
 * Two schedule types:
 *   - "cron": recurring via cron expression (e.g. "0 9 * * *")
 *   - "once": one-shot at a specific ISO timestamp
 */

export interface ScheduledTask {
  id: string;
  chatId: string;
  prompt: string;
  scheduleType: 'cron' | 'once';
  /** Cron expression or ISO-8601 timestamp. */
  scheduleValue: string;
  nextRun: string | null;
  lastRun: string | null;
  lastResult: string | null;
  status: 'active' | 'paused' | 'completed';
  createdAt: string;
}
