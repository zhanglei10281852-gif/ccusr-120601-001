import { createSocket } from 'node:dgram';

const side = process.argv[2];
if (!['left', 'right'].includes(side)) throw new Error('请选择实际探头');
let boot = 4;
let sequence = 0;
let connector = 7;
const socket = createSocket('udp4');

socket.on('message', (data, sender) => {
  if (data.length !== 12 || data.readUInt16LE(0) !== 0x302a) return;
  const command = data[2];
  const request = data.readUInt16LE(4);
  const step = data.readUInt16LE(6);
  const base = data.readUInt32LE(8);
  if (command === 3) {
    const mark = Buffer.alloc(14);
    mark.writeUInt16LE(0xc473);
    mark[2] = side === 'left' ? 1 : 2;
    mark[3] = connector;
    mark.writeUInt16LE(boot,4);
    mark.writeUInt16LE(request,6);
    mark.writeUInt32LE(Math.floor(performance.now()),8);
    mark.writeUInt16LE(mark.subarray(0,12).reduce((a,b) => a ^ b,0),12);
    socket.send(mark, sender.port, sender.address);
    return;
  }
  if (command === 2) {
    if (step !== 7 && step !== 8) return;
    boot += 1;
    sequence = 0;
    connector = step;
  } else if (command !== 1 || step < 25 || step > 500 || base < 20000 || base > 40000) return;
  const response = Buffer.alloc(38);
  response.writeUInt16LE(0xab31);
  response[2] = side === 'left' ? 1 : 2;
  response[3] = connector;
  response.writeUInt16LE(boot, 4);
  response.writeUInt16LE(sequence++, 6);
  response.writeUInt16LE(request, 8);
  response.writeUInt32LE(Math.floor(performance.now()), 10);
  response.writeUInt32LE(base, 14);
  response.writeUInt16LE(step, 18);
  for (let index = 0; index < 4; index += 1) {
    const hz = base + index * step;
    const signal = Math.round(650 * Math.cos(hz / 83) + 140 * Math.sin(hz / 53));
    response.writeInt16LE(signal + (side === 'left' ? 70 : -65), 20 + index * 4);
    response.writeInt16LE(Math.round(120 * Math.sin(hz / 57)) * (side === 'left' ? 1 : -1), 22 + index * 4);
  }
  response.writeUInt16LE(response.subarray(0,36).reduce((a,b) => a ^ b, 0), 36);
  socket.send(response, sender.port, sender.address);
});
socket.bind(Number(process.argv[3] ?? 0), '127.0.0.1', () => console.log(socket.address().port));
