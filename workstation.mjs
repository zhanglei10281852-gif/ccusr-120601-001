#!/usr/bin/env node
// 新工位服务：Node.js 22，UTF-8 JSON over HTTP。
//
// 分别联调（设备已由各自命令启动）：
//   node workstation.mjs --port 8787 --data ./var/ws \
//     --receiver-port <接收机端口> --turntable-port <转台端口> \
//     --locker-url http://127.0.0.1:<扫码端端口>
//
// 一键联调（本进程自行拉起 receiver/turntable/locker 三个设备台）：
//   node workstation.mjs            # 或 npm start；默认端口 8787，状态盘 ./var/workstation
//
// 首行 stdout 只打印 HTTP 端口（与 device.mjs/locker.mjs 的启动约定一致，便于测试抓取）。
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workstation, HttpError } from './lib/workstation-service.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.WS_PORT ?? 8787),
    dataDir: process.env.WS_DATA ?? join(ROOT, 'var', 'workstation'),
    receiverPort: process.env.RECEIVER_PORT ? Number(process.env.RECEIVER_PORT) : null,
    turntablePort: process.env.TURNTABLE_PORT ? Number(process.env.TURNTABLE_PORT) : null,
    lockerUrl: process.env.LOCKER_URL ?? null,
    spawnDevices: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') opts.port = Number(next());
    else if (a === '--data') opts.dataDir = next();
    else if (a === '--receiver-port') opts.receiverPort = Number(next());
    else if (a === '--turntable-port') opts.turntablePort = Number(next());
    else if (a === '--locker-url') opts.lockerUrl = next();
    else if (a === '--rack' ) { const [name, p] = next().split('='); opts.rackPorts ??= {}; opts.rackPorts[name] = Number(p); }
    else if (a === '--attach') opts.spawnDevices = false;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node workstation.mjs [--port N] [--data DIR] [--receiver-port P] [--turntable-port P] [--locker-url URL] [--rack name=P ...] [--attach]');
      process.exit(0);
    }
  }
  if (opts.receiverPort || opts.turntablePort || opts.lockerUrl) opts.spawnDevices = false;
  return opts;
}

