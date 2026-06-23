import type { Env } from "../env";

export function proxyAvailable(env: Env): boolean {
  return Boolean(
    env.WEBSHARE_PROXY_HOST &&
      env.WEBSHARE_PROXY_PORT &&
      env.WEBSHARE_USERNAME &&
      env.WEBSHARE_PASSWORD
  );
}
