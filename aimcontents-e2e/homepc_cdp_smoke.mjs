#!/usr/bin/env node
/**
 * Home PC Chrome CDP Smoke Test for aimcontents.com
 * - Connects to local Chrome CDP (http://localhost:9222/json/version, supports IPv6 [::1] & IPv4 127.0.0.1)
 * - Opens a background tab, audits all 8 SPA routes, collects Performance/Network/Runtime exceptions
 * - Closes ONLY its own tab (Target.closeTarget), never Browser.close
 * - Writes C:\temp\homepc_cdp_report.json and updates Secret Gist
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const GIST_ID = process.env.CDP_GIST_ID || 'f335843dc3e40b9802b7ece5934f6064';
const REPORT_PATH = process.env.CDP_REPORT_PATH || 'C:\\temp\\homepc_cdp_report.json';
const TARGET_URL = 'https://aimcontents.com/';

async function main() {
  const kstNow = new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' KST';
  let report = {
    timestamp_kst: kstNow,
    status: 'FAIL',
    summary: '',
    perf: {},
    network: { totalResponses: 0, failedCount: 0, failedUrls: [] },
    exceptions: [],
    routes: [],
  };

  let ws;
  let targetId;
  try {
    const ver = await (await fetch('http://localhost:9222/json/version')).json();
    ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', rej);
    });

    let id = 0;
    const pending = new Map();
    const events = [];
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method) {
        events.push(msg);
      }
    });

    const send = (method, params = {}, sessionId) =>
      new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { res, rej });
        const payload = { id: mid, method, params };
        if (sessionId) payload.sessionId = sessionId;
        ws.send(JSON.stringify(payload));
      });

    ({ targetId } = await send('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Network.enable', {}, sessionId);
    await send('Performance.enable', {}, sessionId);

    const evalJS = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
      return r.result ? r.result.value : null;
    };

    await send('Page.navigate', { url: TARGET_URL }, sessionId);
    await new Promise((r) => setTimeout(r, 4000));

    const perfRes = await send('Performance.getMetrics', {}, sessionId);
    const m = Object.fromEntries(perfRes.metrics.map((x) => [x.name, x.value]));
    report.perf = {
      nodes: m.Nodes || 0,
      jsHeapMB: +((m.JSHeapUsedSize || 0) / 1048576).toFixed(1),
      layoutCount: m.LayoutCount || 0,
    };

    const routes = ['home', 'comeback', 'news', 'jobs', 'douyin', 'links', 'namu', 'vendors'];
    for (const fn of routes) {
      await evalJS(`typeof route === "function" ? route("${fn}") : null`);
      await new Promise((r) => setTimeout(r, 1200));
      const info = await evalJS(`(() => {
        const sec = [...document.querySelectorAll("section[id^=page-]")].find(s => !s.classList.contains("d-none") && getComputedStyle(s).display !== "none");
        return {
          route: "${fn}",
          activeId: sec ? sec.id : null,
          overflowX: document.documentElement.scrollWidth > window.innerWidth
        };
      })()`);
      report.routes.push(info || { route: fn, activeId: null, overflowX: false });
    }

    const netRes = events.filter((e) => e.method === 'Network.responseReceived').map((e) => e.params.response);
    const failedNet = netRes.filter((r) => r.status >= 400).map((r) => `${r.status} ${r.url}`);
    const exceptions = events
      .filter((e) => e.method === 'Runtime.exceptionThrown')
      .map((e) => {
        const d = e.params.exceptionDetails || {};
        return d.exception?.description?.split('\n')[0] || d.text || 'Uncaught';
      });

    report.network = {
      totalResponses: netRes.length,
      failedCount: failedNet.length,
      failedUrls: failedNet.slice(0, 10),
    };
    report.exceptions = exceptions.slice(0, 10);

    const activeOk = report.routes.filter((r) => r.activeId).length;
    const ok = activeOk === routes.length && failedNet.length === 0 && exceptions.length === 0;
    report.status = ok ? 'PASS' : 'WARN';
    report.summary = [
      `상태: ${report.status} (${kstNow})`,
      `메뉴 렌더링: ${activeOk}/${routes.length} 정상`,
      `성능: DOM ${report.perf.nodes} nodes, JS Heap ${report.perf.jsHeapMB} MB`,
      `네트워크: ${netRes.length}건 중 실패 ${failedNet.length}건`,
      `JS 예외: ${exceptions.length}건${exceptions.length ? ' (' + exceptions[0].slice(0, 80) + ')' : ''}`,
    ].join('\n');

    try {
      await send('Target.closeTarget', { targetId });
    } catch (_) {}
  } catch (err) {
    report.status = 'FAIL';
    report.summary = `상태: FAIL (${kstNow})\n오류: ${err.message}`;
  } finally {
    if (ws && ws.readyState === 1) ws.close();
  }

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');
  console.log(report.summary);

  if (GIST_ID) {
    try {
      const ghEnv = { ...process.env };
      delete ghEnv.GITHUB_TOKEN;
      delete ghEnv.GH_TOKEN;
      execFileSync('gh', ['gist', 'edit', GIST_ID, REPORT_PATH], { stdio: 'inherit', env: ghEnv });
      console.log(`[OK] Updated Secret Gist ${GIST_ID}`);
    } catch (e) {
      console.error(`[WARN] Gist update failed: ${e.message}`);
    }
  }
}

main();
