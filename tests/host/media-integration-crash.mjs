import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [publicModule, output, stage] = process.argv.slice(2);
const { SessionManager } = await import(pathToFileURL(publicModule).href);
if (stage) {
  const manager = SessionManager.create(output, join(output, 'sessions'));
  const id = manager.appendMessage({ role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=' }], timestamp: Date.now() });
  if (stage === 'after-metadata') manager.appendCustomEntry('pi-prompt.attachments', { version: 1, userEntryId: id, attachments: [] });
  writeFileSync(join(output, 'identity.json'), JSON.stringify({ file: manager.getSessionFile(), id }));
  process.kill(process.pid, 'SIGKILL');
} else {
  const root = mkdtempSync(join(tmpdir(), 'media-crash-h0-'));
  const cases = [];
  try {
    for (const point of ['before-metadata', 'after-metadata']) {
      const directory = join(root, point);
      mkdirSync(directory);
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), publicModule, directory, point], { timeout: 5000, encoding: 'utf8' });
      assert.equal(child.signal, 'SIGKILL');
      const identity = JSON.parse(readFileSync(join(directory, 'identity.json'), 'utf8'));
      const reopened = SessionManager.open(identity.file);
      const branch = reopened.getBranch();
      assert.equal(branch.filter(entry => entry.id === identity.id).length, 1);
      const metadata = branch.filter(entry => entry.customType === 'pi-prompt.attachments');
      assert.equal(metadata.length, Number(point === 'after-metadata'));
      if (metadata.length) assert.equal(metadata[0].data.userEntryId, identity.id);
      cases.push({ point, status: 'PASS', childSignal: child.signal, persistedUserCount: 1, metadataCount: metadata.length });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
  const report = { scope: 'official public SessionManager process SIGKILL boundaries; not power-loss/fsync or production writer acceptance', cases };
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
