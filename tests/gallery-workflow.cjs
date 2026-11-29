const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function app() {
  const data = new Map();
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(require.resolve('../migrations/0001_gallery_records.sql'), 'utf8'));
  const database = { prepare(sql) {
    const stmt = sqlite.prepare(sql);
    let args = [];
    return { bind(...values) { args = values; return this; },
      async first() { return stmt.get(...args) || null; },
      async run() { return stmt.run(...args); },
      async all() { return { results: stmt.all(...args) }; } };
  }};
  const kv = {
    async get(key, type) { const value = data.get(key); return value == null ? null : type === 'json' ? JSON.parse(value) : value; },
    async put(key, value) { data.set(key, value); }, async delete(key) { data.delete(key); },
  };
  const tasks = [];
  const context = vm.createContext({ crypto: webcrypto, Request, Response, Headers, URL, URLSearchParams, AbortController, TextEncoder, TextDecoder, btoa, atob, console, setTimeout, clearTimeout, fetch: () => { throw Error('Unexpected external request'); } });
  const source = fs.readFileSync(require.resolve('../worker.js'), 'utf8').replace('export default {', 'globalThis.worker = {');
  vm.runInContext(source + '\nglobalThis.helpers = {readKvJson, writeKvJson, deleteGalleryRecord, savePrivateGallery, changeGalleryFavorites, calculateSelectionPricing, claimAsaasIntent, saveClientPassword, saveUserPassword, sendDueReviewRequests, sendLikeDigest, loadAlbumData};', context);
  const env = { LIKES_KV: kv, GALLERY_DB: database, ADMIN_KEY: 'local-test-key' };
  const seed = (key, value) => data.set(key, JSON.stringify(value));
  const request = (path, body, token = 'local-test-key') => context.worker.fetch(new Request('https://example.test' + path, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : {body: JSON.stringify(body)}) }), env, {waitUntil(p) { tasks.push(p); }});
  seed('private_gallery:g', {id:'g', slug:'race', clientId:'c', title:'Race', selectionLimit:15, extraPhotoPriceCents:1000, status:'selection'});
  seed('private_gallery_slug:race','g');
  seed('private_client:c', {id:'c', name:'Client', email:'client@example.test'});
  seed('private_gallery_images:g', ['a','b','c'].map(public_id => ({public_id, phase:'selection', url:'https://example.test/'+public_id})));
  seed('private_gallery_selection:g', ['a']);
  seed('client_session:client-token', { email:'client@example.test', expiresAt:Date.now()+100000 });
  // Marks a browser as an already authorized admin device (login skips the e-mail step).
  const trustDevice = (email, deviceId = TRUSTED_DEVICE) => sqlite.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('admin_devices:' + email, JSON.stringify([{ hash: createHash('sha256').update('admin-device:' + deviceId).digest('hex'), approvedAt: new Date().toISOString() }]));
  return { ...context.helpers, env, seed, data, request, tasks, context, sqlite, trustDevice };
}

const TRUSTED_DEVICE = 'a'.repeat(64);

test('D1 imports once, keeps fresh writes despite stale KV, and tombstones prevent resurrection', async () => {
  const a = app();
  assert.equal((await a.readKvJson(a.env,'private_gallery:g',null)).selectionLimit,15);
  await a.savePrivateGallery(a.env, {id:'g',selectionLimit:0,subtitle:'',message:''});
  assert.equal((await a.readKvJson(a.env,'private_gallery:g',null)).selectionLimit,0);
  assert.equal(JSON.parse(a.data.get('private_gallery:g')).selectionLimit,15);
  await a.deleteGalleryRecord(a.env,'private_gallery:g');
  a.seed('private_gallery:g',{id:'g',selectionLimit:15});
  assert.equal(await a.readKvJson(a.env,'private_gallery:g',null),null);
});

test('zero means all photos priced; reopening and changing quota preserve favorites', async () => {
  const a = app();
  await a.writeKvJson(a.env,'private_gallery:g',{id:'g',slug:'race',status:'editing',selectionLimit:15,selectionCompletedAt:'2026-09-01',extraPhotoPriceCents:1000});
  const gallery = await a.savePrivateGallery(a.env,{id:'g',status:'selection',selectionLimit:0});
  assert.equal(gallery.selectionLimit,0);
  assert.deepEqual(Array.from(await a.readKvJson(a.env,'private_gallery_selection:g',[])),['a']);
  const price = a.calculateSelectionPricing(gallery,[{public_id:'a'},{public_id:'b'}],['a','b']);
  assert.equal(price.totalCents,2000); assert.equal(price.requiresPayment,true);
  assert.equal((await a.savePrivateGallery(a.env,{title:'New'})).selectionLimit,0);
});

test('concurrent favorites from two devices preserve both changes and validate ownership', async () => {
  const a = app();
  const results = await Promise.all([
    a.request('/client-gallery/favorites',{slug:'race',changes:[{publicId:'b',selected:true}]},'client-token'),
    a.request('/client-gallery/favorites',{slug:'race',changes:[{publicId:'c',selected:true}]},'client-token'),
  ]);
  for (const res of results) assert.equal(res.status,200,await res.text());
  const current = await a.readKvJson(a.env,'private_gallery_selection:g',[]);
  assert.deepEqual(Array.from(current).sort(),['a','b','c']);
  assert.equal((await a.request('/client-gallery/favorites',{slug:'race',changes:[{publicId:'foreign',selected:true}]},'client-token')).status,400);
  a.seed('client_session:other-token',{email:'other@example.test',expiresAt:Date.now()+100000});
  assert.equal((await a.request('/client-gallery?slug=race',undefined,'other-token')).status,403);
  const res = await a.request('/client-gallery?slug=race',undefined,'client-token');
  assert.equal(res.status,200);
  assert.deepEqual((await res.json()).gallery.selectedPublicIds.sort(),['a','b','c']);
  await Promise.all(a.tasks);
  assert.equal((await a.readKvJson(a.env,'private_gallery_events:g',[])).filter(e => e.action === 'favoritar_foto').length,2);
});

test('a pending Asaas charge freezes gallery favorites and completion', async () => {
  const a = app();
  await a.env.GALLERY_DB.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?)')
    .bind('asaas_intent:gallery:g', JSON.stringify({ paymentId: 'pay_1', status: 'pending' })).run();
  for (const [path, body] of [
    ['/client-gallery/favorites', { slug: 'race', changes: [{ publicId: 'b', selected: true }] }],
    ['/client-gallery/select-all', { slug: 'race' }],
    ['/client-gallery/complete', { slug: 'race' }],
  ]) {
    assert.equal((await a.request(path, body, 'client-token')).status, 409);
  }
  assert.equal((await a.request('/private/galleries', { id: 'g', selectionLimit: 0 })).status, 409);
  assert.equal((await a.request('/private/gallery/delete', { galleryId: 'g' })).status, 409);
  assert.deepEqual(Array.from(await a.readKvJson(a.env, 'private_gallery_selection:g', [])), ['a']);
  await a.env.GALLERY_DB.prepare('UPDATE gallery_records SET value = ? WHERE key = ?')
    .bind(JSON.stringify({ paymentId: 'pay_1', status: 'rejected' }), 'asaas_intent:gallery:g').run();
  assert.equal((await a.request('/client-gallery/favorites',
    { slug: 'race', changes: [{ publicId: 'b', selected: true }] }, 'client-token')).status, 200);
});

test('a gallery in editing sends the client no photos and refuses changes until the admin reopens it', async () => {
  const a = app();
  const editing = { id: 'g', slug: 'race', clientId: 'c', title: 'Race', selectionLimit: 15, status: 'editing', selectionCompletedAt: '2026-10-05T00:00:00.000Z', coverUrl: 'https://example.test/a' };
  a.seed('private_gallery:g', editing);
  const view = async () => (await a.request('/client-gallery?slug=race', undefined, 'client-token')).json();
  const favorite = () => a.request('/client-gallery/favorites', { slug: 'race', changes: [{ publicId: 'b', selected: true }] }, 'client-token');

  const closed = await view();
  assert.deepEqual([closed.images.length, closed.paging.total, closed.paging.nextCursor, closed.gallery.coverUrl], [0, 0, null, null]);
  assert.deepEqual([closed.gallery.status, closed.gallery.totalSelected], ['editing', 1]);
  assert.equal((await favorite()).status, 409);
  assert.equal((await a.request('/client-gallery/select-all', { slug: 'race' }, 'client-token')).status, 409);
  assert.deepEqual(Array.from(await a.readKvJson(a.env, 'private_gallery_selection:g', [])), ['a']);

  // Photos released for download are shown even while the status says editing.
  await a.writeKvJson(a.env, 'private_gallery:g', { ...editing, allowDownload: true });
  assert.equal((await view()).images.length, 3);

  await a.writeKvJson(a.env, 'private_gallery:g', editing);
  await a.savePrivateGallery(a.env, { id: 'g', status: 'selection' });
  assert.equal((await view()).images.length, 3);
  assert.equal((await favorite()).status, 200);
});

