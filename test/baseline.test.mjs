import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { mkdtemp, rm, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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

test('两个外库独立识别实际保管的频点和旧来件', { timeout:5000 }, async t => {
  const port = await start(t,['cabinet-return.mjs']);
  const url = 'http://127.0.0.1:' + port + '/cabinet/';
  const digest = createHash('sha256').update(readFileSync(fixture('physical-cabinet-card.txt'))).digest('hex');
  const ticket = { code:'tag-882',origin_ref:'prior-bz-89',operation:'isolated',box:'BZ-89',
                   image_sha256:digest,requested_khz:[22600] };
  const send = id => fetch(url+id,{method:'POST',body:JSON.stringify(ticket)});
  assert.equal((await send('west')).status,409);
  assert.equal((await send('east')).status,200);
  assert.equal((await (await fetch(url+'west')).json()).audit[0].operation,'released');
  assert.equal((await (await fetch(url+'east')).json()).audit[0].requested_khz[0],22600);
});

test('周转柜重开只保留自己的完整盘记录', { timeout:5000 }, async t => {
  const area = await mkdtemp(join(tmpdir(),'emc-baseline-'));
  t.after(() => rm(area,{recursive:true,force:true}));
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const data = readFileSync(fixture('raw-sweep.bin'));
  const id = digest(data);
  const disk = join(area,'north.jsonl');
  const store = await start(t,['spool.mjs','north','0',disk]);
  const post = (port, body, offset) => fetch('http://127.0.0.1:'+port+'/disk/'+id,{
    method:'POST', body, headers:{'x-raw-offset':String(offset),'x-raw-total':String(data.length),
                                 'x-fragment-sha256':digest(body)}
  });
  assert.equal((await post(store,data.subarray(0,99),0)).status,200);
  await appendFile(disk,'{"station":"north"');
  const restored = await start(t,['spool.mjs','north','0',disk]);
  assert.equal((await post(restored,data.subarray(99),99)).status,200);
  const response = await fetch('http://127.0.0.1:'+restored+'/disk/'+id);
  assert.deepEqual((await response.json()).fragments.map(row=>row.offset),[0,99]);
  const separate = await start(t,['spool.mjs','south','0',disk]);
  const foreign = await fetch('http://127.0.0.1:'+separate+'/disk/'+id);
  assert.deepEqual((await foreign.json()).fragments,[]);
});

test('换出货架先有实体离开，重新安装后才接续新箱', { timeout:5000 }, async t => {
  const area = await mkdtemp(join(tmpdir(),'emc-rack-'));
  t.after(() => rm(area,{recursive:true,force:true}));
  const disk = join(area,'r.json');
  const first = await start(t,['rack.mjs','south-L4','0',disk]);
  const cabinet = await start(t,['cabinet-return.mjs','0',join(area,'cabinet.json'),String(first)]);
  const service = 'http://127.0.0.1:'+cabinet+'/cabinet/south';
  const card = createHash('sha256').update(readFileSync(fixture('third-cabinet-card.txt'))).digest('hex');
  const registration = { box:'BX-18',image_sha256:card,rack_receipt:'seat-537',frequencies:[29925,30000,30075,30150] };
  const post = (uri, body) => fetch(uri,{method:'POST',body:JSON.stringify(body)});
  assert.equal((await post(service+'/register',registration)).status,409);
  assert.equal((await command(first,{kind:'open',boot:1,ref:'mech-414'})).cargo,'BZ-93');
  const lock = {kind:'lock-adapter',ref:'lock-083',orientation:0,width:423};
  assert.equal((await command(first,{...lock,boot:1})).rejected,'physical-state');
  assert.equal((await command(first,{kind:'lift',boot:1,ref:'lift-413',box:'BZ-93',beam_contact:'clear'})).cargo,null);
  const restored = await start(t,['rack.mjs','south-L4','0',disk]);
  assert.equal((await command(restored,{...lock,boot:1})).wrong_boot,2);
  assert.equal((await command(restored,{...lock,boot:2})).orientation,0);
  const seat = {kind:'seat',boot:2,ref:'seat-537',orientation:0,width:409,box:'BX-18'};
  assert.equal((await command(restored,seat)).cargo,'BX-18');
  const adopted = await start(t,['cabinet-return.mjs','0',join(area,'cabinet.json'),String(restored)]);
  const nextDesk = 'http://127.0.0.1:'+adopted+'/cabinet/south';
  assert.equal((await post(nextDesk+'/register',registration)).status,200);
  assert.equal((await post(nextDesk,{code:'ticket-91',operation:'released',box:'BX-18',requested_khz:[30000],
                                    origin_ref:'new-dwell-90',image_sha256:card})).status,200);
});

test('换接后两路校验采用本机新线路与独立注入', {timeout:5000},async t=>{
  const port=await start(t,['coupler.mjs']);
  const ask=async(mode,source)=>{
    const data=Buffer.alloc(12);
    data.writeUInt16LE(0x4a76);
    data[2]=mode;data[3]=source;
    data.writeUInt16LE(144,4);
    data.writeUInt32LE(29925,6);
    data.writeUInt16LE(100,10);
    const output=[];
    const socket=connect(port,'127.0.0.1',()=>socket.end(data));
    for await(const bytes of socket) output.push(bytes);
    const response=Buffer.concat(output);
    assert.equal(response.readUInt32LE(18),crc32(response.subarray(0,18)));
    return response;
  };
  assert.deepEqual((await ask(1,1)).subarray(12,16),Buffer.from([100,0,28,0]));
  const installed=await ask(5,9);
  assert.equal(installed.readUInt16LE(4),10);
  assert.deepEqual((await ask(1,1)).subarray(12,16),Buffer.from([83,0,66,0]));
  assert.deepEqual((await ask(1,2)).subarray(12,16),Buffer.from([66,0,64,0]));
  const west = await start(t,['cabinet-return.mjs']);
  const service = 'http://127.0.0.1:'+west+'/cabinet/west';
  const digest = createHash('sha256').update(readFileSync(fixture('d2-cabinet-card.txt'))).digest('hex');
  const receipt = {code:'d2-recv-17',box:'BX-cavity-D2',operation:'rechecked',origin_ref:'stable-screen-d5',
                   image_sha256:digest,requested_khz:[30000]};
  assert.equal((await fetch(service,{method:'POST',body:JSON.stringify(receipt)})).status,200);
  const other = {...receipt,code:'d2-recv-18',requested_khz:[29925]};
  assert.equal((await fetch(service,{method:'POST',body:JSON.stringify(other)})).status,409);
});
