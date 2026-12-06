// Production entry point (wrangler.jsonc). The clock is the server's own: there is no override.
import { handle } from './app';

export { ZoneChannel } from './channel';

const now = (): number => Date.now();

export default {
  fetch(request, env): Promise<Response> {
    return handle(request, env, { now });
  },
} satisfies ExportedHandler<Env>;