async function spawnPortScript(script, args = []) {
  const child = spawn(process.execPath, [join(ROOT, script), ...args], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const [chunk] = await once(child.stdout, 'data');
  const port = Number(chunk.toString().trim().split(/\s+/)[0]);
  if (!Number.isInteger(port)) {
    child.kill('SIGKILL');
    throw new Error(`${script} 启动失败：${stderr}`);
  }
  return { child, port, stderr: () => stderr };
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

export function createWorkstationServer(ws) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === '/api/health') {
        return json(res, 200, { ok: true, schema: 'shield-workstation-1', wall: Date.now(),
          receiver: ws.receiver?.port ?? null, turntable: ws.turntable?.port ?? null, locker: ws.lockerUrl ?? null });
      }
      if (req.method === 'GET' && path === '/api/state') return json(res, 200, ws.state);
      if (req.method === 'GET' && path === '/api/planning/plan') return json(res, 200, ws.getPlan());
      if (req.method === 'POST' && path === '/api/planning/decide') {
        return json(res, 200, ws.decidePlanning(await readBody(req)));
      }
      if (req.method === 'GET' && path === '/api/orders') return json(res, 200, ws.listOrders());
      if (req.method === 'POST' && path === '/api/orders') {
        return json(res, 201, ws.createOrder(await readBody(req)));
      }
      let m;
      if (req.method === 'GET' && (m = path.match(/^\/api\/orders\/([^/]+)$/))) {
        return json(res, 200, ws.publicOrder(ws.getOrder(decodeURIComponent(m[1]))));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/gates$/))) {
        return json(res, 200, ws.postGate(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/dispatch$/))) {
        return json(res, 200, await ws.dispatch(decodeURIComponent(m[1]), await readBody(req).catch(() => ({}))));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/reconcile$/))) {
        return json(res, 200, await ws.reconcile(decodeURIComponent(m[1])));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/complete$/))) {
        return json(res, 200, await ws.complete(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/measure-legacy$/))) {
        return json(res, 200, await ws.measureLegacy(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/legacy-inspection$/))) {
        return json(res, 200, await ws.runLegacyInspection(decodeURIComponent(m[1]), await readBody(req).catch(() => ({}))));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/retest$/))) {
        return json(res, 200, await ws.retest(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'GET' && (m = path.match(/^\/api\/orders\/([^/]+)\/report-validity$/))) {
        return json(res, 200, ws.reportValidity(decodeURIComponent(m[1])));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/correct$/))) {
        return json(res, 200, await ws.correct(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/orders\/([^/]+)\/release$/))) {
        return json(res, 200, await ws.release(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'GET' && (m = path.match(/^\/api\/orders\/([^/]+)\/receipts$/))) {
        return json(res, 200, await ws.receipts(decodeURIComponent(m[1])));
      }
      if (req.method === 'POST' && path === '/api/turntable/position') {
        return json(res, 200, await ws.positionTurntable(await readBody(req)));
      }
      if (req.method === 'GET' && path === '/api/turntable/query') {
        return json(res, 200, await ws.queryTurntable());
      }
      if (req.method === 'POST' && path === '/api/racks/register') {
        const body = await readBody(req);
        return json(res, 200, await ws.rackRegister(body.name, body.port));
      }
      if (req.method === 'GET' && (m = path.match(/^\/api\/racks\/([^/]+)\/probe$/))) {
        return json(res, 200, await ws.rackProbe(decodeURIComponent(m[1])));
      }
      if (req.method === 'POST' && (m = path.match(/^\/api\/racks\/([^/]+)\/act$/))) {
        return json(res, 200, await ws.rackAct(decodeURIComponent(m[1]), await readBody(req)));
      }
      if (req.method === 'POST' && path === '/api/authority/check') {
        return json(res, 200, await ws.checkAuthority(await readBody(req)));
      }
      if (req.method === 'GET' && path === '/') {
        return json(res, 200, dashboard(ws));
      }
      return json(res, 404, { error: 'not-found', path });
    } catch (error) {
      if (error instanceof HttpError) return json(res, error.status, { error: error.code, message: error.message, extra: error.extra });
      if (error instanceof SyntaxError) return json(res, 400, { error: 'bad-json', message: error.message });
      console.error('[workstation]', error);
      return json(res, 500, { error: 'internal', message: error.message });
    }
  });
}

function dashboard(ws) {
  const orders = ws.listOrders();
  return {
    service: 'shield-room-workstation',
    time_wall: Date.now(),
    orders,
    plan_decision: ws.state.plan_decision?.path ?? null,
    endpoints: ['POST /api/orders', 'POST /api/orders/:id/dispatch', 'POST /api/orders/:id/complete',
      'POST /api/orders/:id/retest', 'POST /api/orders/:id/correct', 'POST /api/orders/:id/release',
      'GET /api/planning/plan', 'POST /api/planning/decide'],
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const children = [];
  if (opts.spawnDevices) {
    const receiver = await spawnPortScript('device.mjs', ['receiver', '0']);
    const turntable = await spawnPortScript('device.mjs', ['turntable', '0']);
    const locker = await spawnPortScript('locker.mjs', ['0']);
    children.push(receiver.child, turntable.child, locker.child);
    opts.receiverPort = receiver.port;
    opts.turntablePort = turntable.port;
    opts.lockerUrl = `http://127.0.0.1:${locker.port}`;
    process.stderr.write(`[workstation] 自带设备: receiver=${receiver.port} turntable=${turntable.port} locker=${locker.port}\n`);
  }
  const ws = new Workstation(opts);
  const server = createWorkstationServer(ws);
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(opts.port, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  process.stdout.write(`${port}\n`); // 首行端口约定
  process.stderr.write(`[workstation] 工位 HTTP 已启动 http://127.0.0.1:${port} data=${opts.dataDir}\n`);
  process.stderr.write(`[workstation] receiver=${opts.receiverPort} turntable=${opts.turntablePort} locker=${opts.lockerUrl}\n`);

  const shutdown = () => {
    try { server.close(); } catch {}
    for (const child of children) { try { child.kill('SIGTERM'); } catch {} }
    ws.save();
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(error); process.exit(1); });
}
