const CACHE='unichess-shell-v3';
const SHELL=['/offline.html','/manifest.webmanifest','/app-icon.svg','/favicon.svg','/favicon.ico','/favicon-32.png','/brand-mark.png','/apple-touch-icon.png','/icon-192.png','/icon-512.png','/icon-512-maskable.png','/theme-boot.js'];
const BRAND_ASSET=/^\/(app-icon\.svg|favicon\.(svg|ico|png)|brand-mark\.png|apple-touch-icon\.png|icon-\d+(-maskable)?\.png|og-image\.png)$/;
const SCRIPT_ASSET=/^\/assets\/.*\.js$/;
const isUsableScript=response=>response?.ok&&/(java|ecma)script/i.test(response.headers.get('content-type')||'')&&!/text\/html/i.test(response.headers.get('content-type')||'');
// Deliberately no skipWaiting(): a new worker stays in "waiting" and only takes
// over on the next normal navigation (every tab closed). Nothing here may call
// location.reload() on controllerchange or tab resume — swapping the controller
// mid-game is how a player returning from another app used to lose their board.
// Documents are never cached and hashed JS is network-first, so the waiting
// worker cannot pin the app to stale code in the meantime.
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL))));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith('unichess-shell-')&&key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET') return;
  const url=new URL(request.url);
  if(url.origin!==self.location.origin||url.pathname.startsWith('/api/')||url.pathname.startsWith('/socket.io/')) return;
  if(request.mode==='navigate'){
    // Documents are never cached. A cached index.html names chunk hashes from
    // the deployment that produced it, and once that deployment is replaced the
    // browser gets a 200 text/html answer for those chunks, refuses to execute
    // them, and the splash never hands over. Offline gets a static page that
    // references no build output at all.
    event.respondWith(fetch(request).catch(async()=>{
      const offline=await caches.match('/offline.html');
      if(offline) return offline;
      return new Response('You are offline. Reconnect and reload UniChess.',
        {status:503,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
    }));
    return;
  }
  if(SCRIPT_ASSET.test(url.pathname)){
    // Check the network first for hashed JS. A deployment fallback page (often
    // a 200 text/html response) must never be returned as a cached JavaScript
    // chunk. Keep a verified cached script only for actual offline failures.
    event.respondWith(fetch(request).then(async response=>{
      if(!isUsableScript(response)) return response;
      const copy=response.clone();
      void caches.open(CACHE).then(cache=>cache.put(request,copy));
      return response;
    }).catch(async()=>{
      const cached=await caches.match(request);
      if(isUsableScript(cached)) return cached;
      return new Response('JavaScript asset unavailable while offline.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
    }));
    return;
  }
  if(url.pathname.startsWith('/assets/')||url.pathname.startsWith('/pieces/')||BRAND_ASSET.test(url.pathname)){
    event.respondWith(caches.match(request).then(cached=>cached||fetch(request).then(response=>{
      if(response.ok&&!/text\/html/i.test(response.headers.get('content-type')||'')){
        const copy=response.clone();
        void caches.open(CACHE).then(cache=>cache.put(request,copy));
      }
      return response;
    })));
  }
});
