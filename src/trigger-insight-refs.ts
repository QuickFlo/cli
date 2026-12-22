/**
 * Insight action reference rewriting.
 *
 * An Insight action (`type: "insight"`) points at three things by id inside
 * `config.insight`:
 *   - `dashboardId` and `widgetId`: the Agent Insights widget it belongs to
 *   - `onceUntilResolved.workflowId`: the prerun tool that says when the
 *     condition has cleared
 *
 * Those ids are org-specific, so pull rewrites them to names and push resolves
 * them back to ids in the target org:
 *   - `dashboardId` + `widgetId` → `dashboardName` + `widgetTitle`
 *   - `onceUntilResolved.workflowId` → `workflowName`, plus `packageSlug` when
 *     the workflow comes from an installed package (the same pair an MCP
 *     server file uses, see trigger-mcp-refs.ts)
 *
 * Pull is lenient and push is strict:
 *   - on pull, a reference that a name cannot identify (the dashboard cannot be
 *     read, its name is shared, or two Insights widgets on it share a title)
 *     keeps its ids, with a warning. The file then only fits this org.
 *   - on push, a name that does not resolve to exactly one dashboard, widget or
 *     workflow fails the file. Attaching an action to a guessed widget would
 *     let the wrong report start a workflow.
 *
 * A file that carries ids is sent as written.
 *
 * Every function here is pure (no network): the runners do the lookups and
 * hand in plain maps.
 */

import {
  type Dashboard,
  type DashboardWithWidgets,
  isAgentInsightsWidget,
} from './dashboards-refs.ts';
import { type RefResolution, type WorkflowNameRef } from './trigger-mcp-refs.ts';

type Obj = Record<string, unknown>;

function asObj(value: unknown): Obj | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function insightOf(config: Obj | undefined): Obj | undefined {
  return asObj(config?.['insight']);
}

/** The ids an action points at, for the pull runner to look up. */
export function collectInsightRefIds(
  config: Obj | undefined,
): { dashboardId?: string; workflowId?: string } {
  const insight = insightOf(config);
  const dashboardId = str(insight?.['dashboardId']);
  const workflowId = str(asObj(insight?.['onceUntilResolved'])?.['workflowId']);
  return {
    ...(dashboardId ? { dashboardId } : {}),
    ...(workflowId ? { workflowId } : {}),
  };
}

/** What pull knows about one dashboard an action points at. */
export interface InsightDashboardNames {
  name: string;
  /** How many dashboards in the org carry this name. */
  sameName: number;
  /** Widget id → title, for the dashboard's Agent Insights widgets only. */
  insightWidgets: Map<string, string>;
}

export interface InsightNameMaps {
  dashboardById: Map<string, InsightDashboardNames>;
  /** Workflow id → its name, and the slug of the package it was installed from. */
  workflowById: Map<string, WorkflowNameRef>;
}

/** Describe a fetched dashboard for `InsightNameMaps`. */
export function insightDashboardNames(
  dashboard: DashboardWithWidgets,
  all: Dashboard[],
): InsightDashboardNames {
  return {
    name: dashboard.name,
    sameName: all.filter((other) => other.name === dashboard.name).length,
    insightWidgets: new Map(
      (dashboard.widgets ?? []).filter((widget) => isAgentInsightsWidget(widget)).map((
        widget,
      ) => [widget.id, widget.title]),
    ),
  };
}

/** Copy `source` with `replaced` keys swapped for `names`, in the first one's place. */
function swapped(source: Obj, replaced: string[], names: Obj): Obj {
  const out: Obj = {};
  let placed = false;
  for (const [key, value] of Object.entries(source)) {
    if (!replaced.includes(key)) {
      out[key] = value;
      continue;
    }
    if (!placed) Object.assign(out, names);
    placed = true;
  }
  if (!placed) Object.assign(out, names);
  return out;
}

