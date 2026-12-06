// Secrets are not in wrangler.jsonc, so `wrangler types` cannot see them.
declare namespace Cloudflare {
  interface Env {
    /** Secret. Space-separated `kid:secret` pairs; the first signs new cookies, all verify. */
    SESSION_KEYS?: string;
  }
}
