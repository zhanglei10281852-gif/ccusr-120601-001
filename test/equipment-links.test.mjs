import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startPortProcess, ROOT, jsonLine } from '../lib/harness.mjs';
import { TurntableClient, RackClient } from '../lib/device-client.mjs';
import { Workstation } from '../lib/workstation-service.mjs';
import { evaluateNextBox } from '../lib/rack-ledger.mjs';
import { assembleContent } from '../lib/transfer.mjs';
import { askProbe, parseProbeSample, parseProbeMarker } from '../lib/probe-client.mjs';

const fx = name => join(ROOT, 'fixtures', name);
const readJson = name => JSON.parse(readFileSync(fx(name), 'utf8'));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
async function tempDir() { return mkdtemp(join(tmpdir(), 'emc-links-')); }

async function stopChild(child) {
  child.kill('SIGTERM');
  await once(child, 'exit').catch(() => {});
}

test('转台独立重启丢失待办、boot 回退可识别，晚到旧转角回读不覆盖当前采用', { timeout: 30000 }, async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tt1 = await startPortProcess(t, 'device.mjs', ['turntable', '0']);
  const ws = new Workstation({ dataDir: dir, turntablePort: tt1.port });

  // 首次 position 触发设备复位协议，工位客户端完成 boot 对账后真正到位 90°/jaw-5
  const adopted = await ws.positionTurntable({ angle: 90, fixture: 'jaw-5', operation: 'tt-restart-a' });
  assert.equal(adopted.state.angle, 90);
  assert.equal(ws.state.devices.turntable.angle, 90);

  // 建一单并投递一条“晚到的旧代转角回读”（对应 chamber-surveys 的 turntable-late）
  const order = ws.createOrder({
    id: 'ord-tt-late', sample: 'sample-tt',
    request: { first_khz: 22400, step_khz: 100, points: 2, angle: 0, fixture: 'notch-13',
      reference: 'ref-x', attenuation: 10, at_ms: 1000, hold_ms: 20 },
    basis: { revision: 'b1', uncertainty_cdb: [0, 10], limit_cdbuv: [-1000, -1000] },
    accepted_references: [{ id: 'ref-x', generation: 'g1' }],
  });
  ws.postGate(order.id, { kind: 'readback', source: 'turntable-late', boot: 2, degrees: 90, angle: 90,
    observed_ms: 3930, received_ms: 4348, note: '旧启动代的转角回读晚到' });

  // 转台进程独立重启：内存待办与角度全部丢失，boot 回落到 1
  await stopChild(tt1.child);
  const tt2 = await startPortProcess(t, 'device.mjs', ['turntable', '0']);
  ws.turntable.port = tt2.port;
  const requery = await ws.queryTurntable();
  assert.equal(requery.state.boot, 1);
  assert.equal(requery.state.angle, null);
  assert.equal(requery.restart_detected, true); // 客户端发现 boot 回退，代次 +1

  // 旧回读仍只作证据留存，不改变当前机械态
  const stored = ws.getOrder(order.id).gates.readbacks;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].angle, 90);
  assert.equal(ws.state.devices.turntable.angle, null);

  // 恢复后办理下一次真实操作：新进程首次 position 再次复位，对账后采用 0°/notch-13
  const next = await ws.positionTurntable({ angle: 0, fixture: 'notch-13', operation: 'tt-restart-b' });
  assert.equal(next.adopted.angle, 0);
  assert.equal(next.adopted.fixture, 'notch-13');
  const hardware = await jsonLine(tt2.port, { kind: 'query' });
  assert.equal(hardware.angle, 0);
  assert.equal(hardware.fixture, 'notch-13');
  assert.equal(ws.getOrder(order.id).gates.readbacks.length, 1); // 晚到回读没有被当成新采用
});

