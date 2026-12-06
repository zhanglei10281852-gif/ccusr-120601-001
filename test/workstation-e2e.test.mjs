import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startPortProcess, ROOT, getJson, postJson } from '../lib/harness.mjs';
import { startFaultProxy } from '../lib/fault-proxy.mjs';

const fx = name => join(ROOT, 'fixtures', name);
const readJson = name => JSON.parse(readFileSync(fx(name), 'utf8'));

async function tempData() {
  return mkdtemp(join(tmpdir(), 'emc-ws-e2e-'));
}

// 启动工位 CLI（HTTP），读取首行端口；返回可重启的句柄工厂。
function startWorkstationCli(t, { dataDir, receiverPort, turntablePort, lockerUrl }) {
  const args = [
    join(ROOT, 'workstation.mjs'), '--port', '0', '--data', dataDir,
    '--receiver-port', String(receiverPort), '--turntable-port', String(turntablePort),
    '--locker-url', lockerUrl,
  ];
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const portPromise = new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      const m = buf.match(/(\d+)/);
      if (m) { child.stdout.off('data', onData); resolve(Number(m[1])); }
    };
    child.stdout.on('data', onData);
    child.on('exit', code => reject(new Error(`工位 CLI 提前退出 code=${code}\n${stderr}`)));
  });
  return {
    child,
    port: portPromise,
    stderr: () => stderr,
    async stop() {
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    },
  };
}

