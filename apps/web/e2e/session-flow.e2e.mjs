/* global window */
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { log, error as logError } from 'node:console';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { chromium } from 'playwright';

const root = process.cwd();
const messages = JSON.parse(await readFile(resolve(root, 'apps/web/messages/zh-CN.json'), 'utf8'));
const probe = createServer();
await new Promise((done) => probe.listen(0, '127.0.0.1', done));
const address = probe.address();
if (address === null || typeof address === 'string') throw new Error('PORT_UNAVAILABLE');
const webPort = address.port;
await new Promise((done) => probe.close(done));
const webOrigin = `http://127.0.0.1:${webPort}`;
let api, web, browser, page;
let phase = 'startup';
let success = false;
const globalAuxiliaryRequests = [];
const responseEvents = [];
const responseReads = [];
const safeRoutes = new Map([
  ['/api/auth/login', 'login'],
  ['/api/auth/me', 'me'],
  ['/api/auth/logout', 'logout'],
  ['/api/auth/tenants', 'tenants'],
  ['/api/audit/job', 'audit'],
  ['/api/reviews', 'reviews'],
]);

try {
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
    },
  });
  const apiPort = await Promise.race([
    new Promise((done, reject) => {
      api.once('message', (message) => {
        if (typeof message?.port === 'number') done(message.port);
        else reject(new Error('INVALID_FIXTURE_READY'));
      });
      api.once('exit', () => reject(new Error('FIXTURE_EXITED')));
    }),
    delay(30_000).then(() => {
      throw new Error('FIXTURE_TIMEOUT');
    }),
  ]);
  web = spawn(
    process.execPath,
    [
      resolve(root, 'node_modules/next/dist/bin/next'),
      'start',
      resolve(root, 'apps/web'),
      '--hostname',
      '127.0.0.1',
      '--port',
      String(webPort),
    ],
    {
      stdio: 'ignore',
      env: { ...process.env, NODE_ENV: 'production', API_BASE_URL: `http://127.0.0.1:${apiPort}` },
    },
  );
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (web.exitCode !== null) throw new Error('WEB_EXITED');
    try {
      if ((await globalThis.fetch(`${webOrigin}/login`)).ok) {
        ready = true;
        break;
      }
    } catch {
      /* still starting */
    }
    await delay(500);
  }
  assert.ok(ready, 'Web fixture must start from an existing build');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  page = await context.newPage();
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    const route =
      safeRoutes.get(path) ??
      (/^\/api\/reviews\/[^/]+\/decision$/u.test(path) ? 'decision' : undefined);
    if (route === undefined) return;
    const entry = { route, status: response.status() };
    responseEvents.push(entry);
    if (entry.status >= 400) {
      responseReads.push(
        response
          .json()
          .then((body) => {
            const code = body?.error?.code;
            if (typeof code === 'string' && /^[A-Z0-9_]{1,100}$/u.test(code)) entry.code = code;
          })
          .catch(() => undefined),
      );
    }
  });
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (
      [
        '/api/demo',
        '/api/labeling/reference',
        '/api/reviewer-agreement-stats',
        '/api/disputed-cases',
        '/api/rule-suggestions',
      ].includes(path) ||
      path.startsWith('/api/onboarding/') ||
      path.startsWith('/api/training/')
    )
      globalAuxiliaryRequests.push(path);
  });
  const login = async (loginName) => {
    const prefix = phase;
    phase = `${prefix}-page`;
    await page.goto(`${webOrigin}/login`);
    phase = `${prefix}-username`;
    await page.locator('input[name="username"]').fill(loginName);
    phase = `${prefix}-password`;
    await page.locator('input[name="password"]').fill('synthetic-password-for-web-auth-e2e');
    phase = `${prefix}-submit`;
    await page.getByRole('button', { name: '登录', exact: true }).click();
    phase = `${prefix}-redirect`;
    await page.waitForURL(`${webOrigin}/`);
    phase = `${prefix}-workbench`;
    await page.locator('form.audit-workbench-form').waitFor();
  };

  phase = 'operator-login';
  await login('operator-fixture');
  const cookie = (await context.cookies()).find((item) => item.name === 'jca_session');
  assert.ok(
    cookie?.httpOnly && cookie.sameSite === 'Strict',
    'Login must establish a protected session cookie',
  );
  assert.equal(await page.evaluate(() => window.localStorage.getItem('job-compliance-role')), null);
  phase = 'audit-title';
  const form = page.locator('form.audit-workbench-form');
  const labels = messages.auditWorkbench.input;
  await form.getByLabel(labels.jobTitle, { exact: true }).fill('行政专员');
  phase = 'audit-company';
  await form.getByLabel(labels.companyName, { exact: true }).fill('Synthetic fixture company');
  phase = 'audit-location';
  await form.getByLabel(labels.location, { exact: true }).fill('北京');
  phase = 'audit-salary';
  await form.getByLabel(labels.salary, { exact: true }).fill('8000-12000元/月');
  phase = 'audit-description';
  await form.getByLabel(labels.description, { exact: true }).fill('负责行政支持，岗位限女性。');
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/audit/job' &&
      response.request().method() === 'POST',
  );
  phase = 'audit-submit';
  await form.locator('button[type="submit"]').click();
  phase = 'audit-response';
  const response = await created;
  assert.equal(response.status(), 201);
  const audit = await response.json();
  assert.equal(audit.decision, 'MANUAL_REVIEW');
  assert.ok(typeof audit.auditId === 'string');
  phase = 'operator-logout';
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page.waitForURL(/\/login\?/u);
  const revoked = await globalThis.fetch(`http://127.0.0.1:${apiPort}/api/auth/me`, {
    headers: { cookie: `jca_session=${cookie.value}` },
  });
  assert.equal(revoked.status, 401);

  phase = 'reviewer-login';
  await login('reviewer-fixture');
  await page.goto(`${webOrigin}/reviews`);
  await page.locator('.review-queue .review-ticket').first().waitFor();
  await page
    .locator('.review-comment textarea')
    .fill('Synthetic review confirms that the posting should be revised.');
  await page
    .getByRole('button', { name: messages.enums.reviewDecision.REQUEST_REVISION, exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input').fill('SUBMIT DECISION');
  const decided = page.waitForResponse(
    (item) =>
      new URL(item.url()).pathname === `/api/reviews/${audit.auditId}/decision` &&
      item.request().method() === 'POST',
  );
  await dialog.locator('button.submit-button').click();
  const decisionResponse = await decided;
  assert.equal(decisionResponse.status(), 200);
  const decision = await decisionResponse.json();
  assert.equal(decision.feedback?.reviewerId, 'reviewer-fixture');
  assert.equal(decision.feedback?.finalDecision, 'REQUEST_REVISION');
  assert.equal(decision.status, 'completed');
  phase = 'reviewer-logout';
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page.waitForURL(/\/login\?/u);
  assert.equal((await context.request.get(`${webOrigin}/api/auth/me`)).status(), 401);
  assert.equal(
    globalAuxiliaryRequests.length,
    0,
    'Tenant roles must not request unpartitioned global auxiliary modules',
  );
  await mkdir(resolve(root, 'output/playwright'), { recursive: true });
  await page.screenshot({
    path: resolve(root, 'output/playwright/web-session-login.png'),
    fullPage: true,
  });
  success = true;
  log(
    'Web session E2E passed: login, tenant audit, human review, logout and immediate revocation.',
  );
} catch (caught) {
  await Promise.allSettled(responseReads);
  let screenshotSaved = false;
  if (page !== undefined && !page.isClosed()) {
    try {
      await mkdir(resolve(root, 'output/playwright'), { recursive: true });
      await page.screenshot({
        path: resolve(root, 'output/playwright/web-session-failure.png'),
        fullPage: true,
      });
      screenshotSaved = true;
    } catch {
      /* diagnostics must not replace the original failure */
    }
  }
  logError(
    `Web session E2E failed at ${phase}: ${caught instanceof Error ? caught.name : 'UnknownError'} screenshotSaved=${screenshotSaved}`,
  );
  logError(`Web session E2E safe response diagnostics: ${JSON.stringify(responseEvents)}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  web?.kill();
  api?.kill();
  if (!success) process.exitCode = 1;
}
