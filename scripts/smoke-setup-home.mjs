// Makes a fake home folder for the 'setup' smoke scene: made-up Claude Code and Codex
// transcripts spread over a few projects, and some code folders with git repos in them.
//   node scripts/smoke-setup-home.mjs /tmp/setuphome
//   xvfb-run -a env HOME=/tmp/setuphome BATON_SMOKE=1 BATON_SMOKE_SCENE=setup \
//     BATON_SMOKE_SHOT=/tmp/setup.png BATON_SMOKE_WAIT=2500 npx electron . --no-sandbox
// Writes only inside the folder it is given.
import fs from 'node:fs';
import path from 'node:path';

const home = path.resolve(process.argv[2] || '');
if (!process.argv[2] || home === path.parse(home).root) {
  console.error('usage: node scripts/smoke-setup-home.mjs <empty folder>');
  process.exit(1);
}
fs.rmSync(home, { recursive: true, force: true });
fs.mkdirSync(home, { recursive: true });

const now = Date.now();
const iso = (min) => new Date(now - min * 60000).toISOString();
const write = (f, lines, min) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const t = new Date(now - min * 60000);
  fs.utimesSync(f, t, t);
};
let n = 0;
const uuid = (p) => `${p}${String(++n).padStart(4, '0')}-0000-4000-8000-000000000000`.slice(0, 36);

const projects = [
  ['source/repos/checkout-service', 'main', 8, 3, 25],
  ['Projects/baton-site', 'redesign', 5, 2, 90],
  ['Projects/gene-explorer', 'main', 11, 0, 260],
  ['source/repos/numb-star-deck', 'main', 3, 4, 600],
  ['code/fly-brain-sim', 'connectome', 6, 1, 1500],
  ['Projects/hackathon-api', 'feature/auth', 2, 5, 3000],
  ['code/notes-cli', 'main', 4, 0, 5200],
  ['source/repos/mri-classifier', 'resnet18', 7, 2, 9000],
  ['Projects/old-portfolio', 'main', 1, 0, 30000],
  ['code/voice-baseline', 'main', 0, 3, 42000],
];
for (const [rel, branch, claude, codex, ago] of projects) {
  const cwd = path.join(home, ...rel.split('/'));
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  for (let i = 0; i < claude; i++) {
    const id = uuid('c');
    const min = ago + i * 47;
    const root = i % 3 === 2 ? path.join(home, '.config', 'claude') : path.join(home, '.claude');
    write(path.join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`), [
      { type: 'user', cwd, sessionId: id, gitBranch: branch, timestamp: iso(min + 20), message: { role: 'user', content: `Task ${i + 1} in ${path.basename(cwd)}` } },
      { type: 'assistant', cwd, sessionId: id, timestamp: iso(min), message: { id: `m${id}`, role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    ], min);
  }
  for (let i = 0; i < codex; i++) {
    const id = uuid('0199');
    const min = ago + 13 + i * 61;
    write(path.join(home, '.codex', 'sessions', '2026', '12', '16', `rollout-2026-12-16T10-00-00-${id}.jsonl`), [
      { timestamp: iso(min + 20), type: 'session_meta', payload: { id, timestamp: iso(min + 20), cwd, git: { branch } } },
      { timestamp: iso(min), type: 'event_msg', payload: { type: 'user_message', message: `Codex task ${i + 1} in ${path.basename(cwd)}` } },
    ], min);
  }
}
// A project folder that was deleted after an agent worked in it.
const gone = path.join(home, 'Projects', 'deleted-experiment');
write(path.join(home, '.claude', 'projects', gone.replace(/[^a-zA-Z0-9]/g, '-'), `${uuid('c')}.jsonl`), [
  { type: 'user', cwd: gone, sessionId: 'gone', timestamp: iso(70), message: { role: 'user', content: 'try something' } },
], 70);
// Folders with code that no agent has touched yet.
for (const rel of ['source/repos/untouched-lib', 'GitHub/forked-tool', 'GitHub/dotfiles']) fs.mkdirSync(path.join(home, ...rel.split('/'), '.git'), { recursive: true });
fs.mkdirSync(path.join(home, 'GitHub', 'scratch'), { recursive: true });

// Software rendering and no logo keep the headless screenshot steady.
fs.mkdirSync(path.join(home, '.baton'), { recursive: true });
fs.writeFileSync(path.join(home, '.baton', 'settings.json'), JSON.stringify({ gpu: false, showLogo: false, codexCommand: 'codex' }, null, 2));
console.log(`fixture home ready: ${home}`);
