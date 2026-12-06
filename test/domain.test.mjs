import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseSweep, unwrapSeq } from '../lib/legacy-sweep.mjs';
import { evaluatePoint, summarizeDecision } from '../lib/evaluate.mjs';
import { buildLegacyPass, validateLegacyPass, decodeBitmap } from '../lib/legacy-signoff.mjs';
import { buildPlan, decidePath } from '../lib/schedule.mjs';
import { triageLockerRework } from '../lib/nearfield.mjs';
import { assessCouplingCase, askCoupler, ROUTE_MATRIX } from '../lib/injection.mjs';
import { assembleContent, verifySignedFile, verifyOriginals, sha256, assertNoEditionSplice } from '../lib/transfer.mjs';
import { evaluateNextBox } from '../lib/rack-ledger.mjs';
import { startPortProcess, ROOT } from '../lib/harness.mjs';

const fx = name => new URL('../fixtures/' + name, import.meta.url);
const readFx = name => readFileSync(fx(name));
const readJson = name => JSON.parse(readFx(name, 'utf8'));

test('旧扫频帧解析：校验和、回卷序号、会话与过载/底噪标志', () => {
  const parsed = parseSweep(readFx('raw-sweep.bin'));
  assert.equal(parsed.valid, true, parsed.errors.join(';'));
  assert.equal(parsed.frames.length, 9);
  assert.deepEqual(parsed.frames.slice(0, 4).map(f => f.seq), [65533, 65534, 65535, 0]);
  const unwrapped = unwrapSeq(parsed.frames);
  assert.deepEqual(unwrapped.slice(0, 4).map(f => f.seq_monotonic), [65533, 65534, 65535, 65536]);
  const overload = parsed.frames.find(f => f.overload);
  assert.equal(overload.khz, 22600);
  assert.equal(overload.session, 7);
  assert.equal(parsed.frames.filter(f => f.background).length, 3);
  const segFirst = parsed.frames.find(f => f.segmentFirst);
  assert.equal(segFirst.session, 8);
  assert.equal(segFirst.attenuation, 20);
  const bz = parseSweep(readFx('bz93-dwell.bin'));
  assert.equal(bz.frames.length, 3);
  assert.deepEqual(bz.frames.map(f => f.khz), [29900, 30000, 30075]);
  assert.ok(bz.frames.every(f => f.checksumOk));
});

test('保守判定：对齐且保守上界低于限值才放行；过载只给 at-least 并要求重驻留', () => {
  const basis = {
    limit_cdb: -3250, uncertainty_cdb: [0, 70],
    background: { cdb: -6760, revision: 'east-basis-E7', attenuation: 10, connector: 'braid-1', angle: 0, drift_cdb: [20, 44] },
  };
  const pass = evaluatePoint({ khz: 22700, ...basis }, [
    { cdb: -3643, peak_at_ms: 8700, batch_id: 'B1', attenuation: 10, angle: 0, connector: 'braid-1', basisRevision: 'east-basis-E7' },
  ]);
  assert.equal(pass.disposition, 'releasable');
  assert.ok(pass.bound.high_cdb <= -3250);
  assert.equal(pass.peak_at_ms, 8700);
  assert.ok(pass.floor_margin_cdb > 2000);

  const sat = evaluatePoint({ khz: 22600, ...basis }, [
    { cdb: -2550, overload: true, peak_at_ms: 3120, batch_id: 'B0', attenuation: 10 },
  ]);
  assert.equal(sat.status, 'saturated');
  assert.equal(sat.disposition, 'redwell');
  assert.equal(sat.bound.kind, 'at-least');

  const missing = evaluatePoint({ khz: 22700, ...basis }, []);
  assert.equal(missing.disposition, 'redwell');

  // 衰减档/接头/底噪版次不对齐：样值虽合格，只能部分工序使用
  const misaligned = evaluatePoint({
    khz: 22600, limit_cdb: -3170, uncertainty_cdb: [29, 59],
    background: { cdb: -6100, revision: 'east-basis-E7', attenuation: 10, connector: 'braid-1', angle: 0 },
  }, [{ cdb: -4110, peak_at_ms: 40, batch_id: 'B8', attenuation: 20, angle: 0, connector: 'braid-2', basisRevision: 'east-basis-E7' }]);
  assert.equal(misaligned.disposition, 'partial-use');
  assert.equal(misaligned.background_aligned, false);
  assert.ok(misaligned.alignment_reasons.includes('attenuation'));

  // 不同角度（另一面/摆位）的读数不得补本点
  const otherAngle = evaluatePoint({ khz: 22400, ...basis }, [
    { cdb: -4340, batch_id: 'B90', attenuation: 10, angle: 90, connector: 'braid-1' },
  ]);
  assert.equal(otherAngle.background_aligned, false);
});

