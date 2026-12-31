import { expect, it } from 'vitest';
import { buildCredits } from '../scripts/contributor-credits.mjs';

const file =
  'Maintainer\n<!-- contributors:start -->\nold\n<!-- contributors:end -->\nManual thanks';
const body = '## 1.0.0\n\nChanges\n\n---\nThis PR was generated with Release Please.';
function pull(login: string, number: number, sha: string, type = 'User') {
  return { user: { login, type }, number, merge_commit_sha: sha, merged_at: '2026-12-31' };
}

it('credits PR authors once and links only contributions from this release', () => {
  const pulls = [
    pull('alex', 9, 'second'),
    pull('alex', 4, 'first'),
    pull('past', 1, 'old'),
    pull('charlesbine', 2, 'main'),
    pull('robot', 3, 'bot', 'Bot'),
    { ...pull('closed', 5, 'closed'), merged_at: null },
  ];
  const commits = new Set(['first', 'second', 'main', 'bot', 'closed']);
  const result = buildCredits(pulls, commits, file, body);
  expect(result.contributors).toContain('[@past](https://github.com/past)');
  expect(result.contributors.match(/@alex/g)).toHaveLength(1);
  expect(result.contributors).toMatch(/Manual thanks$/);
  expect(result.contributors).not.toMatch(/robot|charlesbine|closed/);
  expect(result.body).toBe(
    body.replace('Changes', 'Changes\n\n### Community contributions\n\n- @alex (#4, #9)')
  );
  expect(buildCredits(pulls, commits, result.contributors, result.body)).toEqual(result);
});

it('leaves a maintainer-only release alone and refuses to overwrite unexpected formats', () => {
  const pulls = [pull('past', 1, 'old')];
  expect(buildCredits(pulls, new Set(), file, body).body).toBe(body);
  expect(() => buildCredits(pulls, new Set(), 'manual only', body)).toThrow(/markers/);
  expect(() => buildCredits(pulls, new Set(), file, 'unexpected')).toThrow(/footer/);
  expect(() => buildCredits([], new Set(), file, body)).toThrow(/erase/);
});
