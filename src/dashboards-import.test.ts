import { assertEquals } from '@std/assert';
import { describeToolResolution, insightChangeNotices } from './dashboards-import.ts';

Deno.test('import says which Agent Insights widgets lost tools or a 15 or 30 minute schedule', () => {
  assertEquals(
    insightChangeNotices([
      { widget: 'Queue watch', removedTools: 2, scheduleWas: 15 },
      { widget: 'Pattern finder', removedTools: 1 },
      { widget: 'Floor check', removedTools: 0, scheduleWas: 30 },
    ]),
    [
      '"Queue watch" reported every 15 minutes. It was imported on a daily schedule: the faster schedule is switched on per widget.',
      '2 tools on "Queue watch" are not in this organization and were left out. Choose new ones in the widget\'s settings.',
      '1 tool on "Pattern finder" is not in this organization and was left out. Choose a new one in the widget\'s settings.',
      '"Floor check" reported every 30 minutes. It was imported on a daily schedule: the faster schedule is switched on per widget.',
    ],
  );
});

Deno.test('import says nothing when no Insights widget changed or the server sends no list', () => {
  assertEquals(insightChangeNotices([]), []);
  assertEquals(insightChangeNotices(undefined), []);
  assertEquals(insightChangeNotices([{ widget: 'Brief', removedTools: 0 }, null, 'x']), []);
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