test('整单汇总区分 release/partial/redwell 与分组工序用途', () => {
  const points = {
    22400: { khz: 22400, disposition: 'releasable' },
    22500: { khz: 22500, disposition: 'releasable' },
    22600: { khz: 22600, disposition: 'partial-use' },
    22700: { khz: 22700, disposition: 'redwell' },
  };
  const d = summarizeDecision(points, [
    { name: 'narrow-22', khz: [22400, 22500], process_use: 'press-continue' },
    { name: 'wide-27', khz: [22600, 22700], process_use: 'factory-signoff' },
  ]);
  assert.equal(d.overall, 'redwell');
  assert.deepEqual(d.releasable_khz, [22400, 22500]);
  assert.equal(d.groups[0].decision, 'release');
  assert.equal(d.groups[1].decision, 'redwell');
});

test('旧签放位图按原始点表低位优先，且工位核查底噪版次/夹具', async () => {
  const table = [22400, 22500, 22600, 22700];
  const report = buildLegacyPass({ case_id: 'field-d7-old', fixture: 'notch-9', basis_revision: 'east-basis-E7',
    point_table_khz: table, passed_khz: [22400, 22500] });
  assert.equal(report.coverage, '3'); // bit0+bit1
  assert.deepEqual(decodeBitmap(report, table), [22400, 22500]);
  const ok = validateLegacyPass(report, { basisRevision: 'east-basis-E7', fixture: 'notch-9', pointTableKhz: table });
  assert.equal(ok.ok, true, ok.problems.join(';'));
  const tampered = { ...report, basis_revision: 'west-basis-B3' };
  assert.equal(validateLegacyPass(tampered, { basisRevision: 'east-basis-E7', fixture: 'notch-9', pointTableKhz: table }).ok, false);
  const extraBit = { ...report, coverage: '10' }; // 4 点表却置了 bit4（hex 0x10）
  assert.throws(() => decodeBitmap(extraBit, table), /原始点表之外/);

  // 用仓库自带旧签放台实读生成的报告
  const dir = await mkdtemp(join(tmpdir(), 'emc-legacy-'));
  const file = join(dir, 'pass.json');
  writeFileSync(file, JSON.stringify(report));
  const run = spawnSync(process.execPath, [join(ROOT, 'inspection.mjs'), file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).covered, 2);
  await rm(dir, { recursive: true, force: true });
});

test('排班：单室可做、两室合做超出参考源自检窗口；操作员任一路径都有承诺台账', () => {
  const planData = readJson('reference.json');   // shared_source/phases
  const siteData = readJson('chamber-surveys.json'); // leases/grants
  const plan = buildPlan(planData, siteData);
  assert.equal(plan.bays.A.solo_cost_s, 56);
  assert.equal(plan.bays.B.solo_cost_s, 67);
  assert.equal(plan.sequences['A-then-B'].makespan_s, 142);
  assert.equal(plan.sequences['B-then-A'].makespan_s, 142);
  assert.equal(plan.both_feasible, false);
  const byId = Object.fromEntries(plan.paths.map(p => [p.id, p]));
  assert.equal(byId['A-full'].feasible, true);
  assert.equal(byId['B-full'].feasible, true);
  assert.equal(byId['A-full'].satisfies_loading, true);
  assert.equal(byId['base-only'].satisfies_loading, false);
  assert.match(byId['both-full'].infeasible_reason, /142s/);

  const a = decidePath(plan, 'A-full', { operator: 'craft-07', at_ms: 200 });
  assert.equal(a.decision.path, 'A-full');
  assert.deepEqual(a.decision.remaining_next_shift.map(r => r.board), ['B']);
  assert.ok(a.decision.fulfilled_today.some(x => x.includes('窄带')));
  const b = decidePath(plan, 'B-full', { operator: 'craft-08' });
  assert.deepEqual(b.decision.remaining_next_shift.map(r => r.board), ['A']);
  assert.throws(() => decidePath(plan, 'nope'), /未知路径/);

  // A 路径下东室原生扫描窗落在门联锁/转台保持窗内，且早于压装改动时刻
  const gateA = byId['A-full'].gate_checks.A;
  assert.ok(gateA.every(c => c.ok), JSON.stringify(gateA));
});

