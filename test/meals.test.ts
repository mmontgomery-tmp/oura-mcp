import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { HealthRow } from '../src/health.ts';
import { dynamoHealthStore } from '../src/health-store.ts';
import { mealRows } from '../src/meals.ts';
import { rows, setup } from './harness.ts';

// log_meal: meals described in chat, stored as ordinary nutrition rows with source "claude-log".
// All values are invented; everything runs against the in-memory store.

const NOW = new Date('2026-11-28T20:00:00Z'); // 12:00 in Los Angeles (PST, UTC-8)
type Client = Awaited<ReturnType<ReturnType<typeof setup>['connect']>>;
type Result = { isError?: boolean; content: { text: string }[] };
const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;
const failure = async (client: Client, name: string, args: Record<string, unknown>) => {
  const r = await call(client, name, args);
  assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} should fail`);
  return r.content[0].text;
};
const metrics = async (client: Client, args: Record<string, unknown>) =>
  rows(await call(client, 'get_health_metrics', { metric: 'all', start_date: '2026-11-28', end_date: '2026-11-28', ...args }));

const LUNCH = {
  description: 'grilled chicken plate with rice, about 450 g',
  calories_kcal: 820, protein_g: 62, fat_g: 31, total_carbs_g: 70, fiber_g: 4, timestamp: '2026-11-28T11:30',
};
const APPLE = { description: 'medium apple', calories_kcal: 95, protein_g: 0.5, fat_g: 0.3, total_carbs_g: 25, timestamp: '2026-11-28T10:00' };

test('log_meal stores one claude-log row per nutrition metric at the same second, and returns the meal', async () => {
  const { connect, health } = setup({ now: NOW });
  const client = await connect('auto');
  const res = rows(await call(client, 'log_meal', LUNCH));
  assert.deepEqual(res.stored, {
    date: '2026-11-28', time: '11:30', description: LUNCH.description,
    calories_kcal: 820, protein_g: 62, fat_g: 31, total_carbs_g: 70, net_carbs_g: 66, fiber_g: 4,
    timestamp: '2026-11-28T11:30:00-08:00',
  });
  assert.match(res.note, /delete_reading \(metric "meal"/);

  const stored = [...health.rows.values()];
  assert.deepEqual(stored.map((r) => [r.metric, r.value]).sort(), [['calories', 820], ['carbs', 70], ['fat', 31], ['fiber', 4], ['protein', 62]]);
  for (const r of stored) {
    assert.deepEqual([r.ts, r.source, r.via, r.note], ['2026-11-28T19:30:00Z', 'claude-log', 'chat', LUNCH.description], r.metric);
  }

  // Optional macros default to 0 and the time to now; all five rows are still written.
  const coffee = rows(await call(client, 'log_meal', { description: 'black coffee', calories_kcal: 5 }));
  assert.deepEqual(coffee.stored, {
    date: '2026-11-28', time: '12:00', description: 'black coffee',
    calories_kcal: 5, protein_g: 0, fat_g: 0, total_carbs_g: 0, net_carbs_g: 0, fiber_g: 0, timestamp: '2026-11-28T12:00:00-08:00',
  });
  assert.equal(health.rows.size, 10);
  await client.close();
});

test('log_meal rejects bad input without saving anything', async () => {
  const { connect, health } = setup({ now: NOW });
  const client = await connect('auto');
  const base = { description: 'toast', calories_kcal: 200, total_carbs_g: 30, fiber_g: 2, timestamp: '2026-11-28T09:00' };
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ ...base, calories_kcal: 5001 }, /calories_kcal 5001 is outside the accepted range 0–5000/],
    [{ ...base, calories_kcal: -1 }, /calories_kcal -1 is outside/],
    [{ ...base, protein_g: 501 }, /protein_g 501 is outside the accepted range 0–500/],
    [{ ...base, fat_g: -0.5 }, /fat_g -0.5 is outside/],
    [{ ...base, total_carbs_g: 501 }, /total_carbs_g 501 is outside/],
    [{ ...base, total_carbs_g: 5, fiber_g: 10 }, /fiber_g \(10\) is more than total_carbs_g \(5\)/],
    [{ description: 'bran', calories_kcal: 50, fiber_g: 3 }, /fiber_g \(3\) is more than total_carbs_g \(0\)/],
    [{ ...base, description: '   ' }, /description is empty/],
    [{ ...base, description: 'x'.repeat(201) }, /./],
    [{ ...base, timestamp: '2026-11-28T13:00' }, /in the future/],
    [{ ...base, timestamp: 'lunch yesterday' }, /Invalid timestamp/],
    [{ ...base, timestamp: '2026-09-29T15:00' }, /before 2026-09-29T15:44:00-07:00.*counted as net carbs/],
    [{ description: 'no calories', protein_g: 10 }, /./],
  ];
  for (const [args, message] of cases) assert.match(await failure(client, 'log_meal', args), message, JSON.stringify(args));
  assert.equal(health.rows.size, 0, 'nothing was written');
  await client.close();
});

test('a second meal at exactly the same second is refused; one second later is fine', async () => {
  const { connect, health } = setup({ now: NOW });
  const client = await connect('auto');
  rows(await call(client, 'log_meal', { ...LUNCH, timestamp: '2026-11-28T11:30:00' }));
  assert.match(
    await failure(client, 'log_meal', { ...APPLE, timestamp: '2026-11-28T11:30:00' }),
    /A meal logged in chat already exists at exactly 2026-11-28T11:30:00-08:00; nothing was saved/,
  );
  assert.equal(health.rows.get('calories|2026-11-28T19:30:00Z')!.value, 820, 'the first meal is untouched');
  rows(await call(client, 'log_meal', { ...APPLE, timestamp: '2026-11-28T11:30:01' }));
  assert.equal(health.rows.size, 10);
  await client.close();
});

test('chat meals add to Apple Health nutrition: net carbs = total - fiber, and nothing is merged', async () => {
  const { connect, ingest, health } = setup({ now: NOW });
  const client = await connect('auto');
  rows(await call(client, 'log_meal', LUNCH)); // fiber 4
  rows(await call(client, 'log_meal', APPLE)); // no fiber
  // Cal AI logged something five minutes after lunch with the same protein: a different food, not a duplicate.
  const calAi = (name: string, units: string, qty: number) => ({ name, units, data: [{ date: '2026-11-28 11:35:00 -0800', qty, source: 'Cal AI' }] });
  await ingest({
    data: { metrics: [calAi('protein', 'g', 62), calAi('carbohydrates', 'g', 40), calAi('fiber', 'g', 6), calAi('total_fat', 'g', 20), calAi('dietary_energy', 'kcal', 500)] },
  });

  const out = await metrics(client, {});
  const day = out.days[0];
  assert.deepEqual(
    { protein_g: day.protein_g, fat_g: day.fat_g, calories_kcal: day.calories_kcal, total_carbs_g: day.total_carbs_g, fiber_g: day.fiber_g, carbs_g: day.carbs_g },
    { protein_g: 124.5, fat_g: 51.3, calories_kcal: 1415, total_carbs_g: 135, fiber_g: 10, carbs_g: 125 },
    'every entry counted once: 62 + 0.5 + 62 protein; (70 - 4) + (25 - 0) + (40 - 6) net carbs',
  );
  assert.equal(day.warnings, undefined, 'each fiber row matched its own carbs row');
  assert.equal(out.notes, undefined, 'no "hidden as duplicates" note for nutrition');

  // Net carbs for a chat meal on its own: with and without fiber.
  const one = async (meal: Record<string, unknown>) => {
    const env = setup({ now: NOW });
    const c = await env.connect('auto');
    rows(await call(c, 'log_meal', meal));
    const d = (await metrics(c, {})).days[0];
    await c.close();
    return [d.carbs_g, d.total_carbs_g, d.fiber_g];
  };
  assert.deepEqual(await one(LUNCH), [66, 70, 4]);
  assert.deepEqual(await one(APPLE), [25, 25, 0]);

  // Health Auto Export pushes never reconcile chat rows, even when the push lacks them.
  for (const at of ['2026-11-28T20:05:00Z', '2026-11-28T20:25:00Z']) {
    await ingest({ data: { metrics: [calAi('protein', 'g', 62)] } }, { headers: { 'automation-period': 'Today' }, now: at });
  }
  assert.ok([...health.rows.values()].filter((r) => r.source === 'claude-log').every((r) => !r.missing_since && !r.superseded_at));
  await client.close();
});

test('get_health_metrics lists chat meals per day when nutrition is asked for; Apple Health food is not listed', async () => {
  const { connect, ingest } = setup({ now: NOW });
  const client = await connect('auto');
  rows(await call(client, 'log_meal', LUNCH));
  rows(await call(client, 'log_meal', APPLE));
  await ingest({ data: { metrics: [{ name: 'protein', units: 'g', data: [{ date: '2026-11-28 08:00:00 -0800', qty: 20, source: 'Cal AI' }] }] } });

  const meals = [
    { time: '10:00', description: 'medium apple', calories_kcal: 95, protein_g: 0.5, fat_g: 0.3, total_carbs_g: 25, net_carbs_g: 25, fiber_g: 0, timestamp: '2026-11-28T10:00:00-08:00' },
    { time: '11:30', description: LUNCH.description, calories_kcal: 820, protein_g: 62, fat_g: 31, total_carbs_g: 70, net_carbs_g: 66, fiber_g: 4, timestamp: '2026-11-28T11:30:00-08:00' },
  ];
  const all = await metrics(client, {});
  assert.deepEqual(all.days[0].meals, meals);
  assert.deepEqual(Object.keys(all.days[0]).at(-1), 'meals');

  for (const metric of ['protein', 'calories', 'carbs', 'fiber', 'fat']) {
    assert.deepEqual((await metrics(client, { metric })).days[0].meals, meals, metric);
  }
  const protein = (await metrics(client, { metric: 'protein' })).days[0];
  assert.deepEqual(Object.keys(protein), ['date', 'protein_g', 'meals'], 'only the asked-for sum, plus the meals');
  assert.equal(protein.protein_g, 82.5);
  for (const metric of ['weight', 'glucose']) {
    assert.ok(!(await metrics(client, { metric })).days.some((d: { meals?: unknown }) => d.meals), metric);
  }

  // The report page gets the same health section (it ignores day fields it doesn't know).
  const report = rows(await call(client, 'get_report_data', { start_date: '2026-11-28', end_date: '2026-11-28' }));
  assert.deepEqual(report.health, all);
  await client.close();
});

test('delete_reading with metric "meal" deletes that meal only; Apple Health rows are never touched', async () => {
  const { connect, ingest, health } = setup({ now: NOW });
  const client = await connect('auto');
  rows(await call(client, 'log_meal', { ...LUNCH, timestamp: '2026-11-28T11:30:00' }));
  rows(await call(client, 'log_meal', { ...APPLE, timestamp: '2026-11-28T11:30:40' })); // same minute
  await ingest({ data: { metrics: ['protein', 'dietary_energy'].map((name) => ({ name, units: name === 'protein' ? 'g' : 'kcal', data: [{ date: '2026-11-28 11:30:00 -0800', qty: 33, source: 'Cal AI' }] })) } });
  const count = () => {
    const all = [...health.rows.values()];
    return { chat: all.filter((r) => r.source === 'claude-log').length, apple: all.filter((r) => r.source === 'Cal AI').length };
  };
  assert.deepEqual(count(), { chat: 10, apple: 2 });

  assert.match(await failure(client, 'delete_reading', { metric: 'meal', timestamp: '2026-11-28T11:30' }), /2 meals were logged at .*820 kcal.*95 kcal.*Nothing was changed/);
  assert.match(await failure(client, 'delete_reading', { metric: 'meal', timestamp: '2026-11-28T09:00' }), /No meal logged in chat at 2026-11-28T09:00/);
  assert.match(await failure(client, 'delete_reading', { metric: 'meal', timestamp: '2026-11-28T11:30', undo: true }), /deleted permanently/);
  // One macro of a chat meal can't be deleted on its own: the meal would be left half there.
  assert.match(
    await failure(client, 'delete_reading', { metric: 'protein', timestamp: '2026-11-28T11:30:00', value: 62 }),
    /part of a meal logged in chat.*metric "meal" and timestamp 2026-11-28T11:30:00-08:00/,
  );
  assert.deepEqual(count(), { chat: 10, apple: 2 }, 'nothing changed yet');

  const res = rows(await call(client, 'delete_reading', { metric: 'meal', timestamp: '2026-11-28T11:30', value: 820 }));
  assert.deepEqual(res.deleted, {
    metric: 'meal', date: '2026-11-28', time: '11:30', description: LUNCH.description,
    calories_kcal: 820, protein_g: 62, fat_g: 31, total_carbs_g: 70, net_carbs_g: 66, fiber_g: 4, timestamp: '2026-11-28T11:30:00-08:00',
  });
  assert.deepEqual(count(), { chat: 5, apple: 2 });
  assert.ok([...health.rows.values()].filter((r) => r.source === 'claude-log').every((r) => r.ts === '2026-11-28T19:30:40Z'), 'the other meal remains');
  assert.ok([...health.rows.values()].filter((r) => r.source === 'Cal AI').every((r) => !r.superseded_at), 'Apple Health rows untouched');
  assert.deepEqual((await metrics(client, {})).days[0].meals.map((m: { description: string }) => m.description), ['medium apple']);

  // The exact timestamp works too, and a deleted meal is gone.
  rows(await call(client, 'delete_reading', { metric: 'meal', timestamp: '2026-11-28T11:30:40-08:00' }));
  assert.deepEqual(count(), { chat: 0, apple: 2 });
  assert.match(await failure(client, 'delete_reading', { metric: 'meal', timestamp: '2026-11-28T11:30:40-08:00' }), /No meal logged in chat/);

  // The delete prompt knows about meals.
  const pick = await client.getPrompt({ name: 'delete_reading', arguments: { metric: 'meal' } });
  assert.match((pick.messages[0].content as { text: string }).text, /meals list in get_health_metrics.*metric "meal"/);
  await client.close();
});

test('timestamps: local Los Angeles time by default, an explicit offset, and the midnight day boundary', async () => {
  const { connect, health } = setup({ now: NOW });
  const client = await connect('auto');
  const late = rows(await call(client, 'log_meal', { description: 'late snack', calories_kcal: 150, total_carbs_g: 10, timestamp: '2026-11-27T23:59' }));
  const early = rows(await call(client, 'log_meal', { description: 'early snack', calories_kcal: 120, total_carbs_g: 8, timestamp: '2026-11-28T00:01' }));
  const utc = rows(await call(client, 'log_meal', { description: 'breakfast', calories_kcal: 400, timestamp: '2026-11-28T16:15:00Z' }));
  assert.deepEqual([late.stored.date, late.stored.time, late.stored.timestamp], ['2026-11-27', '23:59', '2026-11-27T23:59:00-08:00']);
  assert.deepEqual([early.stored.date, early.stored.time], ['2026-11-28', '00:01']);
  assert.deepEqual([utc.stored.date, utc.stored.time, utc.stored.timestamp], ['2026-11-28', '08:15', '2026-11-28T08:15:00-08:00']);
  // The late snack is stored on the next UTC day but belongs to Nov 27 in Los Angeles.
  assert.ok(health.rows.has('calories|2026-11-28T07:59:00Z'));

  const out = rows(await call(client, 'get_health_metrics', { metric: 'calories', start_date: '2026-11-27', end_date: '2026-11-28' }));
  assert.deepEqual(out.days.map((d: { date: string; calories_kcal: number; meals: { description: string }[] }) => [d.date, d.calories_kcal, d.meals.map((m) => m.description)]), [
    ['2026-11-27', 150, ['late snack']],
    ['2026-11-28', 520, ['early snack', 'breakfast']],
  ]);
  await client.close();
});

test('the 1,000-entry cap counts meals with readings, and says so when it cuts', async () => {
  const fill = (health: ReturnType<typeof setup>['health'], n: number) =>
    health.writeRows(
      Array.from({ length: n }, (_, i): HealthRow => {
        const ts = new Date(Date.parse('2026-11-27T10:00:00Z') + i * 1000).toISOString().slice(0, 19) + 'Z';
        return {
          metric: 'weight', ts: `${ts}#000000000000`, value: 180, unit: 'lb', original_value: 180, original_unit: 'lb',
          source: 'Scale App', via: 'hae', recorded_at: ts, ingested_at: NOW.toISOString(),
        };
      }),
    );
  const read = async (n: number) => {
    const { connect, health } = setup({ now: NOW });
    await fill(health, n);
    const client = await connect('auto');
    rows(await call(client, 'log_meal', LUNCH));
    const out = rows(await call(client, 'get_health_metrics', { metric: 'all', start_date: '2026-11-27', end_date: '2026-11-28' }));
    await client.close();
    const weights = out.days.flatMap((d: { weight?: unknown[] }) => d.weight ?? []).length;
    const meals = out.days.flatMap((d: { meals?: unknown[] }) => d.meals ?? []).length;
    const calories = out.days.find((d: { date: string }) => d.date === '2026-11-28')?.calories_kcal;
    return { weights, meals, calories, notes: out.notes };
  };
  assert.deepEqual(await read(999), { weights: 999, meals: 1, calories: 820, notes: undefined });
  const full = await read(1000);
  assert.deepEqual([full.weights, full.meals, full.calories], [1000, 0, 820], 'the sums still count the meal');
  assert.deepEqual(full.notes, ['Showing the first 1000 readings and meals; ask for a shorter range for the rest.']);
});

