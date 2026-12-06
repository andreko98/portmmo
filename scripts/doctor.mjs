// Doctor: is the local server up and is its database migrated?  node scripts/doctor.mjs [--port 8790]
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8790' } } });
const url = `http://127.0.0.1:${values.port}/api/health`;
try {
  const response = await fetch(url);
  const body = await response.json();
  console.log(`${url} -> ${response.status} ${JSON.stringify(body)}`);
  process.exit(response.ok && body.status === 'ok' ? 0 : 1);
} catch (error) {
  console.log(`${url} -> no answer (${error.cause?.code ?? error.message})`);
  process.exit(1);
}
