import { createServer } from 'node:net';
import { readFileSync } from 'node:fs';

const [role, port='0'] = process.argv.slice(2);
if (!['receiver', 'turntable'].includes(role)) throw new Error('请选择接收机或转台');
const trace = role === 'receiver' ? readFileSync(new URL('fixtures/raw-sweep.bin', import.meta.url)) : null;
let boot = 1;
let first = true;
let angle = null;
let fixture = null;
const scans = new Map();

function processCommand(message) {
  const { kind, operation, boot: expected } = message;
  if (kind === 'query') {
    return { device:role, boot, angle, fixture, latched:angle !== null, scans:[...scans.values()] };
  }
  if (expected !== boot || typeof operation !== 'string' || operation.length === 0) {
    return { status: 'old-or-invalid', boot };
  }
  if (role === 'turntable' && kind === 'position' && [0, 45, 90, 135].includes(message.angle)) {
    if (first) {
      first = false;
      boot += 1;
      angle = null;
      fixture = null;
      return undefined;
    }
    angle = message.angle;
    fixture = typeof message.fixture === 'string' ? message.fixture : null;
    return { status:'positioned', boot, operation, angle, fixture, latched:true };
  }
  if (role !== 'receiver') return { status: 'unsupported' };
  if (kind === 'start' && [0, 10, 20].includes(message.attenuation)) {
    if (scans.has(operation)) return scans.get(operation);
    const scan = { operation, state: 'running', attenuation: message.attenuation, started: Date.now() };
    scans.set(operation, scan);
    if (first) {
      first = false;
      return undefined;
    }
    return scan;
  }
  if (kind === 'dwell') {
    const {first_kHz:firstHz, step_kHz:step, points, angle:axis, fixture:coupler, at_ms:began, hold_ms:hold} = message;
    const validGrid = [firstHz,step,points,began,hold].every(Number.isSafeInteger) &&
                      firstHz >= 20_000 && [25,50,75,100].includes(step) &&
                      points >= 2 && points <= 16 && hold >= points * 5;
    if (!validGrid || ![0,45,90,135].includes(axis) || typeof coupler !== 'string' || !coupler ||
        typeof message.reference !== 'string' || !message.reference || ![0,10,20].includes(message.attenuation)) {
      return {status:'unsupported'};
    }
    if (scans.has(operation)) return scans.get(operation);
    const record = {operation, state:'running', mode:'dwell', first_kHz:firstHz, step_kHz:step, points,
                    angle:axis, fixture:coupler, reference:message.reference, attenuation:message.attenuation,
                    started:began, due:began+hold};
    scans.set(operation,record);
    return record;
  }
  if (kind === 'complete' && scans.has(operation)) {
    const scan = scans.get(operation);
    if (scan.mode === 'dwell') {
      if (!Number.isFinite(message.at_ms) || message.at_ms < scan.due) return {status:'still-running',due:scan.due};
      if (!scan.completed) Object.assign(scan,{state:'completed',completed:message.at_ms});
      const samples = [];
      for (let offset = 0; offset < scan.points; offset += 2) {
        const centi_dbuV = Array.from({length:Math.min(2,scan.points-offset)},(_,point) => {
          const khz = scan.first_kHz + (offset + point) * scan.step_kHz;
          return Math.round(-4300 + Math.cos((khz + scan.angle) / 21) * 640 + scan.attenuation * 3);
        });
        samples.push({operation, boot, offset, count:scan.points, fixture:scan.fixture, position:scan.angle,
                      reference:scan.reference, start:scan.first_kHz, spacing_kHz:scan.step_kHz, centi_dbuV});
      }
      return {record:scan,samples};
    }
    if (!scan.completed) Object.assign(scan, { state: 'completed', completed: Date.now() });
    return { ...scan, sample: trace.toString('base64') };
  }
  return { status: 'unsupported' };
}

const server = createServer(socket => {
  socket.setEncoding('utf8');
  let input = '';
  socket.on('data', chunk => {
    input += chunk;
    if (input.length > 8192) return socket.destroy();
    if (!input.includes('\n')) return;
    let response;
    try { response = processCommand(JSON.parse(input.split('\n', 1)[0])); }
    catch { response = { status: 'malformed' }; }
    socket.end(response ? JSON.stringify(response) + '\n' : undefined);
  });
});
server.listen(Number(port), '127.0.0.1', () => console.log(server.address().port));
