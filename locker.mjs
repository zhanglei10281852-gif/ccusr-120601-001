import { createServer } from 'node:http';

const intake = new Map();
const server = createServer(async (req, res) => {
  let value;
  if (req.method === 'GET' && req.url.startsWith('/received/')) {
    value = intake.get(req.url.slice('/received/'.length));
    if (!value) res.statusCode = 404;
  } else if (req.method === 'POST' && req.url === '/received') {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const ticket = JSON.parse(Buffer.concat(chunks));
      if (typeof ticket.id !== 'string' || !/^[a-z0-9-]{3,32}$/.test(ticket.id)
          || !Array.isArray(ticket.scope) || !ticket.scope.length || !Number.isFinite(ticket.completed)
          || !Number.isFinite(ticket.packed_at) || ticket.packed_at < ticket.completed
          || !ticket.reference) throw new Error('封箱回单字段不全');
      const serialized = JSON.stringify(ticket);
      const previous = intake.get(ticket.id);
      if (previous && previous.image !== serialized) res.statusCode = 409;
      if (!previous) intake.set(ticket.id, { at: Date.now(), image: serialized, ticket });
      value = intake.get(ticket.id);
    } catch { res.statusCode = 422; }
  } else res.statusCode = 404;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value ?? {}));
});
server.listen(Number(process.argv[2] ?? 0), '127.0.0.1', () => console.log(server.address().port));
