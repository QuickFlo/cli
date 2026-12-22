/** An Insight action belongs to one Agent Insights widget. Authorization belongs to the server. */
import { type ApiClient, apiFetch } from './api.ts';
import { ApiError, UserError } from './errors.ts';
import { isStdinTTY } from './tty.ts';
import { fetchDashboard, fetchDashboardList, isAgentInsightsWidget } from './dashboards-refs.ts';
import { type Lookup, UUID_RE } from './refs.ts';
import { openSession } from './session.ts';
import { fetchToolIdMaps, type ToolLookupContext } from './tool-ref-lookups.ts';
import {
  collectInsightRefNames,
  type InsightIdMaps,
  insightRefsToIds,
  pickDashboardByName,
  pickInsightWidgetByTitle,
} from './trigger-insight-refs.ts';
import { workflowRefKey } from './trigger-mcp-refs.ts';
import { resolveWorkflowRef } from './workflow-refs.ts';

export function insightConfig(config: unknown): Record<string, unknown> | undefined {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return;
  const insight = (config as Record<string, unknown>)['insight'];
  if (!insight || typeof insight !== 'object' || Array.isArray(insight)) return;
  return insight as Record<string, unknown>;
}

/** Clone before stripping the server receipt, preserving authored policies verbatim. */
export function stripInsightAuthorization(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out = structuredClone(config);
  const insight = insightConfig(out);
  if (insight) delete insight['authorization'];
  return out;
}

/**
 * Resolve an action file's names to this org's ids: the widget, written as
 * `dashboardName` + `widgetTitle`, and `onceUntilResolved.workflowName`. Hard:
 * a name without exactly one match throws, so an action is never attached to a
 * guessed widget. A file that carries ids comes back unchanged. (Pure rewrite
 * lives in trigger-insight-refs.ts; this does the lookups it needs.)
 */
export async function resolveInsightRefs(
  client: ApiClient,
  config: unknown,
  ctx: ToolLookupContext = {},
): Promise<Record<string, unknown> | undefined> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  const authored = config as Record<string, unknown>;
  const names = collectInsightRefNames(authored);
  const maps: InsightIdMaps = {};
  if (names.dashboardName && names.widgetTitle) {
    const dashboard = pickDashboardByName(await fetchDashboardList(client), names.dashboardName);
    maps.source = 'error' in dashboard
      ? dashboard
      : pickInsightWidgetByTitle(await fetchDashboard(client, dashboard.id), names.widgetTitle);
  }
  if (names.workflow) {
    const { workflowByKey } = await fetchToolIdMaps(
      client,
      { workflows: [names.workflow], packageSlugs: [] },
      ctx,
    );
    maps.workflow = workflowByKey.get(workflowRefKey(names.workflow));
  }
  const { config: resolved, problems } = insightRefsToIds(authored, maps);
  if (problems.length > 0) throw new UserError(problems.join('; '));
  return resolved;
}

/** Fail before making a write when a requested source is missing or ambiguous. */
export async function validateInsightSource(client: ApiClient, config: unknown): Promise<void> {
  const insight = insightConfig(config);
  if (
    insight?.['mode'] !== undefined && !['confirm', 'automatic'].includes(String(insight['mode']))
  ) {
    throw new UserError(
      'An Insight action mode is confirm (Requires approval) or automatic (Automatic).',
    );
  }
  if (insight?.['mode'] !== 'automatic' && insight?.['cooldownMinutes'] !== undefined) {
    throw new UserError('Cooldown is available only in automatic mode.');
  }
  const repeat = insight?.['onceUntilResolved'];
  const evaluator = repeat && typeof repeat === 'object'
    ? (repeat as Record<string, unknown>)['workflowId']
    : undefined;
  if (
    repeat !== undefined &&
    (insight?.['mode'] !== 'automatic' || insight?.['cooldownMinutes'] !== undefined ||
      typeof evaluator !== 'string' || !UUID_RE.test(evaluator))
  ) {
    throw new UserError(
      'onceUntilResolved requires automatic mode, the workflow UUID of a prerun tool on the widget, and no cooldownMinutes.',
    );
  }
  const dashboardId = insight?.['dashboardId'];
  const widgetId = insight?.['widgetId'];
  if (
    typeof dashboardId !== 'string' || !UUID_RE.test(dashboardId) ||
    typeof widgetId !== 'string' || !UUID_RE.test(widgetId)
  ) {
    throw new Error(
      "Insight triggers name their widget in config.insight: 'dashboardName' and 'widgetTitle', or 'dashboardId' and 'widgetId' UUIDs.",
    );
  }
  const dashboard = await fetchDashboard(client, dashboardId);
  if (dashboard.organizationId && dashboard.organizationId !== client.orgId) {
    throw new Error('The Insight dashboard belongs to a different organization.');
  }
  const source = dashboard.widgets.find((widget) =>
    widget.id === widgetId && isAgentInsightsWidget(widget)
  );
  if (!source) {
    throw new Error(
      "The Insight widget was not found on this dashboard. Write 'dashboardName' and 'widgetTitle', or this organization's widget UUID.",
    );
  }
  if (repeat !== undefined) {
    const cfg = source.displayConfig?.['insights'] as Record<string, unknown> | undefined;
    const choices = cfg?.['contextWorkflows'];
    if (!Array.isArray(choices) || !choices.some((entry) => entry?.workflowId === evaluator)) {
      throw new UserError(
        'Add the onceUntilResolved workflow as a prerun tool (contextWorkflows) on this widget first.',
      );
    }
  }
}

