/* global chrome, document, HTMLInputElement, Event */
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { log, error as logError } from 'node:console';
import { createServer } from 'node:http';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { setTimeout, clearTimeout } from 'node:timers';
import { URL } from 'node:url';
import { chromium } from 'playwright';

// Uses only a disposable synthetic API, a local Next build and a real unpacked extension.
// No API, identity, PKCE callback, browser identity function or token exchange is mocked.
const root = process.cwd();
const extensionPath = resolve(root, 'apps/extension');
const temporaryRoot = await realpath(tmpdir());
const profile = await mkdtemp(join(temporaryRoot, 'reviewer-extension-auth-e2e-'));
const fixtureHtml =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Synthetic job fixture</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"行政专员","description":"负责行政支持。岗位限女性，入职需缴纳押金。","hiringOrganization":{"name":"Synthetic fixture company"},"jobLocation":{"address":"北京"},"baseSalary":{"value":"8000-12000元/月"},"employmentType":"FULL_TIME","qualifications":"熟悉办公流程"}</script></head><body><main><h1>行政专员</h1><p>负责行政支持。岗位限女性，入职需缴纳押金。</p></main></body></html>';
const fixture = createServer((request, response) => {
  if (request.url === '/fixture')
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(fixtureHtml);
  else response.writeHead(404).end();
});

let api, web, context, browserCdp, nativeWindow;
let phase = 'startup';
let success = false;
const phaseLog = (value) => {
  phase = value;
  log(`[extension-session-e2e] phase=${value}`);
};
const observed = [];

async function reservePort() {
  const probe = createServer();
  await new Promise((done, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', done);
  });
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('PORT_UNAVAILABLE');
  await new Promise((done, reject) => probe.close((error) => (error ? reject(error) : done())));
  return address.port;
}
async function waitFor(check, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('BOUNDED_WAIT_EXPIRED');
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await Promise.race([new Promise((done) => child.once('exit', done)), delay(5000)]);
  if (child.exitCode === null && child.signalCode === null)
    throw new Error('FIXTURE_SHUTDOWN_TIMEOUT');
}