test('a hidden portfolio album leaves the public site, stays in the admin and can be shown again', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  a.context.caches = { default: { match: async () => undefined, put: async () => {} } };
  const pastas = { portfolio: ['Batizado', 'Esportes'], 'portfolio/Esportes': ['Vôlei'] };
  a.context.fetch = async (url) => {
    if (url.includes('/folders/')) {
      const path = decodeURIComponent(url.split('/folders/')[1]);
      return new Response(JSON.stringify({ folders: (pastas[path] || []).map((name) => ({ name, path: `${path}/${name}` })) }));
    }
    assert.match(url, /\/resources\/search$/);
    return new Response(JSON.stringify({ resources: [{ public_id: 'p1', secure_url: 'https://example.test/p1.jpg', width: 10, height: 10 }] }));
  };
  const publico = (path) => a.context.worker.fetch(new Request('https://example.test' + path), a.env, { waitUntil() {} });
  const nomes = async (response) => (await response.json()).map((album) => album.path);
  const ocultar = (path, hidden, token) => a.request('/admin/album-visibility', { path, hidden }, token);

  assert.deepEqual(await nomes(await publico('/albums?path=portfolio')), ['portfolio/Batizado', 'portfolio/Esportes']);
  assert.equal((await ocultar('portfolio/Batizado', true, 'wrong')).status, 401);
  assert.equal((await ocultar('portfolio', true)).status, 400);
  assert.equal((await ocultar('portfolio/Batizado', true)).status, 200);

  assert.deepEqual(await nomes(await publico('/albums?path=portfolio')), ['portfolio/Esportes']);
  assert.equal((await publico('/album?path=portfolio/Batizado')).status, 404);
  // o admin, identificado, continua vendo e abrindo o álbum oculto
  assert.deepEqual(await nomes(await a.request('/albums?path=portfolio')), ['portfolio/Batizado', 'portfolio/Esportes']);
  assert.equal((await a.request('/album?path=portfolio/Batizado')).status, 200);
  assert.deepEqual(Array.from((await (await a.request('/admin/album-visibility')).json()).hiddenAlbums), ['portfolio/Batizado']);

  // ocultar um álbum esconde os que estão dentro dele
  assert.equal((await ocultar('portfolio/Esportes', true)).status, 200);
  assert.deepEqual(await nomes(await publico('/albums?path=portfolio/Esportes')), []);
  assert.equal((await publico('/album?path=' + encodeURIComponent('portfolio/Esportes/Vôlei'))).status, 404);

  assert.equal((await ocultar('portfolio/Batizado', false)).status, 200);
  assert.deepEqual(await nomes(await publico('/albums?path=portfolio')), ['portfolio/Batizado']);
  assert.equal((await publico('/album?path=portfolio/Batizado')).status, 200);
});

test('the whole portfolio comes in one cached answer; only the admin forces a rebuild; hidden albums and the sitemap follow it', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  const guardado = new Map();
  a.context.caches = { default: {
    match: async (req) => guardado.get(req.url)?.clone(),
    put: async (req, res) => { guardado.set(req.url, res.clone()); },
    delete: async (req) => guardado.delete(req.url),
  } };
  const pastas = { portfolio: ['Batizado', 'Esportes'], 'portfolio/Esportes': ['Vôlei'] };
  let consultas = 0;
  a.context.fetch = async (url) => {
    consultas++;
    if (url.includes('/folders/')) {
      const path = decodeURIComponent(url.split('/folders/')[1]);
      return new Response(JSON.stringify({ folders: (pastas[path] || []).map((name) => ({ name, path: `${path}/${name}` })) }));
    }
    return new Response(JSON.stringify({ resources: [{ public_id: 'p1', secure_url: 'https://example.test/p1.jpg', width: 10, height: 20 }] }));
  };
  const publico = (path) => a.context.worker.fetch(new Request('https://example.test' + path), a.env, { waitUntil() {} });

  const p = await (await publico('/portfolio')).json();
  assert.deepEqual(p.albums.map((album) => [album.title, album.count, album.children.map((child) => child.title)]), [['Batizado', 1, []], ['Esportes', 1, ['Vôlei']]]);
  assert.deepEqual([p.albums[0].cover, p.about], [{ url: 'https://example.test/p1.jpg', width: 10, height: 20 }, 'https://example.test/p1.jpg']);
  const montagem = consultas;
  await publico('/portfolio');
  await publico('/portfolio?refresh=1');
  assert.equal(consultas, montagem, 'visitante usa o que está guardado, mesmo pedindo refresh');
  await a.request('/portfolio?refresh=1');
  assert.ok(consultas > montagem, 'o admin consegue refazer');

  await a.request('/admin/album-visibility', { path: 'portfolio/Batizado', hidden: true });
  assert.deepEqual((await (await publico('/portfolio')).json()).albums.map((album) => album.title), ['Esportes']);
  assert.deepEqual((await (await a.request('/portfolio')).json()).albums.map((album) => album.title), ['Batizado', 'Esportes']);
  const sitemap = await (await publico('/sitemap-portfolio.xml')).text();
  assert.match(sitemap, /categoria\.html\?slug=Esportes</);
  assert.match(sitemap, /slug=Esportes%2FV%C3%B4lei/);
  assert.doesNotMatch(sitemap, /Batizado/);
});

test('the admin chooses the order of the portfolio albums; the site follows it at once and new albums go last', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  const guardado = new Map();
  a.context.caches = { default: {
    match: async (req) => guardado.get(req.url)?.clone(),
    put: async (req, res) => { guardado.set(req.url, res.clone()); },
    delete: async (req) => guardado.delete(req.url),
  } };
  const pastas = { portfolio: ['Animais', 'Casamento', 'Esportes'], 'portfolio/Esportes': ['Corrida', 'Vôlei'] };
  let consultas = 0;
  a.context.fetch = async (url) => {
    consultas++;
    if (url.includes('/folders/')) {
      const path = decodeURIComponent(url.split('/folders/')[1]);
      return new Response(JSON.stringify({ folders: (pastas[path] || []).map((name) => ({ name, path: `${path}/${name}` })) }));
    }
    return new Response(JSON.stringify({ resources: [{ public_id: 'p1', secure_url: 'https://example.test/p1.jpg', width: 10, height: 20 }] }));
  };
  const publico = (path) => a.context.worker.fetch(new Request('https://example.test' + path), a.env, { waitUntil() {} });
  const titulos = async () => (await (await publico('/portfolio')).json()).albums.map((album) => [album.title, album.children.map((child) => child.title)]);
  const ordenar = (parent, order, token) => a.request('/admin/portfolio-order', { parent, order }, token);

  assert.deepEqual(await titulos(), [['Animais', []], ['Casamento', []], ['Esportes', ['Corrida', 'Vôlei']]]);
  const montagem = consultas;

  assert.equal((await ordenar('portfolio', ['portfolio/Casamento'], 'wrong')).status, 401);
  assert.equal((await ordenar('site', ['site/about'])).status, 400);
  assert.equal((await ordenar('portfolio/../site', [])).status, 400);
  // Só entram álbuns diretamente dentro da pasta escolhida.
  const salvo = await (await ordenar('portfolio', ['portfolio/Casamento', 'portfolio/Esportes', 'portfolio/Esportes/Vôlei', 'site/about', 'portfolio/Casamento'])).json();
  assert.deepEqual(salvo.order, { portfolio: ['portfolio/Casamento', 'portfolio/Esportes'] });
  await ordenar('portfolio/Esportes', ['portfolio/Esportes/Vôlei']);

  assert.deepEqual(await titulos(), [['Casamento', []], ['Esportes', ['Vôlei', 'Corrida']], ['Animais', []]]);
  assert.equal(consultas, montagem, 'a nova ordem não refaz o portfólio no Cloudinary');
  const nomes = async (path) => (await (await publico(path)).json()).map((album) => album.slug);
  assert.deepEqual(await nomes('/albums?path=portfolio'), ['Casamento', 'Esportes', 'Animais']);
  assert.deepEqual(await nomes('/albums?path=' + encodeURIComponent('portfolio/Esportes')), ['Vôlei', 'Corrida']);

  // Álbum novo entra no fim; ocultar continua valendo junto com a ordem.
  pastas.portfolio.push('Batizado');
  await a.request('/portfolio?refresh=1');
  await a.request('/admin/album-visibility', { path: 'portfolio/Esportes', hidden: true });
  assert.deepEqual(await titulos(), [['Casamento', []], ['Animais', []], ['Batizado', []]]);
  assert.deepEqual((await (await a.request('/admin/portfolio-order')).json()).order.portfolio, ['portfolio/Casamento', 'portfolio/Esportes']);

  // Sem ordem salva, volta à ordem em que o Cloudinary lista as pastas.
  await ordenar('portfolio', []);
  assert.deepEqual((await titulos()).map(([title]) => title), ['Animais', 'Casamento', 'Batizado']);
});

test('after the final delivery the client is asked for a review the next day; only reviews the admin publishes reach the site', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  a.env.GOOGLE_REVIEW_URL = 'https://g.page/r/teste/review';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_' + emails.length }));
  };
  await a.saveClientPassword(a.env, 'client@example.test', 'right-password');
  a.seed('private_gallery:g', { id: 'g', slug: 'race', clientId: 'c', title: 'Race', status: 'final', selectionLimit: 15 });
  a.seed('private_gallery_images:g', [
    { public_id: 'f1', phase: 'final', url: 'https://res.cloudinary.com/x/image/upload/v1/f1.jpg' },
    { public_id: 's1', phase: 'selection', url: 'https://example.test/s1' },
  ]);
  const publicar = await a.request('/private/gallery/publish', { galleryId: 'g' });
  assert.equal(publicar.status, 200, await publicar.clone().text());
  assert.match(emails[0].subject, /Suas fotos estão prontas/);
  const pedido = JSON.parse((await a.env.GALLERY_DB.prepare('SELECT value FROM gallery_records WHERE key = ?').bind('review_request:g').first()).value);
  assert.equal(pedido.sentAt, null);
  assert.match(pedido.sendAt, /T13:00:00\.000Z$/, 'dia seguinte, 10h em Recife');

  // o envio de hora em hora só manda quando chega a hora, e uma vez só
  assert.deepEqual({ ...(await a.sendDueReviewRequests(a.env, new Date())) }, { sent: 0, failed: 0 });
  assert.deepEqual({ ...(await a.sendDueReviewRequests(a.env, new Date(Date.parse(pedido.sendAt) + 1000))) }, { sent: 1, failed: 0 });
  assert.equal((await a.sendDueReviewRequests(a.env, new Date(Date.parse(pedido.sendAt) + 7200000))).sent, 0);
  assert.match(emails[1].subject, /Como foram suas fotos\? — Race/);
  assert.match(emails[1].html, /g\.page\/r\/teste\/review/);
  // Reviews live in one place only: the e-mail sends the client to Google, not to a form on the site.
  assert.doesNotMatch(emails[1].html, /avaliar\/\?t=/);
  const token = pedido.token;

  const pagina = (path, body) => a.context.worker.fetch(new Request('https://example.test' + path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}), a.env, { waitUntil() {} });
  assert.equal((await pagina('/review?t=nao-existe-nao-existe')).status, 404);
  const info = await (await pagina('/review?t=' + encodeURIComponent(token))).json();
  assert.deepEqual([info.name, info.photos.map((p) => p.public_id), info.googleReviewUrl], ['Client', ['f1'], 'https://g.page/r/teste/review']);
  assert.equal((await pagina('/review', { t: token, rating: 6, text: 'Ótimo' })).status, 400);
  assert.equal((await pagina('/review', { t: token, rating: 5, text: 'Amei', publish: true, photoPublicId: 's1' })).status, 400, 'só fotos da entrega final');
  assert.equal((await pagina('/review', { t: token, rating: 5, text: 'Amei as fotos!', name: 'Ana <b>S.</b>', publish: true, photoPublicId: 'f1' })).status, 200);

  const site = async () => Array.from((await (await pagina('/reviews')).json()).reviews);
  assert.deepEqual(await site(), [], 'pendente até o admin publicar');
  assert.equal((await a.request('/private/review/status', { galleryId: 'g', status: 'published' }, 'wrong')).status, 401);
  assert.equal((await a.request('/private/review/status', { galleryId: 'g', status: 'published' })).status, 200);
  const [publicada] = await site();
  assert.deepEqual([publicada.name, publicada.rating, publicada.text], ['Ana bS./b', 5, 'Amei as fotos!']);
  assert.equal(publicada.photo, 'https://res.cloudinary.com/x/image/upload/f_auto,q_auto,w_720/v1/f1.jpg');

  // editar volta para conferência; sem autorização o admin não consegue publicar
  await pagina('/review', { t: token, rating: 4, text: 'Mudei o texto', publish: true });
  assert.deepEqual(await site(), []);
  await pagina('/review', { t: token, rating: 4, text: 'Só para você', publish: false });
  assert.equal((await a.request('/private/review/status', { galleryId: 'g', status: 'published' })).status, 409);
  const painel = await (await a.request('/private/reviews')).json();
  assert.deepEqual([painel.reviews.length, painel.requests.length, painel.requests[0].token], [1, 1, undefined]);
});

