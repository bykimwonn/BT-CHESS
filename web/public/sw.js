const CACHE='unichess-shell-v1';
const SHELL=['/','/manifest.webmanifest','/app-icon.svg','/favicon.svg','/favicon.ico','/favicon-32.png','/brand-mark.png','/apple-touch-icon.png','/icon-192.png','/icon-512.png','/icon-512-maskable.png','/theme-boot.js'];
const BRAND_ASSET=/^\/(app-icon\.svg|favicon\.(svg|ico|png)|brand-mark\.png|apple-touch-icon\.png|icon-\d+(-maskable)?\.png|og-image\.png)$/;
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET') return;
  const url=new URL(request.url);
  if(url.origin!==self.location.origin||url.pathname.startsWith('/api/')||url.pathname.startsWith('/socket.io/')) return;
  if(request.mode==='navigate'){
    event.respondWith(fetch(request).then(response=>{if(response.ok){const copy=response.clone();void caches.open(CACHE).then(cache=>cache.put('/',copy));}return response;}).catch(async()=> (await caches.match(request))||(await caches.match('/'))));
    return;
  }
  if(url.pathname.startsWith('/assets/')||url.pathname.startsWith('/pieces/')||BRAND_ASSET.test(url.pathname)){
    event.respondWith(caches.match(request).then(cached=>cached||fetch(request).then(response=>{if(response.ok){const copy=response.clone();void caches.open(CACHE).then(cache=>cache.put(request,copy));}return response;})));
  }
});
