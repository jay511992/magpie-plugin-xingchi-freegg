// The host loads the real plugin unchanged. Only its network transport is
// redirected to the local fixture; any unrecognised destination is rejected.
const origin = new URL(process.env.MAGPIE_FIXTURE_ORIGIN);
if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') {
  throw new Error('The fixture must listen on loopback HTTP');
}
const allowed = new Set([
  'https://api.xingchiapi.com', 'https://xingchiapi.com',
  'https://ai.chatflowsai.com', 'https://sub.omniai.cc',
  'https://apifuli.com', 'https://apikey.casa',
  'https://gogo.aiqingxiang.xyz', 'https://openminds.one',
  'https://freegg.app', 'https://a.12300.top', 'https://jarvisai.to',
  'https://api.12zx.net',
]);
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const source = new URL(request.url);
  if (!allowed.has(source.origin)) {
    throw new Error(`External access is disabled during fixture tests: ${source.origin}`);
  }
  const headers = new Headers(request.headers);
  headers.set('x-magpie-fixture-origin', source.origin);
  const local = new URL(origin);
  local.pathname = source.pathname;
  local.search = source.search;
  return nativeFetch(new Request(local, request), { headers, redirect: 'error' });
};