test('近场双探头：对时/温漂重叠后合成保守界，剔除回放与他件行，更正段受限', () => {
  const rework = readJson('locker-rework.json');
  const ndjson = readFx('box-nearfield.ndjson').toString('utf8');
  const triage = triageLockerRework(rework, ndjson);
  assert.ok(triage.common_clock_window_ms);
  assert.equal(triage.temperature_overlap_c.overlaps, true);
  const byKh = Object.fromEntries(triage.points.map(p => [p.khz, p]));
  assert.ok(Math.abs(byKh[22525].coherent_mid_mv - 32.09) < 1);
  assert.ok(byKh[22525].conservative_high_mv <= 155);
  assert.equal(byKh[22525].decision, 'retain');
  assert.equal(byKh[22675].decision, 'retain');
  assert.equal(byKh[22600].within_coherent_ceiling, false);
  assert.equal(triage.retired_point.khz, 22750);
  assert.equal(triage.retired_point.decision, 'needs-table-test');
  const reasons = triage.excluded_rows.map(e => e.reason).join('|');
  assert.match(reasons, /replayed-old-generation/);
  assert.match(reasons, /tag-other-unpack/);
  assert.deepEqual(triage.correction_segment, [22525, 22600, 22675]);
  assert.match(triage.policy, /不触发全局撤票/);
});

test('耦合反解：29925 不可证实保留待测，30000 两源保守合格可转西柜', async (t) => {
  const fixture = readJson('reference-coupling.json');
  const verdict = assessCouplingCase(fixture);
  const left = verdict.find(v => v.frequency_khz === 29925);
  const right = verdict.find(v => v.frequency_khz === 30000);
  assert.equal(left.verdict, 'unproven-pending');
  assert.equal(left.sources[1].provable_qualified, false);
  assert.equal(right.verdict, 'proven-qualified');
  assert.ok(right.sources.every(s => s.provable_qualified));

  // 真机协议：左台默认 route4/boot9；mode5 source9 换线组后 route9/boot10；注入列系数与矩阵一致
  const leftCoupler = await startPortProcess(t, 'coupler.mjs', ['0', 'left']);
  const switched = await askCoupler(leftCoupler.port, { mode: 5, source: 9, frequencyKhz: 29925, millivolts: 0 });
  assert.equal(switched.route, 9);
  assert.equal(switched.boot, 10);
  const inj1 = await askCoupler(leftCoupler.port, { mode: 1, source: 1, frequencyKhz: 29925, millivolts: 100 });
  assert.deepEqual(inj1.channels_mv, [Math.round(ROUTE_MATRIX[9][0][0] * 100), Math.round(ROUTE_MATRIX[9][1][0] * 100)]);
  const inj2 = await askCoupler(leftCoupler.port, { mode: 1, source: 2, frequencyKhz: 29925, millivolts: 100 });
  assert.deepEqual(inj2.channels_mv, [66, 64]);
  const rightCoupler = await startPortProcess(t, 'coupler.mjs', ['0', 'right']);
  const rj = await askCoupler(rightCoupler.port, { mode: 1, source: 1, frequencyKhz: 30000, millivolts: 100 });
  assert.equal(rj.route, 4);
  assert.equal(rj.boot, 15);
  assert.deepEqual(rj.channels_mv, [100, 28]);
});

test('周转柜分片装配：完整摘要通过、缺段可定位、跨版次拒绝拼接', () => {
  const data = readFx('raw-sweep.bin');
  const id = sha256(data);
  const chunk = (offset, bytes, station = 'north') => ({
    station, contentID: id, offset, total: data.length, chunkID: sha256(bytes), bytes: bytes.toString('base64'),
  });
  const rows = [chunk(0, data.subarray(0, 99)), chunk(99, data.subarray(99))];
  const full = assembleContent(rows, id);
  assert.equal(full.complete, true);
  assert.equal(full.sha256, id);
  assert.equal(full.bytes.length, 180);

  const partial = assembleContent([chunk(0, data.subarray(0, 52)), chunk(92, data.subarray(92, 140))], id);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.missing_ranges, [[52, 92], [140, 180]]);

  const otherId = sha256(readFx('bz93-dwell.bin'));
  const southRows = [{ station: 'south', contentID: otherId, offset: 0, total: 60,
    chunkID: sha256(readFx('bz93-dwell.bin')), bytes: readFx('bz93-dwell.bin').toString('base64') }];
  const south = assembleContent(southRows, otherId);
  assert.equal(south.complete, true);
  assert.throws(() => assertNoEditionSplice([full, south]), /不同 contentID/);
});

