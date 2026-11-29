// Meals logged in chat (log_meal): one row per nutrition metric (MEAL_METRICS), all at the same
// UTC second with source "claude-log" and the description in `note`. They are ordinary nutrition
// rows, so the daily sums in get_health_metrics and get_report_data include them unchanged.
// Decision D-018.
import { localTime, sortKey } from './dates.ts';
import { CLAUDE_SOURCE, type HealthRow, MEAL_METRICS, type MealMetric, roundFor, rowTime, UNITS } from './health.ts';

export interface MealInput {
  description: string;
  calories_kcal: number;
  protein_g: number;
  fat_g: number;
  total_carbs_g: number;
  fiber_g: number;
}

/** Which input field each meal metric is stored from. */
export const MEAL_FIELDS: Record<MealMetric, Exclude<keyof MealInput, 'description'>> = {
  calories: 'calories_kcal',
  protein: 'protein_g',
  fat: 'fat_g',
  carbs: 'total_carbs_g',
  fiber: 'fiber_g',
};

/** The rows a meal is stored as: every meal metric, zeros included, so a meal is always whole. */
export function mealRows(meal: MealInput, at: number, recordedAt: string, ingestedAt: string): HealthRow[] {
  return MEAL_METRICS.map((metric) => {
    const value = meal[MEAL_FIELDS[metric]];
    return {
      metric,
      ts: sortKey(at),
      value: roundFor(metric, value),
      unit: UNITS[metric],
      original_value: value,
      original_unit: UNITS[metric],
      source: CLAUDE_SOURCE,
      via: 'chat',
      note: meal.description,
      recorded_at: recordedAt,
      ingested_at: ingestedAt,
    };
  });
}

const isMealRow = (r: HealthRow) =>
  r.source === CLAUDE_SOURCE && r.via === 'chat' && !r.superseded_at && (MEAL_METRICS as readonly string[]).includes(r.metric);

/** The chat-logged meals among nutrition rows, one group of rows per meal, oldest first. */
export function groupChatMeals(rows: HealthRow[]): HealthRow[][] {
  const groups = new Map<string, HealthRow[]>();
  for (const r of rows.filter(isMealRow)) groups.set(r.ts, [...(groups.get(r.ts) ?? []), r]);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, g]) => g);
}

/** One chat-logged meal as the tools show it, with the timestamp delete_reading needs. */
export function presentMeal(rows: HealthRow[], timeZone: string) {
  const by = new Map(rows.map((r) => [r.metric, r]));
  const value = (m: MealMetric) => by.get(m)?.value ?? 0;
  const t = localTime(rowTime(rows[0]), timeZone);
  const total = value('carbs');
  const fiber = value('fiber');
  return {
    time: t.time,
    description: (by.get('calories') ?? rows[0]).note ?? '',
    calories_kcal: value('calories'),
    protein_g: value('protein'),
    fat_g: value('fat'),
    total_carbs_g: total,
    net_carbs_g: roundFor('carbs', Math.max(0, total - fiber)),
    fiber_g: fiber,
    timestamp: t.iso,
  };
}
