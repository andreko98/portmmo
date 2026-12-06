import { DurableObject } from 'cloudflare:workers';

/** One channel of one zone: presence and emotes. Filled in with the channel feature. */
export class ZoneChannel extends DurableObject<Env> {
  override fetch(): Response {
    return new Response('not implemented', { status: 501 });
  }
}
