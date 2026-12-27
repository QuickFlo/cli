/**
 * `quickflo dashboards get <ref>` — fetch one dashboard (with its widgets) by
 * UUID or name and print the full definition as JSON. Pass `--sources` to also
 * embed the referenced data-source definitions, which is what `pull` writes.
 */

import { type ApiClient, apiFetch } from './api.ts';
import {
  type DashboardDataSource,
  type DashboardWithWidgets,
  dataSourceAliasToId,
  fetchDataSources,
  resolveDashboardRef,
} from './dashboards-refs.ts';
import { openSession } from './session.ts';

export interface DashboardsGetOptions {
  ref: string;
  apiUrl?: string;
  orgId?: string;
  sources?: boolean;
}

/** The parts of a dashboard, fetched or authored in a file, that name data sources. */
export interface SourceReferences {
  widgets?: Array<Record<string, unknown>>;
  filterConfig?: unknown[] | null;
}

/**
 * Collect every data-source id a dashboard's widgets and filters reference.
 * A join names its source by query alias (`ds_<uuid>`), so it is turned back
 * into the id here: every caller compares the result to real source ids.
 */
export function collectSourceIds(dash: SourceReferences): string[] {
  const ids = new Set<string>();
  const add = (ref: unknown): void => {
    if (typeof ref === 'string' && ref) ids.add(dataSourceAliasToId(ref));
  };
  for (const w of dash.widgets ?? []) {
    add(w['dataSourceId']);
    const joins = (w['queryConfig'] as Record<string, unknown> | undefined)?.['joins'] as
      | Array<{ source?: string }>
      | undefined;
    for (const j of joins ?? []) add(j.source);
  }
  for (const fc of (dash.filterConfig ?? []) as Array<Record<string, unknown>>) {
    add(fc['dataSourceId']);
    const bindings = fc['bindings'] as Array<{ dataSourceId?: string }> | undefined;
    for (const b of bindings ?? []) add(b.dataSourceId);
  }
  return [...ids];
}

export async function loadReferencedSources(
  client: ApiClient,
  dash: DashboardWithWidgets,
): Promise<DashboardDataSource[]> {
  const wanted = new Set(collectSourceIds(dash));
  if (wanted.size === 0) return [];
  const all = await fetchDataSources(client);
  return all.filter((d) => wanted.has(d.id));
}

export async function runDashboardsGet(opts: DashboardsGetOptions): Promise<void> {
  const { client } = await openSession(opts, 'dashboards get');
  const resolved = await resolveDashboardRef(client, opts.ref);
  const dash = await apiFetch<DashboardWithWidgets>(
    client,
    `/dashboards/${resolved.id}`,
  );
  if (opts.sources) {
    const dataSources = await loadReferencedSources(client, dash);
    console.log(JSON.stringify({ ...dash, dataSources }, null, 2));
    return;
  }
  console.log(JSON.stringify(dash, null, 2));
}
