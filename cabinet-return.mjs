import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [port = '0', storage] = process.argv.slice(2);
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
  const old = state.history.find(row => row.code === part.code);
  const body = JSON.stringify(part);
  const digest = createHash('sha256').update(body).digest('hex');
  if (old) return [old.message_digest === digest ? 200 : 409,old];
  const cabinet = state.cabinets[deviceID];
  if (cabinet.image !== part.image_sha256 || !cabinet.boxes.includes(part.box)) return [409,{ reason:'wrong-custody' }];
  const allowed = cabinet.sections[part.box];
  if (!Array.isArray(part.requested_khz) || !part.requested_khz.length ||
      !part.requested_khz.every(point => allowed.includes(point))) return [409,{ reason:'outside-physical-range' }];
  const row = { ...part, deviceID, message_digest:digest, confirmed:Date.now() };
  state.history.push(row);
  flush();
  return [200,row];
}

const server = createServer(async (req,res) => {
  const [,entry,deviceID] = req.url.split('/');
  let value = {};
  try {
    if (entry !== 'cabinet' || !state.cabinets[deviceID]) res.statusCode = 404;
    else if (req.method === 'GET') {
      value = { actual:state.cabinets[deviceID], audit:state.history.filter(row => row.deviceID === deviceID) };
    } else if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      [res.statusCode,value] = put(deviceID,JSON.parse(Buffer.concat(chunks)));
    } else res.statusCode = 405;
  } catch { res.statusCode = 422; }
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify(value));
});
server.listen(Number(port),'127.0.0.1',() => console.log(server.address().port));
