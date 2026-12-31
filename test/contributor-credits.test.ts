import { expect, it, vi } from 'vitest';
import { buildCredits, updateCredits } from '../scripts/contributor-credits.mjs';

vi.mock('node:child_process', () => ({ execFileSync: () => 'merged\n' }));
vi.mock('node:fs', () => ({
  readFileSync: (path: string) =>
    path === 'CONTRIBUTORS.md'
      ? '<!-- contributors:start -->\n\n- [@alex](https://github.com/alex)\n\n<!-- contributors:end -->'
      : '{".":"0.4.2"}',
}));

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

it('exits without writes when no release PR is open', async () => {
  const list = vi.fn().mockResolvedValue({ data: [] });
  await updateCredits({ rest: { pulls: { list } } }, { owner: 'airlock-dev', repo: 'airlock' });
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({
      state: 'open',
      base: 'main',
      head: 'airlock-dev:release-please--branches--main--components--airlock-bot',
    })
  );
});

it('credits an unchanged release PR even if its branch predates the generated list', async () => {
  const pr = {
    number: 241,
    body,
    head: {
      ref: 'release-please--branches--main--components--airlock-bot',
      repo: { full_name: 'airlock-dev/airlock' },
    },
  };
  const update = vi.fn();
  const github = {
    rest: { pulls: { list: async () => ({ data: [pr] }), update } },
    paginate: async () => [pull('alex', 9, 'merged')],
  };
  await updateCredits(github, { owner: 'airlock-dev', repo: 'airlock' });
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ pull_number: 241, body: expect.stringContaining('@alex (#9)') })
  );
});
