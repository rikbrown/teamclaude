import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const run = promisify(execFile);
const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

// customModels registers with Claude Code through --settings and --agents,
// flags the Codex CLI refuses to start on.
test('run --codex passes none of the customModels flags to the Codex CLI', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-run-codex-models-'));
  const proxy = http.createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{}'); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(null)));
  try {
    const configPath = join(dir, 'config.json');
    const argvPath = join(dir, 'argv');
    await writeFile(configPath, JSON.stringify({
      proxy: { port: /** @type {import('node:net').AddressInfo} */ (proxy.address()).port, apiKey: 'test' },
      accounts: [{ name: 'a', type: 'oauth', provider: 'codex', accessToken: 'fake', accountId: 'acct' }],
      customModels: [{ model: 'gpt-test', label: 'GPT Test' }],
      customModelAgents: true,
    }));
    await writeFile(join(dir, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGV_PATH"\n');
    await chmod(join(dir, 'codex'), 0o755);
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, ARGV_PATH: argvPath, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' };
    delete env.TC_ACCT;
    await run(process.execPath, [cliPath, 'run', '--codex', '--no-mitm', '--', 'exec', 'hi'], { env });
    const argv = (await readFile(argvPath, 'utf8')).trim().split('\n');
    assert.deepEqual(argv.slice(-2), ['exec', 'hi']);
    assert.ok(!argv.includes('--settings') && !argv.includes('--agents'), argv.join(' '));
  } finally {
    proxy.closeAllConnections();
    proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});