test('带锁载架：挡板打开不是空架；光电清旧箱+新夹具采用后才接续下一箱（真实 rack 进程）', { timeout: 30000 }, async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const disk = join(dir, 'south-L4.json');
  const rackProfile = readJson('rack-window.json').racks['south-L4'];
  const rack1 = await startPortProcess(t, 'rack.mjs', ['south-L4', '0', disk]);
  const client = new RackClient(rack1.port, 'south-L4');
  const probe0 = await client.probe();
  assert.equal(probe0.cargo, 'BZ-93');

  // 初始（挡板未开、旧箱仍在）：裁决不可接箱
  let verdict = evaluateNextBox({ probe: probe0, model: rackProfile,
    evidence: { oldBox: 'BZ-93', request: { box: 'BX-18', orientation: 0, width_mm: 409 } } });
  assert.equal(verdict.can_seat_next_box, false);

  await client.act({ kind: 'open', ref: 'mech-414' });
  const opened = await client.probe();
  assert.equal(opened.opened, true);
  assert.equal(opened.cargo, 'BZ-93'); // 空位通知（挡板开）只表示挡板打开
  verdict = evaluateNextBox({ probe: opened, model: rackProfile, evidence: { oldBox: 'BZ-93' } });
  assert.equal(verdict.can_seat_next_box, false);
  assert.ok(verdict.reasons.some(r => r.includes('old-box-still-supported')));

  // 旧 boot 命令被设备拒绝并回当前 boot
  const stale = await jsonLine(rack1.port, { kind: 'open', ref: 'stale-ref', boot: 99 });
  assert.equal(stale.wrong_boot, 1);

  // 独立光电确认旧箱真正拿掉（beam_contact=clear）后 lift，载架释放
  const lift = await client.act({ kind: 'lift', ref: 'lift-413', box: 'BZ-93', beam_contact: 'clear' });
  assert.equal(lift.cargo, null);
  assert.equal(lift.actually, 'lift');

  // 架进程按当地盘重开：boot 变为 2，旧动作历史保留
  await stopChild(rack1.child);
  const rack2 = await startPortProcess(t, 'rack.mjs', ['south-L4', '0', disk]);
  const client2 = new RackClient(rack2.port, 'south-L4');
  const restored = await client2.probe();
  assert.equal(restored.boot, 2);
  assert.equal(restored.cargo, null);
  assert.ok(restored.history.some(h => h.ref === 'lift-413' && h.actually === 'lift'));

  // 尚未锁定新适配器：即使光电已清旧箱也不能 seat
  verdict = evaluateNextBox({ probe: restored, model: rackProfile, evidence: {
    oldBox: 'BZ-93', photo: { decoded_tag: 'BZ-93', beam_contact: 'clear', at: 10465 } } });
  assert.equal(verdict.can_seat_next_box, false);

  const locked = await client2.act({ kind: 'lock-adapter', ref: 'lock-083', orientation: 0, width: 423 });
  assert.equal(locked.orientation, 0);
  assert.equal(locked.width, 423);
  const adapted = await client2.probe();

  // 工位裁决：光电+适配器+新箱方向/包宽全部满足 → 可接下一只箱，给出载架释放时间
  verdict = evaluateNextBox({ probe: adapted, model: rackProfile, evidence: {
    oldBox: 'BZ-93', photo: { decoded_tag: 'BZ-93', beam_contact: 'clear', at: 10465 },
    adapter: { orientation: 0, width_mm: 423, locked: true },
    request: { box: 'BX-18', orientation: 0, width_mm: 409 } } });
  assert.equal(verdict.can_seat_next_box, true, verdict.reasons.join(';'));
  assert.equal(verdict.carrier_released_at_ms, 10465);

  const seat = await client2.act({ kind: 'seat', ref: 'seat-537', orientation: 0, width: 409, box: 'BX-18' });
  assert.equal(seat.cargo, 'BX-18');
  const finalProbe = await client2.probe();
  const refs = finalProbe.history.map(h => h.ref);
  for (const ref of ['mech-414', 'lift-413', 'lock-083', 'seat-537']) assert.ok(refs.includes(ref), `旧 ref ${ref} 保留原事实`);
});