/** Why a name cannot stand for this widget, or undefined when it can. */
function unnameable(
  dashboard: InsightDashboardNames | undefined,
  widgetId: string | undefined,
): string | undefined {
  if (!dashboard) return 'its dashboard was not found in this organization';
  if (dashboard.sameName > 1) {
    return `${dashboard.sameName} dashboards are named "${dashboard.name}"`;
  }
  const title = widgetId ? dashboard.insightWidgets.get(widgetId) : undefined;
  if (title === undefined) {
    return `its widget is not an Agent Insights widget on "${dashboard.name}"`;
  }
  const sameTitle = [...dashboard.insightWidgets.values()].filter((other) => other === title);
  if (sameTitle.length > 1) {
    return `${sameTitle.length} Agent Insights widgets on "${dashboard.name}" are titled "${title}"`;
  }
  return undefined;
}

/**
 * Pull side: rewrite an action's ids to names. Returns the config unchanged
 * when it is not an Insight action's.
 */
export function insightRefsToNames(
  config: Obj | undefined,
  maps: InsightNameMaps,
): { config: Obj | undefined; warnings: string[] } {
  const insight = insightOf(config);
  if (!config || !insight) return { config, warnings: [] };

  const warnings: string[] = [];
  let out: Obj = structuredClone(insight);

  const dashboardId = str(insight['dashboardId']);
  const widgetId = str(insight['widgetId']);
  if (dashboardId || widgetId) {
    const dashboard = dashboardId ? maps.dashboardById.get(dashboardId) : undefined;
    const reason = unnameable(dashboard, widgetId);
    if (reason || !dashboard || !widgetId) {
      warnings.push(
        `kept dashboardId and widgetId: ${
          reason ?? 'the widget is missing'
        }. This file fits only this organization`,
      );
    } else {
      out = swapped(out, ['dashboardId', 'widgetId'], {
        dashboardName: dashboard.name,
        widgetTitle: dashboard.insightWidgets.get(widgetId),
      });
    }
  }

  const repeat = asObj(insight['onceUntilResolved']);
  const workflowId = str(repeat?.['workflowId']);
  if (repeat && workflowId) {
    const ref = maps.workflowById.get(workflowId);
    if (!ref) {
      warnings.push(
        `kept onceUntilResolved.workflowId: workflow ${workflowId} was not found in this organization`,
      );
    } else {
      out['onceUntilResolved'] = swapped(repeat, ['workflowId'], {
        workflowName: ref.name,
        ...(ref.packageSlug ? { packageSlug: ref.packageSlug } : {}),
      });
    }
  }
  return { config: { ...structuredClone(config), insight: out }, warnings };
}

/** The names an action file points at, for the push runner to look up. */
export function collectInsightRefNames(
  config: Obj | undefined,
): { dashboardName?: string; widgetTitle?: string; workflow?: WorkflowNameRef } {
  const insight = insightOf(config);
  const dashboardName = str(insight?.['dashboardName']);
  const widgetTitle = str(insight?.['widgetTitle']);
  const repeat = asObj(insight?.['onceUntilResolved']);
  const workflowName = str(repeat?.['workflowName']);
  const packageSlug = str(repeat?.['packageSlug']);
  return {
    ...(dashboardName ? { dashboardName } : {}),
    ...(widgetTitle ? { widgetTitle } : {}),
    ...(workflowName && !str(repeat?.['workflowId'])
      ? { workflow: { name: workflowName, ...(packageSlug ? { packageSlug } : {}) } }
      : {}),
  };
}

/** The widget a dashboard name and widget title mean in the target org. */
export type InsightSourceResolution =
  | { dashboardId: string; widgetId: string }
  | { error: string };

/** The one dashboard with this name, or why there is not one. */
export function pickDashboardByName(
  dashboards: Dashboard[],
  name: string,
): { id: string } | { error: string } {
  const matches = dashboards.filter((dashboard) => dashboard.name === name);
  if (matches.length === 0) {
    return {
      error:
        `no dashboard named "${name}" in this organization: import or push the dashboard first`,
    };
  }
  if (matches.length > 1) {
    return {
      error: `${matches.length} dashboards are named "${name}" (ids: ${
        matches.map((dashboard) => dashboard.id).join(', ')
      }): write 'dashboardId' and 'widgetId' in place of the names to choose one`,
    };
  }
  return { id: matches[0].id };
}

