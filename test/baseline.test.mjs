import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';

const fixture = name => new URL('../fixtures/' + name, import.meta.url);

async function start(t, args) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const [chunk] = await once(child.stdout, 'data');
  return Number(chunk.toString().trim());
}

async function command(port, action) {
  const socket = connect(port, '127.0.0.1', () => socket.end(JSON.stringify(action) + '\n'));
  const received = [];
  for await (const chunk of socket) received.push(chunk);
  return received.length ? JSON.parse(Buffer.concat(received)) : undefined;
}

test('旧频谱帧可校验且回卷与装配变化都在数据中', () => {
  const data = readFileSync(fixture('raw-sweep.bin'));
  assert.equal(data.length % 20, 0);
  const seq = [];
  for (let offset = 0; offset < data.length; offset += 20) {
    const frame = data.subarray(offset, offset + 20);
    assert.equal(frame.readUInt16LE(0), 0xa267);
    assert.equal(frame.subarray(0, 18).reduce((a, b) => a + b, 0) % 65536, frame.readUInt16LE(18));
    seq.push(frame.readUInt16LE(4));
  }
  assert.deepEqual(seq.slice(0, 4), [65533, 65534, 65535, 0]);
  assert.equal(data.readUInt16LE(6 * 20 + 2), 8);
});

test('接收机和转台各自运行，第一次断线留下不同物理结果', { timeout: 5000 }, async t => {
  const recorder = await start(t, ['device.mjs', 'receiver']);
  const table = await start(t, ['device.mjs', 'turntable']);
  assert.equal(await command(recorder, { kind:'start', operation:'physical-83', boot:1, attenuation:10 }), undefined);
  assert.equal(await command(table, { kind:'position', operation:'physical-83', boot:1, angle:90 }), undefined);
  assert.equal((await command(recorder, { kind:'query' })).scans[0].state, 'running');
  const state = await command(table, { kind:'query' });
  assert.equal(state.boot, 2);
  assert.equal(state.latched, false);
  assert.equal((await command(table, { kind:'position', operation:'physical-83', boot:2, angle:90 })).angle, 90);
  const done = await command(recorder, { kind:'complete', operation:'physical-83', boot:1 });
  assert.deepEqual(Buffer.from(done.sample, 'base64'), readFileSync(fixture('raw-sweep.bin')));
});

test('终检位图和外库实收由各自端核对', { timeout: 5000 }, async t => {
  const legacy = spawnSync(process.execPath, ['inspection.mjs', 'fixtures/legacy-pass.json'], { encoding:'utf8' });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).covered, 3);
  const socket = await start(t, ['locker.mjs']);
  const url = 'http://127.0.0.1:' + socket + '/received';
  const ticket = { id:'floor-83', scope:[22400,22500], completed:42, packed_at:43, reference:'r7' };
  const receipt = await fetch(url, { method:'POST', body:JSON.stringify(ticket) });
  assert.equal(receipt.status, 200);
  const found = await fetch(url + '/floor-83');
  assert.deepEqual((await found.json()).ticket, ticket);
  assert.equal((await fetch(url, { method:'POST', body:JSON.stringify({...ticket, packed_at:44}) })).status, 409);
});

test('两路探头实收新点位，换接头后能查询新启动代', { timeout:5000 }, async t => {
  const left = await start(t,['probe.mjs','left']);
  const right = await start(t,['probe.mjs','right']);
  const socket = createSocket('udp4');
  t.after(() => socket.close());
  const ask = async (port, method, step) => {
    const payload = Buffer.alloc(12);
    payload.writeUInt16LE(0x302a);
    payload[2] = method;
    payload.writeUInt16LE(82,4);
    payload.writeUInt16LE(step,6);
    payload.writeUInt32LE(22525,8);
    const incoming = once(socket,'message');
    socket.send(payload,port,'127.0.0.1');
    const [value] = await incoming;
    assert.equal(value.readUInt16LE(0),0xab31);
    assert.equal(value.readUInt16LE(8),82);
    assert.equal(value.subarray(0,36).reduce((a,b) => a ^ b,0),value.readUInt16LE(36));
    return value;
  };
  assert.equal((await ask(left,1,75))[2],1);
  assert.equal((await ask(right,1,75))[2],2);
  assert.equal((await ask(left,2,8)).readUInt16LE(4),5);
  const changed = await ask(left,1,75);
  assert.equal(changed[3],8);
  assert.equal(changed.readUInt16LE(18),75);
  assert.equal((await ask(right,1,75)).readUInt16LE(4),4);
});
