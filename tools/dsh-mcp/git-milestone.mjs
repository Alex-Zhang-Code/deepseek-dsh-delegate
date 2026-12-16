import { execFileSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const project = 'deepseek-dsh-delegate';
const root = fileURLToPath(new URL('../../', import.meta.url));
function git(...args) {
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']
  }).trimEnd();
}

export function snapshot(sha, date, files) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('Invalid commit');
  // Only fixed categories leave this process, even for arbitrary filenames.
  const groups = new Set(files.map(name => {
    if (name.startsWith('tests/')) return 'tests';
    if (name.startsWith('docs/') || name.endsWith('.md')) return 'docs';
    if (name.startsWith('tools/dsh-mcp/dashboard')) return 'workbench';
    if (name.startsWith('tools/dsh-mcp/')) return 'adapter';
    if (name.startsWith('schemas/')) return 'schemas';
    return 'other';
  }));
  const areas = [...groups].sort().join(', ') || 'empty';
  return {
    scope: 'project', capture_prompt: false, type: 'discovery',
    topic_key: 'git/commit/' + sha,
    title: 'Git ' + sha.slice(0, 12) + ' (' + areas + ')',
    content: [
      '**What**: ' + sha + ' committed at ' + new Date(date).toISOString(),
      '**Why**: Automatic local checkpoint for project recovery.',
      '**Where**: ' + files.length + ' changed paths (' + areas + ').',
      '**Learned**: Check git show and task evidence before inferring acceptance.'
    ].join('\n')
  };
}

function latest() {
  const [sha, date, parent] = git('log', '-1', '--format=%H %cI %P', 'HEAD').split(' ');
  const files = git('diff-tree', '-r', '--root', '--no-commit-id', '--no-renames',
    '--name-only', '-z', ...(parent ? [parent, sha] : [sha])).split('\0').filter(Boolean);
  return snapshot(sha, date, files);
}

export async function record(call, entry) {
  const current = await call('mem_current_project', {});
  if (current.project !== project || !current.project_path ||
      realpathSync(current.project_path) !== realpathSync(root)) {
    throw new Error('Project mismatch');
  }
  // A fresh Engram database needs cwd discovery for the first write.
  const saved = await call('mem_save', entry);
  if (saved.project !== project || saved.error_code) throw new Error('Save failed');
}

async function save(entry) {
  const folder = path.resolve(root, '../engram');
  const command = process.env.ENGRAM_BIN ||
    path.join(folder, process.platform === 'win32' ? 'engram.exe' : 'engram');
  const transport = new StdioClientTransport({
    command, cwd: root, args: ['mcp', '--tools=mem_current_project,mem_save'],
    env: {
      ENGRAM_CLOUD_AUTOSYNC: '0',
      ENGRAM_DATA_DIR: process.env.ENGRAM_DATA_DIR || path.join(folder, 'data')
    },
    stderr: 'ignore'
  });
  const client = new Client({ name: 'dsh-git-milestone', version: '1.0.0' });
  const options = { timeout: 3000 };
  try {
    await client.connect(transport, options);
    await record(async (name, args) => {
      const reply = await client.callTool({ name, arguments: args }, undefined, options);
      if (reply.isError) throw new Error('Engram call failed');
      return JSON.parse(reply.content[0].text);
    }, entry);
  } finally {
    await client.close();
  }
}

function install() {
  const hook = git('rev-parse', '--git-path', 'hooks/post-commit');
  if (hook !== '.git/hooks/post-commit') throw new Error('Check custom hook path');
  const script = [
    '#!/bin/sh',
    '# DSH local Engram milestone',
    'if [ "$DSH_GIT_MEMORY" != "0" ]; then',
    '  node tools/dsh-mcp/git-milestone.mjs --save || echo "DSH: check Engram checkpoint" >&2',
    'fi',
    'exit 0', ''
  ].join('\n');
  writeFileSync(path.join(root, hook), script, { flag: 'wx', mode: 0o755 });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv[2] === '--install') install();
    else if (process.argv[2] === '--save') await save(latest());
    else throw new Error('Expected --install or --save');
  } catch (error) {
    console.error('DSH milestone failed:', error.code || 'check project, hook and Engram configuration');
    process.exitCode = 1;
  }
}