async function api(port, method, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

const D7_ORDER = {
  id: 'ord-field-d7-new-199',
  sample: 'module-new-199', // 投运后第一个此前未登记的样件
  case_id: 'field-D7',
  room: 'south',
  operator: 'bench-5',
  request: { first_khz: 22400, step_khz: 100, points: 4, angle: 0, fixture: 'notch-13',
    reference: 'south-room-12', attenuation: 10, at_ms: 8500, hold_ms: 200 },
  basis: {
    revision: 'south-basis-D7', connector: 'braid-2',
    uncertainty_cdb: [30, 70], min_floor_margin_cdb: 0,
    background_revision: 'south-basis-D7',
    background_cdbuv: [-6810, -6640, -6420, -6760],
    background_attenuation: 10, background_angle: 0, background_drift_cdb: [14, 30],
    limit_cdbuv: [-3350, -3400, -3170, -3250],
  },
  accepted_references: [{ id: 'south-room-12', generation: 'cal-braid2', valid_from_ms: 8471, valid_until_ms: 8870 }],
  reference_generation: 'cal-braid2',
  groups: [
    { name: 'narrow-22', khz: [22400, 22500], process_use: 'press-continue' },
    { name: 'wide-27', khz: [22600, 22700], process_use: 'wide-signoff' },
  ],
  legacy_context: {
    case_id: 'field-D7-legacy', basis_revision: 'east-basis-E7',
    point_table_khz: [22400, 22500, 22600, 22700], room: 'east', fixture: 'notch-9', angle: 0, connector: 'braid-1',
    session_proof: {
      7: { connector: 'braid-1', angle: 0, uncertainty_cdb: [38, 75], background_revision: 'room-A-7',
           drift_cdb: [20, 44], limit_cdb: -3150 },
      8: { connector: 'braid-2', angle: 0, uncertainty_cdb: [29, 59], background_revision: 'room-A-8',
           drift_cdb: [27, 51] },
    },
  },
};

test('工位投运新样件全链路：断线对账、重启续作、旧机部分带、三复测、外库核销、局部更正', { timeout: 90000 }, async (t) => {
  const dataDir = await tempData();
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // 采集机、转台、放行扫码站分别运行
  const receiver = await startPortProcess(t, 'device.mjs', ['receiver', '0']);
  const turntable = await startPortProcess(t, 'device.mjs', ['turntable', '0']);
  const locker = await startPortProcess(t, 'locker.mjs', ['0']);
  const lockerUrl = `http://127.0.0.1:${locker.port}`;

  // 故障代理夹在工位与接收机之间（测试进程内）
  const proxy = await startFaultProxy({ upstreamPort: receiver.port });
  t.after(() => proxy.close());

  // 启动工位 CLI（首行端口）
  let ws = startWorkstationCli(t, { dataDir, receiverPort: proxy.port, turntablePort: turntable.port, lockerUrl });
  let wsPort = await ws.port;
  t.diagnostic?.(`workstation port ${wsPort}`);
  assert.equal((await api(wsPort, 'GET', '/api/health')).status, 200);

  // 1) 准入：真实转台先把角度/夹具实际到位（含设备首次 position 复位协议）
  const tt = await api(wsPort, 'POST', '/api/turntable/position', { angle: 0, fixture: 'notch-13', operation: 'tt-d7-adopt' });
  assert.equal(tt.status, 200, JSON.stringify(tt.json));
  assert.equal(tt.json.adopted.angle, 0);
  assert.equal(tt.json.adopted.fixture, 'notch-13');
  assert.equal(tt.json.adopted.latched, true);

  // 2) 给此前未登记的样件开单，并投递当次生效的门联锁/机械采用事件（取自 workshop.ndjson 现场流水）
  const workshop = readFileSync(fx('workshop.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  const doorEvent = workshop.find(e => e.action === 'door-closed');
  const mechEvent = workshop.find(e => e.action === 'mechanical-adoption');
  const created = await api(wsPort, 'POST', '/api/orders', D7_ORDER);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const oid = D7_ORDER.id;
  const gate1 = await api(wsPort, 'POST', `/api/orders/${oid}/gates`,
    { kind: 'door', at_ms: doorEvent.at_ms, boot: doorEvent.boot, device: doorEvent.device, physically_closed: doorEvent.physically_closed });
  assert.equal(gate1.json.gates.door_closed, true);
  const gate2 = await api(wsPort, 'POST', `/api/orders/${oid}/gates`,
    { kind: 'mechanical', at_ms: mechEvent.at_ms, boot: mechEvent.boot, device: mechEvent.device,
      angle: mechEvent.angle, fixture: mechEvent.fixture });
  assert.equal(gate2.json.gates.mechanical.angle, 0);

  // 3) 排队下发后断线：代理丢弃第一条 dwell 回包；工位标记 unknown
  proxy.armDropNextDwell();
  const dispatched = await api(wsPort, 'POST', `/api/orders/${oid}/dispatch`, {});
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.json));
  assert.equal(dispatched.json.proposal.status, 'unknown');
  assert.equal(dispatched.json.reconciled, false);
  const operation = dispatched.json.proposal.operation;
  assert.ok(operation.startsWith('dw-ord-field-d7-new-199-'));

  // 4) 恢复后回查硬件：真实采用了哪个提案（设备扫描记录即真相）
  const reconciled = await api(wsPort, 'POST', `/api/orders/${oid}/reconcile`, {});
  assert.equal(reconciled.status, 200);
  const rec = reconciled.json.reconciliations[0];
  assert.equal(rec.adopted, true);
  assert.equal(rec.operation, operation);
  assert.equal(rec.hardware.first_khz, 22400);
  assert.equal(rec.hardware.step_khz, 100);
  assert.equal(rec.hardware.points, 4);
  assert.equal(rec.hardware.angle, 0);
  assert.equal(rec.hardware.fixture, 'notch-13');
  assert.equal(rec.hardware.reference, 'south-room-12');
  assert.equal(rec.hardware.attenuation, 10);

  // 同一操作编号重新送驻留：设备按 operation 幂等返回已入队记录
  const redeliver = await api(wsPort, 'POST', `/api/orders/${oid}/dispatch`,
    { proposal_id: dispatched.json.proposal.id });
  assert.equal(redeliver.json.proposal.status, 'adopted');

  // 5) 重开工作站（同一状态盘、同一批设备/代理），下一次真实操作继续
  await ws.stop();
  ws = startWorkstationCli(t, { dataDir, receiverPort: proxy.port, turntablePort: turntable.port, lockerUrl });
  wsPort = await ws.port;
  const reloaded = await api(wsPort, 'GET', `/api/orders/${oid}`);
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.json.sample, 'module-new-199');
  assert.equal(reloaded.json.proposals.length, 1);
  assert.equal(reloaded.json.proposals[0].status, 'adopted');

  // 6) 现场时钟探测：早于驻留到时只回 still-running，到点后真实采样并出保守界
  const early = await api(wsPort, 'POST', `/api/orders/${oid}/complete`, { at_ms: 8600 });
  assert.equal(early.json.state, 'waiting');
  assert.equal(early.json.due, 8700);
  const done = await api(wsPort, 'POST', `/api/orders/${oid}/complete`, { at_ms: 8700 });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.state, 'completed');
  assert.equal(done.json.decision.overall, 'release', JSON.stringify(done.json.decision));
  assert.deepEqual(done.json.decision.releasable_khz, [22400, 22500, 22600, 22700]);
  for (const khz of [22400, 22500, 22600, 22700]) {
    const p = done.json.points[String(khz)];
    assert.equal(p.disposition, 'releasable', `${khz}: ${p.reason}`);
    assert.equal(p.bound.kind, 'interval');
    assert.ok(p.bound.high_cdb <= p.limit_cdb);
    assert.equal(p.peak_at_ms, 8700); // 采用的峰值时间（设备 complete 现场时标，非工位收件墙钟）
  }
  const primaryBatchId = done.json.batch.id;

  // 7) 旧接收机只能观察部分频带：真实旧台 start/complete 取回原始 bin，工位解析并按旧版次出位图
  const legacy = await api(wsPort, 'POST', `/api/orders/${oid}/measure-legacy`,
    { operation: 'legacy-d7-partial', attenuation: 10 });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
  const la = legacy.json.legacy_assessment;
  assert.deepEqual(la.observed_khz, [22400, 22500, 22600]); // 22700 不在旧机窗口
  assert.deepEqual(la.missing_khz, [22700]);
  assert.deepEqual(la.saturated_khz, [22600]); // 会话7 位1 过载
  assert.deepEqual(la.provable_khz, [22400, 22500]); // 仅同会话底噪对齐的两点可进旧位图
  assert.equal(la.bitmap.coverage, '3');
  const inspection = await api(wsPort, 'POST', `/api/orders/${oid}/legacy-inspection`, {});
  assert.equal(inspection.status, 200, JSON.stringify(inspection.json));
  assert.equal(inspection.json.terminal.covered, 2); // 旧签放台实读原始位图
  assert.equal(inspection.json.report.basis_revision, 'east-basis-E7');

  // 8) 复测三情形
  // 8a 按原夹具回放：同网格/同装配/同参考，新机采样，报告有效
  const replay = await api(wsPort, 'POST', `/api/orders/${oid}/retest`,
    { kind: 'replay-original', at_ms: 8720, hold_ms: 60 });
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.validity.valid, true);
  assert.equal(replay.json.batch.relation, 'replay');
  assert.equal(replay.json.batch.readings.length, 4);

  // 8b 以新夹具实际过机：先让真实转台采用 jaw-5/90，再下发新装配复测
  const ttNew = await api(wsPort, 'POST', '/api/turntable/position',
    { angle: 90, fixture: 'jaw-5', operation: 'tt-d7-newfixture' });
  assert.equal(ttNew.json.adopted.angle, 90);
  const newFixture = await api(wsPort, 'POST', `/api/orders/${oid}/retest`, {
    kind: 'new-fixture', fixture: 'jaw-5', angle: 90, at_ms: 8800, hold_ms: 60,
    mechanical: { boot: 13, at_ms: 8810, device: 'turntable-S', fixture: 'jaw-5', angle: 90 },
  });
  assert.equal(newFixture.status, 200, JSON.stringify(newFixture.json));
  assert.equal(newFixture.json.validity.valid, true, newFixture.json.validity.reasons.join(';'));
  assert.equal(newFixture.json.batch.assembly.fixture, 'jaw-5');
  assert.equal(newFixture.json.batch.assembly.angle, 90);
  // 新装配读数不得回补原 0°/notch-13 决策
  const afterNew = await api(wsPort, 'GET', `/api/orders/${oid}`);
  assert.equal(afterNew.json.points['22700'].adopted_batch_id, primaryBatchId);

  // 8c 使用错代参考：新机接受驻留并产出 4 点采样，但工位权威判定报告无效
  const wrongRef = await api(wsPort, 'POST', `/api/orders/${oid}/retest`, {
    kind: 'wrong-reference', reference: 'REF-T21/west/t310', reference_generation: 'legacy-press-7',
    at_ms: 8880, hold_ms: 40,
  });
  assert.equal(wrongRef.status, 200, JSON.stringify(wrongRef.json));
  assert.equal(wrongRef.json.batch.readings.length, 4); // 设备端确实接受并采样
  assert.equal(wrongRef.json.validity.valid, false);
  assert.match(wrongRef.json.validity.reasons.join('|'), /错代|代次|取代/);

  // 旧端视角：哪一批报告仍有效——旧程批次 old_terminal_valid=true，错代批 false
  const validity = await api(wsPort, 'GET', `/api/orders/${oid}/report-validity`);
  const legacyValidity = validity.json.batches.find(b => b.kind === 'legacy-raw');
  const wrongValidity = validity.json.batches.find(b => b.batch_id === wrongRef.json.batch.id);
  assert.equal(legacyValidity.old_terminal_valid, true);
  assert.equal(wrongValidity.valid, false);
  const primaryValidity = validity.json.batches.find(b => b.batch_id === primaryBatchId);
  assert.equal(primaryValidity.valid, true);

  // 9) 全带签放：工位把放行票交给外库扫码端（真实 locker.mjs）
  const released = await api(wsPort, 'POST', `/api/orders/${oid}/release`, {
    ticket_id: 'field-d7-full-01', completed_at_ms: 8700, packed_at: 8950,
  });
  assert.equal(released.status, 200, JSON.stringify(released.json));
  assert.equal(released.json.release.id, 'field-d7-full-01');
  assert.ok(Number.isFinite(released.json.release.locker_intake_at));

  // 10) 外库独立核销实际收件：直接读扫码端自己的入档
  const ext1 = await getJson(`${lockerUrl}/received/field-d7-full-01`);
  assert.equal(ext1.status, 200);
  assert.equal(ext1.json.ticket.id, 'field-d7-full-01');
  assert.deepEqual(ext1.json.ticket.scope, [22400, 22500, 22600, 22700]);
  assert.equal(ext1.json.ticket.completed, 8700);
  assert.equal(ext1.json.ticket.packed_at, 8950); // 范围覆盖的封箱时间
  assert.equal(ext1.json.ticket.reference, 'south-room-12');
  assert.ok(Number.isFinite(ext1.json.at)); // 扫码端自己的收件时刻
  assert.equal(ext1.json.image, JSON.stringify(ext1.json.ticket));

  // 11) 局部重测更正：从开箱退回证据/定位托盘/机械回读出发，只落被更正小段
  await api(wsPort, 'POST', '/api/turntable/position',
    { angle: 0, fixture: 'notch-13', operation: 'tt-d7-back' });
  const corrected = await api(wsPort, 'POST', `/api/orders/${oid}/correct`, {
    segment_khz: [22600, 22700],
    reason: '外库开箱退回 BZ-89 疑似半开段，局部更正',
    evidence: { unpack: 'unpack-BZ-89', opened_at_ms: 9870, witness: 'unpack-BZ-89',
      tray: 'hinge-rack-17', control_checkout: 'hinge-rack-17',
      mechanical: { angle: 0, fixture: 'notch-13', boot: 12, at_ms: 8414, device: 'turntable-S' } },
    reference_witness: { id: 'south-room-12', generation: 'cal-rework-99', valid_from_ms: 9900, valid_until_ms: 10100 },
    at_ms: 9900, hold_ms: 120,
  });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.json));
  assert.deepEqual(corrected.json.correction.segment_khz, [22600, 22700]);
  const corrBatchId = corrected.json.correction.batch_id;
  assert.ok(corrBatchId);
  const corrPoint226 = corrected.json.points.find(p => p.khz === 22600);
  const corrPoint227 = corrected.json.points.find(p => p.khz === 22700);
  assert.equal(corrPoint226.adopted_batch_id, corrBatchId);
  assert.equal(corrPoint227.adopted_batch_id, corrBatchId);
  assert.equal(corrPoint226.peak_at_ms, 10020);
  assert.equal(corrected.json.decision.overall, 'release');

  // 未更正的两点仍采用原批次峰值，旧加工记录不可变
  const afterCorr = await api(wsPort, 'GET', `/api/orders/${oid}`);
  assert.equal(afterCorr.json.points['22400'].adopted_batch_id, primaryBatchId);
  assert.equal(afterCorr.json.points['22500'].adopted_batch_id, primaryBatchId);
  assert.equal(afterCorr.json.points['22600'].adopted_batch_id, corrBatchId);
  assert.equal(afterCorr.json.corrections.length, 1);
  assert.ok(afterCorr.json.batches.some(b => b.kind === 'legacy-raw'));
  assert.ok(afterCorr.json.batches.some(b => b.id === wrongRef.json.batch.id && b.validity.valid === false));

  // 更正小段单独签发新号；旧票与旧外库记录仍可分别查询
  const corrRelease = await api(wsPort, 'POST', `/api/orders/${oid}/release`, {
    scope_khz: [22600, 22700], ticket_id: 'field-d7-corr-02', completed_at_ms: 10020, packed_at: 10050,
    edition: 'south-basis-D7-corr-segment',
  });
  assert.equal(corrRelease.status, 200, JSON.stringify(corrRelease.json));
  const ext2 = await getJson(`${lockerUrl}/received/field-d7-corr-02`);
  assert.deepEqual(ext2.json.ticket.scope, [22600, 22700]);
  assert.equal(ext2.json.ticket.packed_at, 10050);
  const ext1Again = await getJson(`${lockerUrl}/received/field-d7-full-01`);
  assert.deepEqual(ext1Again.json.ticket.scope, [22400, 22500, 22600, 22700]); // 旧票原样
  const receipts = await api(wsPort, 'GET', `/api/orders/${oid}/receipts`);
  assert.equal(receipts.json.receipts.length, 2);
  assert.ok(receipts.json.receipts.every(r => r.status === 200 && r.scan_end_record?.ticket));

  // 12) 排班决策经同一工位采纳 A 路径并给出剩余承诺台账（工艺边界以当次委托+排班为准）
  const decision = await api(wsPort, 'POST', '/api/planning/decide', { path: 'A-full', operator: 'craft-07', at_ms: 200 });
  assert.equal(decision.status, 200);
  assert.equal(decision.json.decision.path, 'A-full');
  assert.ok(decision.json.decision.loading_satisfied);
  assert.deepEqual(decision.json.decision.remaining_next_shift.map(r => r.board), ['B']);
});