test('the admin can ask an earlier client for a review right away', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => { emails.push(JSON.parse(options.body)); return new Response(JSON.stringify({ id: 'x' })); };
  a.seed('private_galleries_index', ['g', 'h']);
  a.seed('private_gallery:g', { id: 'g', slug: 'race', clientId: 'c', title: 'Race', status: 'final' });
  a.seed('private_gallery:h', { id: 'h', slug: 'other', clientId: 'c', title: 'Other', status: 'selection' });
  const painel = await (await a.request('/private/reviews')).json();
  assert.deepEqual(Array.from(painel.delivered, (item) => item.galleryId), ['g'], 'só galerias já entregues');
  assert.equal((await a.request('/private/review/request', { galleryId: 'h' })).status, 409);
  const pedir = await a.request('/private/review/request', { galleryId: 'g' });
  assert.equal(pedir.status, 200, await pedir.clone().text());
  assert.equal(emails.length, 1);
  assert.match(emails[0].html, /avaliar\/\?t=/);
  assert.deepEqual(Array.from((await (await a.request('/private/reviews')).json()).delivered), []);
});

test('a client can retrieve an in-progress gallery charge without creating another one', async () => {
  const a = app();
  const payment = {
    id: 'pay_1', provider: 'asaas', environment: 'sandbox', status: 'creating',
    galleryId: 'g', gallerySlug: 'race', amountCents: 1000,
  };
  await a.env.GALLERY_DB.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?)')
    .bind('asaas_intent:gallery:g', JSON.stringify({ paymentId: payment.id, payment, status: 'creating' })).run();
  await a.writeKvJson(a.env, 'private_gallery_payment:pay_1', payment);

  const response = await a.request('/client-gallery/payment/current?slug=race', undefined, 'client-token');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.payment.id, 'pay_1');
  assert.equal(body.payment.status, 'creating');
  assert.equal(body.payment.amountCents, 1000);
});

test('client cancels only the pending Asaas charge for its gallery, then can change photos and create another', async () => {
  const a = app();
  a.env.ASAAS_SANDBOX_API_KEY = 'sandbox-test-key';
  const payment = {
    id: 'pay_local', provider: 'asaas', providerPaymentId: 'pay_remote', environment: 'sandbox',
    galleryId: 'g', status: 'pending', amountCents: 1000, selectedPublicIds: ['a'],
  };
  await a.writeKvJson(a.env, 'private_gallery_payment:pay_local', payment);
  await a.writeKvJson(a.env, 'private_gallery_latest_payment:g', payment.id);
  await a.env.GALLERY_DB.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?)')
    .bind('asaas_intent:gallery:g', JSON.stringify({ paymentId: payment.id, payment, status: 'pending' })).run();
  const calls = [];
  a.context.fetch = async (url, options = {}) => {
    calls.push(options.method || 'GET');
    assert.match(url, /api-sandbox\.asaas\.com\/v3\/payments\/pay_remote$/);
    assert.equal(options.headers.access_token, 'sandbox-test-key');
    return new Response(JSON.stringify(options.method === 'DELETE' ? { deleted: true } : {
      id: 'pay_remote', externalReference: 'pay_local', value: 10, status: 'PENDING',
    }));
  };
  assert.equal((await a.request('/client-gallery/payment/cancel', { slug: 'race', paymentId: payment.id }, 'wrong')).status, 401);
  assert.equal((await a.request('/client-gallery/payment/cancel', { slug: 'race', paymentId: 'other' }, 'client-token')).status, 409);
  assert.deepEqual(calls, []);

  const response = await a.request('/client-gallery/payment/cancel', { slug: 'race', paymentId: payment.id }, 'client-token');
  assert.equal(response.status, 200, await response.text());
  assert.equal(a.data.has('private_gallery_payment:pay_local'), false); // Gallery payments live in D1.
  assert.equal((await a.readKvJson(a.env, 'private_gallery_payment:pay_local', null)).status, 'cancelled');
  assert.equal((await a.env.GALLERY_DB.prepare('SELECT value FROM gallery_records WHERE key = ?')
    .bind('asaas_intent:gallery:g').first()).value.includes('"status":"cancelled"'), true);
  assert.deepEqual(calls, ['GET', 'DELETE']);
  const current = await a.request('/client-gallery/payment/current?slug=race', undefined, 'client-token');
  assert.equal((await current.json()).payment, null);
  assert.equal((await a.request('/client-gallery/favorites',
    { slug: 'race', changes: [{ publicId: 'a', selected: false }] }, 'client-token')).status, 200);
  assert.equal(await a.claimAsaasIntent(a.env, 'gallery:g', { id: 'pay_new' }), true);
});

// Minimal Asaas double holding one charge, so tests can follow what happens to it.
function asaasCharges(a, { refusePix = false } = {}) {
  const remote = { charge: null, calls: [] };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  a.env.ASAAS_SANDBOX_API_KEY = 'sandbox-test-key';
  a.seed('private_client:c', { id: 'c', name: 'Client', email: 'client@example.test', isTest: true });
  a.seed('private_gallery:g', { id: 'g', slug: 'race', clientId: 'c', title: 'Race', selectionLimit: 0, extraPhotoPriceCents: 1000, status: 'selection' });
  a.context.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    remote.calls.push(method + ' ' + new URL(url).pathname.replace('/v3', ''));
    if (url.includes('/customers?')) return reply({ data: [] });
    if (url.endsWith('/customers')) return reply({ id: 'cus_1' });
    if (url.includes('/payments?')) return reply({ data: remote.charge ? [remote.charge] : [] });
    if (refusePix && body?.billingType === 'PIX') return reply({ errors: [{ description: 'Pix indisponível' }] }, 400);
    if (url.endsWith('/payments')) {
      remote.charge = { ...body, id: 'pay_remote', status: 'PENDING', invoiceUrl: 'https://sandbox.asaas.com/i/remote' };
    } else if (url.endsWith('/payments/pay_remote/pixQrCode')) {
      assert.equal(remote.charge.billingType, 'PIX');
      return reply({ encodedImage: 'QUJD', payload: '000201pix' });
    } else if (method === 'PUT') {
      assert.deepEqual([body.value, body.dueDate], [remote.charge.value, remote.charge.dueDate]);
      remote.charge = { ...remote.charge, billingType: body.billingType };
    } else if (method === 'DELETE') {
      // Asaas keeps the status of a removed charge and only flags it as deleted.
      remote.charge = { ...remote.charge, deleted: true };
      return reply({ deleted: true, id: 'pay_remote' });
    } else assert.match(url, /\/payments\/pay_remote$/);
    return reply(remote.charge);
  };
  return remote;
}

