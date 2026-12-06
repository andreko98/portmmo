// Development entry point (wrangler.dev.jsonc, `npm run launch`). Never deployed. Adds a clock that
// can be moved forward per character, so a 2 h idle session can be tested in seconds.
import { handle } from './app';

export { ZoneChannel } from './channel';

const offsets = new Map<string, number>();
const now = (guestId: string): number => Date.now() + (offsets.get(guestId) ?? 0);

export default {
  fetch(request, env): Promise<Response> {
    return handle(request, env, { now });
  },
} satisfies ExportedHandler<Env>;
