import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome } from './helpers';
import {
  excludeFromGit,
  globMatcher,
  includedPaths,
  parseWorktreeList,
  readBranch,
  slugifyName,
  worktreeAdd,
  worktreeList,
  worktreeRemove,
  WorktreeDirtyError,
} from '../src/core/git';
import { listProjects, pinProject, worktreeParent } from '../src/core/projects';
import { main as cli } from '../src/cli/index';

const h = makeHome();
test.after(() => h.cleanup());

// Commits need an identity; keep it local to this process.
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'Baton Test';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(h.home, '.gitconfig-none');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeRepo(name: string): string {
  const repo = path.join(h.home, 'code', name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.env.*\nsecrets/\n*.local.json\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '# copied into new worktrees\n.env\n.env.local\nsecrets/\nconfig/*.local.json\n');
  fs.mkdirSync(path.join(repo, 'config'));
  fs.writeFileSync(path.join(repo, 'config', 'app.json'), '{}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  // Untracked, ignored files that a new worktree would not otherwise get.
  fs.writeFileSync(path.join(repo, '.env'), 'API_URL=http://localhost\n');
  fs.writeFileSync(path.join(repo, '.env.production'), 'nope\n');
  fs.mkdirSync(path.join(repo, 'secrets'));
  fs.writeFileSync(path.join(repo, 'secrets', 'dev.key'), 'k\n');
  fs.writeFileSync(path.join(repo, 'config', 'db.local.json'), '{"db":1}\n');
  return repo;
}

test('slugifies task names', () => {
  assert.equal(slugifyName('Fix the login bug!'), 'fix-the-login-bug');
  assert.equal(slugifyName('  Café  déjà vu  '), 'cafe-deja-vu');
  assert.equal(slugifyName('!!!'), 'task');
  assert.ok(slugifyName('x'.repeat(100)).length <= 40);
});

test('glob matching follows simple gitignore rules', () => {
  const m = (p: string, f: string, dir = false) => {
    const g = globMatcher(p);
    return (!g.dirOnly || dir) && g.re.test(f);
  };
  assert.ok(m('.env', '.env'));
  assert.ok(m('.env', 'apps/web/.env'), 'no slash matches at any depth');
  assert.ok(!m('/.env', 'apps/web/.env'), 'leading slash anchors');
  assert.ok(m('config/*.local.json', 'config/db.local.json'));
  assert.ok(!m('config/*.local.json', 'x/config/db.local.json'));
  assert.ok(m('**/.env.local', 'a/b/.env.local'));
  assert.ok(m('secrets/', 'secrets', true));
  assert.ok(!m('secrets/', 'secrets', false), 'trailing slash only matches folders');
});

test('parses git worktree list --porcelain', () => {
  const root = path.resolve('/r/app');
  const text = [
    `worktree ${root}`,
    'HEAD aaaa',
    'branch refs/heads/main',
    '',
    `worktree ${path.join(root, '.baton', 'worktrees', 'fix-login')}`,
    'HEAD bbbb',
    'branch refs/heads/baton/fix-login',
    '',
    `worktree ${path.resolve('/elsewhere/tmp')}`,
    'HEAD cccc',
    'detached',
    'locked',
    '',
  ].join('\n');
  const list = parseWorktreeList(text);
  assert.equal(list.length, 3);
  assert.equal(list[0].main, true);
  assert.equal(list[0].branch, 'main');
  assert.equal(list[1].baton, true);
  assert.equal(list[1].name, 'fix-login');
  assert.equal(list[1].branch, 'baton/fix-login');
  assert.equal(list[2].baton, false);
  assert.equal(list[2].detached, true);
  assert.equal(list[2].locked, true);
});

test('creates, lists and removes isolated worktrees', async () => {
  const repo = makeRepo('wt-app');
  assert.deepEqual(includedPaths(repo).sort(), ['.env', 'config/db.local.json', 'secrets']);

  const w = await worktreeAdd(repo, 'Fix the login bug');
  assert.equal(w.name, 'fix-the-login-bug');
  assert.equal(w.branch, 'baton/fix-the-login-bug');
  assert.equal(path.basename(path.dirname(w.path)), 'worktrees');
  assert.ok(fs.existsSync(path.join(w.path, 'README.md')), 'checked out from HEAD');
  assert.equal(git(w.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'baton/fix-the-login-bug');
  assert.equal(readBranch(w.path), 'baton/fix-the-login-bug');

  // .worktreeinclude copies untracked files and folders, and nothing it doesn't name.
  assert.equal(fs.readFileSync(path.join(w.path, '.env'), 'utf8'), 'API_URL=http://localhost\n');
  assert.ok(fs.existsSync(path.join(w.path, 'secrets', 'dev.key')));
  assert.ok(fs.existsSync(path.join(w.path, 'config', 'db.local.json')));
  assert.ok(!fs.existsSync(path.join(w.path, '.env.production')));
  assert.deepEqual([...w.copied].sort(), ['.env', 'config/db.local.json', 'secrets']);

  // The main repo stays clean: .baton/worktrees is excluded from git.
  assert.equal(git(repo, 'status', '--porcelain'), '');

  // Handoff briefs written inside a worktree stay out of git there too.
  excludeFromGit(w.path, '.baton/handoffs/');
  fs.mkdirSync(path.join(w.path, '.baton', 'handoffs'), { recursive: true });
  fs.writeFileSync(path.join(w.path, '.baton', 'handoffs', 'brief.md'), 'x');
  assert.equal(git(w.path, 'status', '--porcelain'), '');

  // Same name again gets a unique folder and branch.
  const w2 = await worktreeAdd(repo, 'fix the login bug');
  assert.equal(w2.name, 'fix-the-login-bug-2');

  const list = worktreeList(repo);
  assert.equal(list.length, 3);
  assert.equal(list[0].main, true);
  assert.deepEqual(list.filter((x) => x.baton).map((x) => x.name).sort(), ['fix-the-login-bug', 'fix-the-login-bug-2']);
  // Listing from inside a worktree finds the same set.
  assert.equal(worktreeList(w.path).length, 3);

  // Copied include files alone don't count as work, so a fresh worktree removes cleanly.
  const r = worktreeRemove(w2.path);
  assert.equal(r.branch, 'baton/fix-the-login-bug-2');
  assert.ok(!fs.existsSync(w2.path));
  assert.ok(git(repo, 'branch', '--list', 'baton/fix-the-login-bug-2'), 'branch is kept');

  // Uncommitted work blocks removal unless forced.
  fs.writeFileSync(path.join(w.path, 'README.md'), '# changed\n');
  fs.writeFileSync(path.join(w.path, 'new.ts'), 'export {};\n');
  assert.throws(() => worktreeRemove(w.path), (e: unknown) => e instanceof WorktreeDirtyError && e.changes.length === 2);
  assert.ok(fs.existsSync(w.path), 'still there after a refused removal');
  assert.throws(() => worktreeRemove(repo), /main working tree/);
  worktreeRemove(w.path, { force: true });
  assert.ok(!fs.existsSync(w.path));
  assert.equal(worktreeList(repo).length, 1);
});

test('refuses a repo with no commits', async () => {
  const repo = path.join(h.home, 'code', 'empty-repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  await assert.rejects(() => worktreeAdd(repo, 'x'), /no commits/);
});

test('runs the setup command in the new worktree', async () => {
  const repo = makeRepo('wt-setup');
  const w = await worktreeAdd(repo, 'setup', { setup: 'node -e "require(\'fs\').writeFileSync(\'setup-ran.txt\', process.cwd())"' });
  assert.equal(w.setup?.ok, true);
  assert.ok(fs.existsSync(path.join(w.path, 'setup-ran.txt')));
  const bad = await worktreeAdd(repo, 'setup', { setup: 'node -e "process.exit(3)"' });
  assert.equal(bad.name, 'setup-2');
  assert.equal(bad.setup?.ok, false);
  assert.equal(bad.setup?.code, 3);
  assert.ok(fs.existsSync(bad.path), 'a failed setup keeps the worktree');
});

test('worktrees show up as their own projects with parent and branch', async () => {
  const repo = makeRepo('wt-projects');
  pinProject(repo);
  const w = await worktreeAdd(repo, 'api work');
  assert.equal(worktreeParent(w.path), repo);
  assert.equal(worktreeParent(repo), undefined);
  const ps = listProjects();
  const parent = ps.find((p) => p.path === repo)!;
  assert.equal(parent.parent, undefined);
  const child = ps.find((p) => p.path === w.path)!;
  assert.ok(child, 'worktree listed before any agent ran in it');
  assert.equal(child.parent, repo);
  assert.equal(child.branch, 'baton/api-work');
  assert.equal(child.name, 'api-work');
});

test('baton worktree CLI makes, lists and removes', async () => {
  const repo = makeRepo('wt-cli');
  const logs: string[] = [];
  const errs: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => void logs.push(a.join(' '));
  console.error = (...a: unknown[]) => void errs.push(a.join(' '));
  try {
    assert.equal(await cli(['worktree', 'new', 'Docs', 'pass', '--project', repo]), 0);
    const dir = path.join(repo, '.baton', 'worktrees', 'docs-pass');
    assert.ok(fs.existsSync(dir));
    logs.length = 0;
    assert.equal(await cli(['worktree', 'list', '--json', '--project', repo]), 0);
    const list = JSON.parse(logs.join('\n'));
    assert.equal(list.length, 2);
    fs.writeFileSync(path.join(dir, 'wip.txt'), 'x');
    assert.equal(await cli(['worktree', 'rm', 'docs-pass', '--project', repo]), 1, 'refuses dirty');
    assert.ok(fs.existsSync(dir));
    assert.equal(await cli(['worktree', 'rm', 'docs-pass', '--force', '--project', repo]), 0);
    assert.ok(!fs.existsSync(dir));
    await assert.rejects(() => cli(['worktree', 'new', 'x', '--agent', 'vim', '--project', repo]), /--agent/);
  } finally {
    console.log = log;
    console.error = err;
  }
});
