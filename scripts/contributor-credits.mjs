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

export async function updateCredits(github, { owner, repo }) {
  const api = { owner, repo };
  // Release Please omits its PR output when the generated changelog is unchanged.
  const branch = 'release-please--branches--main--components--airlock-bot';
  const { data } = await github.rest.pulls.list({
    ...api,
    base: 'main',
    head: owner + ':' + branch,
    state: 'open',
  });
  const pr = data.find(
    (p) => p.head.repo?.full_name === owner + '/' + repo && p.head.ref === branch
  );
  if (!pr) return;
  const path = 'CONTRIBUTORS.md';
  const main = readFileSync(path, 'utf8');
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
  // An unchanged release branch can predate the markers. Main already owns those credits.
  const next = buildCredits(pulls, commits, main, pr.body);
  if (next.contributors !== main) {
    const { data: file } = await github.rest.repos.getContent({ ...api, path, ref: pr.head.sha });
    const original = Buffer.from(file.content, 'base64').toString('utf8');
    const { contributors } = buildCredits(pulls, commits, original, pr.body);
    if (contributors !== original)
      await github.rest.repos.createOrUpdateFileContents({
        ...api,
        branch,
        path,
        sha: file.sha,
        message: 'docs: recognize community contributors',
        content: Buffer.from(contributors).toString('base64'),
      });
  }
  if (next.body !== pr.body)
    await github.rest.pulls.update({ ...api, pull_number: pr.number, body: next.body });
}
