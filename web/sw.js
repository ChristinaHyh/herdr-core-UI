/* sw.js: keeps the page in this browser, so opening it again waits for nothing: over a slow tunnel even "has it
 * changed?" is a round trip. A new build of the server changes this file; the browser then fetches the new page
 * beside the old one, and app.js (onBuild) moves over to it. The API never passes through here. */
const BUILD = "__BUILD__", FILES = "__FILES__", LOGO = "__LOGO__";
const PAGE = `page-${BUILD}`;
self.addEventListener("install", (e) => e.waitUntil((async () => {
  const [page, files] = [await caches.open(PAGE), await caches.open("files")];
  await page.add(new Request("/", { cache: "no-cache" }));
  if (!(await files.match(LOGO))) await files.add(LOGO);
  await self.skipWaiting();
})()));
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const name of await caches.keys()) if (name !== PAGE && name !== "files") await caches.delete(name);
  // what no longer belongs to the page goes; what did not change stays
  const files = await caches.open("files");
  for (const request of await files.keys()) if (!FILES.includes(new URL(request.url).pathname)) await files.delete(request);
  await self.clients.claim();
})()));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname === "/") e.respondWith(caches.match("/", { cacheName: PAGE }).then((hit) => hit ?? fetch(e.request)));
  else if (url.pathname.startsWith("/a/")) e.respondWith((async () => {
    const files = await caches.open("files"), hit = await files.match(url.pathname);
    if (hit) return hit;
    const got = await fetch(e.request);
    if (got.ok) e.waitUntil(files.put(url.pathname, got.clone()).catch(() => {}));
    return got;
  })());
});
