/**
 * Tool references of an Agent Insights widget in a dashboard export.
 *
 * The widget's settings (`displayConfig.insights`) name its tools by id, and
 * an export keeps them exactly as stored:
 *   - `contextWorkflows[].workflowId`     a prerun tool, one workflow
 *   - `agentTools[]`                      the platform tool selection:
 *       `{ kind: "inline", templateId }`     one workflow
 *       `{ kind: "pack", packageInstallId }` an installed tool pack
 *
 * Those ids mean nothing in another org, so the file also says what each one
 * is, in a top-level `insightTools` list:
 *   - `{ id, name }`               a workflow the org owns
 *   - `{ id, name, packageSlug }`  a workflow from an installed package
 *   - `{ id, packageSlug }`        a tool pack install
 *
 * Import follows one rule per tool: the id if it exists in the target org,
 * the name if it does not. The server applies it for the org's own workflows.
 * It does not resolve `packageSlug`, so `dashboards import` applies the rule
 * first, for every kind, and rewrites each id it can resolve. A tool that
 * resolves neither way is left as written: the server leaves it out and
 * reports it. The app's export writes the same file, so both import it.
 *
 * Every function here is pure (no network): the runners do the lookups (see
 * tool-ref-lookups.ts) and hand in plain maps.
 */

import { isAgentInsightsWidget } from './dashboards-refs.ts';
import {
  type McpIdMaps,
  type McpNameMaps,
  type WorkflowNameRef,
  workflowRefKey,
} from './trigger-mcp-refs.ts';

type Obj = Record<string, unknown>;

/** What one tool id in the file is, for an org that does not have that id. */
export interface InsightToolName {
  id: string;
  /** The workflow's name. Absent for a tool pack. */
  name?: string;
  /** The package a workflow or tool pack was installed from. */
  packageSlug?: string;
}

/** One tool a widget points at: which list it is in, and the id it carries. */
interface ToolUse {
  widget: string;
  /** `prerun tool` or `agent tool`. */
  kind: string;
  /** Its place in that list, from 1. */
  position: number;
  pack: boolean;
  id: string;
  entry: Obj;
  idField: 'workflowId' | 'templateId' | 'packageInstallId';
}

function asObj(value: unknown): Obj | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function insightsOf(widget: unknown): Obj | undefined {
  const entry = asObj(widget);
  if (!entry || !isAgentInsightsWidget(entry)) return undefined;
  return asObj(asObj(entry['displayConfig'])?.['insights']);
}

function titleOf(widget: unknown): string {
  return str(asObj(widget)?.['title']) ?? 'Agent Insights';
}

/** Every tool the Insights widgets point at, in file order. */
function toolUses(widgets: unknown[]): ToolUse[] {
  const uses: ToolUse[] = [];
  for (const widget of widgets) {
    const insights = insightsOf(widget);
    if (!insights) continue;
    const lists = [
      { list: 'contextWorkflows', kind: 'prerun tool' },
      { list: 'agentTools', kind: 'agent tool' },
    ];
    for (const { list, kind } of lists) {
      const entries = insights[list];
      if (!Array.isArray(entries)) continue;
      entries.forEach((raw, index) => {
        const entry = asObj(raw);
        if (!entry) return;
        const pack = list === 'agentTools' && entry['kind'] === 'pack';
        const idField = pack
          ? 'packageInstallId'
          : list === 'contextWorkflows'
          ? 'workflowId'
          : 'templateId';
        const id = str(entry[idField]);
        if (!id) return;
        uses.push({ widget: titleOf(widget), kind, position: index + 1, pack, id, entry, idField });
      });
    }
  }
  return uses;
}

/** The ids the Insights widgets' tools point at, for a runner to look up. */
export function collectInsightToolIds(
  widgets: unknown[],
): { workflowIds: string[]; installIds: string[] } {
  const workflowIds: string[] = [];
  const installIds: string[] = [];
  for (const use of toolUses(widgets)) {
    (use.pack ? installIds : workflowIds).push(use.id);
  }
  return { workflowIds, installIds };
}

/**
 * Export side: the `insightTools` list for a file, one entry per distinct id.
 * An id that is not in `maps` gets no entry, and one warning: another org can
 * then match that tool by id only.
 */
export function nameInsightTools(
  widgets: unknown[],
  maps: McpNameMaps,
): { insightTools: InsightToolName[]; warnings: string[] } {
  const named = new Map<string, InsightToolName>();
  const unnamed = new Set<string>();
  const warnings: string[] = [];
  for (const use of toolUses(widgets)) {
    if (named.has(use.id) || unnamed.has(use.id)) continue;
    const packageSlug = use.pack ? maps.packageSlugByInstallId.get(use.id) : undefined;
    const workflow = use.pack ? undefined : maps.workflowById.get(use.id);
    if (packageSlug) {
      named.set(use.id, { id: use.id, packageSlug });
    } else if (workflow) {
      named.set(use.id, {
        id: use.id,
        name: workflow.name,
        ...(workflow.packageSlug ? { packageSlug: workflow.packageSlug } : {}),
      });
    } else {
      unnamed.add(use.id);
      warnings.push(
        `"${use.widget}" ${use.kind} ${use.position}: ${
          use.pack ? 'package install' : 'workflow'
        } ${use.id} was not found in this organization; left out of insightTools`,
      );
    }
  }
  return { insightTools: [...named.values()], warnings };
}

