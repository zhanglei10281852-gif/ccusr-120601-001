import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';

const [port = '0', storage, rackPort] = process.argv.slice(2);
const baseline = new URL('fixtures/cabinet-history.json', import.meta.url);
let state;
try { state = JSON.parse(readFileSync(storage || baseline)); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  state = JSON.parse(readFileSync(baseline));
}

function flush() {
  if (!storage) return;
  writeFileSync(storage + '.candidate', JSON.stringify(state));
  renameSync(storage + '.candidate',storage);
}

function put(deviceID, part) {
  if (!part || typeof part.code !== 'string' || !/^[a-z0-9-]{4,35}$/.test(part.code)
      || typeof part.origin_ref !== 'string' || !/^[a-f0-9]{64}$/.test(part.image_sha256)
      || !['released','isolated','rechecked'].includes(part.operation)) return [422,{ deviceID }];
  const old = state.history.find(row => row.code === part.code && row.deviceID === deviceID);
  const body = JSON.stringify(part);
  const digest = createHash('sha256').update(body).digest('hex');
  if (old) return [old.message_digest === digest ? 200 : 409,old];
  const cabinet = state.cabinets[deviceID];
  const observedImage = cabinet.box_images?.[part.box] ?? cabinet.image;
  if (observedImage !== part.image_sha256 || !cabinet.boxes.includes(part.box)) return [409,{ reason:'wrong-custody' }];
  const allowed = cabinet.sections[part.box];
  if (!Array.isArray(part.requested_khz) || !part.requested_khz.length ||
      !part.requested_khz.every(point => allowed.includes(point))) return [409,{ reason:'outside-physical-range' }];
  const row = { ...part, deviceID, message_digest:digest, confirmed:Date.now() };
  state.history.push(row);
  flush();
  return [200,row];
}

async function register(deviceID, incoming) {
  if (deviceID !== 'south' || !/^\d{1,5}$/.test(rackPort ?? '') ||
      typeof incoming.box !== 'string' || !/^[a-zA-Z0-9-]{4,35}$/.test(incoming.box) ||
      !/^[a-f0-9]{64}$/.test(incoming.image_sha256)) return [422,{}];
  const request = '127.0.0.1';
  const s = connect(Number(rackPort), request, () => s.end('{"kind":"probe"}\n'));
  let raw = '';
  for await (const bytes of s) raw += bytes.toString();
  const actualRack = JSON.parse(raw);
  const seated = actualRack.history.find(row => row.ref === incoming.rack_receipt && row.actually === 'seat'
                                               && row.cargo === incoming.box);
  if (actualRack.cargo !== incoming.box || !seated) return [409,{reason:'site-has-not-seated-box'}];
  const cabinet = state.cabinets[deviceID];
  if (!Array.isArray(incoming.frequencies) || !incoming.frequencies.length ||
      !incoming.frequencies.every(value => Number.isInteger(value) && value >= 20000)) return [422,{}];
  if (cabinet.sections[incoming.box]) return [409,{reason:'box-already-registered'}];
  cabinet.boxes.push(incoming.box);
  cabinet.sections[incoming.box] = incoming.frequencies;
  cabinet.box_images ??= {};
  cabinet.box_images[incoming.box] = incoming.image_sha256;
  flush();
  return [200,{rack:actualRack.rack,box:incoming.box,registered:seated.ref,scope:incoming.frequencies}];
}

const server = createServer(async (req,res) => {
  const [,entry,deviceID,operation] = req.url.split('/');
  let value = {};
  try {
    if (entry !== 'cabinet' || !state.cabinets[deviceID]) res.statusCode = 404;
    else if (req.method === 'GET') {
      value = { actual:state.cabinets[deviceID], audit:state.history.filter(row => row.deviceID === deviceID) };
    } else if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks));
      [res.statusCode,value] = operation === 'register' ? await register(deviceID,data) : put(deviceID,data);
    } else res.statusCode = 405;
  } catch { res.statusCode = 422; }
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify(value));
});
server.listen(Number(port),'127.0.0.1',() => console.log(server.address().port));
