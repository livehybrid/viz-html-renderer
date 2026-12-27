/*
 * Install and smoke: the release tarball, unpacked as a user would install
 * it, is enabled on a real Splunk, registers every visualization it ships as a
 * Studio visualization and serves the very bundles that were packaged.
 *
 * The expected values are read from the tarball by the CI step "Unpack the
 * tarball into the directory Splunk mounts" (sed on the unpacked app.conf, and
 * a second unpacked copy of the bundles outside the mount), never from the
 * repository sources or from anything this app computes.
 */
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');

const MGMT_URL = process.env.SPLUNK_MGMT_URL || 'https://localhost:8089';
const USER = process.env.SPLUNK_USER || 'admin';
const PASS = process.env.SPLUNK_PASSWORD || 'Changeme1!';
const APP = 'viz-html-renderer';

const EXPECTED = {
    version: process.env.EXPECTED_APP_VERSION,
    build: process.env.EXPECTED_APP_BUILD,
    vizRoot: process.env.EXPECTED_VIZ_ROOT,
    vizDirs: process.env.EXPECTED_VIZ_DIRS,
};
const VIZ = (EXPECTED.vizDirs || '').split(',').filter(Boolean);

let api;
test.beforeAll(async () => {
    // A missing oracle must fail, not skip: a skipped install check is a green lie.
    for (const [k, v] of Object.entries(EXPECTED)) {
        expect(v, `oracle ${k} not provided by the CI step "Unpack the tarball"`).toBeTruthy();
    }
    api = await request.newContext({
        baseURL: MGMT_URL,
        ignoreHTTPSErrors: true,
        httpCredentials: { username: USER, password: PASS },
    });
});
test.afterAll(async () => { await api.dispose(); });

async function get(path) {
    return api.get(`${path}${path.includes('?') ? '&' : '?'}output_mode=json`);
}
async function entry(path) {
    const r = await get(path);
    expect(r.status(), `GET ${path}`).toBe(200);
    return (await r.json()).entry[0].content;
}

async function login(page) {
    await page.goto('/en-GB/account/login');
    await page.fill('input[name="username"]', USER);
    await page.fill('input[name="password"]', PASS);
    await page.press('input[name="password"]', 'Enter');
    await page.waitForURL((u) => /^\/[^/]+\/(app|launcher|home)\b/.test(new URL(u).pathname), { timeout: 60000 });
}

test('the tarball ships the html_renderer visualization', () => {
    // Positive control for the shell oracle: it must have found the directory.
    expect(VIZ).toContain('html_renderer');
});

test('the app is installed and enabled at the tarball version', async () => {
    const app = await entry(`/services/apps/local/${APP}`);
    expect(app.disabled).toBe(false);
    expect(app.version).toBe(EXPECTED.version);
    // The stamp replaced the committed placeholder.
    expect(app.version).not.toBe('1.0.4');
});

test('the app build is the one stamped into the tarball', async () => {
    const install = await entry(`/servicesNS/nobody/${APP}/configs/conf-app/install`);
    expect(String(install.build)).toBe(EXPECTED.build);
    // The stamp replaced the committed placeholder.
    expect(String(install.build)).not.toBe('1');
});

test('visualizations.conf registers every shipped visualization as a Studio visualization', async () => {
    for (const name of VIZ) {
        const viz = await entry(`/servicesNS/nobody/${APP}/configs/conf-visualizations/${name}`);
        expect(viz.framework_type, name).toBe('studio_visualization');
    }
});

test('Splunk Web serves every packaged bundle', async ({ page }) => {
    await login(page);
    for (const name of VIZ) {
        const r = await page.request.get(`/en-GB/static/app/${APP}/visualizations/${name}/visualization.js`);
        expect(r.status(), name).toBe(200);
        const served = (await r.body()).toString('utf8');
        const shipped = fs.readFileSync(`${EXPECTED.vizRoot}/${name}/visualization.js`, 'utf8');
        expect(shipped.length, `the unpacked ${name} bundle is suspiciously small`).toBeGreaterThan(5000);
        // Splunk Web puts a short i18n_register header in front of the file and
        // nothing after it: the shipped bundle must be the whole remainder, so an
        // appended, truncated or replaced bundle fails.
        expect(served.endsWith(shipped), `shipped ${name} bundle (${shipped.length} bytes) is not the tail of the served body (${served.length} bytes); head ${JSON.stringify(served.slice(0, 160))} tail ${JSON.stringify(served.slice(-160))}`).toBe(true);
        const header = served.slice(0, served.length - shipped.length);
        expect(header.length, 'unexpected wrapper in front of the bundle').toBeLessThan(400);
        expect(header).toMatch(/^\s*(\/\/ Translations[^\n]*\n)?i18n_register\(/);
    }
});