// Chrome identity may use an app/other WebContents rather than a Playwright Page.
// Attach to the actual local authorization target through CDP, without replacing it.
async function authorizationWindow(webOrigin) {
  const target = await waitFor(async () => {
    const { targetInfos } = await browserCdp.send('Target.getTargets');
    return targetInfos.find((info) => {
      try {
        return (
          new URL(info.url).origin === webOrigin &&
          ['page', 'other', 'webview', 'iframe'].includes(info.type)
        );
      } catch {
        return false;
      }
    });
  }, 20_000);
  const { sessionId } = await browserCdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: false,
  });
  let nextId = 0;
  const pending = new Map();
  const receive = (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error('NATIVE_AUTH_COMMAND_FAILED'));
    else entry.resolve(message.result);
  };
  browserCdp.on('Target.receivedMessageFromTarget', receive);
  const command = async (method, params = {}) => {
    const id = ++nextId;
    const result = new Promise((done, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('NATIVE_AUTH_COMMAND_TIMEOUT'));
      }, 10_000);
      pending.set(id, { resolve: done, reject, timer });
    });
    try {
      await browserCdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      });
    } catch {
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error('NATIVE_AUTH_TARGET_CLOSED'));
      }
    }
    return result;
  };
  const evaluate = async (operation, argument) => {
    const result = await command('Runtime.evaluate', {
      expression: `(${operation.toString()})(${JSON.stringify(argument)})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error('NATIVE_AUTH_EVALUATION_FAILED');
    return result.result.value;
  };
  return {
    async wait(selector, text) {
      await waitFor(() =>
        evaluate(
          ({ selector: query, text: expected }) =>
            Array.from(document.querySelectorAll(query)).some(
              (element) => expected === undefined || element.textContent?.trim() === expected,
            ),
          { selector, text },
        ),
      );
    },
    async click(selector, text) {
      await this.wait(selector, text);
      await evaluate(
        ({ selector: query, text: expected }) => {
          const element = Array.from(document.querySelectorAll(query)).find(
            (item) => expected === undefined || item.textContent?.trim() === expected,
          );
          if (!element || element.disabled) throw new Error('CONTROL_UNAVAILABLE');
          element.click();
        },
        { selector, text },
      );
    },
    async fill(selector, value) {
      await this.wait(selector);
      await evaluate(
        ({ selector: query, value: text }) => {
          const input = document.querySelector(query);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(
            input,
            text,
          );
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        },
        { selector, value },
      );
    },
    async close() {
      browserCdp.off('Target.receivedMessageFromTarget', receive);
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('NATIVE_AUTH_TARGET_CLOSED'));
      }
      pending.clear();
      await browserCdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    },
  };
}

try {
  for (const path of [
    'manifest.json',
    'dist/popup.js',
    'dist/background.js',
    'dist/auth-session.js',
    'dist/content.js',
  ])
    await access(join(extensionPath, path));
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  context.setDefaultTimeout(30_000);
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).host;
  assert.match(extensionId, /^[a-p]{32}$/u);
  browserCdp = await context.browser().newBrowserCDPSession();
  phaseLog('extension-loaded');

  const webOrigin = `http://127.0.0.1:${await reservePort()}`;
  api = fork(resolve(root, 'apps/web/e2e/session-fixture-server.mjs'), [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: '',
      LLM_SECRET_ENCRYPTION_KEY: '',
      DEV_EXTENSION_AUTH_ENABLED: 'false',
      WEB_SESSION_E2E_ORIGIN: webOrigin,
      WEB_SESSION_E2E_EXTENSION_CLIENT: extensionId,
    },
  });
  const apiPort = await Promise.race([
    new Promise((done, reject) => {
      api.once('message', (message) =>
        typeof message?.port === 'number'
          ? done(message.port)
          : reject(new Error('INVALID_FIXTURE_READY')),
      );
      api.once('exit', () => reject(new Error('FIXTURE_EXITED')));
    }),
    delay(30_000).then(() => {
      throw new Error('FIXTURE_TIMEOUT');
    }),
  ]);
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  web = spawn(
    process.execPath,
    [
      resolve(root, 'node_modules/next/dist/bin/next'),
      'start',
      resolve(root, 'apps/web'),
      '--hostname',
      '127.0.0.1',
      '--port',
      new URL(webOrigin).port,
    ],
    {
      stdio: 'ignore',
      env: { ...process.env, NODE_ENV: 'production', API_BASE_URL: apiOrigin },
    },
  );
  await waitFor(async () => {
    if (api.exitCode !== null || web.exitCode !== null) throw new Error('FIXTURE_EXITED');
    try {
      return (await globalThis.fetch(`${webOrigin}/login`)).ok;
    } catch {
      return false;
    }
  });
  await new Promise((done, reject) => {
    fixture.once('error', reject);
    fixture.listen(0, '127.0.0.1', done);
  });
  const address = fixture.address();
  assert.ok(address && typeof address !== 'string');
  const fixtureUrl = `http://127.0.0.1:${address.port}/fixture`;
  context.on('response', (response) => {
    const url = new URL(response.url());
    if (
      url.origin === apiOrigin &&
      [
        '/api/auth/extension/token',
        '/api/auth/extension/refresh',
        '/api/auth/extension/revoke',
        '/api/audit/job',
      ].includes(url.pathname)
    )
      observed.push({ path: url.pathname, status: response.status() });
  });

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.locator('summary').click();
  await popup.locator('#apiBaseUrl').fill(apiOrigin);
  await popup.locator('#webBaseUrl').fill(webOrigin);
  assert.equal(await popup.locator('#devEnabled').isChecked(), false);
  await popup.locator('#saveConnection').click();
  await popup.locator('#status').filter({ hasText: '服务连接已保存' }).waitFor();

  phaseLog('native-identity-login');
  await popup.locator('#login').click();
  nativeWindow = await authorizationWindow(webOrigin);
  phaseLog('native-authorization-window');
  await nativeWindow.click('a', '登录并继续');
  phaseLog('native-login-form');
  await nativeWindow.fill('input[name="username"]', 'operator-fixture');
  await nativeWindow.fill('input[name="password"]', 'synthetic-password-for-web-auth-e2e');
  await nativeWindow.click('button[type="submit"]', '登录');
  phaseLog('native-user-consent');
  await nativeWindow.wait('h1', '授权招聘审核扩展');
  // This click triggers the real Web CSRF-protected authorize endpoint and Chrome callback.
  await nativeWindow.click('button', '确认授权并连接').catch(() => undefined);
  await popup.locator('#authStatus').filter({ hasText: '已登录' }).waitFor();
  await nativeWindow.close();
  nativeWindow = undefined;

  const firstCredentials = await worker.evaluate(async () => {
    const session = (await chrome.storage.session.get('jobComplianceAuthSession'))
      .jobComplianceAuthSession;
    return { accessToken: session?.accessToken, refreshToken: session?.refreshToken };
  });
  assert.match(firstCredentials.accessToken ?? '', /^jca_ext_[A-Za-z0-9_-]{43}$/u);
  assert.match(firstCredentials.refreshToken ?? '', /^jca_ref_[A-Za-z0-9_-]{43}$/u);
  assert.equal(
    (
      await globalThis.fetch(`${apiOrigin}/api/auth/me`, {
        headers: { authorization: `Bearer ${firstCredentials.accessToken}` },
      })
    ).status,
    200,
  );
  const publicState = await popup.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'AUTH_STATE' }),
  );
  assert.equal(publicState.ok, true);
  assert.equal(publicState.data.context.tenantId, 'tenant-web-auth-e2e');
  assert.equal(JSON.stringify(publicState).includes(firstCredentials.accessToken), false);
  assert.equal(JSON.stringify(publicState).includes(firstCredentials.refreshToken), false);
  assert.equal(
    observed.some((item) => item.path === '/api/auth/extension/token' && item.status === 200),
    true,
  );

  phaseLog('authenticated-background-audit');
  const source = await context.newPage();
  await source.goto(fixtureUrl);
  await source.waitForLoadState('networkidle');
  await source.bringToFront();
  await popup.locator('#extract').click();
  await popup.locator('#preview').waitFor({ state: 'visible' });
  const created = context.waitForEvent(
    'response',
    (response) =>
      response.url() === `${apiOrigin}/api/audit/job` && response.request().method() === 'POST',
  );
  await popup.locator('#submit').click();
  const auditResponse = await created;
  assert.equal(auditResponse.status(), 201);
  const result = await auditResponse.json();
  assert.equal(result.context.tenantId, 'tenant-web-auth-e2e');
  assert.equal(result.decision, 'REJECT');
  await popup.locator('#result').waitFor({ state: 'visible' });
  const persistent = await worker.evaluate(() => chrome.storage.local.get(null));
  assert.equal(JSON.stringify(persistent).includes(firstCredentials.accessToken), false);
  assert.equal(JSON.stringify(persistent).includes(firstCredentials.refreshToken), false);

  phaseLog('client-expiry-real-refresh');
  // Expire only the disposable client cache to exercise the real server rotation without waiting 15 minutes.
  await worker.evaluate(async () => {
    const session = (await chrome.storage.session.get('jobComplianceAuthSession'))
      .jobComplianceAuthSession;
    await chrome.storage.session.set({
      jobComplianceAuthSession: {
        ...session,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      },
    });
  });
  const refreshedState = await popup.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'AUTH_STATE' }),
  );
  assert.equal(refreshedState.ok, true);
  assert.equal(refreshedState.data.authenticated, true);
  const latestAccess = await worker.evaluate(
    async () =>
      (await chrome.storage.session.get('jobComplianceAuthSession')).jobComplianceAuthSession
        .accessToken,
  );
  assert.notEqual(latestAccess, firstCredentials.accessToken);
  assert.equal(
    (
      await globalThis.fetch(`${apiOrigin}/api/auth/me`, {
        headers: { authorization: `Bearer ${firstCredentials.accessToken}` },
      })
    ).status,
    401,
  );
  assert.equal(
    observed.some((item) => item.path === '/api/auth/extension/refresh' && item.status === 200),
    true,
  );

  phaseLog('logout-immediate-revocation');
  await popup.locator('#logout').click();
  await popup.locator('#status').filter({ hasText: '已退出' }).waitFor();
  assert.equal(
    (
      await globalThis.fetch(`${apiOrigin}/api/auth/me`, {
        headers: { authorization: `Bearer ${latestAccess}` },
      })
    ).status,
    401,
  );
  const cleared = await worker.evaluate(async () => ({
    session: (await chrome.storage.session.get('jobComplianceAuthSession'))
      .jobComplianceAuthSession,
    result: (await chrome.storage.local.get('jobComplianceCaptureState')).jobComplianceCaptureState,
  }));
  assert.equal(cleared.session, null);
  assert.equal(cleared.result, undefined);
  assert.equal(
    observed.some((item) => item.path === '/api/auth/extension/revoke' && item.status === 204),
    true,
  );
  success = true;
  phaseLog('passed');
} catch (caught) {
  // Do not print browser URLs, command expressions, cookies, credentials, or request/response bodies.
  logError(
    `[extension-session-e2e] failed phase=${phase} error=${caught instanceof Error ? caught.name : 'UnknownError'}`,
  );
  if (phase.startsWith('native-') && browserCdp) {
    const targets = await browserCdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    const types = [...new Set(targets.targetInfos.map((target) => target.type))].filter((type) =>
      ['page', 'other', 'webview', 'iframe', 'service_worker', 'background_page'].includes(type),
    );
    logError(`[extension-session-e2e] native-target-types=${types.join(',') || 'none'}`);
  }
  process.exitCode = 1;
} finally {
  await nativeWindow?.close().catch(() => undefined);
  await browserCdp?.detach().catch(() => undefined);
  await context?.close().catch(() => undefined);
  await stop(web).catch(() => {
    success = false;
  });
  await stop(api).catch(() => {
    success = false;
  });
  if (fixture.listening) await new Promise((done) => fixture.close(done));
  const resolvedProfile = resolve(profile);
  if (
    resolvedProfile.startsWith(`${resolve(temporaryRoot)}${sep}`) &&
    basename(resolvedProfile).startsWith('reviewer-extension-auth-e2e-')
  )
    await rm(resolvedProfile, { recursive: true, force: true }).catch(() => undefined);
  if (!success) process.exitCode = 1;
}
