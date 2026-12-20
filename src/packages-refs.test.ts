import { assertEquals } from '@std/assert';
import { parseCanonicalRef } from './packages-refs.ts';

Deno.test('parseCanonicalRef accepts an organization name with a hyphen', () => {
  assertEquals(parseCanonicalRef('@quickflo-tools/five9-toolpack'), {
    kind: 'canonical',
    orgSuid: 'quickflo-tools',
    localName: 'five9-toolpack',
  });
});

Deno.test('parseCanonicalRef reads a pinned version', () => {
  assertEquals(parseCanonicalRef('@quickflo-tools/five9-toolpack@1.2.0-rc.1'), {
    kind: 'canonical',
    orgSuid: 'quickflo-tools',
    localName: 'five9-toolpack',
    version: '1.2.0-rc.1',
  });
});

Deno.test('parseCanonicalRef still accepts a plain organization name', () => {
  assertEquals(parseCanonicalRef('@acme/onboarding'), {
    kind: 'canonical',
    orgSuid: 'acme',
    localName: 'onboarding',
  });
});

Deno.test('parseCanonicalRef rejects a name that is not a package address', () => {
  assertEquals(parseCanonicalRef('@-bad/onboarding'), null);
  assertEquals(parseCanonicalRef('acme/onboarding'), null);
  assertEquals(parseCanonicalRef('@acme/one/two'), null);
});
