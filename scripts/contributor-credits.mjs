import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const start = '<!-- contributors:start -->';
const end = '<!-- contributors:end -->';
const footer = '\n---\nThis PR was generated with';

function replaceCredits(text, credits) {
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from < 0 || to < from) throw new Error('Missing contributor markers');
  return text.slice(0, from) + start + '\n\n' + credits + '\n\n' + text.slice(to);
}

export function buildCredits(pulls, commits, contributors, body) {
  const authors = new Map();
  for (const { user, number, merged_at, merge_commit_sha } of pulls) {
    if (!merged_at || user?.type !== 'User' || user.login.toLowerCase() === 'charlesbine') continue;
    if (!/^[a-zA-Z0-9-]+$/.test(user.login) || !Number.isSafeInteger(number)) continue;
    if (!authors.has(user.login)) authors.set(user.login, []);
    if (commits.has(merge_commit_sha)) authors.get(user.login).push(number);
  }
  const names = [...authors.keys()].sort((a, b) => a.localeCompare(b, 'en'));
  if (!names.length) throw new Error('Refusing to erase contributor credits');
  const list = names.map((name) => `- [@${name}](https://github.com/${name})`).join('\n');
  const lines = names
    .filter((name) => authors.get(name).length)
    .map((name) => {
      const links = authors
        .get(name)
        .sort((a, b) => a - b)
        .map((n) => '#' + n);
      return `- @${name} (${links.join(', ')})`;
    });
  const notes = lines.length ? '### Community contributions\n\n' + lines.join('\n') : '';
  const at = body.indexOf(footer);
  if (at < 0) throw new Error('Unrecognized Release Please footer');
  const previous = body.indexOf('\n### Community contributions\n');
  const prefix = body.slice(0, previous < 0 ? at : previous).trimEnd();
  return {
    contributors: replaceCredits(contributors, list),
    body: prefix + (notes ? '\n\n' + notes : '') + '\n\n' + body.slice(at + 1),
  };
}

export async function updateCredits(github, { owner, repo }, number) {
  const api = { owner, repo };
  const { data: pr } = await github.rest.pulls.get({ ...api, pull_number: number });
  const branch = pr.head.ref;
  if (
    pr.state !== 'open' ||
    pr.head.repo.full_name !== owner + '/' + repo ||
    !branch.startsWith('release-please--branches--main--')
  )
    throw new Error('Unexpected release branch');
  const path = 'CONTRIBUTORS.md';
  const { data: file } = await github.rest.repos.getContent({ ...api, path, ref: pr.head.sha });
  const original = Buffer.from(file.content, 'base64').toString('utf8');
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...api,
    base: 'main',
    state: 'closed',
    per_page: 100,
  });
  const version = JSON.parse(readFileSync('.release-please-manifest.json', 'utf8'))['.'];
  const commits = new Set(
    execFileSync('git', ['rev-list', '--first-parent', `airlock-bot-v${version}..HEAD`], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
  );
  const next = buildCredits(pulls, commits, original, pr.body);
  if (next.contributors !== original) {
    await github.rest.repos.createOrUpdateFileContents({
      ...api,
      branch,
      path,
      sha: file.sha,
      message: 'docs: recognize community contributors',
      content: Buffer.from(next.contributors).toString('base64'),
    });
  }
  if (next.body !== pr.body)
    await github.rest.pulls.update({ ...api, pull_number: number, body: next.body });
}
