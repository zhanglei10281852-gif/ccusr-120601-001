// 测试用 TCP 故障代理：夹在工位客户端与设备之间。
// 可按命令内容武装“下一条匹配连接丢弃回包”，模拟命令已入设备本地队列、
// 回包途中网络掉线；设备侧状态不受影响，可回查 query 对账。
import { createServer, connect } from 'node:net';

export function startFaultProxy({ upstreamPort } = {}) {
  let armedMatcher = null;   // 一次性匹配器：命中某条客户端连接后解除武装
  let droppedConnections = 0;
  let droppedCommands = [];
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect(Number(upstreamPort), '127.0.0.1');
    let wantDrop = false;
    let commandText = '';
    let clientClosed = false;
    client.on('error', () => { clientClosed = true; });
    upstream.on('error', () => client.destroy());

    client.on('data', (chunk) => {
      commandText += chunk.toString('utf8');
      if (armedMatcher && armedMatcher(commandText)) {
        wantDrop = true;
        droppedConnections += 1;
        droppedCommands.push(commandText.slice(0, 200));
        armedMatcher = null;
      }
      if (!upstream.destroyed) upstream.write(chunk);
    });

    upstream.on('data', (chunk) => {
      if (wantDrop) {
        // 设备已经处理并生成回包；在代理处丢弃回包并断开两端。
        client.destroy();
        upstream.destroy();
        return;
      }
      if (!clientClosed && !client.destroyed) client.write(chunk);
    });

    upstream.on('end', () => client.end());
    client.on('end', () => upstream.end());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        // 武装一次：下一条命令文本匹配 matcher 的连接，其回包被丢弃。
        armOnce(matcher) { armedMatcher = matcher; },
        // 便捷：丢弃下一条 dwell 命令的回包。
        armDropNextDwell() { armedMatcher = text => text.includes('"kind":"dwell"'); },
        stats() { return { droppedConnections, droppedCommands }; },
        async close() { await new Promise(r => server.close(r)); },
      });
    });
  });
}
