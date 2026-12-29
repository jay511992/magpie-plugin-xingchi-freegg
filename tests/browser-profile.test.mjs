import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  browserArgs,
  browserProfileRoot,
  defaultBrowserProfile,
  seedBrowserProfile,
  waitForBrowserSession,
} from '../browser.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-browser-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path, content = 'fixture') {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

test('browserProfileRoot maps known Chromium browsers on each platform', () => {
  const home = '/Users/fixture';
  const darwin = { HOME: home };
  assert.equal(
    browserProfileRoot('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'darwin', darwin),
    join(home, 'Library/Application Support/Google/Chrome'),
  );
  assert.equal(
    browserProfileRoot('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'darwin', darwin),
    join(home, 'Library/Application Support/Microsoft Edge'),
  );
  const win = { LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local', PROGRAMFILES: 'C:\\Program Files' };
  assert.equal(
    browserProfileRoot('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'win32', win),
    join('C:\\Users\\fixture\\AppData\\Local', 'Google/Chrome/User Data'),
  );
  assert.equal(
    browserProfileRoot('/usr/bin/google-chrome', 'linux', { XDG_CONFIG_HOME: '/xdg' }),
    '/xdg/google-chrome',
  );
  assert.equal(browserProfileRoot('/opt/custom/browser', 'linux', {}), '');
});

test('defaultBrowserProfile follows Local State last_used and falls back to a usable profile', (t) => {
  const root = tempDir(t);
  write(join(root, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 5' } }));
  write(join(root, 'Profile 5', 'Cookies'), 'cookies');
  write(join(root, 'Profile 5', 'Local Storage', 'leveldb', '001.log'), 'storage');
  assert.equal(defaultBrowserProfile(root), 'Profile 5');

  const fallback = tempDir(t);
  write(join(fallback, 'Local State'), JSON.stringify({ profile: { last_used: 'Missing' } }));
  write(join(fallback, 'Default', 'Network', 'Cookies'), 'cookies');
  assert.equal(defaultBrowserProfile(fallback), 'Default');

  const discovered = tempDir(t);
  write(join(discovered, 'Profile 2', 'Local Storage', 'leveldb', '001.log'), 'storage');
  assert.equal(defaultBrowserProfile(discovered), 'Profile 2');
  assert.equal(defaultBrowserProfile(join(root, 'missing')), '');
});

test('seedBrowserProfile copies only session storage and cookies into a temporary profile', (t) => {
  const source = tempDir(t);
  const destination = tempDir(t);
  write(join(source, 'Local State'), '{"profile":{"last_used":"Profile 5"}}');
  write(join(source, 'Profile 5', 'Cookies'), 'cookies');
  write(join(source, 'Profile 5', 'Cookies-journal'), 'journal');
  write(join(source, 'Profile 5', 'Network', 'Cookies'), 'network-cookies');
  write(join(source, 'Profile 5', 'Local Storage', 'leveldb', '001.log'), 'storage');
  write(join(source, 'Profile 5', 'IndexedDB', 'origin', 'data'), 'ignored');
  write(join(source, 'Profile 5', 'Login Data'), 'ignored');
  write(join(source, 'Default', 'Cookies'), 'other-profile');

  assert.equal(seedBrowserProfile(source, destination), 'Profile 5');
  assert.equal(readFileSync(join(destination, 'Local State'), 'utf8'), '{"profile":{"last_used":"Profile 5"}}');
  assert.equal(readFileSync(join(destination, 'Profile 5', 'Cookies'), 'utf8'), 'cookies');
  assert.equal(readFileSync(join(destination, 'Profile 5', 'Cookies-journal'), 'utf8'), 'journal');
  assert.equal(readFileSync(join(destination, 'Profile 5', 'Network', 'Cookies'), 'utf8'), 'network-cookies');
  assert.equal(
    readFileSync(join(destination, 'Profile 5', 'Local Storage', 'leveldb', '001.log'), 'utf8'),
    'storage',
  );
  assert.equal(existsSync(join(destination, 'Profile 5', 'IndexedDB')), false);
  assert.equal(existsSync(join(destination, 'Profile 5', 'Login Data')), false);
  assert.equal(existsSync(join(destination, 'Default')), false);
});

test('browserArgs keeps the temporary profile and targets the copied profile directory', () => {
  assert.equal(browserArgs('/tmp/profile', 9222, 'https://example.invalid/').includes('--profile-directory=Profile 5'), false);
  assert.equal(browserArgs('/tmp/profile', 9222, 'https://example.invalid/', 'Profile 5').includes('--profile-directory=Profile 5'), true);
});

test('waitForBrowserSession skips expired stored tokens and normalizes seconds to milliseconds', async () => {
  const responses = [
    { access: 'stale', refresh: 'stale-refresh', user: null, expiresAt: String(Math.floor(Date.now() / 1000) - 60) },
    { access: 'fresh', refresh: 'fresh-refresh', user: JSON.stringify({ email: 'fresh@example.invalid' }), expiresAt: String(Math.floor(Date.now() / 1000) + 3600) },
  ];
  let calls = 0;
  const found = await waitForBrowserSession(async () => responses[Math.min(calls++, responses.length - 1)], 1000, {
    pollMs: 1,
  });
  assert.equal(calls, 2);
  assert.equal(found.accessToken, 'fresh');
  assert.equal(found.refreshToken, 'fresh-refresh');
  assert.equal(found.email, 'fresh@example.invalid');
  assert.ok(found.expiresAt > Date.now());
});
