/**
 * Hydrate `packageInstallId` values on org-scoped rows (workflows, etc.)
 * into a human-readable `slug@version` address.
 *
 * Used by `workflows list --include-packages` and `workflows pull
 * --include-packages` to annotate package-installed rows with where they
 * came from. Cheaper than per-row fetches: one `$in` query returns all
 * the installs plus sidecar packages + versions in a single round-trip.
 */

import { type ApiClient, apiFetch } from './api.ts';

interface PackageInstallRow {
  id: string;
  packageId: string;
  packageVersionId: string;
  /** Set on an install pulled in as another package's dependency. */
  parentPackageInstallId?: string | null;
}

interface PackageRow {
  id: string;
  slug: string;
}

interface PackageVersionRow {
  id: string;
  version: string;
}

interface PackageInstallsListResponse {
  data: PackageInstallRow[];
  packages?: PackageRow[];
  versions?: PackageVersionRow[];
}

/**
 * Resolve a set of packageInstall IDs to `slug@version` strings.
 *
 * Returns an empty map when given no IDs (no network call). Any ID that
 * doesn't resolve (deleted install, missing sidecar) is simply absent
 * from the result — callers decide how to render the unknown case.
 */
export async function resolveInstallAddresses(
  client: ApiClient,
  installIds: Iterable<string>,
): Promise<Map<string, string>> {
  const ids = [...new Set(installIds)];
  const out = new Map<string, string>();
  if (ids.length === 0) return out;

  const params = new URLSearchParams();
  // Backend's qs parser treats a single `where[id][$in]=<v>` as a scalar
  // string and emits broken SQL (`in '<uuid>'` without parens). Use `$eq`
  // for one ID and the `[]`-suffixed array form for many — mirrors the
  // pattern already used by applyTagsFilter for $contains/$overlap.
  if (ids.length === 1) {
    params.set('where[id][$eq]', ids[0]);
  } else {
    for (const id of ids) params.append('where[id][$in][]', id);
  }
  params.set('options[limit]', String(ids.length));

  const res = await apiFetch<PackageInstallsListResponse>(
    client,
    `/package-installs?${params.toString()}`,
  );
  const pkgById = new Map((res.packages ?? []).map((p) => [p.id, p]));
  const verById = new Map((res.versions ?? []).map((v) => [v.id, v]));
  for (const inst of res.data ?? []) {
    const slug = pkgById.get(inst.packageId)?.slug;
    const version = verById.get(inst.packageVersionId)?.version;
    if (slug && version) out.set(inst.id, `${slug}@${version}`);
    else if (slug) out.set(inst.id, slug);
  }
  return out;
}

/** One package install in the active org, by the slug of its package. */
export interface OrgInstall {
  id: string;
  slug: string;
  /** Installed as another package's dependency, not chosen directly. */
  nested: boolean;
}

/**
 * Every package install in the active org. Used to turn an install id into a
 * package slug (`triggers pull`) and a slug back into this org's install
 * (`triggers push`). An install whose package row is missing is left out.
 */
export async function listOrgInstalls(client: ApiClient): Promise<OrgInstall[]> {
  const pageSize = 100;
  const out: OrgInstall[] = [];
  for (let offset = 0;; offset += pageSize) {
    const params = new URLSearchParams();
    params.set('options[limit]', String(pageSize));
    if (offset > 0) params.set('options[offset]', String(offset));
    const res = await apiFetch<PackageInstallsListResponse>(
      client,
      `/package-installs?${params.toString()}`,
    );
    const pkgById = new Map((res.packages ?? []).map((p) => [p.id, p]));
    const page = res.data ?? [];
    for (const inst of page) {
      const slug = pkgById.get(inst.packageId)?.slug;
      if (slug) out.push({ id: inst.id, slug, nested: !!inst.parentPackageInstallId });
    }
    if (page.length < pageSize) return out;
  }
}

/**
 * The one install a package slug means in this org, or why there is not one.
 * An install the org chose directly wins over one that came in as a
 * dependency; two of the same standing are refused, not guessed between.
 */
export function pickInstallForSlug(
  installs: OrgInstall[],
  slug: string,
): { id: string } | { error: string } {
  const matches = installs.filter((install) => install.slug === slug);
  if (matches.length === 0) {
    return { error: `package "${slug}" is not installed: install it before pushing this server` };
  }
  const direct = matches.filter((install) => !install.nested);
  const candidates = direct.length > 0 ? direct : matches;
  if (candidates.length > 1) {
    return {
      error: `package "${slug}" is installed ${candidates.length} times (ids: ${
        candidates.map((install) => install.id).join(', ')
      }): write 'packageInstallId' in place of 'packageSlug' to choose one`,
    };
  }
  return { id: candidates[0].id };
}