test('Asaas flags removed charges instead of changing their status: webhooks are acknowledged and the gallery is released', async () => {
  const a = app();
  const remote = asaasCharges(a);
  a.env.ASAAS_SANDBOX_WEBHOOK_TOKEN = 'sandbox-token';
  const post = (path, body) => a.request(path, body, 'client-token');
  const webhook = () => a.context.worker.fetch(new Request('https://example.test/payments/asaas/sandbox/webhook', {
    method: 'POST', headers: { 'asaas-access-token': 'sandbox-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'PAYMENT_DELETED', payment: { id: 'pay_remote' } }),
  }), a.env, { waitUntil() {} });
  const stored = id => a.readKvJson(a.env, 'private_gallery_payment:' + id, null);

  // Cancelled on the site: the PAYMENT_DELETED webhook must not be retried forever.
  let { payment } = await (await post('/client-gallery/payment/create', { slug: 'race', document: '12345678901' })).json();
  assert.equal((await post('/client-gallery/payment/cancel', { slug: 'race', paymentId: payment.id })).status, 200);
  assert.deepEqual([remote.charge.status, remote.charge.deleted], ['PENDING', true]);
  assert.equal((await webhook()).status, 200);
  assert.equal((await stored(payment.id)).status, 'cancelled');

  // Removed in the Asaas panel while still pending here: the sale is released.
  remote.charge = null;
  ({ payment } = await (await post('/client-gallery/payment/create', { slug: 'race', document: '12345678901' })).json());
  remote.charge.deleted = true;
  assert.equal((await post('/client-gallery/payment/method', { slug: 'race', paymentId: payment.id, method: 'card' })).status, 409);
  assert.equal((await webhook()).status, 200);
  assert.equal((await stored(payment.id)).status, 'rejected');
  assert.equal((await post('/client-gallery/favorites', { slug: 'race', changes: [{ publicId: 'b', selected: true }] })).status, 200);
});

test('a gallery charge opens as Pix with its QR Code and switches to card and back on the same charge', async () => {
  const a = app();
  const remote = asaasCharges(a);
  const post = async (path, body, token = 'client-token') => {
    const response = await a.request(path, body, token);
    return { status: response.status, ...(await response.json()) };
  };
  const created = await post('/client-gallery/payment/create', { slug: 'race', document: '12345678901' });
  assert.equal(created.status, 200, created.error);
  const { id } = created.payment;
  assert.deepEqual([created.payment.billingType, created.payment.qrCode, created.payment.qrCodeBase64, created.payment.pixAvailable], ['PIX', '000201pix', 'QUJD', true]);
  // The document Asaas accepted is kept, so the client is not asked for it again.
  assert.equal((await a.readKvJson(a.env, 'private_client:c', null)).document, '12345678901');
  assert.equal(created.payment.ticketUrl, 'https://sandbox.asaas.com/i/remote');
  // The QR Code is never stored and page loads do not ask Asaas for it.
  assert.equal((await a.readKvJson(a.env, 'private_gallery_payment:' + id, null)).qrCode, undefined);
  const current = path => a.request(path, undefined, 'client-token').then(response => response.json());
  assert.equal((await current('/client-gallery/payment/current?slug=race')).payment.qrCode, '');
  assert.equal((await current('/client-gallery/payment/current?slug=race&qr=1')).payment.qrCode, '000201pix');

  assert.equal((await post('/client-gallery/payment/method', { slug: 'race', paymentId: id, method: 'card' }, 'wrong')).status, 401);
  assert.equal((await post('/client-gallery/payment/method', { slug: 'race', paymentId: id, method: 'boleto' })).status, 400);
  assert.equal((await post('/client-gallery/payment/method', { slug: 'race', paymentId: 'other', method: 'card' })).status, 409);
  assert.equal(remote.charge.billingType, 'PIX');

  const card = await post('/client-gallery/payment/method', { slug: 'race', paymentId: id, method: 'card' });
  assert.deepEqual([card.status, card.payment.billingType, card.payment.qrCode], [200, 'CREDIT_CARD', '']);
  assert.equal(remote.charge.billingType, 'CREDIT_CARD');
  const pix = await post('/client-gallery/payment/method', { slug: 'race', paymentId: id, method: 'pix' });
  assert.deepEqual([pix.status, pix.payment.billingType, pix.payment.qrCode], [200, 'PIX', '000201pix']);
  assert.equal(remote.calls.filter(call => call === 'POST /payments').length, 1);

  // A paid charge can no longer change method.
  remote.charge.status = 'RECEIVED';
  assert.equal((await post('/client-gallery/payment/method', { slug: 'race', paymentId: id, method: 'card' })).status, 409);
  assert.equal(remote.charge.billingType, 'PIX');
});

test('when Asaas refuses Pix the sale falls back to one card charge', async () => {
  const a = app();
  const remote = asaasCharges(a, { refusePix: true });
  const post = async (path, body) => {
    const response = await a.request(path, body, 'client-token');
    return { status: response.status, ...(await response.json()) };
  };
  const created = await post('/client-gallery/payment/create', { slug: 'race', document: '12345678901' });
  assert.equal(created.status, 200, created.error);
  assert.deepEqual([created.payment.billingType, created.payment.qrCode, created.payment.pixAvailable], ['CREDIT_CARD', '', false]);
  assert.equal(remote.calls.filter(call => call === 'POST /payments').length, 2);
  const pix = await post('/client-gallery/payment/method', { slug: 'race', paymentId: created.payment.id, method: 'pix' });
  assert.equal(pix.status, 502);
  assert.match(pix.error, /Pix indisponível/);
  assert.equal((await a.readKvJson(a.env, 'private_gallery_payment:' + created.payment.id, null)).billingType, 'CREDIT_CARD');
});

test('legacy Mercado Pago records never block selection nor reach a provider', async () => {
  const a = app();
  const payment = {
    id: 'pay_mp_local', provider: 'mercadopago', providerPaymentId: '987', galleryId: 'g',
    status: 'pending', amountCents: 1000, selectedPublicIds: ['a'],
  };
  await a.writeKvJson(a.env, 'private_gallery_payment:pay_mp_local', payment);
  await a.writeKvJson(a.env, 'private_gallery_latest_payment:g', payment.id);
  const calls = [];
  a.context.fetch = async (url) => { calls.push(url); return new Response('{}'); };
  assert.equal((await a.request('/client-gallery/favorites',
    { slug: 'race', changes: [{ publicId: 'a', selected: false }] }, 'client-token')).status, 200);
  assert.equal((await a.request('/private/gallery/payment/cancel', { galleryId: 'g', paymentId: payment.id })).status, 409);
  assert.equal((await a.request('/payments/mercadopago/webhook', { id: '987' })).status, 405);
  assert.deepEqual(calls, []);
});

test('a provider charge with mismatched reference is never cancelled', async () => {
  const a = app();
  a.env.ASAAS_SANDBOX_API_KEY = 'sandbox-test-key';
  const payment = { id: 'pay_local', provider: 'asaas', providerPaymentId: 'pay_remote',
    environment: 'sandbox', galleryId: 'g', status: 'pending', amountCents: 1000 };
  await a.writeKvJson(a.env, 'private_gallery_payment:pay_local', payment);
  await a.writeKvJson(a.env, 'private_gallery_latest_payment:g', payment.id);
  await a.env.GALLERY_DB.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?)')
    .bind('asaas_intent:gallery:g', JSON.stringify({ paymentId: payment.id, payment, status: 'pending' })).run();
  let deleted = false;
  a.context.fetch = async (_url, options = {}) => {
    if (options.method === 'DELETE') deleted = true;
    return new Response(JSON.stringify({ id: 'pay_remote', externalReference: 'someone_else', value: 10, status: 'PENDING' }));
  };
  const response = await a.request('/client-gallery/payment/cancel', { slug: 'race', paymentId: payment.id }, 'client-token');
  assert.equal(response.status, 409);
  assert.equal(deleted, false);
  assert.equal((await a.readKvJson(a.env, 'private_gallery_payment:pay_local', null)).status, 'pending');
});

test('a charge paid just before cancellation is fulfilled instead of deleted', async () => {
  const a = app();
  a.env.ASAAS_SANDBOX_API_KEY = 'sandbox-test-key';
  await a.writeKvJson(a.env, 'private_client:c', { id: 'c', name: 'Client', email: 'client@example.test', isTest: true });
  await a.writeKvJson(a.env, 'private_gallery:g', { id: 'g', slug: 'race', clientId: 'c',
    status: 'selection', selectionLimit: 0, extraPhotoPriceCents: 1000 });
  const payment = { id: 'pay_local', provider: 'asaas', providerPaymentId: 'pay_remote',
    environment: 'sandbox', galleryId: 'g', status: 'pending', amountCents: 1000, selectedPublicIds: ['a'] };
  await a.writeKvJson(a.env, 'private_gallery_payment:pay_local', payment);
  await a.writeKvJson(a.env, 'private_gallery_latest_payment:g', payment.id);
  await a.writeKvJson(a.env, 'asaas_payment:sandbox:pay_remote', { kind: 'gallery', id: payment.id });
  await a.env.GALLERY_DB.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?)')
    .bind('asaas_intent:gallery:g', JSON.stringify({ paymentId: payment.id, payment, status: 'pending' })).run();
  let deletions = 0;
  a.context.fetch = async (_url, options = {}) => {
    if (options.method === 'DELETE') deletions++;
    return new Response(JSON.stringify({ id: 'pay_remote', externalReference: payment.id,
      value: 10, status: 'RECEIVED' }));
  };
  const response = await a.request('/client-gallery/payment/cancel', { slug: 'race', paymentId: payment.id }, 'client-token');
  assert.equal(response.status, 409);
  assert.equal(deletions, 0);
  assert.equal((await a.readKvJson(a.env, 'private_gallery_payment:pay_local', null)).status, 'approved');
  assert.equal((await a.readKvJson(a.env, 'private_gallery:g', null)).status, 'editing');
});

test('admin preview is gallery-scoped, expires and cannot mutate selection or generate payment', async () => {
  const a = app();
  assert.equal((await a.request('/private/gallery/preview',{galleryId:'g'},'bad')).status,401);
  const created = await a.request('/private/gallery/preview',{galleryId:'g'});
  assert.equal(created.status,200);
  const token = new URLSearchParams(new URL((await created.json()).url).hash.slice(1)).get('preview');
  const view = await a.request('/client-gallery?slug=race',undefined,token);
  assert.equal(view.status,200);
  const body=await view.json(); assert.equal(body.gallery.adminPreview,true); assert.deepEqual(body.gallery.selectedPublicIds,['a']);
  for (const path of ['/client-gallery/favorite','/client-gallery/payment/create','/client-gallery/payment/cancel','/client-gallery/complete']) {
    assert.equal((await a.request(path,{slug:'race',publicId:'a',selected:false},token)).status,403);
  }
  a.seed('private_gallery_slug:other','other');a.seed('private_gallery:other',{id:'other',slug:'other'});
  assert.equal((await a.request('/client-gallery?slug=other',undefined,token)).status,401);
  a.seed('gallery_preview:'+token,{galleryId:'g',expiresAt:Date.now()-1});
  assert.equal((await a.request('/client-gallery?slug=race',undefined,token)).status,401);
});

