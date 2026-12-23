/**
 * The address of a Redis as ioredis is to get it, or an error that names the variable and
 * does not show the address: its password is in it.
 *
 * ioredis reads almost anything. Of `redis://pw#word@host` and `redis://pw/word@host` it takes
 * `pw` for the host, and says that name in the log at every try. It puts `redis://` before an
 * address without it, and shows the whole in the error if that is not valid. (svc-973-01)
 */
export function redisAddress(address: string, name: string): string {
  const url = URL.parse(address.trim());
  if (!url || !/^rediss?:$/.test(url.protocol) || !url.hostname || url.href.includes('#') || `${url.pathname}${url.search}`.includes('@') || !isDecodable(url.username) || !isDecodable(url.password)) {
    throw new Error(`${name} is not a valid Redis address. It has to be redis:// or rediss:// with a host, and special characters in its user and password have to be percent-encoded.`);
  }
  return url.href;
}

function isDecodable(text: string): boolean {
  try {
    decodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
}
