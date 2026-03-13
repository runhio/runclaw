/**
 * Scheduler MCP tools.
 *
 *   schedule_task         — create a new scheduled task (cron or one-shot)
 *   list_scheduled_tasks  — list all active tasks
 *   remove_scheduled_task — remove a task by ID
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CronExpressionParser } from 'cron-parser';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { addTask, loadTasks, removeTask } from '../scheduler/store.js';
import type { ScheduledTask } from '../scheduler/types.js';

export function registerSchedulerTools(server: McpServer): void {
  server.registerTool(
    'schedule_task',
    {
      description:
        'Create a scheduled task. Use when the user says "remind me...", "every morning at 9 do...", etc. ' +
        'For one-time reminders, use schedule_type "once" with an ISO-8601 timestamp. ' +
        'For recurring tasks, use schedule_type "cron" with a 5-field cron expression (minute hour day month weekday). ' +
        'Examples: "0 9 * * *" = every day 9am, "*/30 * * * *" = every 30 min, "0 9 * * 1-5" = weekdays 9am.',
      inputSchema: {
        prompt: z.string().describe('The instruction to execute at the scheduled time'),
        schedule_type: z.enum(['cron', 'once']).describe('"cron" for recurring, "once" for one-time'),
        schedule_value: z.string().describe('Cron expression (e.g. "0 9 * * *") or ISO-8601 timestamp (e.g. "2026-03-13T15:30:00+08:00")'),
        chat_id: z.string().describe('The Feishu chat ID to send results to (from the current conversation context)'),
      },
    },
    async (args) => {
      // Validate & compute first nextRun
      let nextRun: string;
      if (args.schedule_type === 'cron') {
        try {
          const interval = CronExpressionParser.parse(args.schedule_value, {
            tz: process.env['TZ'] || 'Asia/Shanghai',
          });
          nextRun = interval.next().toISOString()!;
        } catch (err) {
          return { content: [{ type: 'text' as const, text: `Invalid cron expression: ${err}` }] };
        }
      } else {
        const d = new Date(args.schedule_value);
        if (isNaN(d.getTime())) {
          return { content: [{ type: 'text' as const, text: `Invalid timestamp: ${args.schedule_value}` }] };
        }
        if (d.getTime() <= Date.now()) {
          return { content: [{ type: 'text' as const, text: 'Timestamp is in the past.' }] };
        }
        nextRun = d.toISOString();
      }

      const task: ScheduledTask = {
        id: randomUUID(),
        chatId: args.chat_id,
        prompt: args.prompt,
        scheduleType: args.schedule_type,
        scheduleValue: args.schedule_value,
        nextRun,
        lastRun: null,
        lastResult: null,
        status: 'active',
        createdAt: new Date().toISOString(),
      };

      addTask(task);

      const scheduleDesc = args.schedule_type === 'cron'
        ? `cron \`${args.schedule_value}\`, next run: ${nextRun}`
        : `once at ${nextRun}`;

      return {
        content: [{ type: 'text' as const, text: `Task created (ID: ${task.id.slice(0, 8)}). Schedule: ${scheduleDesc}` }],
      };
    },
  );

  server.registerTool(
    'list_scheduled_tasks',
    {
      description: 'List all scheduled tasks. Use when the user asks "what tasks are scheduled?" or "show my reminders".',
      inputSchema: {},
    },
    async () => {
      const tasks = loadTasks().filter((t) => t.status !== 'completed');
      if (tasks.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No active scheduled tasks.' }] };
      }

      const lines = tasks.map((t) => {
        const schedule = t.scheduleType === 'cron' ? `cron \`${t.scheduleValue}\`` : `once at ${t.scheduleValue}`;
        const next = t.nextRun ? `next: ${t.nextRun}` : 'no next run';
        const last = t.lastRun ? `last: ${t.lastRun}` : 'never run';
        return `- [${t.id.slice(0, 8)}] ${schedule} | ${t.status} | ${next} | ${last}\n  prompt: ${t.prompt}`;
      });

      return { content: [{ type: 'text' as const, text: lines.join('\n\n') }] };
    },
  );

  server.registerTool(
    'remove_scheduled_task',
    {
      description: 'Remove a scheduled task by ID. Use when the user asks to cancel a reminder or stop a recurring task.',
      inputSchema: {
        task_id: z.string().describe('The task ID (or first 8 characters) to remove'),
      },
    },
    async (args) => {
      const removed = removeTask(args.task_id);
      if (!removed) {
        return { content: [{ type: 'text' as const, text: `Task not found: ${args.task_id}` }] };
      }
      return { content: [{ type: 'text' as const, text: `Task removed: ${args.task_id}` }] };
    },
  );
}
