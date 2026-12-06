import { createServer } from 'node:net';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const [rackName, port='0', path] = process.argv.slice(2);
const profile = JSON.parse(readFileSync(new URL('fixtures/rack-window.json',import.meta.url)));
const model = profile.racks[rackName];
if (!model || !path) throw new Error('请选择实体架和当地盘');
let state = {rack:rackName,boot:1,width:model.initial_width_mm,orientation:model.orientation,
             cargo:model.initial_box,opened:false,history:[] };
try {
  state = JSON.parse(readFileSync(path));
  if (state.rack !== rackName) throw new Error('所持盘的架号不符');
  state.boot += 1;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
function save() {
  writeFileSync(path+'.temp',JSON.stringify(state));
  renameSync(path+'.temp',path);
}
function act(op) {
  if (op.kind === 'probe') return state;
  if (typeof op.ref !== 'string' || op.boot !== state.boot) return {wrong_boot:state.boot};
  const former = state.history.find(row => row.ref === op.ref);
  if (former) return former;
  if (op.kind === 'open') state.opened = true;
  else if (op.kind === 'lift' && state.opened && state.cargo === op.box && op.beam_contact === 'clear') state.cargo = null;
  else if (op.kind === 'lock-adapter' && state.cargo === null && model.axes.includes(op.orientation)
           && Number.isInteger(op.width) && op.width >= model.min_width_mm && op.width <= model.max_width_mm) {
    state.orientation = op.orientation;
    state.width = op.width;
  } else if (op.kind === 'seat' && state.opened && state.cargo === null && Number.isFinite(op.width) &&
             op.width > 0 && op.width <= state.width && op.orientation === state.orientation &&
             typeof op.box === 'string') state.cargo = op.box;
  else return {rejected:'physical-state',rack:rackName,currently_held:state.cargo,open:state.opened};
  const fact = {ref:op.ref,actually:op.kind,rack:rackName,boot:state.boot,orientation:state.orientation,
                width:state.width,cargo:state.cargo,opened:state.opened};
  state.history.push(fact);
  save();
  return fact;
}
const server = createServer(socket => {
  socket.setEncoding('utf8');
  let input = '';
  socket.on('data',piece => {
    input += piece;
    if (input.length > 8192) {socket.destroy();return;}
    if (!input.includes('\n')) return;
    let value;
    try {value=act(JSON.parse(input.split('\n',1)[0]));}
    catch {value={invalid:true};}
    socket.end(JSON.stringify(value)+'\n');
  });
});
save();
server.listen(Number(port),'127.0.0.1',()=>console.log(server.address().port));