/** Read a file's `insightTools`, ignoring anything that is not an entry. */
export function readInsightToolNames(value: unknown): Map<string, InsightToolName> {
  const out = new Map<string, InsightToolName>();
  for (const raw of Array.isArray(value) ? value : []) {
    const entry = asObj(raw);
    const id = str(entry?.['id']);
    if (!entry || !id) continue;
    const name = str(entry['name']);
    const packageSlug = str(entry['packageSlug']);
    out.set(id, { id, ...(name ? { name } : {}), ...(packageSlug ? { packageSlug } : {}) });
  }
  return out;
}

/** The ids the target org already has. A tool with one of these is kept as written. */
export interface KnownToolIds {
  workflowIds: ReadonlySet<string>;
  installIds: ReadonlySet<string>;
}

function isKnown(use: ToolUse, known: KnownToolIds): boolean {
  return (use.pack ? known.installIds : known.workflowIds).has(use.id);
}

type ToolName = { workflow: WorkflowNameRef } | { packageSlug: string };

/** The name the file gives a tool, in the form its kind is looked up by, if any. */
function nameFor(
  use: ToolUse,
  names: ReadonlyMap<string, InsightToolName>,
): ToolName | undefined {
  const named = names.get(use.id);
  if (!named) return undefined;
  if (use.pack) return named.packageSlug ? { packageSlug: named.packageSlug } : undefined;
  if (!named.name) return undefined;
  return {
    workflow: {
      name: named.name,
      ...(named.packageSlug ? { packageSlug: named.packageSlug } : {}),
    },
  };
}

/**
 * Import side: the names to look up in the target org, for the tools whose
 * ids it does not have.
 */
export function collectUnknownToolNames(
  widgets: unknown[],
  known: KnownToolIds,
  names: ReadonlyMap<string, InsightToolName>,
): { workflows: WorkflowNameRef[]; packageSlugs: string[] } {
  const workflows: WorkflowNameRef[] = [];
  const packageSlugs: string[] = [];
  for (const use of toolUses(widgets)) {
    if (isKnown(use, known)) continue;
    const named = nameFor(use, names);
    if (!named) continue;
    if ('workflow' in named) workflows.push(named.workflow);
    else packageSlugs.push(named.packageSlug);
  }
  return { workflows, packageSlugs };
}

/** One tool the target org does not have by id, and what its name resolved to. */
export interface InsightToolResolution {
  widget: string;
  /** `prerun tool` or `agent tool`. */
  kind: string;
  /** How the file names it: `workflow "X"`, `tool pack "@acme/tools"`, or its id. */
  tool: string;
  /** The target org's id the tool now points at. */
  id?: string;
  /** Why it did not resolve. The server leaves the tool out of the import. */
  error?: string;
}

function describe(use: ToolUse, named: ToolName | undefined): string {
  if (!named) return `${use.pack ? 'tool pack' : 'workflow'} ${use.id}`;
  if ('packageSlug' in named) return `tool pack "${named.packageSlug}"`;
  const { name, packageSlug } = named.workflow;
  return packageSlug ? `workflow "${name}" from package "${packageSlug}"` : `workflow "${name}"`;
}

/**
 * Import side: id if it exists, name if it does not. A tool whose id the
 * target org has is untouched. Otherwise its id is replaced by what the file's
 * name for it resolved to in `maps`. A tool that resolves neither way is left
 * as written, for the server to leave out and report; `left` counts those per
 * widget title, for a preview of the server's notice.
 */
export function insightToolsToTargetIds<T>(
  widgets: T[],
  known: KnownToolIds,
  names: ReadonlyMap<string, InsightToolName>,
  maps: McpIdMaps,
): { widgets: T[]; resolutions: InsightToolResolution[]; left: Map<string, number> } {
  const resolutions: InsightToolResolution[] = [];
  const left = new Map<string, number>();
  const out = structuredClone(widgets);
  for (const use of toolUses(out)) {
    if (isKnown(use, known)) continue;
    const named = nameFor(use, names);
    const resolved = !named
      ? { error: 'not in this organization, and the file gives no name for it' }
      : 'workflow' in named
      ? maps.workflowByKey.get(workflowRefKey(named.workflow)) ??
        { error: `workflow "${named.workflow.name}" was not looked up` }
      : maps.installBySlug.get(named.packageSlug) ??
        { error: `package "${named.packageSlug}" was not looked up` };
    const line = { widget: use.widget, kind: use.kind, tool: describe(use, named) };
    if ('error' in resolved) {
      resolutions.push({ ...line, error: resolved.error });
      left.set(use.widget, (left.get(use.widget) ?? 0) + 1);
      continue;
    }
    use.entry[use.idField] = resolved.id;
    resolutions.push({ ...line, id: resolved.id });
  }
  return { widgets: out, resolutions, left };
}