test('removing unselected photos deletes in batches and only drops confirmed records', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  const ids = Array.from({ length: 120 }, (_, i) => 'clientes/race/selecao/p' + i);
  a.seed('private_gallery_images:g', ['a', ...ids].map(public_id => ({ public_id, phase: 'selection', url: 'https://example.test/' + public_id })));
  const calls = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(options.method, 'DELETE');
    assert.equal(options.headers.Authorization, 'Basic ' + btoa('key:secret'));
    const batch = new URL(url).searchParams.getAll('public_ids[]');
    calls.push(batch.length);
    const deleted = Object.fromEntries(batch.map(id => [id, id.endsWith('p0') ? 'not_found' : id.endsWith('p119') ? 'error' : 'deleted']));
    return new Response(JSON.stringify({ deleted, partial: false }));
  };
  const response = await a.request('/private/gallery/prune-unselected', { galleryId: 'g' });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.deepEqual(calls, [100, 20]);
  assert.equal(body.removed, 119);
  assert.equal(body.failed, 1);
  const remaining = (await a.readKvJson(a.env, 'private_gallery_images:g', [])).map(image => image.public_id);
  assert.deepEqual(Array.from(remaining), ['a', 'clientes/race/selecao/p119']);
  assert.deepEqual(Array.from(await a.readKvJson(a.env, 'private_gallery_selection:g', [])), ['a']);
});

test('completing delivery keeps only edited photos, finalizes the gallery and preserves the chosen names', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  a.context.fetch = () => { throw Error('no external request before edited photos exist'); };
  assert.equal((await a.request('/private/gallery/complete-delivery', { galleryId: 'g' })).status, 400);

  await a.writeKvJson(a.env, 'private_gallery_images:g', [
    { public_id: 'f1', phase: 'final', url: 'https://example.test/f1', filename: 'A-Editar.jpg' },
    ...['a', 'b', 'c'].map(public_id => ({ public_id, phase: 'selection', url: 'https://example.test/' + public_id, filename: public_id.toUpperCase() + '.jpg' })),
  ]);
  const deletedIds = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(options.method, 'DELETE');
    const batch = new URL(url).searchParams.getAll('public_ids[]');
    deletedIds.push(...batch);
    return new Response(JSON.stringify({ deleted: Object.fromEntries(batch.map(id => [id, 'deleted'])) }));
  };
  const response = await a.request('/private/gallery/complete-delivery', { galleryId: 'g' });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.deepEqual(deletedIds.sort(), ['a', 'b', 'c']);
  assert.equal(body.removed, 3);
  assert.deepEqual(Array.from(await a.readKvJson(a.env, 'private_gallery_images:g', [])).map(image => image.public_id), ['f1']);
  const gallery = await a.readKvJson(a.env, 'private_gallery:g', null);
  assert.equal(gallery.status, 'final');
  assert.equal(gallery.allowDownload, true);
  assert.equal(gallery.coverPublicId, 'f1');
  assert.deepEqual(Array.from(gallery.deliveredSelection, item => item.filename), ['A.jpg']);

  const csv = await (await a.request('/private/gallery/export-selected?id=g')).text();
  assert.match(csv, /A\.jpg;;a/);
});

test('login asks for captcha after one wrong password, locks after five and unlocks only with a new password', async () => {
  const a = app();
  a.env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
  const verified = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(options.body.get('secret'), 'turnstile-secret');
    verified.push(options.body.get('response'));
    return new Response(JSON.stringify({ success: options.body.get('response') === 'human' }));
  };
  for (const [path, scope, save] of [['/client-auth/login', 'client', a.saveClientPassword], ['/auth/login', 'admin', a.saveUserPassword]]) {
    const email = scope + '@example.test';
    await save(a.env, email, 'right-password');
    if (scope === 'admin') a.trustDevice(email);
    const login = async (password, turnstileToken) => {
      const response = await a.request(path, { email, password, turnstileToken, deviceId: TRUSTED_DEVICE }, '');
      return { status: response.status, ...(await response.json()) };
    };

    // The first mistake needs no captcha; a correct login clears the count.
    assert.deepEqual([(await login('wrong')).status, (await login('wrong')).status], [401, 403]);
    assert.equal((await login('right-password')).captchaRequired, true);
    assert.equal((await login('right-password', 'robot')).status, 403);
    assert.equal((await login('right-password', 'human')).status, 200);
    assert.equal((await login('wrong')).status, 401);

    // Captcha refusals are not password attempts; five wrong passwords lock the account.
    assert.equal((await login('wrong')).status, 403);
    for (let attempt = 2; attempt <= 4; attempt += 1) assert.equal((await login('wrong', 'human')).status, 401);
    const locking = await login('wrong', 'human');
    assert.equal(locking.status, 423);
    assert.equal(locking.locked, true);
    assert.equal((await login('right-password', 'human')).status, 423);

    await save(a.env, email, 'new-password');
    assert.equal((await login('right-password')).status, 401);
    assert.equal((await login('new-password', 'human')).status, 200);
  }
  // Unknown e-mails behave like real accounts.
  const unknown = await a.request('/client-auth/login', { email: 'nobody@example.test', password: 'x' }, '');
  assert.equal(unknown.status, 401);
  assert.equal((await unknown.json()).captchaRequired, true);
});

test('admin login from a new device or far location waits for the e-mailed authorization, then warns once', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_' + emails.length }));
  };
  const email = 'owner@example.test';
  await a.saveUserPassword(a.env, email, 'right-password', { role: 'admin' });
  const recife = { country: 'BR', region: 'Pernambuco', city: 'Recife', latitude: '-8.05', longitude: '-34.9' };
  const send = async (path, body, cf = recife) => {
    const req = new Request('https://example.test' + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    Object.defineProperty(req, 'cf', { value: cf });
    const res = await a.context.worker.fetch(req, a.env, { waitUntil() {} });
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  const laptop = 'b'.repeat(64);
  const login = (password, deviceId = laptop, cf) => send('/auth/login', { email, password, deviceId }, cf);
  const linkToken = (mail) => decodeURIComponent(mail.html.match(/\?autorizar=([^"&]+)/)[1]);

  // Wrong password never reaches the device step; missing device id asks to reload.
  assert.equal((await login('wrong')).status, 401);
  assert.equal((await send('/auth/login', { email, password: 'right-password' })).status, 400);
  assert.equal(emails.length, 0);

  // New device: no session, one e-mail with the link and the device/location.
  const blocked = await login('right-password');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.verificationRequired, true);
  assert.match(blocked.error, /Verifique o seu e-mail para autorizar o acesso/);
  assert.equal(blocked.token, undefined);
  assert.equal(emails.length, 1);
  assert.deepEqual(Array.from(emails[0].to), [email]);
  assert.match(emails[0].subject, /Autorize o acesso/);
  assert.match(emails[0].html, /Safari no Mac/);
  assert.match(emails[0].html, /Recife/);
  // Retrying within the cooldown sends nothing new.
  assert.equal((await login('right-password')).status, 403);
  assert.equal(emails.length, 1);

  // The link shows the attempt; approving works once.
  const token = linkToken(emails[0]);
  const shown = await send('/auth/device/approval?token=' + encodeURIComponent(token));
  assert.equal(shown.status, 200);
  assert.equal(shown.approval.device, 'Safari no Mac');
  assert.equal((await send('/auth/device/approval?token=bogus-token-that-does-not-exist')).status, 400);
  const approved = await send('/auth/device/approve', { token, deviceId: 'c'.repeat(64) });
  assert.equal(approved.sameDevice, false);
  assert.equal((await send('/auth/device/approve', { token })).status, 400);

  // Next login enters and sends the "new access" warning once.
  const first = await login('right-password');
  assert.equal(first.status, 200);
  assert.ok(first.token);
  assert.equal(emails.length, 2);
  assert.match(emails[1].subject, /Novo acesso ao painel/);
  assert.equal((await login('right-password')).status, 200);
  assert.equal(emails.length, 2);
  // Nearby city (Olinda) is fine.
  assert.equal((await login('right-password', laptop, { ...recife, city: 'Olinda', latitude: '-8.0', longitude: '-34.85' })).status, 200);

  // Trusted device, but another country or far away: verification again.
  const lisbon = { country: 'PT', city: 'Lisboa', latitude: '38.72', longitude: '-9.14' };
  assert.equal((await login('right-password', laptop, lisbon)).status, 403);
  assert.equal(emails.length, 3);
  const saoPaulo = { country: 'BR', city: 'São Paulo', latitude: '-23.55', longitude: '-46.63' };
  assert.equal((await login('right-password', laptop, saoPaulo)).status, 403);
  assert.equal(emails.length, 4);

  // "Not me" closes the link and keeps the login blocked.
  const denied = await send('/auth/device/approve', { token: linkToken(emails[3]), action: 'deny' });
  assert.equal(denied.denied, true);
  assert.equal((await login('right-password', laptop, saoPaulo)).status, 403);
  assert.equal(emails.length, 4);

  // Approving from the device itself reports it; the pass only works from the approved place.
  const phone = 'd'.repeat(64);
  assert.equal((await login('right-password', phone)).status, 403);
  const phoneToken = linkToken(emails[4]);
  assert.equal((await send('/auth/device/approve', { token: phoneToken, deviceId: phone })).sameDevice, true);
  assert.equal((await login('right-password', phone, lisbon)).status, 403);
  assert.equal((await login('right-password', phone)).status, 200);

  // Only hashes are stored.
  const stored = JSON.stringify(a.sqlite.prepare("SELECT key, value FROM gallery_records WHERE key LIKE 'admin_%'").all());
  assert.ok(!stored.includes(laptop) && !stored.includes(phone) && !stored.includes(token));
});

test('attempt lock e-mails a reset link; an admin block survives resets, ends sessions and is lifted only by the admin', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_1' }));
  };
  const email = 'client@example.test';
  await a.writeKvJson(a.env, 'private_clients_index', ['c']);
  await a.saveClientPassword(a.env, email, 'right-password');
  const post = async (path, body, token = '') => {
    const response = await a.request(path, body, token);
    return { status: response.status, ...(await response.json().catch(() => ({}))) };
  };
  const login = password => post('/client-auth/login', { email, password });

  // Five wrong passwords: one e-mail with the reset button, nothing for unknown accounts.
  for (let attempt = 1; attempt <= 4; attempt += 1) assert.equal((await login('wrong')).status, 401);
  assert.equal((await login('wrong')).status, 423);
  assert.equal(emails.length, 1);
  assert.deepEqual(Array.from(emails[0].to), [email]);
  assert.match(emails[0].subject, /Conta bloqueada/);
  assert.match(emails[0].html, /\?redefinir=/);
  assert.match(emails[0].html, /Redefinir senha/);
  for (let attempt = 1; attempt <= 5; attempt += 1) await post('/client-auth/login', { email: 'ghost@example.test', password: 'x' });
  assert.equal(emails.length, 1);
  let access = (await post('/private/client/access', { clientId: 'c', action: 'unblock' }, 'local-test-key')).access;
  assert.equal(access.lock, null);
  assert.equal((await login('right-password')).status, 200);

  // Admin block: listed, refuses login, reset and live sessions; a new password does not lift it.
  access = (await post('/private/client/access', { clientId: 'c', action: 'block' }, 'local-test-key')).access;
  assert.equal(access.lock.by, 'admin');
  const listed = await (await a.request('/private/clients', undefined, 'local-test-key')).json();
  assert.equal(listed.clients.find(client => client.id === 'c').access.lock.by, 'admin');
  assert.match((await login('right-password')).error, /administrador/);
  assert.equal((await a.request('/client-galleries', undefined, 'client-token')).status, 401);
  await post('/client-auth/forgot', { email });
  assert.equal(emails.length, 1);
  await a.saveClientPassword(a.env, email, 'another-password');
  assert.equal((await login('another-password')).status, 423);
  await post('/private/client/access', { clientId: 'c', action: 'unblock' }, 'local-test-key');
  assert.equal((await login('another-password')).status, 200);
  assert.equal((await a.request('/client-galleries', undefined, 'client-token')).status, 200);

  // Admin users: block and unblock, never self or the main admin.
  await a.saveUserPassword(a.env, 'editor@example.test', 'editor-password', { role: 'editor' });
  a.trustDevice('editor@example.test');
  assert.equal((await post('/auth/user-lock', { email: 'editor@example.test', locked: true }, 'local-test-key')).lock.by, 'admin');
  assert.equal((await post('/auth/login', { email: 'editor@example.test', password: 'editor-password', deviceId: TRUSTED_DEVICE })).status, 423);
  assert.equal((await post('/auth/user-lock', { email: 'editor@example.test', locked: false }, 'local-test-key')).lock, null);
  assert.equal((await post('/auth/login', { email: 'editor@example.test', password: 'editor-password', deviceId: TRUSTED_DEVICE })).status, 200);
  assert.equal((await post('/auth/user-lock', { email: 'nobody@example.test', locked: true }, 'local-test-key')).status, 404);
});

test('deleting a gallery removes its photos in batches, then empty folders, then its records', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  const ids = Array.from({ length: 120 }, (_, i) => 'clientes/race/selecao/p' + i);
  await a.writeKvJson(a.env, 'private_gallery_images:g', ids.map(public_id => ({ public_id, phase: 'selection', url: 'https://example.test/' + public_id })));
  await a.writeKvJson(a.env, 'review_request:g', { galleryId: 'g', sendAt: new Date().toISOString() });
  const calls = [];
  a.context.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.includes('/resources/image/upload')) {
      const batch = new URL(url).searchParams.getAll('public_ids[]');
      calls.push('photos:' + batch.length);
      return new Response(JSON.stringify({ deleted: Object.fromEntries(batch.map(id => [id, 'deleted'])) }));
    }
    calls.push('folder:' + decodeURIComponent(path.split('/folders/')[1]));
    return new Response('{}');
  };
  const response = await a.request('/private/gallery/delete', { galleryId: 'g' });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).deletedImages, 120);
  assert.deepEqual(calls.slice(0, 2), ['photos:100', 'photos:20']);
  assert.equal(calls.at(-1), 'folder:clientes/race');
  assert.equal(calls.filter(call => call.startsWith('folder:')).length, 3);
  assert.equal(await a.readKvJson(a.env, 'private_gallery:g', null), null);
  assert.deepEqual(Array.from(await a.readKvJson(a.env, 'private_gallery_images:g', [])), []);
  assert.equal(await a.readKvJson(a.env, 'review_request:g', null), null);
});

