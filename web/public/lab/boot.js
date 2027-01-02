// The import map games get from the platform, built here from the pinned Three.js version.
const nonce = document.currentScript?.nonce;
fetch('/kits/index.json').then((r) => r.json()).then((k) => {
  const v = `/vendor/three-${k.three}`, map = document.createElement('script');
  map.type = 'importmap';
  if (nonce) map.nonce = nonce;
  map.textContent = JSON.stringify({ imports: { three: `${v}/build/three.module.js`, 'three/addons/': `${v}/examples/jsm/`, '@gcp/': '/kits/v1/' } });
  document.head.appendChild(map);
  const s = document.createElement('script');
  s.type = 'module';
  s.src = '/lab/lab.js';
  if (nonce) s.nonce = nonce;
  document.body.appendChild(s);
}).catch((e) => {
  const err = document.getElementById('err');
  if (err) err.textContent = 'Could not load the kits: ' + e.message;
});
