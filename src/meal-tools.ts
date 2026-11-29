// log_meal: a meal the user describes in chat, with nutrition the chat estimates, stored as
// ordinary nutrition rows (meals.ts). delete_reading removes one with metric "meal" (removeMeal).
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { localTime, parseInstant, sortKey } from './dates.ts';
import {
  CHAT_FUTURE_SLACK_MS,
  CLAUDE_SOURCE,
  MEAL_DESCRIPTION_MAX,
  MEAL_LIMITS,
  MEAL_METRICS,
  NET_CARBS_SWITCHOVER_MS,
} from './health.ts';
import type { HealthToolDeps } from './health-read.ts';
import type { HealthStore } from './health-store.ts';
import { MEAL_FIELDS, type MealInput, mealRows, presentMeal } from './meals.ts';
import { PromptInputError, requestMessage } from './prompts.ts';
import { ToolInputError, toolRunner } from './tool-run.ts';

const parseTime = (timestamp: string, timeZone: string) => {
  try {
    return parseInstant(timestamp, timeZone);
  } catch (err) {
    throw new ToolInputError(err instanceof Error ? err.message : String(err));
  }
};

/**
 * delete_reading for a chat-logged meal: deletes all of its rows at once. Only claude-log rows
 * are touched; food from Apple Health is never deleted here. `value` is the meal's calories, to
 * pick one when several meals were logged in the same minute.
 */
export async function removeMeal(
  deps: { health: HealthStore; timeZone: string },
  input: { timestamp: string; value?: number; undo?: boolean },
) {
  const { health, timeZone } = deps;
  if (input.undo) throw new ToolInputError('Meals logged in chat are deleted permanently; log it again with log_meal.');
  const at = parseTime(input.timestamp, timeZone);
  // Without seconds, match any meal logged in that minute (the meals list shows HH:MM and the exact timestamp).
  const toSecond = /\d{2}:\d{2}:\d{2}/.test(input.timestamp);
  const from = sortKey(at);
  const to = sortKey(toSecond ? at : at + 59_000);

  // Every meal has a calories row; Apple Health rows at that time carry a "#..." key suffix and another source.
  const meals = (await health.query('calories', from, `${to}~`)).filter((r) => r.source === CLAUDE_SOURCE && r.via === 'chat');
  const describe = (ts: string, kcal?: number) => `${localTime(Date.parse(ts), timeZone).iso} (${kcal} kcal)`;
  const candidates = meals.filter((r) => input.value === undefined || Math.abs((r.value ?? 0) - input.value) < 0.051);
  if (candidates.length === 0) {
    throw new ToolInputError(
      `No meal logged in chat${input.value !== undefined ? ` with ${input.value} kcal` : ''} at ${input.timestamp}.` +
        (meals.length
          ? ` Meals logged then: ${meals.map((r) => describe(r.ts, r.value)).join('; ')}.`
          : " Check the time in get_health_metrics' meals list. Food from Cal AI or another app is removed with delete_reading per metric."),
    );
  }
  if (candidates.length > 1) {
    throw new ToolInputError(
      `${candidates.length} meals were logged at ${input.timestamp}: ${candidates.map((r) => describe(r.ts, r.value)).join('; ')}. ` +
        'Pass value (its calories) or the exact timestamp to choose one. Nothing was changed.',
    );
  }

  const ts = candidates[0].ts;
  const rows = (await Promise.all(MEAL_METRICS.map((m) => health.query(m, ts, ts)))).flat().filter((r) => r.source === CLAUDE_SOURCE);
  const shown = { metric: 'meal', date: localTime(Date.parse(ts), timeZone).date, ...presentMeal(rows, timeZone) };
  if (!(await health.deleteChatRows(rows.map((r) => ({ metric: r.metric, ts: r.ts }))))) {
    throw new ToolInputError('That meal changed in the meantime; nothing was deleted.');
  }
  return { deleted: shown, note: 'It no longer counts in get_health_metrics. To correct it, log it again with log_meal.' };
}