test('两个周转柜各自按收到的字节工作，重开后实读旧件/新件/缺段来件且不拼版次', { timeout: 30000 }, async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const northDisk = join(dir, 'north.jsonl');
  const southDisk = join(dir, 'south.jsonl');
  const north1 = await startPortProcess(t, 'spool.mjs', ['north', '0', northDisk]);
  const south1 = await startPortProcess(t, 'spool.mjs', ['south', '0', southDisk]);

  const raw = readFileSync(fx('raw-sweep.bin'));
  const fullId = sha256(raw);
  const bz = readFileSync(fx('bz93-dwell.bin'));
  const repId = sha256(bz);

  const postFragment = async (port, contentId, bytes, offset, total) => {
    const res = await fetch(`http://127.0.0.1:${port}/disk/${contentId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-raw-offset': String(offset),
        'x-raw-total': String(total), 'x-fragment-sha256': sha256(bytes) },
      body: bytes,
    });
    assert.equal(res.status, 200, await res.text());
  };

  // 北柜：旧件 full_legacy_file 分两片到齐
  await postFragment(north1.port, fullId, raw.subarray(0, 99), 0, raw.length);
  await postFragment(north1.port, fullId, raw.subarray(99), 99, raw.length);
  // 南柜：新件 bz93-dwell 一片到齐
  await postFragment(south1.port, repId, bz, 0, bz.length);
  // 南柜另收到一份只剩 [0,52)+[92,140) 的旧 full 缺段来件
  await postFragment(south1.port, fullId, raw.subarray(0, 52), 0, raw.length);
  await postFragment(south1.port, fullId, raw.subarray(92, 140), 92, raw.length);

  // 两柜分别重开（真实重启进程并保留各自磁盘）
  await stopChild(north1.child);
  await stopChild(south1.child);
  const north = await startPortProcess(t, 'spool.mjs', ['north', '0', northDisk]);
  const south = await startPortProcess(t, 'spool.mjs', ['south', '0', southDisk]);

  const getFragments = async (port, id) => (await (await fetch(`http://127.0.0.1:${port}/disk/${id}`)).json()).fragments;

  const northFull = assembleContent(await getFragments(north.port, fullId), fullId);
  assert.equal(northFull.complete, true);
  assert.equal(northFull.bytes.length, 180);
  assert.equal(northFull.stations[0], 'north');

  const southRep = assembleContent(await getFragments(south.port, repId), repId);
  assert.equal(southRep.complete, true);
  assert.equal(southRep.bytes.length, 60);

  const southPartial = assembleContent(await getFragments(south.port, fullId), fullId);
  assert.equal(southPartial.complete, false);
  assert.deepEqual(southPartial.missing_ranges, [[52, 92], [140, 180]]);

  // 柜间隔离：北柜没有南柜的新件对象；南柜的缺段不影响其完整新件
  assert.deepEqual(await getFragments(north.port, repId), []);
  const southFullRows = await getFragments(south.port, fullId);
  assert.deepEqual(southFullRows.map(r => r.offset).sort((a, b) => a - b), [0, 92]);
});

test('双探头 UDP：试音标记、换接头启动代、新采样目标四点与异或校验', { timeout: 30000 }, async (t) => {
  const left = await startPortProcess(t, 'probe.mjs', ['left', '0']);
  const right = await startPortProcess(t, 'probe.mjs', ['right', '0']);

  const marker = parseProbeMarker(await askProbe(left.port, { action: 3, request: 91 }));
  assert.equal(marker.side, 1);
  assert.equal(marker.connector, 7);
  assert.equal(marker.boot, 4);
  assert.equal(marker.request, 91);
  assert.equal(marker.xorOk, true);

  // 维修换接头：action2 step=8 → boot+1、connector=8、序号清零重用
  await askProbe(left.port, { action: 2, step: 8, request: 92 });
  const sample = parseProbeSample(await askProbe(left.port,
    { action: 1, request: 7, step: 75, firstKhz: 22525 }));
  assert.equal(sample.side, 1);
  assert.equal(sample.connector, 8);
  assert.equal(sample.boot, 5);
  assert.equal(sample.xorOk, true);
  assert.deepEqual(sample.points.map(p => p.hz), [22525, 22600, 22675, 22750]);
  assert.ok(sample.points.some(p => Math.abs(p.i) > 100));

  const rMarker = parseProbeMarker(await askProbe(right.port, { action: 3, request: 91 }));
  assert.equal(rMarker.side, 2);
  assert.equal(rMarker.connector, 7);
  assert.equal(rMarker.boot, 4);
  const rSample = parseProbeSample(await askProbe(right.port,
    { action: 1, request: 7, step: 75, firstKhz: 22525 }));
  assert.equal(rSample.side, 2);
  assert.equal(rSample.connector, 7);
  assert.equal(rSample.boot, 4);
  assert.equal(rSample.xorOk, true);
});

test('工位保管核查：经服务调用旧签件 CLI 契约并独立核验原件到齐', { timeout: 30000 }, async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = new Workstation({ dataDir: dir });
  const ok = await ws.checkAuthority({ who: 'north', file: fx('north-retained.json'),
    public_key: fx('bench-archive.pub'), now_ms: 10450 });
  assert.equal(ok.exit_status, 0, ok.stderr);
  assert.equal(ok.library.signature_ok, true);
  assert.equal(ok.library.statement.edition, 'east-remount-12');
  assert.equal(ok.library.originals.ok, true, ok.library.originals.problems.join(';'));
  assert.deepEqual(ok.terminal.granted_khz, [22525, 22675]);

  const wrongRecipient = await ws.checkAuthority({ who: 'south', file: fx('north-retained.json'),
    public_key: fx('bench-archive.pub'), now_ms: 10450 });
  assert.notEqual(wrongRecipient.exit_status, 0);

  const replacement = await ws.checkAuthority({ who: 'south', file: fx('south-replacement.json'),
    public_key: fx('bench-archive.pub'), now_ms: 10450 });
  assert.equal(replacement.exit_status, 0, replacement.stderr);
  assert.equal(replacement.library.originals.ok, true);
});
