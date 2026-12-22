import { assertEquals } from '@std/assert';
import {
  describeToolResolution,
  frequentScheduleNotices,
  insightChangeNotices,
} from './dashboards-import.ts';

Deno.test('import says which Agent Insights widgets lost tools, and nothing about a schedule', () => {
  assertEquals(
    insightChangeNotices([
      { widget: 'Queue watch', removedTools: 2 },
      { widget: 'Pattern finder', removedTools: 1 },
      { widget: 'Floor check', removedTools: 0 },
    ]),
    [
      '2 tools on "Queue watch" are not in this organization and were left out. Choose new ones in the widget\'s settings.',
      '1 tool on "Pattern finder" is not in this organization and was left out. Choose a new one in the widget\'s settings.',
    ],
  );
});

Deno.test('import says nothing when no Insights widget changed or the server sends no list', () => {
  assertEquals(insightChangeNotices([]), []);
  assertEquals(insightChangeNotices(undefined), []);
  assertEquals(insightChangeNotices([{ widget: 'Brief', removedTools: 0 }, null, 'x']), []);
});

Deno.test('import says how often a widget on a 15 or 30 minute schedule will report', () => {
  const widget = (
    title: string,
    insights: Record<string, unknown>,
    chartType = 'agent-insights',
  ) => ({
    title,
    chartType,
    displayConfig: { insights },
  });
  assertEquals(
    frequentScheduleNotices([
      widget('Queue watch', { intervalMinutes: 15 }),
      widget('Floor check', { intervalMinutes: 30 }),
      widget('Day shift', { intervalMinutes: 15, cron: '*/15 9-16 * * 1-5' }),
      widget('Morning brief', { refresh: 'daily' }),
      widget('A chart', { intervalMinutes: 15 }, 'bar'),
      null,
    ]),
    [
      '"Queue watch" reports every 15 minutes: 96 reports a day. Change the schedule in the widget\'s settings.',
      '"Floor check" reports every 30 minutes: 48 reports a day. Change the schedule in the widget\'s settings.',
      '"Day shift" reports every 15 minutes on the schedule */15 9-16 * * 1-5. Change the schedule in the widget\'s settings.',
    ],
  );
  assertEquals(frequentScheduleNotices(undefined), []);
});

Deno.test('import shows what each named tool resolved to, or why it is left out', () => {
  assertEquals(
    describeToolResolution({
      widget: 'Queue watch',
      kind: 'prerun tool',
      tool: 'workflow "Queue snapshot"',
      id: 'cccccccc-0000-0000-0000-000000000001',
    }),
    '"Queue watch" prerun tool: workflow "Queue snapshot" → cccccccc-0000-0000-0000-000000000001',
  );
  assertEquals(
    describeToolResolution({
      widget: 'Queue watch',
      kind: 'agent tool',
      tool: 'tool pack "@acme/tools"',
      error: 'package "@acme/tools" is not installed in this organization',
    }),
    '"Queue watch" agent tool: tool pack "@acme/tools" left out: package "@acme/tools" is not installed in this organization',
  );
});
