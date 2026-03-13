/**
 * Scheduler store — JSON file persistence for scheduled tasks.
 *
 * Storage: ~/.runclaw/schedules.json
 * Atomic writes via tmp + rename to prevent corruption.
 */

import { CronExpressionParser } from 'cron-parser';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNCLAW_HOME } from '../config.js';
import type { ScheduledTask } from './types.js';

const SCHEDULES_PATH = join(RUNCLAW_HOME, 'schedules.json');

// ── Read / Write ─────────────────────────────────────────────

export function loadTasks(): ScheduledTask[] {
  if (!existsSync(SCHEDULES_PATH)) return [];
  try {
    return JSON.parse(readFileSync(SCHEDULES_PATH, 'utf-8')) as ScheduledTask[];
  } catch {
    return [];
  }
}

function saveTasks(tasks: ScheduledTask[]): void {
  mkdirSync(RUNCLAW_HOME, { recursive: true });
  const tmp = SCHEDULES_PATH + '.tmp';
  writeFileSync(tmp, JSON.stringify(tasks, null, 2));
  renameSync(tmp, SCHEDULES_PATH);
}

// ── CRUD ─────────────────────────────────────────────────────

export function addTask(task: ScheduledTask): void {
  const tasks = loadTasks();
  tasks.push(task);
  saveTasks(tasks);
}

export function removeTask(id: string): boolean {
  const tasks = loadTasks();
  const idx = tasks.findIndex((t) => t.id === id || t.id.startsWith(id));
  if (idx === -1) return false;
  tasks.splice(idx, 1);
  saveTasks(tasks);
  return true;
}

export function updateTask(id: string, updates: Partial<ScheduledTask>): boolean {
  const tasks = loadTasks();
  const task = tasks.find((t) => t.id === id);
  if (!task) return false;
  Object.assign(task, updates);
  saveTasks(tasks);
  return true;
}

export function getTask(id: string): ScheduledTask | undefined {
  return loadTasks().find((t) => t.id === id || t.id.startsWith(id));
}

export function getDueTasks(): ScheduledTask[] {
  const now = new Date().toISOString();
  return loadTasks().filter((t) => t.status === 'active' && t.nextRun && t.nextRun <= now);
}

// ── Next run computation ─────────────────────────────────────

export function computeNextRun(task: ScheduledTask): string | null {
  if (task.scheduleType === 'cron') {
    try {
      const interval = CronExpressionParser.parse(task.scheduleValue, {
        tz: process.env['TZ'] || 'Asia/Shanghai',
      });
      return interval.next().toISOString();
    } catch {
      return null;
    }
  }
  // "once" tasks have no next run after first execution
  return null;
}