test('旧保管签件：验签+收件人+时间窗+原件到齐；真实 checkout-proof 进程可消费', () => {
  const pub = fx('bench-archive.pub').pathname;
  const northFile = fx('north-retained.json').pathname;
  const n = verifySignedFile(northFile, pub);
  assert.equal(n.signatureOk, true);
  assert.equal(n.statement.recipient, 'north');
  const dir = new URL('../fixtures/', import.meta.url).pathname;
  const originals = verifyOriginals(n.statement, dir);
  assert.equal(originals.ok, true, originals.problems.join(';'));

  const ok = spawnSync(process.execPath, [join(ROOT, 'checkout-proof.mjs'),
    'north', northFile, pub, '10450'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /"recipient":"north"/);

  // 收件人不符：south-legacy 签给 south，却让 north 消费
  const wrong = spawnSync(process.execPath, [join(ROOT, 'checkout-proof.mjs'),
    'north', fx('south-legacy.json').pathname, pub, '10450'], { encoding: 'utf8' });
  assert.notEqual(wrong.status, 0);

  // 时间窗外
  const expired = spawnSync(process.execPath, [join(ROOT, 'checkout-proof.mjs'),
    'north', northFile, pub, '20000'], { encoding: 'utf8' });
  assert.notEqual(expired.status, 0);

  // south-replacement 原件（含 bz93-dwell.bin 等）在 fixtures 目录真实到齐
  const s = verifySignedFile(fx('south-replacement.json').pathname, pub);
  const so = verifyOriginals(s.statement, dir);
  assert.equal(so.ok, true, so.problems.join(';'));
  const sok = spawnSync(process.execPath, [join(ROOT, 'checkout-proof.mjs'),
    'south', fx('south-replacement.json').pathname, pub, '10450'], { encoding: 'utf8' });
  assert.equal(sok.status, 0, sok.stderr);
});

test('定位架裁决：仅挡板打开不能接箱；光电清旧箱+新夹具采用+尺寸朝向匹配才可 seat', () => {
  const rackProfile = readJson('rack-window.json').racks['south-L4'];
  const openOnly = { rack: 'south-L4', boot: 1, width: 380, orientation: 90, cargo: 'BZ-93', opened: true, history: [] };
  const r1 = evaluateNextBox({ probe: openOnly, model: rackProfile,
    evidence: { oldBox: 'BZ-93', request: { box: 'BX-18', orientation: 0, width_mm: 409 } } });
  assert.equal(r1.can_seat_next_box, false);
  assert.ok(r1.reasons.some(x => x.includes('old-box-still-supported')));

  const lifted = { ...openOnly, cargo: null, opened: true,
    history: [{ ref: 'lift-413', actually: 'lift', cargo: null }] };
  const r2 = evaluateNextBox({ probe: lifted, model: rackProfile, evidence: {
    oldBox: 'BZ-93', photo: { tag: 'BZ-93', decoded_tag: 'BZ-93', beam_contact: 'clear', at: 10465 },
    request: { box: 'BX-18', orientation: 0, width_mm: 409 } } });
  assert.equal(r2.can_seat_next_box, false); // 还没锁新适配器

  const adapted = { ...lifted, orientation: 0, width: 423 };
  const r3 = evaluateNextBox({ probe: adapted, model: rackProfile, evidence: {
    oldBox: 'BZ-93', photo: { decoded_tag: 'BZ-93', beam_contact: 'clear', at: 10465 },
    adapter: { orientation: 0, width_mm: 423, locked: true },
    request: { box: 'BX-18', orientation: 0, width_mm: 409 } } });
  assert.equal(r3.can_seat_next_box, true, r3.reasons.join(';'));
  assert.equal(r3.carrier_released_at_ms, 10465);

  // L7 通道只有朝向 0 且宽度区间 400..430；90° 新箱被拒
  const l7 = readJson('rack-window.json').racks['south-L7'];
  const r4 = evaluateNextBox({ probe: { cargo: null, opened: true, orientation: 0, width: 420, history: [] },
    model: l7, evidence: { photo: { decoded_tag: 'old', beam_contact: 'clear' },
      adapter: { orientation: 0, width_mm: 420, locked: true },
      request: { box: 'X', orientation: 90, width_mm: 410 } } });
  assert.equal(r4.can_seat_next_box, false);
});
