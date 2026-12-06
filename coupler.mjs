import { createServer } from 'node:net';
import { crc32 } from 'node:zlib';

const site=process.argv[3]??'left';
if(!['left','right'].includes(site))throw new Error('需要指定独立校准台');
let boot=site==='left'?9:15;
let route=4;
const server=createServer(socket=>{
  let rx=Buffer.alloc(0);
  socket.on('data',bytes=>{
    rx=Buffer.concat([rx,bytes]);
    if(rx.length<12)return;
    if(rx.readUInt16LE(0)!==0x4a76){socket.end();return;}
    const mode=rx[2], source=rx[3], frequency=rx.readUInt32LE(6), millivolts=rx.readUInt16LE(10);
    if(mode===5&&[4,9].includes(source)){route=source;boot+=1;}
    if(mode===1&&(![1,2].includes(source)||!millivolts||frequency<1000)){socket.end();return;}
    if(![1,5].includes(mode)){socket.end();return;}
    const w = route===4 ? [[1,0.22],[0.28,0.95]] : [[0.83,0.66],[0.66,0.64]];
    const idx=Math.max(0,Math.min(1,source-1));
    const out=Buffer.alloc(22);
    out.writeUInt16LE(0x764a,0);
    out[2]=mode;out[3]=route;
    out.writeUInt16LE(boot,4);
    out.writeUInt16LE(rx.readUInt16LE(4),6);
    out.writeUInt32LE(frequency,8);
    for(let ch=0;ch<2;ch++)out.writeInt16LE(Math.round(w[ch][idx]*millivolts),12+ch*2);
    out.writeUInt16LE(millivolts,16);
    out.writeUInt32LE(crc32(out.subarray(0,18)),18);
    socket.end(out);
  });
});
server.listen(Number(process.argv[2]||0),'127.0.0.1',()=>console.log(server.address().port));