test('likes count once per visitor and photo, are capped per hour, visible only to the admin and mailed once a day', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_1' }));
  };
  const like = async (publicId, ip, admin = false) => {
    const response = await a.context.worker.fetch(new Request('https://example.test/like', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(admin ? { Authorization: 'Bearer local-test-key' } : {}) },
      body: JSON.stringify({ album: 'Animais', albumName: 'Animais', publicId }),
    }), a.env, {});
    return { status: response.status, ...(await response.json()) };
  };

  const first = await like('gato', '1.1.1.1');
  assert.equal(first.status, 200);
  assert.equal(first.likes, undefined);
  await like('gato', '1.1.1.1');
  assert.equal((await like('gato', '2.2.2.2', true)).likes, 2);
  assert.equal((await like('', '3.3.3.3')).status, 400);

  // 60 requests in the hour are fine (duplicates count too); the 61st is refused.
  for (let photo = 0; photo < 58; photo += 1) await like('foto' + photo, '1.1.1.1');
  assert.equal((await like('extra', '1.1.1.1')).status, 429);

  assert.equal((await (await a.request('/likes?album=Animais', undefined, '')).json())._authorized, false);
  const counts = (await (await a.request('/likes?album=Animais')).json())._byAsset;
  assert.equal(counts.gato, 2);
  assert.equal(counts.foto0, 1);
  assert.equal(counts.extra, undefined);
  assert.equal(emails.length, 0);

  assert.equal((await a.sendLikeDigest(a.env, new Date('2026-10-22T15:00:00Z'))).sent, false);
  const digest = await a.sendLikeDigest(a.env, new Date('2026-10-22T23:00:00Z'));
  assert.equal(digest.total, 60);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /60 curtidas/);
  assert.equal((await a.sendLikeDigest(a.env, new Date('2026-10-22T23:00:00Z'))).sent, false);
});

test('a saved photo order rules the album; new photos follow by name; an empty order restores the automatic one', async () => {
  const a = app();
  Object.assign(a.env, { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' });
  a.context.caches = { default: { delete: async () => true } };
  const names = ['a', 'b', 'c', 'd'];
  a.context.fetch = async () => new Response(JSON.stringify({
    resources: names.map(name => ({ public_id: name, display_name: name, secure_url: 'https://example.test/' + name })),
  }));
  const ids = async () => Array.from((await a.loadAlbumData(a.env, 'cloud', 'auth', 'portfolio/Festas')).data.images, image => image.public_id);
  await a.env.LIKES_KV.put('album_cover:portfolio/Festas', JSON.stringify({ public_id: 'c' }));
  assert.deepEqual(await ids(), ['c', 'a', 'b', 'd']);

  const save = order => a.request('/admin/album-order', { albumPath: 'portfolio/Festas', order });
  assert.equal((await save(['d', 'b'])).status, 200);
  assert.deepEqual(await ids(), ['d', 'b', 'a', 'c']);
  assert.equal((await a.loadAlbumData(a.env, 'cloud', 'auth', 'portfolio/Festas')).data.cover_public_id, 'c');
  assert.equal((await a.request('/admin/album-order', { albumPath: 'portfolio/Festas', order: ['a'] }, 'wrong')).status, 401);
  assert.equal((await a.request('/admin/album-order', { albumPath: 'site/about', order: ['a'] })).status, 400);
  await save([]);
  assert.deepEqual(await ids(), ['c', 'a', 'b', 'd']);
});

test('the client sees photos and the CSV lists them in camera order, whatever order the uploads finished in', async () => {
  const a = app();
  const names = ['IMG_9006.jpg', 'IMG_10.jpg', 'IMG_9001.jpg', 'IMG_9.jpg', 'IMG_9003.jpg'];
  a.seed('private_gallery_images:g', names.map((filename, index) => ({
    public_id: 'p' + index, filename, display_name: filename.replace('.jpg', ''), phase: 'selection', url: 'https://example.test/p' + index,
  })));
  a.seed('private_gallery_selection:g', ['p0', 'p2', 'p4']);
  const view = await (await a.request('/client-gallery?slug=race', undefined, 'client-token')).json();
  assert.deepEqual(Array.from(view.images, (image) => image.filename),
    ['IMG_9.jpg', 'IMG_10.jpg', 'IMG_9001.jpg', 'IMG_9003.jpg', 'IMG_9006.jpg']);
  const page = await (await a.request('/client-gallery?slug=race&cursor=2&limit=2', undefined, 'client-token')).json();
  assert.deepEqual(Array.from(page.images, (image) => image.filename), ['IMG_9001.jpg', 'IMG_9003.jpg']);
  const csv = await (await a.request('/private/gallery/export-selected?id=g')).text();
  assert.deepEqual(csv.split('\n').slice(1).map((line) => line.split(';')[0]), ['IMG_9001.jpg', 'IMG_9003.jpg', 'IMG_9006.jpg']);
});

test('the site shows the Google reviews, cached so Google is asked at most twice a day', async () => {
  const a = app();
  Object.assign(a.env, { GOOGLE_PLACES_API_KEY: 'places-test', GOOGLE_PLACE_ID: 'place-1', GOOGLE_REVIEW_URL: 'https://g.page/r/teste/review' });
  const calls = [];
  a.context.fetch = async (url, options = {}) => {
    calls.push(String(url));
    assert.equal(new Headers(options.headers).get('X-Goog-Api-Key'), 'places-test');
    return new Response(JSON.stringify({
      rating: 4.9, userRatingCount: 12, googleMapsUri: 'https://maps.google.com/?cid=1',
      reviews: [
        { rating: 5, text: { text: 'Fotos lindas!' }, authorAttribution: { displayName: 'Ana', uri: 'https://maps.google.com/contrib/1', photoUri: 'https://lh3.example/a.png' }, relativePublishTimeDescription: 'há uma semana' },
        { rating: 4, authorAttribution: { displayName: 'Sem texto' } },
      ],
    }));
  };
  const reviews = async () => (await a.context.worker.fetch(new Request('https://example.test/reviews'), a.env, { waitUntil() {} })).json();
  const first = await reviews();
  const second = await reviews();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /places\.googleapis\.com\/v1\/places\/place-1/);
  assert.deepEqual([first.source, first.rating, first.total, first.reviewUrl], ['google', 4.9, 12, 'https://g.page/r/teste/review']);
  assert.deepEqual(Array.from(first.reviews, (review) => [review.name, review.rating, review.text]), [['Ana', 5, 'Fotos lindas!']]);
  assert.deepEqual(second, first);
});

test('the first time a client opens a quote, contato@ gets one e-mail; later opens send nothing', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_1' }));
  };
  a.seed('private_quote:q', {
    id: 'q', number: 'ORC-1', title: 'Aniversário', clientId: 'c', status: 'published', version: 1,
    publishedSnapshot: { totalCents: 60000, version: 1, validUntil: '2099-12-01' },
  });
  for (let i = 0; i < 2; i += 1) {
    const response = await a.request('/client-quote?id=q', undefined, 'client-token');
    assert.equal(response.status, 200);
    await Promise.all(a.tasks.splice(0));
  }
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ['contato@marcelconde.com.br']);
  assert.match(emails[0].subject, /Orçamento visualizado por Client — ORC-1/);
  assert.match(emails[0].html, /R\$ 600,00/);
  assert.equal((await a.readKvJson(a.env, 'private_quote:q', null)).status, 'viewed');
});

