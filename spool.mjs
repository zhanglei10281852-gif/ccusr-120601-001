import { createServer } from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [station, port, path] = process.argv.slice(2);
if (!['north', 'south'].includes(station) || !path) throw new Error('请从当地柜的地址与磁盘文件启动');
let records = [];
let dirtyTail = false;
try {
  const native = readFileSync(path,'utf8');
  dirtyTail = Boolean(native) && !native.endsWith('\n');
  for (const line of native.slice(0,native.lastIndexOf('\n')+1).split('\n')) {
    try { records.push(JSON.parse(line)); }
    catch { continue; }
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const digestOf = value => createHash('sha256').update(value).digest('hex');
const item = /^[0-9a-f]{64}$/;
const server = createServer(async (request,response) => {
  const [, functionName, contentID] = request.url.split('/');
  let value = {};
  try {
    if (functionName !== 'disk' || !item.test(contentID)) {
      response.statusCode = 404;
    } else if (request.method === 'POST') {
      const offset = Number(request.headers['x-raw-offset']);
      const total = Number(request.headers['x-raw-total']);
      const chunkID = request.headers['x-fragment-sha256'];
      const buffers = [];
      for await (const data of request) buffers.push(data);
      const chunk = Buffer.concat(buffers);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 ||
          chunk.length === 0 || chunk.length + offset > total || total > 1048576 ||
          typeof chunkID !== 'string' || digestOf(chunk) !== chunkID) {
        response.statusCode = 422;
      } else {
        const loaded = records.find(row => row.contentID === contentID && row.offset === offset && row.total === total
                                    && row.chunkID === chunkID && row.station === station);
        if (loaded) value = {station,chunkID,offset,status:'stored'};
        else {
          const row = {station,contentID,offset,total,chunkID,bytes:chunk.toString('base64')};
          appendFileSync(path,(dirtyTail ? '!\n' : '') + JSON.stringify(row)+'\n');
          dirtyTail = false;
          records.push(row);
          value = {station,chunkID,offset,status:'stored'};
        }
      }
    } else if (request.method === 'GET') {
      value = {station,contentID,fragments:records.filter(row => row.contentID === contentID && row.station === station)};
    } else response.statusCode = 405;
  } catch { response.statusCode = 422; }
  response.setHeader('content-type','application/json');
  response.end(JSON.stringify(value));
});
server.listen(Number(port || 0), '127.0.0.1', () => console.log(server.address().port));