test('the log_meal tool and prompt', async () => {
  const { connect } = setup({ now: NOW });
  const client = await connect('auto');
  const tool = (await client.listTools()).tools.find((t) => t.name === 'log_meal')!;
  assert.equal(tool.annotations?.readOnlyHint, false);
  assert.deepEqual(tool.inputSchema.required, ['description', 'calories_kcal']);
  for (const phrase of [/portion size/, /label/, /already in Cal AI/, /confirm what was stored/, /delete it with delete_reading/]) {
    assert.match(tool.description!, phrase);
  }
  const prompt = await client.getPrompt({ name: 'log_meal', arguments: { description: 'two eggs and toast', time: '08:15' } });
  const text = (prompt.messages[0].content as { text: string }).text;
  assert.match(text, /log_meal tool.*\n- description: two eggs and toast\n- timestamp: 08:15\n- estimate calories.*portion size/s);
  const label = await client.getPrompt({ name: 'log_meal', arguments: { description: 'protein bar', nutrition: '210 kcal, 20 g protein' } });
  assert.match((label.messages[0].content as { text: string }).text, /use these numbers from the label: 210 kcal, 20 g protein/);
  await client.close();
});

test('DynamoDB: a meal is one conditional transaction, and a taken key cancels all of it', async () => {
  const sent: { name: string; input: { TransactItems: Record<string, { ConditionExpression: string; Item?: Record<string, unknown>; Key?: unknown }>[] } }[] = [];
  let failWith: string | undefined;
  const client = {
    send: async (cmd: { constructor: { name: string }; input: never }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (failWith) {
        throw new TransactionCanceledException({
          message: 'Transaction cancelled', $metadata: {}, CancellationReasons: [{ Code: 'None' }, { Code: failWith }],
        });
      }
      return {};
    },
  };
  const store = dynamoHealthStore('health-table', client as never);
  const meal = mealRows({ description: 'toast', calories_kcal: 200, protein_g: 6, fat_g: 3, total_carbs_g: 30, fiber_g: 2 }, Date.parse('2026-11-28T17:00:00Z'), '2026-11-28T09:00', NOW.toISOString());

  assert.deepEqual(await store.putChatMeal(meal), { ok: true });
  assert.equal(sent[0].name, 'TransactWriteItemsCommand', 'all rows in one atomic call, not BatchWriteItem');
  assert.equal(sent[0].input.TransactItems.length, 5);
  for (const item of sent[0].input.TransactItems) {
    assert.equal(item.Put.ConditionExpression, 'attribute_not_exists(#m)');
    assert.deepEqual([item.Put.Item!.ts, item.Put.Item!.source], [{ S: '2026-11-28T17:00:00Z' }, { S: 'claude-log' }]);
  }

  failWith = 'ConditionalCheckFailed';
  assert.deepEqual(await store.putChatMeal(meal), { ok: false });
  assert.equal(await store.deleteChatRows(meal.map((r) => ({ metric: r.metric, ts: r.ts }))), false);
  const del = sent.at(-1)!.input.TransactItems[0].Delete;
  assert.equal(del.ConditionExpression, 'attribute_exists(#m) AND #s = :claude', 'only claude-log rows can be deleted');

  failWith = 'ThrottlingError'; // anything but a failed condition is a real error
  await assert.rejects(store.putChatMeal(meal), TransactionCanceledException);
  failWith = undefined;
  assert.equal(await store.deleteChatRows(meal.map((r) => ({ metric: r.metric, ts: r.ts }))), true);
});