test('交付的启动命令可一键拉起采集机/转台/放行站并提供计划 API', { timeout: 30000 }, async (t) => {
  const dataDir = await tempData();
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [join(ROOT, 'workstation.mjs'), '--port', '0', '--data', dataDir],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const onData = d => { buf += d.toString(); const m = buf.match(/(\d+)/); if (m) { child.stdout.off('data', onData); resolve(Number(m[0])); } };
    child.stdout.on('data', onData);
    child.on('exit', c => reject(new Error('standalone 工位退出 ' + c + '\n' + stderr)));
  });
  const health = await getJson(`http://127.0.0.1:${port}/api/health`);
  assert.equal(health.status, 200);
  assert.ok(health.json.receiver && health.json.turntable && health.json.locker);
  const plan = await getJson(`http://127.0.0.1:${port}/api/planning/plan`);
  assert.equal(plan.status, 200);
  assert.equal(plan.json.both_feasible, false);
  const orders = await getJson(`http://127.0.0.1:${port}/api/orders`);
  assert.equal(orders.status, 200);
  assert.deepEqual(orders.json, []);
  // 优雅停止：CLI 的 SIGTERM 处理器会一并关掉它拉起的三个设备台并落盘状态
  child.kill('SIGTERM');
  await once(child, 'exit').catch(() => {});
});
