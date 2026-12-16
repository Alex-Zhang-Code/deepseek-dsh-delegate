import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { record, snapshot } from '../tools/dsh-mcp/git-milestone.mjs';

const sha = 'a'.repeat(40);
const entry = snapshot(sha, '2026-01-02T00:00:00Z', [
  'tests/private-name', 'docs/private-name', 'private-name', 'tools/dsh-mcp/private-name'
]);
const current = { project: 'deepseek-dsh-delegate', project_path: fileURLToPath(new URL('../', import.meta.url)) };

test('snapshots contain only fixed categories and commit metadata', () => {
  assert.equal(entry.capture_prompt, false);
  assert.equal(entry.scope, 'project');
  assert.equal(entry.topic_key, 'git/commit/' + sha);
  assert.doesNotMatch(JSON.stringify(entry), /private-name/);
  assert.match(entry.content, /4 changed paths \(adapter, docs, other, tests\)/);
  assert.throws(() => snapshot('HEAD', '', []));
});

test('replaying the same commit targets the same Engram topic', async () => {
  const topics = new Set();
  const call = async (name, args) => {
    if (name === 'mem_current_project') return current;
    assert.equal(name, 'mem_save');
    topics.add(args.topic_key);
    assert.equal(Object.hasOwn(args, 'project'), false);
    return { project: current.project };
  };
  await record(call, entry);
  await record(call, entry);
  assert.equal(topics.size, 1);
});

test('rejects a different project or checkout before saving', async () => {
  for (const mismatch of [{ ...current, project: 'other' }, { ...current, project_path: import.meta.dirname }]) {
    await assert.rejects(record(async name => {
      assert.equal(name, 'mem_current_project');
      return mismatch;
    }, entry), /Project mismatch/);
  }
});

test('failed writes surface without replay', async () => {
  let saves = 0;
  await assert.rejects(record(async name => {
    if (name === 'mem_current_project') return current;
    saves++;
    return { error_code: 'failure' };
  }, entry), /Save failed/);
  assert.equal(saves, 1);
});