export function isAutomaticInsight(config: unknown): boolean {
  return insightConfig(config)?.['mode'] === 'automatic';
}

export function checkInsightActivation(config: unknown, approvedAutomatic = false): void {
  const insight = insightConfig(config);
  if (
    !insight ||
    (insight['mode'] !== undefined && insight['mode'] !== 'confirm' &&
      insight['mode'] !== 'automatic')
  ) {
    throw new UserError(
      'An Insight action mode is confirm (Requires approval) or automatic (Automatic).',
    );
  }
  if (isAutomaticInsight(config) && !approvedAutomatic) {
    throw new UserError(
      'Automatic Insight activation requires a separate, explicitly human-approved triggers enable command. Use the signed-in administrator UI or user session.',
    );
  }
}

/** File writes carry authored data only. Automatic responses always activate through a separate reviewed enable command. */
export function prepareInsightUpdate(
  body: Record<string, unknown>,
  existingConfig: unknown,
  explicitEnabled: boolean,
): Record<string, unknown> {
  const result = { ...body };
  if (!explicitEnabled && result['enabled'] === true) delete result['enabled'];
  if (result['config'] !== undefined) {
    result['config'] = stripInsightAuthorization(result['config'] as Record<string, unknown>);
    if (isAutomaticInsight(result['config']) || isAutomaticInsight(existingConfig)) {
      if (result['enabled'] === true) {
        throw new UserError(
          'Save automatic Insight config disabled, then activate separately with triggers enable after human review.',
        );
      }
      result['enabled'] = false;
    } else if (!explicitEnabled) result['enabled'] = false;
  }
  if (result['enabled'] === true) checkInsightActivation(result['config'] ?? existingConfig);
  return result;
}

/** An interactive prompt here must never inherit the CLI's ordinary non-TTY auto-yes convention. */
export async function requireInsightHumanApproval(
  prompt: string,
  yes: boolean | undefined,
): Promise<void> {
  if (yes) return;
  if (!isStdinTTY()) {
    throw new UserError(
      'This operation requires explicit human approval. Review it, then use --yes or the signed-in administrator UI.',
    );
  }
  await Deno.stderr.write(new TextEncoder().encode(`${prompt} [y/N] `));
  const buffer = new Uint8Array(16);
  const count = await Deno.stdin.read(buffer);
  const answer = count === null
    ? ''
    : new TextDecoder().decode(buffer.subarray(0, count)).trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') throw new UserError('Insight operation declined.');
}

/** The server decides the actual token kind; do not infer identity from token syntax. */
export async function withInsightUserSession<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      throw new ApiError(
        error.status,
        error.path,
        `${error.message} This action requires a current signed-in dashboard and workflow administrator user session. A personal access token may not authorize it; use the dashboard UI or an authorized user JWT.`,
        { code: error.code, details: error.details },
      );
    }
    throw error;
  }
}

export async function runInsightInputs(opts: {
  workflow: string;
  by?: Lookup;
  apiUrl?: string;
  orgId?: string;
}): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-inputs');
  const inputs = await fetchInsightInputs(client, opts.workflow, opts.by);
  console.log(JSON.stringify(inputs, null, 2));
}

export async function fetchInsightInputs(
  client: ApiClient,
  reference: string,
  by?: Lookup,
): Promise<unknown> {
  const workflow = await resolveWorkflowRef(client, reference, by, true);
  return await apiFetch<unknown>(client, `/triggers/insight/inputs/${workflow.id}`);
}

export async function fetchWidgetInsightTriggers<T>(
  client: ApiClient,
  widgetId: string,
): Promise<T> {
  if (!UUID_RE.test(widgetId)) throw new Error('--widget requires an Agent Insights widget UUID.');
  return await apiFetch<T>(client, `/triggers/insight/widget/${widgetId}`);
}