function quoteReminderApp() {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_' + emails.length }));
  };
  const day = 86400000;
  const quote = (id, extra = {}) => a.seed('private_quote:' + id, {
    id, number: 'ORC-' + id, title: 'Aniversário', clientId: 'c', status: 'published', version: 1,
    validUntil: '2099-12-01', publishedAt: new Date(Date.parse('2026-11-19T13:00:00Z') - 4 * day).toISOString(),
    publishedSnapshot: { totalCents: 60000, version: 1, validUntil: '2099-12-01' },
    items: [{ id: 'i', description: 'Cobertura', quantity: 1, unitCents: 60000 }], clauses: [{ id: 'x', title: 'Objeto', text: 'Texto' }],
    ...extra,
  });
  a.seed('private_quotes_index', ['fresh', 'old', 'draft', 'answered']);
  quote('old');
  quote('fresh', { publishedAt: new Date(Date.parse('2026-11-19T13:00:00Z') - 1 * day).toISOString() });
  quote('draft', { status: 'draft', publishedSnapshot: null });
  quote('answered', { status: 'pending_payment' });
  const run = (iso) => a.context.sendDueQuoteReminders(a.env, Date.parse(iso));
  return { ...a, emails, run };
}

test('settings default to a 3-day quote reminder and only accept whole days from 1 to 60', async () => {
  const a = app();
  const get = async () => (await (await a.request('/private/settings')).json()).settings;
  assert.deepEqual({ ...await get() }, { quoteReminderEnabled: true, quoteReminderDays: 3, deliveryAlertDays: 15 });
  for (const bad of [0, 61, 2.5, 'x']) {
    assert.equal((await a.request('/private/settings', { quoteReminderDays: bad })).status, 400);
  }
  for (const bad of [0, 121, 1.5]) {
    assert.equal((await a.request('/private/settings', { deliveryAlertDays: bad })).status, 400);
  }
  assert.equal((await a.request('/private/settings', { quoteReminderDays: 5, quoteReminderEnabled: false })).status, 200);
  assert.equal((await a.request('/private/settings', { deliveryAlertDays: 20 })).status, 200);
  assert.deepEqual({ ...await get() }, { quoteReminderEnabled: false, quoteReminderDays: 5, deliveryAlertDays: 20 });
  assert.equal((await a.request('/private/settings', undefined, 'client-token')).status, 401);
});

test('the cron reminds once, only unanswered published quotes past the chosen days, only in business hours', async () => {
  const a = quoteReminderApp();
  vm.runInContext('globalThis.sendDueQuoteReminders = sendDueQuoteReminders;', a.context);
  assert.equal(await a.run('2026-11-19T01:00:00Z'), 0); // 22h in Recife
  assert.equal(a.emails.length, 0);
  assert.equal(await a.run('2026-11-19T13:00:00Z'), 1); // 10h in Recife
  assert.equal(a.emails.length, 1);
  assert.deepEqual(a.emails[0].to, ['client@example.test']);
  assert.match(a.emails[0].subject, /^Lembrete: orçamento ORC-old — Aniversário/);
  assert.match(a.emails[0].html, /R\$ 600,00/);
  assert.match(a.emails[0].html, /Criar senha e ver orçamento/);
  assert.ok((await a.readKvJson(a.env, 'private_quote:old', null)).reminderSentAt);
  assert.equal(await a.run('2026-11-19T14:00:00Z'), 0);
  // A longer setting holds the reminder; switching it off stops it.
  a.seed('site_settings', { quoteReminderEnabled: true, quoteReminderDays: 2 });
  assert.equal(await a.run('2026-11-19T15:00:00Z'), 0);
  assert.equal(await a.run('2026-11-20T15:00:00Z'), 1);
  assert.match(a.emails[1].subject, /ORC-fresh/);
});

test('the reminder button refuses a quote that is off the air and works on a published one', async () => {
  const a = quoteReminderApp();
  const draft = await a.request('/private/quote/reminder', { quoteId: 'draft' });
  assert.equal(draft.status, 409);
  assert.match((await draft.json()).error, /fora do ar/);
  assert.equal((await a.request('/private/quote/reminder', { quoteId: 'answered' })).status, 409);
  const sent = await a.request('/private/quote/reminder', { quoteId: 'old' });
  assert.equal(sent.status, 200);
  const body = await sent.json();
  assert.ok(body.quote.reminderSentAt);
  assert.equal(body.quote.reminderCount, 1);
  assert.equal(a.emails.length, 1);
  assert.equal((await a.request('/private/quote/reminder', { quoteId: 'old' }, 'client-token')).status, 401);
  const events = await a.readKvJson(a.env, 'private_quote_events:old', []);
  assert.equal(events[0].action, 'lembrete_orcamento_enviado');
});

test('republishing restarts the reminder and can skip the announcement e-mail', async () => {
  const a = quoteReminderApp();
  await a.request('/private/quote/reminder', { quoteId: 'old' });
  const response = await a.request('/private/quote/publish', { quoteId: 'draft', sendEmail: false });
  assert.equal(response.status, 200);
  assert.equal(a.emails.length, 1);
  const republished = await a.readKvJson(a.env, 'private_quote:draft', null);
  assert.equal(republished.status, 'published');
  assert.equal(republished.reminderSentAt, null);
  assert.ok(republished.publishedSnapshot);
  await a.request('/private/quote/publish', { quoteId: 'old' });
  assert.equal(a.emails.length, 2);
  assert.match(a.emails[1].subject, /^Orçamento ORC-old/);
  assert.equal((await a.readKvJson(a.env, 'private_quote:old', null)).reminderSentAt, null);
});