/** The one Agent Insights widget with this title on a dashboard, or why there is not one. */
export function pickInsightWidgetByTitle(
  dashboard: DashboardWithWidgets,
  title: string,
): InsightSourceResolution {
  const insightWidgets = (dashboard.widgets ?? []).filter((widget) =>
    isAgentInsightsWidget(widget)
  );
  const matches = insightWidgets.filter((widget) => widget.title === title);
  if (matches.length === 0) {
    const titles = insightWidgets.map((widget) => `"${widget.title}"`).join(', ');
    return {
      error: `dashboard "${dashboard.name}" has no Agent Insights widget titled "${title}"` +
        (titles ? ` (it has: ${titles})` : ''),
    };
  }
  if (matches.length > 1) {
    return {
      error:
        `dashboard "${dashboard.name}" has ${matches.length} Agent Insights widgets titled "${title}" (ids: ${
          matches.map((widget) => widget.id).join(', ')
        }): write 'dashboardId' and 'widgetId' in place of the names to choose one`,
    };
  }
  return { dashboardId: dashboard.id, widgetId: matches[0].id };
}

export interface InsightIdMaps {
  /** What `dashboardName` + `widgetTitle` resolved to. Absent when the file has ids. */
  source?: InsightSourceResolution;
  /** What `onceUntilResolved.workflowName` resolved to. */
  workflow?: RefResolution;
}

/**
 * Push side: rewrite an action's names back to target-org ids. Every name that
 * does not resolve is reported in `problems`; the caller must not send the
 * config when there are any. Ids in the file are sent as written.
 */
export function insightRefsToIds(
  config: Obj | undefined,
  maps: InsightIdMaps,
): { config: Obj | undefined; problems: string[] } {
  const insight = insightOf(config);
  if (!config || !insight) return { config, problems: [] };

  const problems: string[] = [];
  let out: Obj = structuredClone(insight);

  const dashboardName = str(insight['dashboardName']);
  const widgetTitle = str(insight['widgetTitle']);
  if (dashboardName !== undefined || widgetTitle !== undefined) {
    if (str(insight['dashboardId']) || str(insight['widgetId'])) {
      problems.push(
        `write the widget as 'dashboardName' and 'widgetTitle', or as 'dashboardId' and 'widgetId', not both`,
      );
    } else if (!dashboardName || !widgetTitle) {
      problems.push(`'dashboardName' and 'widgetTitle' go together`);
    } else if (!maps.source || 'error' in maps.source) {
      problems.push(maps.source?.error ?? `dashboard "${dashboardName}" was not looked up`);
    } else {
      out = swapped(out, ['dashboardName', 'widgetTitle'], {
        dashboardId: maps.source.dashboardId,
        widgetId: maps.source.widgetId,
      });
    }
  }

  const repeat = asObj(insight['onceUntilResolved']);
  const workflowName = str(repeat?.['workflowName']);
  if (repeat && str(repeat['workflowId'])) {
    // The id wins. The server refuses a key it does not know, so the name goes.
    out['onceUntilResolved'] = swapped(repeat, ['workflowName', 'packageSlug'], {});
  } else if (repeat && workflowName) {
    if (!maps.workflow || 'error' in maps.workflow) {
      problems.push(
        `onceUntilResolved: ${
          maps.workflow?.error ?? `workflow "${workflowName}" was not looked up`
        }`,
      );
    } else {
      out['onceUntilResolved'] = swapped(repeat, ['workflowName', 'packageSlug'], {
        workflowId: maps.workflow.id,
      });
    }
  }
  return { config: { ...structuredClone(config), insight: out }, problems };
}
