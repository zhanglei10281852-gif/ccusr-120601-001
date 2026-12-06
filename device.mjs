import { createServer } from 'node:net';
import { readFileSync } from 'node:fs';

const [role, port='0'] = process.argv.slice(2);
if (!['receiver', 'turntable'].includes(role)) throw new Error('请选择接收机或转台');
const trace = role === 'receiver' ? readFileSync(new URL('fixtures/raw-sweep.bin', import.meta.url)) : null;
let boot = 1;
let first = true;
let angle = null;
const scans = new Map();

function processCommand(message) {
  const { kind, operation, boot: expected } = message;
  if (kind === 'query') {
    return { device: role, boot, angle, latched: angle !== null, scans: [...scans.values()] };
  }
  if (expected !== boot || typeof operation !== 'string' || operation.length === 0) {
    return { status: 'old-or-invalid', boot };
  }
  if (role === 'turntable' && kind === 'position' && [0, 45, 90, 135].includes(message.angle)) {
    if (first) {
      first = false;
      boot += 1;
      angle = null;
      return undefined;
    }
    angle = message.angle;
    return { status: 'positioned', boot, operation, angle, latched: true };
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
  if (kind === 'complete' && scans.has(operation)) {
    const scan = scans.get(operation);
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