test('the business dashboard sums real money, ranks next actions and leaves test clients out', async () => {
  const a = app();
  a.env.CLOUDINARY_CLOUD_NAME = 'demo';
  const now = Date.now();
  const ago = (days) => new Date(now - days * 86400000).toISOString();
  const recifeDay = (offset) => new Date(now - 3 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
  const justNow = new Date(now - 60000).toISOString();

  a.seed('private_clients_index', ['c', 't']);
  a.seed('private_client:t', { id: 't', name: 'Tester', email: 'tester@example.test', isTest: true });
  a.seed('private_quotes_index', ['q1', 'q2', 'q3', 'q4']);
  a.seed('private_quote:q1', { id: 'q1', clientId: 'c', title: 'Casamento', status: 'accepted', publishedSnapshot: { totalCents: 100000 },
    publishedAt: ago(3), viewedAt: ago(2), acceptedAt: justNow, paymentStatus: 'approved', paymentApprovedAt: justNow,
    paymentAmountCents: 30000, paymentBalanceCents: 70000, serviceDate: recifeDay(5), serviceLocation: 'Olinda' });
  a.seed('private_quote:q2', { id: 'q2', clientId: 'c', title: 'Ensaio', status: 'viewed', publishedSnapshot: { totalCents: 50000 },
    publishedAt: ago(5), viewedAt: ago(4), validUntil: recifeDay(20) });
  a.seed('private_quote:q3', { id: 'q3', clientId: 't', isTest: true, title: 'Teste', status: 'accepted', publishedSnapshot: { totalCents: 999900 },
    publishedAt: ago(2), acceptedAt: justNow, paymentStatus: 'approved', paymentApprovedAt: justNow, paymentAmountCents: 999900 });
  a.seed('private_quote:q4', { id: 'q4', clientId: 'c', title: 'Evento', status: 'published', publishedSnapshot: { totalCents: 20000 },
    publishedAt: ago(5), validUntil: recifeDay(2) });

  a.seed('private_galleries_index', ['g', 'g2', 'g3', 'gt']);
  a.seed('private_gallery:g', { id: 'g', slug: 'race', clientId: 'c', title: 'Race', status: 'editing', selectionCompletedAt: ago(20) });
  a.seed('private_gallery:g2', { id: 'g2', clientId: 'c', title: 'Formatura', status: 'final', selectionCompletedAt: ago(12), updatedAt: ago(2) });
  a.seed('private_gallery_events:g2', [
    { action: 'admin_concluiu_entrega', createdAt: ago(2) },
    { action: 'pagamento_aprovado', createdAt: justNow, details: { paymentId: 'p1', amountCents: 2000 } },
    { action: 'pagamento_aprovado', createdAt: justNow, details: { paymentId: 'p1', amountCents: 2000 } },
  ]);
  a.seed('private_gallery:g3', { id: 'g3', clientId: 'c', title: 'Aniversário', status: 'selection', createdAt: ago(10) });
  a.seed('private_gallery_events:g3', [{ action: 'admin_publicou_galeria', createdAt: ago(8) }]);
  a.seed('private_gallery:gt', { id: 'gt', clientId: 't', title: 'Galeria teste', status: 'editing', selectionCompletedAt: ago(90) });
  const put = a.sqlite.prepare('INSERT INTO gallery_records (key, value) VALUES (?, ?)');
  put.run('photo_like:portfolio/Casamento:portfolio/Casamento/a', '5');
  put.run('photo_like:portfolio/Casamento:portfolio/Casamento/b', '2');

  const res = await a.request('/private/dashboard');
  assert.equal(res.status, 200);
  const { dashboard } = await res.json();
  assert.doesNotMatch(JSON.stringify(dashboard), /Tester|Galeria teste/);
  assert.equal(dashboard.money.receivedMonthCents, 32000); // entrada + fotos extras (pagamento repetido conta uma vez)
  assert.equal(dashboard.money.extrasYearCents, 2000);
  assert.equal(dashboard.money.contractedMonthCents, 100000);
  assert.equal(dashboard.money.toReceiveCents, 70000);
  assert.equal(dashboard.money.openPipelineCents, 70000);
  assert.deepEqual({ ...dashboard.funnel }, { sent: 3, viewed: 2, accepted: 1, paid: 1, conversionPercent: 33, averageDaysToAccept: 3 });
  assert.equal(dashboard.monthly.length, 12);
  assert.equal(dashboard.monthly[11].receivedCents, 32000);
  assert.deepEqual([dashboard.galleries.editing, dashboard.galleries.selection, dashboard.galleries.late], [1, 1, 1]);
  assert.deepEqual([dashboard.galleries.deliveredYear, dashboard.galleries.averageDeliveryDays], [1, 10]);
  assert.deepEqual([dashboard.agenda.length, dashboard.agenda[0].daysUntil, dashboard.agenda[0].balanceCents], [1, 5, 70000]);

  const kinds = dashboard.actions.map((action) => action.kind);
  assert.equal(dashboard.actions[0].tone, 'danger');
  assert.equal(kinds[0], 'editing');
  for (const kind of ['quote_viewed', 'quote_unopened', 'quote_expiring', 'gallery_unopened', 'review', 'session', 'balance']) {
    assert.ok(kinds.includes(kind), kind);
  }
  assert.ok(dashboard.actions.every((action) => action.href.startsWith('/admin/')));
  assert.deepEqual([dashboard.likes.total, dashboard.likes.top[0].likes, dashboard.likes.top[0].albumName], [7, 5, 'Casamento']);
  assert.match(dashboard.likes.top[0].thumbUrl, /^https:\/\/res\.cloudinary\.com\/demo\/image\/upload\/.+portfolio\/Casamento\/a$/);

  // Pedido de avaliação já agendado tira a sugestão; cliente não vê o painel.
  put.run('review_request:g2', JSON.stringify({ galleryId: 'g2', sendAt: ago(0) }));
  const again = (await (await a.request('/private/dashboard')).json()).dashboard;
  assert.ok(!again.actions.some((action) => action.kind === 'review'));
  assert.equal((await a.request('/private/dashboard', undefined, 'client-token')).status, 401);
});

test('a link gallery needs a verified account; nobody can register on someone else\'s e-mail without the code', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => {
    assert.equal(url, 'https://api.resend.com/emails');
    emails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'email_' + emails.length }));
  };
  const call = async (path, body, token) => {
    const res = await a.request(path, body, token);
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  a.seed('private_quotes_index', []);

  // The admin turns a gallery into "anyone with the link": no client, random token.
  const saved = await call('/private/galleries', { id: 'g', accessMode: 'link', title: 'Workshop de café' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.gallery.clientId, '');
  const t = saved.data.gallery.shareToken;
  assert.match(t, /^[A-Za-z0-9_-]{16,}$/);
  assert.equal((await call('/private/gallery/publish', { galleryId: 'g' })).status, 400);
  // The former client no longer reaches it by the private page.
  assert.equal((await call('/client-gallery?slug=race', undefined, 'client-token')).status, 403);

  const info = await call('/shared-gallery?t=' + t, undefined, 'nobody');
  assert.equal(info.status, 200);
  assert.deepEqual([info.data.gallery.title, info.data.gallery.totalImages], ['Workshop de café', 3]);
  assert.equal(JSON.stringify(info.data).includes('client@'), false);
  assert.equal((await call('/shared-gallery?t=wrong_token_wrong_token', undefined, 'nobody')).status, 404);
  assert.equal((await call('/shared-gallery/photos?t=' + t, undefined, 'nobody')).status, 401);

  // Registration only with a valid link, and the account exists only after the e-mailed code.
  assert.equal((await call('/client-auth/register', { t: 'wrong_token_wrong_token', name: 'Ana', email: 'ana@example.test' })).status, 404);
  assert.equal((await call('/client-auth/register', { t, name: 'Ana', email: 'not-an-email' })).status, 400);
  assert.equal((await call('/client-auth/register', { t, name: 'Ana Lima', email: 'ana@example.test' })).status, 200);
  assert.equal((await call('/client-auth/register', { t, name: 'Ana Lima', email: 'ana@example.test' })).status, 429);
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ['ana@example.test']);
  const code = emails[0].subject.match(/^\d{6}/)[0];
  assert.equal((await call('/client-auth/login', { email: 'ana@example.test', password: 'segredo1' })).status, 401);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await call('/client-auth/register/confirm', { t, name: 'Ana Lima', email: 'ana@example.test', password: 'segredo1', code: wrong })).status, 400);
  const confirmed = await call('/client-auth/register/confirm', { t, name: 'Ana Lima', email: 'ana@example.test', password: 'segredo1', code });
  assert.equal(confirmed.status, 201);
  const session = confirmed.data.token;
  assert.equal((await call('/client-auth/register/confirm', { t, name: 'Ana Lima', email: 'ana@example.test', password: 'outra123', code })).status, 400);

  const photos = await call('/shared-gallery/photos?t=' + t, undefined, session);
  assert.equal(photos.status, 200);
  assert.equal(photos.data.images.length, 3);
  assert.ok(photos.data.images.every((image) => image.downloadUrl));
  assert.equal((await call('/shared-gallery/download-event', { t, publicId: 'a' }, session)).status, 200);
  // The visitor sees the gallery on their dashboard, but none of the client's private things.
  const mine = await call('/client-galleries', undefined, session);
  assert.deepEqual(mine.data.galleries.map((item) => [item.id, item.accessMode]), [['g', 'link']]);
  assert.equal((await call('/client-gallery?slug=race', undefined, session)).status, 403);

  const detail = await call('/private/gallery?id=g');
  assert.equal(detail.data.shareUrl, 'https://marcelconde.com.br/clientes/fotos/?g=' + t);
  assert.deepEqual(detail.data.visitors.map((v) => [v.email, v.name, v.downloads]), [['ana@example.test', 'Ana Lima', 1]]);
  const dashboard = await call('/private/dashboard');
  assert.equal(dashboard.data.dashboard.galleries.items.length, 0);

  // Someone else using the e-mail of an existing account only triggers a notice; no code, no change.
  await a.env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key >= 'signup_code:' AND key < 'signup_code;'").run();
  assert.equal((await call('/client-auth/register', { t, name: 'Intruso', email: 'ana@example.test' })).status, 200);
  assert.match(emails.at(-1).subject, /^Você já tem conta/);

  // A visitor without a client record can still reset the password.
  assert.equal((await call('/client-auth/forgot', { email: 'ana@example.test' })).status, 200);
  assert.match(emails.at(-1).html, /redefinir=/);
  const reset = emails.at(-1).html.match(/redefinir=([A-Za-z0-9_%-]+)/)[1];
  assert.equal((await call('/client-auth/reset', { token: decodeURIComponent(reset), password: 'novasenha1' })).status, 200);
  assert.equal((await call('/client-auth/login', { email: 'ana@example.test', password: 'novasenha1' })).status, 200);

  // A new link or going back to one client kills the old link.
  const renewed = await call('/private/galleries', { id: 'g', resetShareToken: true });
  assert.notEqual(renewed.data.gallery.shareToken, t);
  assert.equal((await call('/shared-gallery?t=' + t, undefined, 'nobody')).status, 404);
  // Who had entered loses it from the dashboard until opening the new link; the access history stays.
  const again = { email: detail.data.visitors[0].email, password: 'novasenha1' };
  const after = (await call('/client-auth/login', again)).data.token;
  assert.equal((await call('/client-galleries', undefined, after)).data.galleries.length, 0);
  assert.equal((await call('/private/gallery?id=g')).data.visitors.length, 1);
  assert.equal((await call('/shared-gallery/photos?t=' + renewed.data.gallery.shareToken, undefined, after)).status, 200);
  assert.deepEqual((await call('/client-galleries', undefined, after)).data.galleries.map((item) => item.url),
    ['https://marcelconde.com.br/clientes/fotos/?g=' + renewed.data.gallery.shareToken]);
  const closed = await call('/private/galleries', { id: 'g', accessMode: 'client', clientId: 'c' });
  assert.equal(closed.data.gallery.shareToken, undefined);
  assert.equal((await call('/shared-gallery?t=' + renewed.data.gallery.shareToken, undefined, 'nobody')).status, 404);
});

test('sign-up codes stop after five wrong guesses', async () => {
  const a = app();
  a.env.RESEND_API_KEY = 'resend-test';
  const emails = [];
  a.context.fetch = async (url, options = {}) => { emails.push(JSON.parse(options.body)); return new Response('{"id":"x"}'); };
  const gallery = await a.savePrivateGallery(a.env, { id: 'g', accessMode: 'link' });
  const t = gallery.shareToken;
  await a.request('/client-auth/register', { t, name: 'Bia', email: 'bia@example.test' });
  const code = emails[0].subject.match(/^\d{6}/)[0];
  const wrong = code === '000000' ? '111111' : '000000';
  const confirm = (value) => a.request('/client-auth/register/confirm', { t, name: 'Bia', email: 'bia@example.test', password: 'segredo1', code: value });
  for (let i = 0; i < 5; i += 1) assert.equal((await confirm(wrong)).status, 400);
  assert.equal((await confirm(code)).status, 429);
  assert.equal((await confirm(code)).status, 400);
});
