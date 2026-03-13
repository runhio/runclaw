/**
 * Scheduler — polling loop that triggers due tasks.
 *
 * Every 30 seconds:
 *   1. Read schedules.json, find tasks where nextRun <= now
 *   2. For each due task, send the prompt to the agent via Dispatcher
 *   3. Send the agent's response back to the user via Gateway
 *   4. Update nextRun (cron) or mark completed (once)
 */

import type { Agent, Gateway, InboundMessage, RunResponse } from '../types.js';
import type { Dispatcher } from '../dispatcher.js';
import { logger } from '../utils.js';
import { computeNextRun, getDueTasks, updateTask } from './store.js';

export { addTask, getTask, loadTasks, removeTask } from './store.js';
export type { ScheduledTask } from './types.js';

const log = logger('scheduler');

const POLL_INTERVAL = 30_000; // 30 seconds
const runningTasks = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;

export interface SchedulerDeps {
  agent: Agent;
  gateways: Gateway[];
  dispatcher: Dispatcher;
}

export function startScheduler(deps: SchedulerDeps): void {
  if (timer) return;
  log.info('Scheduler started (30s poll)');

  const poll = () => {
    const due = getDueTasks();
    for (const task of due) {
      if (runningTasks.has(task.id)) continue;
      runningTasks.add(task.id);

      runTask(task.id, task.chatId, task.prompt, task.scheduleType, deps).finally(() => {
        runningTasks.delete(task.id);
      });
    }
  };

  poll(); // Run once immediately
  timer = setInterval(poll, POLL_INTERVAL);
}

export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
    log.info('Scheduler stopped');
  }
}

// ── Task execution ───────────────────────────────────────────

async function runTask(
  taskId: string,
  chatId: string,
  prompt: string,
  scheduleType: 'cron' | 'once',
  deps: SchedulerDeps,
): Promise<void> {
  log.info(`Running task ${taskId.slice(0, 8)}: "${prompt.slice(0, 60)}"`);

  const msg: InboundMessage = {
    id: `sched_${taskId}_${Date.now()}`,
    text: prompt,
    chatId,
    gatewayKind: 'scheduler',
  };

  let responseText = '';

  const reply = async (response: RunResponse) => {
    responseText = response.text;
    // Send result to user via all gateways
    for (const gw of deps.gateways) {
      try {
        await gw.send(chatId, response);
      } catch (err) {
        log.warn(`Failed to send task result via ${gw.kind}: ${err}`);
      }
    }
  };

  try {
    await deps.dispatcher.handle(msg, reply);

    // Update task state after successful execution
    const now = new Date().toISOString();
    if (scheduleType === 'once') {
      updateTask(taskId, {
        status: 'completed',
        lastRun: now,
        lastResult: responseText.slice(0, 200) || 'Completed',
        nextRun: null,
      });
    } else {
      // Recompute next run for cron tasks
      const task = (await import('./store.js')).getTask(taskId);
      const nextRun = task ? computeNextRun(task) : null;
      updateTask(taskId, {
        lastRun: now,
        lastResult: responseText.slice(0, 200) || 'Completed',
        nextRun,
      });
    }

    log.info(`Task ${taskId.slice(0, 8)} completed`);
  } catch (err) {
    log.error(`Task ${taskId.slice(0, 8)} failed: ${err}`);
    updateTask(taskId, {
      lastRun: new Date().toISOString(),
      lastResult: `Error: ${String(err).slice(0, 200)}`,
    });
  }
}