export function registerMealTools(server: McpServer, deps: HealthToolDeps): void {
  const { health, timeZone, log } = deps;
  const now = () => deps.now?.() ?? new Date();
  const run = toolRunner(log);
  const grams = (what: string, max: number) => z.number().optional().describe(`${what} in grams, 0–${max}. Default 0.`);

  const input = z.object({
    description: z
      .string()
      .max(MEAL_DESCRIPTION_MAX)
      .describe(`What was eaten, in the user's words plus the portion you assumed (max ${MEAL_DESCRIPTION_MAX} characters).`),
    calories_kcal: z.number().describe(`Energy in kcal, 0–${MEAL_LIMITS.calories}.`),
    protein_g: grams('Protein', MEAL_LIMITS.protein),
    fat_g: grams('Total fat', MEAL_LIMITS.fat),
    total_carbs_g: grams('Total carbohydrates (not net carbs)', MEAL_LIMITS.carbs),
    fiber_g: grams('Dietary fiber; at most total_carbs_g', MEAL_LIMITS.fiber),
    timestamp: z
      .string()
      .optional()
      .describe(
        `When it was eaten, ISO 8601. Without an offset it is local time in ${timeZone} (e.g. "2026-11-28T12:30"). ` +
          'Omit it for "just now".',
      ),
  });

  server.registerTool(
    'log_meal',
    {
      title: 'Log a meal',
      description:
        'Save a meal the user describes in chat (for example "large chicken plate, no sides"), with nutrition you ' +
        'estimate: calories, protein, fat, total carbs and fiber. Estimate from the description and say in your reply ' +
        'what portion size you assumed. If the user gives label or package numbers, use those instead of estimating. ' +
        'Never log a meal the user says is already in Cal AI (or another app that writes food to Apple Health): it ' +
        'would be counted twice. Pass timestamp when the user says when they ate (local time unless they give an ' +
        'offset); otherwise omit it for now. total_carbs_g is total carbohydrates; net carbs = total carbs - fiber is ' +
        'worked out for you. After saving, confirm what was stored. To correct a meal, delete it with delete_reading ' +
        '(metric "meal" and the timestamp this tool returns) and log it again. Meals count in get_health_metrics ' +
        'daily totals and appear in its per-day meals list.',
      inputSchema: input,
      annotations: { title: 'Log meal', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    run('log_meal', async (args: z.infer<typeof input>) => {
      const description = args.description.trim();
      if (!description) throw new ToolInputError('description is empty. Nothing was saved.');
      const meal: MealInput = {
        description,
        calories_kcal: args.calories_kcal,
        protein_g: args.protein_g ?? 0,
        fat_g: args.fat_g ?? 0,
        total_carbs_g: args.total_carbs_g ?? 0,
        fiber_g: args.fiber_g ?? 0,
      };
      for (const metric of MEAL_METRICS) {
        const field = MEAL_FIELDS[metric];
        const v = meal[field];
        if (!Number.isFinite(v) || v < 0 || v > MEAL_LIMITS[metric]) {
          throw new ToolInputError(`${field} ${v} is outside the accepted range 0–${MEAL_LIMITS[metric]}. Nothing was saved.`);
        }
      }
      if (meal.fiber_g > meal.total_carbs_g) {
        throw new ToolInputError(
          `fiber_g (${meal.fiber_g}) is more than total_carbs_g (${meal.total_carbs_g}); fiber is part of total carbs. Nothing was saved.`,
        );
      }

      const at = args.timestamp ? parseTime(args.timestamp, timeZone) : now().getTime();
      if (at > now().getTime() + CHAT_FUTURE_SLACK_MS) throw new ToolInputError(`Timestamp ${args.timestamp} is in the future. Nothing was saved.`);
      // Before the switchover, carbs rows count as net carbs and fiber is ignored, so a meal stored
      // there would count its total carbs as net.
      if (at < NET_CARBS_SWITCHOVER_MS) {
        throw new ToolInputError(
          `Timestamp ${args.timestamp} is before ${localTime(NET_CARBS_SWITCHOVER_MS, timeZone).iso}, when carbs were still ` +
            'counted as net carbs, so meals cannot be logged that far back. Nothing was saved.',
        );
      }

      const rows = mealRows(meal, at, args.timestamp ?? localTime(at, timeZone).iso, now().toISOString());
      const res = await health.putChatMeal(rows);
      if (!res.ok) {
        throw new ToolInputError(
          `A meal logged in chat already exists at exactly ${localTime(at, timeZone).iso}; nothing was saved. If this is ` +
            'a separate meal, use a timestamp a second later. To replace that meal, delete it first.',
        );
      }
      return {
        stored: { date: localTime(at, timeZone).date, ...presentMeal(rows, timeZone) },
        note: 'Counted in get_health_metrics daily totals. To correct it, delete it with delete_reading (metric "meal" and this timestamp) and log it again.',
      };
    }),
  );

  // The matching prompt. Like every write prompt it only pre-fills a request; the tool does the saving.
  const promptArgs = z.object({
    description: z.string().describe('What you ate, e.g. "large chicken plate, no sides"'),
    time: z.string().optional().describe('When you ate it, e.g. 12:30 or 2026-11-28T12:30 (default: now)'),
    nutrition: z.string().optional().describe('Label or package numbers, if you have them (otherwise Claude estimates)'),
  });
  server.registerPrompt(
    'log_meal',
    {
      title: 'Log a meal',
      description: 'Pre-fills a request to log a meal you describe; Claude estimates the nutrition and saves it with the log_meal tool.',
      argsSchema: promptArgs,
    },
    (args: z.infer<typeof promptArgs>) => {
      const description = args.description.trim();
      if (!description) throw new PromptInputError('description is required.');
      const nutrition = args.nutrition?.trim();
      return requestMessage(
        `Log meal: ${description.slice(0, 60)}`,
        `Log this meal with the log_meal tool, then confirm what was stored:\n- description: ${description.slice(0, MEAL_DESCRIPTION_MAX)}\n` +
          `- timestamp: ${args.time?.trim() ? args.time.trim() : 'now (omit it)'}\n` +
          (nutrition
            ? `- use these numbers from the label: ${nutrition}\n`
            : '- estimate calories, protein, fat, total carbs and fiber, and tell me the portion size you assumed\n') +
          "A time without a date means today; a time without an offset is local time. Don't log it if I said it's already in Cal AI.",
      );
    },
  );

}
