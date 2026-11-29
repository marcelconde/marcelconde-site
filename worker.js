function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token",
    "Access-Control-Max-Age": "86400",
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

function errorJson(message, status = 500, extra = {}) {
  return json({ error: message, ...extra }, status);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

function cacheHeaders(seconds = 60) {
  return {
    "Cache-Control": `public, max-age=${seconds}`,
    "X-Worker-Cache-TTL": String(seconds),
  };
}

function makeCacheKey(requestUrl) {
  const url = new URL(requestUrl);
  url.searchParams.delete("refresh");
  url.searchParams.delete("v");
  url.searchParams.delete("_");
  return new Request(url.toString(), { method: "GET" });
}

function withCacheStatus(response, status) {
  const headers = new Headers(response.headers);
  headers.set("X-Worker-Cache", status);
  return new Response(response.body, { status: response.status, headers });
}

function getAssetName(asset) {
  const publicIdLastPart = String(asset.public_id || "").split("/").pop();
  return [asset.display_name, asset.filename, publicIdLastPart, asset.public_id]
    .filter(Boolean).join(" ").toLowerCase();
}

function pickCover(images) {
  return (
    images.find((img) => {
      const name = getAssetName(img);
      return (
        name === "0_capa" ||
        name.startsWith("0_capa") ||
        name.includes("/0_capa") ||
        name.includes(" 0_capa")
      );
    }) || images[0] || null
  );
}

function albumCoverKey(path = "") {
  return `album_cover:${path}`;
}

const HIDDEN_ALBUMS_KEY = "portfolio_hidden_albums";

// Álbuns do portfólio ocultos no admin. Ocultar um álbum esconde também os que estão dentro dele.
async function getHiddenAlbums(env) {
  if (!env.LIKES_KV) return [];
  const list = await env.LIKES_KV.get(HIDDEN_ALBUMS_KEY, "json");
  return Array.isArray(list) ? list.filter((path) => typeof path === "string") : [];
}

function isAlbumHidden(hidden = [], path = "") {
  return hidden.some((item) => path === item || path.startsWith(`${item}/`));
}

const PORTFOLIO_ORDER_KEY = "portfolio_album_order";

// Ordem dos álbuns no site, escolhida no admin: { pasta-mãe: [caminhos dos álbuns de dentro] }.
async function getPortfolioOrder(env) {
  if (!env.LIKES_KV) return {};
  const order = await env.LIKES_KV.get(PORTFOLIO_ORDER_KEY, "json");
  return order && typeof order === "object" && !Array.isArray(order) ? order : {};
}

// Álbuns fora da ordem salva (os criados depois) vêm no fim, na ordem do Cloudinary.
function sortAlbums(albums = [], order = []) {
  if (!Array.isArray(order) || !order.length) return albums;
  const position = new Map(order.map((path, index) => [path, index]));
  return albums.map((album, index) => ({ album, index }))
    .sort((a, b) => (position.get(a.album.path) ?? order.length + a.index) - (position.get(b.album.path) ?? order.length + b.index))
    .map(({ album }) => album);
}

function deletedAssetsKey(path = "") {
  return `album_deleted_assets:${path}`;
}

// ── CURTIDAS DO PORTFÓLIO ─────────────────────────────────────
// One like per visitor (hashed IP) per photo, a per-hour cap per visitor, atomic
// counts in D1 and one daily e-mail instead of one e-mail per like.
const LIKES_PER_VISITOR_PER_HOUR = 60;
const LIKE_DIGEST_UTC_HOUR = 23; // 20h em Recife

function photoLikePrefix(album) {
  return `photo_like:${album}:`;
}

async function visitorHash(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${authPepper(env)}:${ip}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function likeRateKey(hour, visitor) {
  return `like_rate:${String(hour).padStart(10, "0")}:${visitor}`;
}

async function readPhotoLikes(env, album) {
  const prefix = photoLikePrefix(album);
  const { results = [] } = await env.GALLERY_DB.prepare(
    "SELECT key, value FROM gallery_records WHERE substr(key, 1, ?) = ?"
  ).bind(prefix.length, prefix).all();
  return Object.fromEntries(results.map((row) => [row.key.slice(prefix.length), Number(JSON.parse(row.value)) || 0]));
}

async function deletePhotoLikes(env, album, publicId = "") {
  if (!env.GALLERY_DB) return;
  const prefix = publicId ? `${photoLikePrefix(album)}${publicId}` : photoLikePrefix(album);
  await env.GALLERY_DB.prepare(
    publicId ? "DELETE FROM gallery_records WHERE key = ?" : "DELETE FROM gallery_records WHERE substr(key, 1, ?) = ?"
  ).bind(...(publicId ? [prefix] : [prefix.length, prefix])).run();
}

async function recordPhotoLike(env, request, { album, albumName, publicId }) {
  const db = env.GALLERY_DB;
  const visitor = await visitorHash(env, request);
  const hour = Math.floor(Date.now() / 3600000);
  const rateKey = likeRateKey(hour, visitor);
  await db.prepare(`INSERT INTO gallery_records (key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`).bind(rateKey).run();
  const rate = await db.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(rateKey).first();
  if (Number(rate?.value) > LIKES_PER_VISITOR_PER_HOUR) return { limited: true };

  const likeKey = `${photoLikePrefix(album)}${publicId}`;
  const seen = await db.prepare("INSERT OR IGNORE INTO gallery_records (key, value) VALUES (?, ?)")
    .bind(`like_seen:${album}:${publicId}:${visitor}`, JSON.stringify(new Date().toISOString())).run();
  if ((seen.meta?.changes ?? seen.changes) === 1) {
    await db.prepare(`INSERT INTO gallery_records (key, value) VALUES (?, '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`).bind(likeKey).run();
    await db.prepare("INSERT INTO gallery_records (key, value) VALUES (?, ?)")
      .bind(`like_event:${new Date().toISOString()}:${randomToken(6)}`, JSON.stringify({ album, albumName, publicId })).run();
  }
  const count = await db.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(likeKey).first();
  return { likes: Number(count ? JSON.parse(count.value) : 0) };
}

// Once a day: one e-mail with the day's likes per album, then old rate counters are dropped.
async function sendLikeDigest(env, now = new Date()) {
  if (!env.GALLERY_DB) return { sent: false };
  const hour = Math.floor(now.getTime() / 3600000);
  await env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key >= 'like_rate:' AND key < ?")
    .bind(likeRateKey(hour - 1, "")).run();
  if (now.getUTCHours() !== LIKE_DIGEST_UTC_HOUR) return { sent: false };

  const { results = [] } = await env.GALLERY_DB.prepare(
    "SELECT key, value FROM gallery_records WHERE key >= 'like_event:' AND key < 'like_event;' ORDER BY key LIMIT 1000"
  ).all();
  if (!results.length) return { sent: false };
  const albums = new Map();
  for (const row of results) {
    const event = JSON.parse(row.value);
    const entry = albums.get(event.album) || { name: event.albumName || event.album, likes: 0, photos: new Set() };
    entry.likes += 1;
    entry.photos.add(event.publicId);
    albums.set(event.album, entry);
  }
  const total = results.length;
  const rows = [...albums.entries()].sort((a, b) => b[1].likes - a[1].likes).map(([album, entry]) => {
    const url = `https://marcelconde.com.br/categoria.html?slug=${encodeURIComponent(album)}`;
    return `<p style="margin:0 0 8px;"><a href="${emailHtml(url)}">${emailHtml(entry.name)}</a>: ${entry.likes} curtida${entry.likes === 1 ? "" : "s"} em ${entry.photos.size} foto${entry.photos.size === 1 ? "" : "s"}</p>`;
  }).join("");
  const html = emailLayout(env, {
    preheader: `${total} curtida${total === 1 ? "" : "s"} no portfólio hoje.`,
    eyebrow: "Curtidas do dia",
    title: `${total} curtida${total === 1 ? "" : "s"} no portfólio`,
    intro: "Resumo das fotos curtidas pelos visitantes nas últimas 24 horas.",
    body: rows,
    ctaLabel: "Ver curtidas no admin",
    ctaUrl: "https://marcelconde.com.br/admin/",
    reason: "Você recebeu este e-mail porque este endereço recebe notificações administrativas da plataforma.",
  });
  await sendResendMessage(env, {
    to: ["contato@marcelconde.com.br"],
    subject: `❤️ ${total} curtida${total === 1 ? "" : "s"} no portfólio hoje`,
    html,
  });
  const last = results[results.length - 1].key;
  await env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key >= 'like_event:' AND key <= ?").bind(last).run();
  return { sent: true, total };
}

// ── ORDEM DAS FOTOS DO PORTFÓLIO ──────────────────────────────
function albumOrderKey(path = "") {
  return `album_order:${path}`;
}

async function getAlbumOrder(env, path = "") {
  if (!env.LIKES_KV || !path) return [];
  const order = await env.LIKES_KV.get(albumOrderKey(path), "json");
  return Array.isArray(order) ? order.filter((id) => typeof id === "string") : [];
}

async function getStoredCover(env, path = "") {
  if (!env.LIKES_KV || !path) return null;
  return env.LIKES_KV.get(albumCoverKey(path), "json");
}

async function saveStoredCover(env, path = "", publicId = "") {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const cleanPublicId = sanitizePublicId(publicId);
  if (!path || !cleanPublicId) throw new Error("Missing cover data");

  const cover = {
    public_id: cleanPublicId,
    updatedAt: new Date().toISOString(),
  };

  await env.LIKES_KV.put(albumCoverKey(path), JSON.stringify(cover));
  return cover;
}

async function getDeletedAssets(env, path = "") {
  if (!env.LIKES_KV || !path) return new Set();
  const deleted = await env.LIKES_KV.get(deletedAssetsKey(path), "json");
  const ids = Array.isArray(deleted) ? deleted : Object.keys(deleted || {});
  return new Set(ids.map(sanitizePublicId).filter(Boolean));
}

async function rememberDeletedAsset(env, path = "", publicId = "") {
  if (!env.LIKES_KV || !path || !publicId) return;
  const cleanPublicId = sanitizePublicId(publicId);
  if (!cleanPublicId) return;

  const key = deletedAssetsKey(path);
  const deleted = (await env.LIKES_KV.get(key, "json")) || {};
  deleted[cleanPublicId] = new Date().toISOString();
  await env.LIKES_KV.put(key, JSON.stringify(deleted), { expirationTtl: 7 * 24 * 60 * 60 });
}

function userIndexKey() {
  return "admin_users_index";
}

function inviteIndexKey() {
  return "admin_invites_index";
}

function auditLogKey() {
  return "admin_audit_logs";
}

function privateClientsIndexKey() {
  return "private_clients_index";
}

function privateClientKey(id) {
  return `private_client:${id}`;
}

function privateGalleriesIndexKey() {
  return "private_galleries_index";
}

function privateGalleryKey(id) {
  return `private_gallery:${id}`;
}

function privateGalleryBySlugKey(slug) {
  return `private_gallery_slug:${slug}`;
}

function privateGalleryImagesKey(id) {
  return `private_gallery_images:${id}`;
}

function privateGallerySelectionKey(id) {
  return `private_gallery_selection:${id}`;
}

function privateGalleryEventsKey(id) {
  return `private_gallery_events:${id}`;
}

function privateGalleryPaymentKey(id) {
  return `private_gallery_payment:${id}`;
}

function privateGalleryLatestPaymentKey(id) {
  return `private_gallery_latest_payment:${id}`;
}

function asaasPaymentKey(providerPaymentId, environment) {
  return `asaas_payment:${environment}:${providerPaymentId}`;
}

function privateQuotePaymentKey(quoteId) {
  return `private_quote_payment:${quoteId}`;
}

function clientUserKey(email) {
  return `client_user:${normalizeEmail(email)}`;
}

function clientSessionKey(token) {
  return `client_session:${token}`;
}

function clientGalleryInviteKey(token) {
  return `client_gallery_invite:${token}`;
}

function privateQuotesIndexKey() {
  return "private_quotes_index";
}

function privateQuoteKey(id) {
  return `private_quote:${id}`;
}

function privateQuoteEventsKey(id) {
  return `private_quote_events:${id}`;
}

function clientQuoteInviteKey(token) {
  return `client_quote_invite:${token}`;
}

function clientPasswordResetKey(token) {
  return `client_password_reset:${token}`;
}

function normalizeRole(role = "") {
  return role === "admin" ? "admin" : "editor";
}

function isSuperAdmin(user, env) {
  return normalizeEmail(user?.email || "") === adminEmail(env) || user?.role === "admin";
}

function publicUser(user = {}) {
  return {
    email: normalizeEmail(user.email || ""),
    name: user.name || user.email || "Usuário",
    role: normalizeRole(user.role || "editor"),
    createdAt: user.createdAt || null,
    updatedAt: user.updatedAt || null,
  };
}

function publicClientUser(user = {}) {
  return {
    email: normalizeEmail(user.email || ""),
    name: user.name || user.email || "Cliente",
    mustChangePassword: user.mustChangePassword === true,
    createdAt: user.createdAt || null,
    updatedAt: user.updatedAt || null,
  };
}

function usesGalleryDatabase(env, key) {
  return Boolean(env.GALLERY_DB) && /^(?:private_gallery(?:_|:)|private_galleries_index$|private_client:|private_clients_index$|admin_audit_logs$|review(?:_request)?:)/.test(key);
}

async function readKvJson(env, key, fallback) {
  if (usesGalleryDatabase(env, key)) {
    let row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
    if (!row) {
      const raw = env.LIKES_KV ? await env.LIKES_KV.get(key) : null;
      let legacy = null;
      if (raw !== null) { try { legacy = JSON.parse(raw); } catch { legacy = raw; } }
      // Import once. Concurrent imports must never replace a newer D1 write.
      await env.GALLERY_DB.prepare("INSERT OR IGNORE INTO gallery_records (key, value) VALUES (?, ?)")
        .bind(key, JSON.stringify(legacy)).run();
      row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
    }
    return JSON.parse(row.value) ?? fallback;
  }
  if (!env.LIKES_KV) return fallback;
  return (await env.LIKES_KV.get(key, "json")) ?? fallback;
}

async function writeKvJson(env, key, value, options) {
  if (usesGalleryDatabase(env, key)) {
    return env.GALLERY_DB.prepare("INSERT INTO gallery_records (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(key, JSON.stringify(value)).run();
  }
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  return env.LIKES_KV.put(key, JSON.stringify(value), options);
}

async function deleteGalleryRecord(env, key) {
  if (usesGalleryDatabase(env, key)) await writeKvJson(env, key, null);
  if (env.LIKES_KV) await env.LIKES_KV.delete(key);
}

async function changeStoredIds(env, key, changes, blockedIntentKey = "") {
  const current = await readKvJson(env, key, []);
  if (usesGalleryDatabase(env, key)) {
    // Each statement changes only its own photo, without replacing concurrent favorites.
    const blocked = blockedIntentKey
      ? "AND NOT EXISTS (SELECT 1 FROM gallery_records AS intent WHERE intent.key = ? AND json_extract(intent.value, '$.status') IN ('creating', 'pending'))"
      : "";
    const result = await env.GALLERY_DB.prepare(`
      UPDATE gallery_records SET value = (
        SELECT json_group_array(value) FROM (
          SELECT value FROM json_each(CASE WHEN gallery_records.value = 'null' THEN '[]' ELSE gallery_records.value END)
          WHERE value NOT IN (SELECT json_extract(value, '$.publicId') FROM json_each(?))
          UNION ALL
          SELECT json_extract(value, '$.publicId') FROM json_each(?) WHERE json_extract(value, '$.selected') = 1
        )
      ) WHERE key = ? ${blocked}
    `).bind(JSON.stringify(changes), JSON.stringify(changes), key,
      ...(blockedIntentKey ? [blockedIntentKey] : [])).run();
    if (blockedIntentKey && (result.meta?.changes ?? result.changes) !== 1) return null;
    return readKvJson(env, key, []);
  }
  const next = new Set(current);
  changes.forEach(({ publicId, selected }) => selected ? next.add(publicId) : next.delete(publicId));
  await writeKvJson(env, key, [...next]);
  return [...next];
}

async function changeGalleryFavorites(env, galleryId, changes) {
  return changeStoredIds(env, privateGallerySelectionKey(galleryId), changes, `asaas_intent:gallery:${galleryId}`);
}

async function prependStoredEvent(env, key, event, limit) {
  const events = await readKvJson(env, key, []);
  if (usesGalleryDatabase(env, key)) {
    await env.GALLERY_DB.prepare(`UPDATE gallery_records SET value = (
      SELECT json_group_array(json(value)) FROM (
        SELECT ? AS value UNION ALL
        SELECT value FROM json_each(CASE WHEN gallery_records.value = 'null' THEN '[]' ELSE gallery_records.value END) LIMIT ?
      )
    ) WHERE key = ?`).bind(JSON.stringify(event), limit, key).run();
  } else await writeKvJson(env, key, [event, ...events].slice(0, limit));
}

async function getUserEmails(env) {
  const emails = await readKvJson(env, userIndexKey(), []);
  const main = await getAdminUser(env, adminEmail(env));
  if (main && !emails.includes(main.email)) return [...emails, main.email];
  return emails;
}

async function saveUserEmails(env, emails) {
  const unique = [...new Set(emails.map(normalizeEmail).filter(Boolean))].sort();
  await writeKvJson(env, userIndexKey(), unique);
  return unique;
}

async function getAdminUser(env, email) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !env.LIKES_KV) return null;
  return env.LIKES_KV.get(`admin_user:${cleanEmail}`, "json");
}

async function saveAdminUser(env, user) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const cleanEmail = normalizeEmail(user.email || "");
  if (!cleanEmail) throw new Error("Missing user email");

  const now = new Date().toISOString();
  const existing = await getAdminUser(env, cleanEmail);
  const saved = {
    ...existing,
    ...user,
    email: cleanEmail,
    role: normalizeRole(user.role || existing?.role || (cleanEmail === adminEmail(env) ? "admin" : "editor")),
    name: user.name || existing?.name || cleanEmail,
    active: user.active !== false,
    createdAt: existing?.createdAt || user.createdAt || now,
    updatedAt: now,
  };

  await writeKvJson(env, `admin_user:${cleanEmail}`, saved);
  await saveUserEmails(env, [...await getUserEmails(env), cleanEmail]);
  return saved;
}

async function listAdminUsers(env) {
  const emails = await getUserEmails(env);
  const users = await Promise.all(emails.map(async (email) => {
    const [user, guard] = await Promise.all([getAdminUser(env, email), readLoginGuard(env, "admin", email)]);
    return user ? { ...publicUser(user), lock: publicLoginLock(guard) } : null;
  }));
  return users.filter(Boolean);
}

async function saveUserPassword(env, email, password, extra = {}) {
  const cleanEmail = normalizeEmail(email);
  const passwordHash = await hashPassword(password, "", authPepper(env));
  await clearLoginGuard(env, "admin", cleanEmail);
  return saveAdminUser(env, {
    ...extra,
    email: cleanEmail,
    passwordHash,
    active: true,
  });
}

async function getCurrentAdmin(request, env) {
  const token = getAdminToken(request);
  if (!token) return null;

  if (env.ADMIN_KEY && token === env.ADMIN_KEY) {
    return {
      email: adminEmail(env),
      name: env.ADMIN_NAME || "Marcel Conde",
      role: "admin",
      legacy: true,
    };
  }

  const session = await getSession(env, token);
  if (!session || await isBlockedByAdmin(env, "admin", session.email)) return null;
  return {
    email: normalizeEmail(session.email || ""),
    name: session.name || session.email || "Usuário",
    role: normalizeRole(session.role || "editor"),
  };
}

// Valida sessão do admin. ADMIN_KEY continua como fallback para links antigos.
async function checkAdmin(request, env) {
  return !!(await getCurrentAdmin(request, env));
}

async function requireAdminUser(request, env) {
  const user = await getCurrentAdmin(request, env);
  if (!user) return { error: errorJson("Unauthorized", 401), user: null };
  return { error: null, user };
}

async function requireSuperAdmin(request, env) {
  const { error, user } = await requireAdminUser(request, env);
  if (error) return { error, user: null };
  if (!isSuperAdmin(user, env)) return { error: errorJson("Acesso negado", 403), user: null };
  return { error: null, user };
}

async function appendAuditLog(env, request, user, action, entity, details = {}) {
  try {
    const event = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      userEmail: user?.email || null,
      userName: user?.name || null,
      userRole: user?.role || null,
      action,
      entity,
      details,
      ip: request.headers.get("CF-Connecting-IP") || "",
      userAgent: request.headers.get("User-Agent") || "",
    };
    await prependStoredEvent(env, auditLogKey(), event, 200);
  } catch (err) {
    console.error("Audit log failed:", err);
  }
}

async function mapLimit(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index], index);
    }
  }));
  return out;
}

// Fotos de um álbum do Cloudinary, sem as apagadas pelo admin, com a capa primeiro.
async function loadAlbumData(env, cloudName, auth, path) {
  const res = await fetchWithTimeout(
    `https://api.cloudinary.com/v1_1/${cloudName}/resources/search`,
    {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        expression: `asset_folder="${path}" AND resource_type:image`,
        sort_by: [{ public_id: "asc" }],
        max_results: 500,
        with_field: ["context", "metadata"],
      }),
    },
    15000
  );
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, text, contentType: res.headers.get("Content-Type") || "text/plain" };

  const data = JSON.parse(text);
  let images = (data.resources || []).map((r) => ({
    url: r.secure_url, public_id: r.public_id,
    display_name: r.display_name || "", filename: r.filename || "",
    width: r.width, height: r.height, format: r.format,
  }));
  const deletedAssets = await getDeletedAssets(env, path);
  if (deletedAssets.size) {
    images = images.filter((image) => !deletedAssets.has(sanitizePublicId(image.public_id)));
  }
  images.sort((a, b) => {
    const na = getAssetName(a), nb = getAssetName(b);
    return na < nb ? -1 : na > nb ? 1 : 0;
  });
  // An order saved in the admin wins; photos added later follow, by name.
  const [storedCover, order] = await Promise.all([getStoredCover(env, path), getAlbumOrder(env, path)]);
  if (order.length) {
    const position = new Map(order.map((id, index) => [id, index]));
    images = images.map((image, index) => ({ image, index }))
      .sort((a, b) => (position.get(a.image.public_id) ?? order.length + a.index) - (position.get(b.image.public_id) ?? order.length + b.index))
      .map(({ image }) => image);
  }
  let cover = null;
  let coverSource = "display_name";
  if (storedCover?.public_id) {
    cover = images.find((image) => image.public_id === storedCover.public_id) || null;
    if (cover) coverSource = "kv";
  }
  if (!cover) cover = pickCover(images);
  // Without a saved order the cover opens the album; with one, the admin chose the first photo.
  if (cover?.public_id && !order.length) {
    images = [cover, ...images.filter((image) => image.public_id !== cover.public_id)];
  }
  return {
    ok: true,
    data: {
      title: path.split("/").pop(), path,
      thumbnail: cover?.url ?? null, images,
      cover_public_id: cover?.public_id ?? null,
      cover_source: coverSource,
      cover_debug: cover ? { public_id: cover.public_id, display_name: cover.display_name, filename: cover.filename } : null,
      custom_order: order.length > 0,
    },
  };
}

// O portfólio inteiro numa resposta só (álbuns, sub-álbuns, capa, quantidade e algumas fotos de cada um).
// Montá-lo consulta o Cloudinary umas 40 vezes; por isso fica guardado e é refeito em segundo plano.
const PORTFOLIO_MAX_AGE_MS = 30 * 60 * 1000;

async function buildPortfolio(env, cloudName, auth) {
  const folders = async (path) => {
    const res = await fetchWithTimeout(
      `https://api.cloudinary.com/v1_1/${cloudName}/folders/${path}`,
      { headers: { Authorization: `Basic ${auth}` } },
      12000
    );
    if (!res.ok) throw new Error(`Cloudinary folders ${res.status}`);
    return ((await res.json()).folders || []).map((folder) => ({ title: folder.name, path: folder.path }));
  };
  const summary = async (path) => {
    const album = await loadAlbumData(env, cloudName, auth, path);
    if (!album.ok) throw new Error(`Cloudinary search ${album.status}`);
    const [cover] = album.data.images;
    return {
      cover: cover ? { url: cover.url, width: cover.width, height: cover.height } : null,
      count: album.data.images.length,
      samples: album.data.images.slice(0, 9).map((image) => image.url),
    };
  };
  const albums = await mapLimit(await folders("portfolio"), 4, async (album) => {
    const children = await mapLimit(await folders(album.path), 4, async (child) => ({ ...child, ...(await summary(child.path)), children: [] }));
    return { ...album, ...(await summary(album.path)), children };
  });
  const about = await loadAlbumData(env, cloudName, auth, "site/about").catch(() => null);
  return {
    generatedAt: new Date().toISOString(),
    albums,
    about: about?.ok ? about.data.thumbnail : null,
  };
}

function visiblePortfolio(portfolio, hidden = [], order = {}) {
  if (!hidden.length && !Object.keys(order).length) return portfolio;
  const shown = (album) => !isAlbumHidden(hidden, album.path);
  return {
    ...portfolio,
    albums: sortAlbums(portfolio.albums.filter(shown), order.portfolio)
      .map((album) => ({ ...album, children: sortAlbums((album.children || []).filter(shown), order[album.path]) })),
  };
}

function portfolioSitemap(portfolio) {
  const day = String(portfolio.generatedAt || "").slice(0, 10);
  const slugs = [];
  for (const album of portfolio.albums) {
    const slug = album.path.replace(/^portfolio\//, "");
    if (album.count || album.children.some((child) => child.count)) slugs.push(slug);
    for (const child of album.children) if (child.count) slugs.push(child.path.replace(/^portfolio\//, ""));
  }
  const escape = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const urls = slugs.map((slug) => `  <url><loc>${escape(`https://marcelconde.com.br/categoria.html?slug=${encodeURIComponent(slug)}`)}</loc>${day ? `<lastmod>${day}</lastmod>` : ""}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

function isAllowedAssetPath(path) {
  return (
    path === "portfolio" ||
    path.startsWith("portfolio/") ||
    path === "site" ||
    path.startsWith("site/")
  );
}

function cleanDisplayName(name = "") {
  return String(name)
    .replace(/\//g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function slugify(value = "") {
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || `galeria-${Date.now()}`;
}

// Clients see photos in camera order (file name), whatever order the uploads finished in.
function sortImagesByFilename(images = []) {
  const collator = new Intl.Collator("pt-BR", { numeric: true, sensitivity: "base" });
  const name = (image) => String(image?.filename || image?.display_name || image?.public_id || "");
  return [...images].sort((a, b) => collator.compare(name(a), name(b)));
}

function cleanGalleryText(value = "", max = 1000) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim()
    .slice(0, max);
}

function normalizeWatermark(input = {}) {
  const allowedPositions = [
    "center",
    "top-left",
    "top",
    "top-right",
    "left",
    "right",
    "bottom-left",
    "bottom",
    "bottom-right",
  ];

  return {
    enabled: input.enabled === true,
    logoUrl: String(input.logoUrl || "").trim(),
    opacity: Math.min(Math.max(Number(input.opacity ?? 0.28), 0.05), 0.85),
    size: Math.min(Math.max(Number(input.size ?? 180), 80), 520),
    position: allowedPositions.includes(input.position)
      ? input.position
      : "center",
  };
}

function clampNumber(value, min, max, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

function normalizePercent(value = 0) {
  return Math.round(clampNumber(value, 0, 95, 0) * 100) / 100;
}

function normalizeSelectionLimit(value, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return Math.max(0, Math.min(Math.round(Number(fallback) || 0), 2000));
  return Math.max(0, Math.min(Math.round(parsed), 2000));
}

/** @param {unknown} value */
function normalizeMoneyCents(value) {
  if (typeof value === "string") {
    const normalized = value
      .replace(/[^\d,.-]/g, "")
      .replace(/\./g, "")
      .replace(",", ".");
    const parsed = Number(normalized);
    return Math.max(0, Math.min(Math.round((Number.isFinite(parsed) ? parsed : 0) * 100), 5000000));
  }
  return Math.max(0, Math.min(Math.round(Number(value || 0)), 5000000));
}

function normalizeGalleryCommerce(input = {}, existing = {}) {
  const quantityEnabled = input.quantityDiscountEnabled === undefined
    ? existing.quantityDiscountEnabled === true
    : input.quantityDiscountEnabled === true || input.quantityDiscountEnabled === "true";

  return {
    extraPhotoPriceCents: normalizeMoneyCents(input.extraPhotoPriceCents ?? existing.extraPhotoPriceCents ?? 0),
    allPhotosDiscountPercent: normalizePercent(input.allPhotosDiscountPercent ?? existing.allPhotosDiscountPercent ?? 0),
    quantityDiscountEnabled: quantityEnabled,
    quantityDiscountMinPhotos: Math.max(0, Math.min(Math.round(Number(input.quantityDiscountMinPhotos ?? existing.quantityDiscountMinPhotos ?? 0)), 2000)),
    quantityDiscountPercent: normalizePercent(input.quantityDiscountPercent ?? existing.quantityDiscountPercent ?? 0),
  };
}

function uniquePublicIds(selection = []) {
  return [...new Set((selection || []).filter(Boolean))];
}

function calculateSelectionPricingRaw(gallery = {}, images = [], selection = []) {
  const selectedPublicIds = uniquePublicIds(selection);
  const selectedTotal = selectedPublicIds.length;
  const totalImages = images.length;
  const includedPhotos = Math.max(0, Math.round(Number(gallery.selectionLimit || 0)));
  const extraCount = Math.max(0, selectedTotal - includedPhotos);
  const unitPriceCents = normalizeMoneyCents(gallery.extraPhotoPriceCents || 0);
  const subtotalCents = extraCount * unitPriceCents;
  const selectedAll = totalImages > 0 && selectedTotal >= totalImages;

  let discountType = "none";
  let discountLabel = "";
  let discountPercent = 0;

  if (subtotalCents > 0) {
    if (selectedAll && normalizePercent(gallery.allPhotosDiscountPercent || 0) > 0) {
      discountType = "all_photos";
      discountLabel = "Desconto por todas as fotos";
      discountPercent = normalizePercent(gallery.allPhotosDiscountPercent || 0);
    } else if (
      gallery.quantityDiscountEnabled === true &&
      Number(gallery.quantityDiscountMinPhotos || 0) > 0 &&
      selectedTotal >= Number(gallery.quantityDiscountMinPhotos || 0) &&
      normalizePercent(gallery.quantityDiscountPercent || 0) > 0
    ) {
      discountType = "quantity";
      discountLabel = `Desconto a partir de ${Number(gallery.quantityDiscountMinPhotos || 0)} fotos`;
      discountPercent = normalizePercent(gallery.quantityDiscountPercent || 0);
    }
  }

  const discountCents = Math.round(subtotalCents * (discountPercent / 100));
  const totalCents = Math.max(0, subtotalCents - discountCents);

  return {
    includedPhotos,
    selectedTotal,
    totalImages,
    extraCount,
    unitPriceCents,
    subtotalCents,
    discountType,
    discountLabel,
    discountPercent,
    discountCents,
    totalCents,
    selectedAll,
    requiresPayment: totalCents > 0,
    canCompleteWithoutPayment: selectedTotal >= includedPhotos && totalCents === 0,
    needsMoreIncludedPhotos: includedPhotos > 0 && selectedTotal < includedPhotos,
  };
}

function completedSelectionBaseline(gallery = {}, selection = []) {
  if (!gallery.selectionCompletedAt) return [];
  const locked = uniquePublicIds(gallery.selectionLockedPublicIds || []);
  return locked.length ? locked : uniquePublicIds(selection);
}

function selectionDiff(previous = [], current = []) {
  const previousIds = uniquePublicIds(previous);
  const currentIds = uniquePublicIds(current);
  const previousSet = new Set(previousIds);
  const currentSet = new Set(currentIds);

  return {
    addedPublicIds: currentIds.filter((publicId) => !previousSet.has(publicId)),
    removedPublicIds: previousIds.filter((publicId) => !currentSet.has(publicId)),
  };
}

function selectionChanged(previous = [], current = []) {
  const diff = selectionDiff(previous, current);
  return diff.addedPublicIds.length > 0 || diff.removedPublicIds.length > 0;
}

function calculateSelectionPricing(gallery = {}, images = [], selection = [], baselineSelection = null) {
  const current = calculateSelectionPricingRaw(gallery, images, selection);
  const baseline = Array.isArray(baselineSelection)
    ? uniquePublicIds(baselineSelection)
    : completedSelectionBaseline(gallery, selection);

  if (!baseline.length) return current;

  const locked = calculateSelectionPricingRaw(gallery, images, baseline);
  const extraCount = Math.max(0, current.extraCount - locked.extraCount);
  const subtotalCents = Math.max(0, current.subtotalCents - locked.subtotalCents);
  const discountCents = Math.max(0, current.discountCents - locked.discountCents);
  const totalCents = Math.max(0, current.totalCents - locked.totalCents);

  return {
    ...current,
    extraCount,
    subtotalCents,
    discountCents,
    totalCents,
    lockedSelectedTotal: locked.selectedTotal,
    lockedExtraCount: locked.extraCount,
    lockedTotalCents: locked.totalCents,
    totalExtraCount: current.extraCount,
    totalSubtotalCents: current.subtotalCents,
    totalDiscountCents: current.discountCents,
    totalSelectionCents: current.totalCents,
    additionalSelection: true,
    requiresPayment: totalCents > 0,
    canCompleteWithoutPayment: current.selectedTotal >= current.includedPhotos && totalCents === 0,
    needsMoreIncludedPhotos: current.needsMoreIncludedPhotos,
  };
}

function publicPrivateGallery(gallery = {}, images = [], selection = []) {
  const selected = new Set(selection);
  const pricing = calculateSelectionPricing(gallery, images, selection);
  return {
    id: gallery.id,
    slug: gallery.slug,
    title: gallery.title,
    subtitle: gallery.subtitle || "",
    message: gallery.message || "",
    coverUrl: gallery.coverUrl || images[0]?.url || null,
    selectionLimit: Number(gallery.selectionLimit || 0),
    extraPhotoPriceCents: normalizeMoneyCents(gallery.extraPhotoPriceCents || 0),
    allPhotosDiscountPercent: normalizePercent(gallery.allPhotosDiscountPercent || 0),
    quantityDiscountEnabled: gallery.quantityDiscountEnabled === true,
    quantityDiscountMinPhotos: Math.max(0, Number(gallery.quantityDiscountMinPhotos || 0)),
    quantityDiscountPercent: normalizePercent(gallery.quantityDiscountPercent || 0),
    status: gallery.status || "selection",
    allowDownload: gallery.allowDownload === true || gallery.status === "final",
    watermark: normalizeWatermark(gallery.watermark || {}),
    totalImages: images.length,
    totalSelected: selection.length,
    selectedPublicIds: [...selected],
    selectionCompletedAt: gallery.selectionCompletedAt || null,
    selectionPaymentId: gallery.selectionPaymentId || null,
    pricing,
  };
}

function thumbnailImage(image = {}) {
  return {
    id: image.id || image.public_id,
    public_id: image.public_id,
    url: image.url,
    display_name: image.display_name || image.filename || "",
    filename: image.filename || image.display_name || "",
    width: image.width || null,
    height: image.height || null,
    format: image.format || "",
    phase: image.phase || "selection",
    createdAt: image.createdAt || null,
  };
}

function csvEscape(value = "") {
  const text = String(value ?? "");
  if (/[",\n;]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

async function appendPrivateGalleryEvent(env, request, galleryId, action, details = {}, actor = {}) {
  try {
    if (!env.LIKES_KV || !galleryId) return;
    const key = privateGalleryEventsKey(galleryId);
    const event = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      action,
      details,
      actorEmail: actor.email || null,
      actorName: actor.name || null,
      createdAt: new Date().toISOString(),
      ip: request.headers.get("CF-Connecting-IP") || "",
      userAgent: request.headers.get("User-Agent") || "",
    };
    await prependStoredEvent(env, key, event, 500);
  } catch (err) {
    console.error("Private gallery event failed:", err);
  }
}

async function listPrivateClients(env) {
  const ids = await readKvJson(env, privateClientsIndexKey(), []);
  const clients = await Promise.all(ids.map((id) => readKvJson(env, privateClientKey(id), null)));
  return clients.filter(Boolean).sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
}

function defaultQuoteClauses() {
  return [
    {
      id: "objeto",
      title: "Objeto e escopo",
      text: "O presente instrumento formaliza a prestação dos serviços fotográficos descritos neste orçamento. Qualquer atividade, cobertura, arquivo ou entrega não prevista deverá ser acordada por escrito entre as partes.",
    },
    {
      id: "reserva",
      title: "Reserva, pagamento e inadimplência",
      text: "A data somente será reservada após o aceite deste contrato e o pagamento da entrada, quando prevista. Os demais vencimentos obedecerão às condições indicadas neste orçamento. O atraso poderá suspender a execução ou a entrega até a regularização.",
    },
    {
      id: "execucao",
      title: "Execução e entrega",
      text: "O serviço será executado conforme o escopo, a data e o local informados. O prazo de entrega começa após a realização do trabalho e, quando aplicável, após a seleção das imagens pelo cliente.",
    },
    {
      id: "reagendamento",
      title: "Reagendamento e cancelamento",
      text: "Pedidos de reagendamento ou cancelamento devem ser comunicados por escrito. Custos já incorridos e valores de reserva poderão ser retidos. Caso fortuito, força maior ou impossibilidade técnica serão tratados de boa-fé, priorizando nova data compatível.",
    },
    {
      id: "edicao",
      title: "Seleção, edição e arquivos",
      text: "A curadoria e a edição seguem a linguagem autoral do fotógrafo. Arquivos brutos não integram a entrega, salvo previsão expressa. Solicitações fora do escopo poderão gerar novo orçamento.",
    },
    {
      id: "direitos",
      title: "Direitos autorais e uso de imagem",
      text: "Os direitos autorais permanecem com o fotógrafo. O cliente recebe licença de uso pessoal dos arquivos entregues. Qualquer autorização para divulgação em portfólio, redes sociais ou publicidade deverá respeitar a opção acordada entre as partes e a legislação aplicável.",
    },
    {
      id: "armazenamento",
      title: "Guarda e disponibilidade",
      text: "Após a entrega final, o cliente é responsável por manter cópias de segurança. A guarda dos arquivos pelo fotógrafo ocorrerá pelo período informado neste orçamento ou, na ausência de prazo específico, por até 90 dias após a entrega.",
    },
    {
      id: "dados",
      title: "Dados pessoais",
      text: "Os dados pessoais serão utilizados para atendimento, execução do contrato, cobrança, entrega e cumprimento de obrigações legais, com acesso restrito às finalidades necessárias ao serviço.",
    },
    {
      id: "gerais",
      title: "Disposições gerais",
      text: "O aceite eletrônico registra a concordância com este orçamento e suas cláusulas. Alterações posteriores somente terão validade quando formalizadas por escrito. Fica eleito o foro da comarca de Recife, Pernambuco, ressalvadas as regras legais de competência aplicáveis.",
    },
  ];
}

function defaultQuotePaymentMethods() {
  return [
    {
      id: "asaas",
      type: "other",
      label: "Pagamento online",
      details: "Formas disponíveis no checkout seguro do Asaas após o aceite.",
    },
  ];
}

function normalizeQuoteItems(items = []) {
  return (Array.isArray(items) ? items : [])
    .slice(0, 40)
    .map((item, index) => ({
      id: String(item.id || `item_${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
      description: cleanGalleryText(item.description || "Serviço fotográfico", 320),
      quantity: Math.max(0.01, Math.min(Number(item.quantity || 1), 10000)),
      unitPriceCents: normalizeMoneyCents(item.unitPriceCents || 0),
    }))
    .filter((item) => item.description);
}

function normalizeQuotePaymentMethods(methods = []) {
  const allowed = ["pix", "bank_transfer", "credit_card", "debit_card", "cash", "boleto", "other"];
  return (Array.isArray(methods) ? methods : [])
    .slice(0, 12)
    .map((method, index) => ({
      id: String(method.id || `payment_${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
      type: allowed.includes(method.type) ? method.type : "other",
      label: cleanDisplayName(method.label || "Forma de pagamento"),
      details: cleanGalleryText(method.details || "", 600),
    }))
    .filter((method) => method.label);
}

function quoteReserve(quote = {}, totalCents = calculateQuoteTotals(quote).totalCents) {
  const percent = Number(quote.reservePercent);
  if (quote.reservePercent === null || quote.reservePercent === undefined || quote.reservePercent === "" || !Number.isFinite(percent) || percent <= 0 || percent > 100) return null;
  return { percent, amountCents: Math.round(totalCents * percent / 100) };
}

function normalizeQuoteClauses(clauses = []) {
  const source = Array.isArray(clauses) && clauses.length ? clauses : defaultQuoteClauses();
  return source
    .slice(0, 30)
    .map((clause, index) => ({
      id: String(clause.id || `clause_${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80),
      title: cleanDisplayName(clause.title || `Cláusula ${index + 1}`),
      text: cleanGalleryText(clause.text || "", 5000),
    }))
    .filter((clause) => clause.title && clause.text);
}

function calculateQuoteTotals(quote = {}) {
  const items = normalizeQuoteItems(quote.items || []);
  const subtotalCents = items.reduce((total, item) => (
    total + Math.round(item.quantity * item.unitPriceCents)
  ), 0);
  const discountType = ["none", "percent", "fixed"].includes(quote.discountType)
    ? quote.discountType
    : "none";
  const discountValue = discountType === "percent"
    ? normalizePercent(quote.discountValue || 0)
    : discountType === "fixed" ? normalizeMoneyCents(quote.discountValue || 0) : 0;
  const discountCents = discountType === "percent"
    ? Math.round(subtotalCents * (discountValue / 100))
    : Math.min(subtotalCents, discountValue);
  return {
    items,
    subtotalCents,
    discountType,
    discountValue,
    discountCents,
    totalCents: Math.max(0, subtotalCents - discountCents),
  };
}

function effectiveQuoteStatus(quote = {}) {
  if (["accepted", "pending_payment", "cancelled", "draft"].includes(quote.status)) return quote.status;
  if (quote.validUntil) {
    const expiresAt = new Date(`${quote.validUntil}T23:59:59-03:00`).getTime();
    if (Number.isFinite(expiresAt) && expiresAt < Date.now()) return "expired";
  }
  return ["published", "viewed"].includes(quote.status) ? quote.status : "draft";
}

function quoteContractor(env) {
  return {
    name: env.BRAND_LEGAL_NAME || env.BRAND_NAME || "Marcel Conde | Photography",
    document: env.BRAND_CNPJ || "67.096.533/0001-90",
    email: env.CONTACT_EMAIL || "contato@marcelconde.com.br",
    phone: env.BRAND_PHONE || "(81) 98409-4212",
    city: env.BRAND_CITY || "Recife, PE",
  };
}

function quoteClientSnapshot(client = {}) {
  return {
    id: client.id || "",
    name: client.name || "Cliente",
    isTest: client.isTest === true,
    email: normalizeEmail(client.email || ""),
    phone: client.phone || "",
    document: client.document || "",
    companyName: client.companyName || "",
    address: client.address || {},
  };
}

function quotePublishedSnapshot(env, quote = {}, client = {}) {
  const totals = calculateQuoteTotals(quote);
  const reserve = quoteReserve(quote, totals.totalCents);
  return {
    isTest: quote.isTest === true,
    quoteId: quote.id,
    number: quote.number,
    version: Number(quote.version || 1),
    title: quote.title,
    serviceDescription: quote.serviceDescription || "",
    serviceDate: quote.serviceDate || "",
    serviceLocation: quote.serviceLocation || "",
    deliveryEstimate: quote.deliveryEstimate || "",
    validUntil: quote.validUntil || "",
    items: totals.items,
    subtotalCents: totals.subtotalCents,
    discountType: totals.discountType,
    discountValue: totals.discountValue,
    discountCents: totals.discountCents,
    totalCents: totals.totalCents,
    paymentMethods: normalizeQuotePaymentMethods(quote.paymentMethods || []),
    paymentTerms: cleanGalleryText(quote.paymentTerms || "", 1600),
    reservePercent: reserve?.percent ?? null,
    clauses: normalizeQuoteClauses(quote.clauses || []),
    notesForClient: cleanGalleryText(quote.notesForClient || "", 1600),
    client: quoteClientSnapshot(client),
    contractor: quoteContractor(env),
  };
}

function publicQuote(quote = {}) {
  const totals = calculateQuoteTotals(quote);
  const reserve = quoteReserve(quote, totals.totalCents);
  return {
    id: quote.id,
    isTest: quote.isTest === true,
    number: quote.number,
    clientId: quote.clientId,
    title: quote.title,
    serviceDescription: quote.serviceDescription || "",
    serviceDate: quote.serviceDate || "",
    serviceLocation: quote.serviceLocation || "",
    deliveryEstimate: quote.deliveryEstimate || "",
    validUntil: quote.validUntil || "",
    items: totals.items,
    subtotalCents: totals.subtotalCents,
    discountType: totals.discountType,
    discountValue: totals.discountValue,
    discountCents: totals.discountCents,
    totalCents: totals.totalCents,
    paymentMethods: normalizeQuotePaymentMethods(quote.paymentMethods || []),
    paymentTerms: quote.paymentTerms || "",
    reservePercent: reserve?.percent ?? null,
    reserveAmountCents: reserve?.amountCents ?? null,
    clauses: normalizeQuoteClauses(quote.clauses || []),
    notesForClient: quote.notesForClient || "",
    status: effectiveQuoteStatus(quote),
    version: Number(quote.version || 0),
    publishedAt: quote.publishedAt || null,
    viewedAt: quote.viewedAt || null,
    reminderSentAt: quote.reminderSentAt || null,
    reminderCount: Number(quote.reminderCount || 0),
    acceptedAt: quote.acceptedAt || null,
    paymentRequired: quote.paymentRequired === true,
    paymentStatus: quote.paymentStatus || null,
    paymentChoice: quote.paymentChoice || null,
    paymentAmountCents: quote.paymentAmountCents ?? null,
    paymentBalanceCents: quote.paymentBalanceCents ?? null,
    acceptance: quote.acceptance ? {
      name: quote.acceptance.name,
      email: quote.acceptance.email,
      document: quote.acceptance.document || "",
      acceptedAt: quote.acceptance.acceptedAt,
      code: quote.acceptance.code,
      hash: quote.acceptance.hash,
    } : null,
    createdAt: quote.createdAt || null,
    updatedAt: quote.updatedAt || null,
  };
}

async function appendPrivateQuoteEvent(env, request, quoteId, action, details = {}, actor = {}) {
  try {
    if (!env.LIKES_KV || !quoteId) return;
    const events = await readKvJson(env, privateQuoteEventsKey(quoteId), []);
    events.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      action,
      details,
      actorEmail: actor.email || null,
      actorName: actor.name || null,
      createdAt: new Date().toISOString(),
      ip: request.headers.get("CF-Connecting-IP") || "",
      userAgent: request.headers.get("User-Agent") || "",
    });
    await writeKvJson(env, privateQuoteEventsKey(quoteId), events.slice(0, 300));
  } catch (err) {
    console.error("Private quote event failed:", err);
  }
}

async function listPrivateQuotes(env) {
  const ids = await readKvJson(env, privateQuotesIndexKey(), []);
  const quotes = await Promise.all(ids.map((id) => readKvJson(env, privateQuoteKey(id), null)));
  return quotes.filter(Boolean).sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

async function isTestQuote(env, quote = {}) {
  if (quote.isTest !== true || !quote.clientId) return false;
  const client = await readKvJson(env, privateClientKey(quote.clientId), null);
  return client?.isTest === true;
}

async function savePrivateQuote(env, input = {}) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const now = new Date().toISOString();
  const id = String(input.id || `orc_${randomToken(9)}`).replace(/[^a-zA-Z0-9_-]/g, "");
  const existing = await readKvJson(env, privateQuoteKey(id), {});
  const clientId = String(input.clientId ?? existing.clientId ?? "");
  const client = clientId ? await readKvJson(env, privateClientKey(clientId), null) : null;
  if (clientId && !client) throw Object.assign(new Error("Cliente não encontrado."), { status: 400 });
  const isTest = client?.isTest === true;
  if (existing.id && (existing.isTest === true) !== isTest) {
    throw Object.assign(new Error("Não é possível transferir orçamentos entre clientes reais e de teste."), { status: 409 });
  }
  const editableTest = await isTestQuote(env, existing);
  if (existing.status === "pending_payment" || (existing.status === "accepted" && !editableTest)) {
    throw Object.assign(
      new Error("Um contrato aceito ou aguardando pagamento não pode ser alterado. Duplique-o para criar uma nova versão."),
      { status: 409 }
    );
  }

  const totals = calculateQuoteTotals({
    items: input.items ?? existing.items ?? [],
    discountType: input.discountType ?? existing.discountType ?? "none",
    discountValue: input.discountValue ?? existing.discountValue ?? 0,
  });
  const reserveInput = Object.prototype.hasOwnProperty.call(input, "reservePercent") ? input.reservePercent : existing.reservePercent ?? null;
  const reservePercent = reserveInput === "" || reserveInput === null ? null : Number(reserveInput);
  if (reservePercent !== null && (!Number.isFinite(reservePercent) || reservePercent <= 0 || reservePercent > 100 || Math.abs(Math.round(reservePercent * 100) - reservePercent * 100) > 1e-8)) {
    throw Object.assign(new Error("Informe um percentual de reserva entre 0,01% e 100%."), { status: 400 });
  }
  const defaultValidity = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const quote = {
    ...existing,
    id,
    number: existing.number || `ORC-${new Date().getFullYear()}-${randomToken(4).slice(0, 6).toUpperCase()}`,
    clientId,
    isTest,
    title: cleanDisplayName(input.title ?? existing.title ?? "Ensaio fotográfico"),
    serviceDescription: cleanGalleryText(input.serviceDescription ?? existing.serviceDescription ?? "", 5000),
    serviceDate: String(input.serviceDate ?? existing.serviceDate ?? "").slice(0, 10),
    serviceLocation: cleanDisplayName(input.serviceLocation ?? existing.serviceLocation ?? ""),
    deliveryEstimate: cleanGalleryText(input.deliveryEstimate ?? existing.deliveryEstimate ?? "", 500),
    validUntil: String(input.validUntil ?? existing.validUntil ?? defaultValidity).slice(0, 10),
    items: totals.items,
    discountType: totals.discountType,
    discountValue: totals.discountValue,
    paymentMethods: normalizeQuotePaymentMethods(input.paymentMethods ?? existing.paymentMethods ?? defaultQuotePaymentMethods()),
    paymentTerms: cleanGalleryText(input.paymentTerms ?? existing.paymentTerms ?? "", 1600),
    reservePercent,
    clauses: normalizeQuoteClauses(input.clauses ?? existing.clauses ?? defaultQuoteClauses()),
    notesForClient: cleanGalleryText(input.notesForClient ?? existing.notesForClient ?? "", 1600),
    internalNotes: cleanGalleryText(input.internalNotes ?? existing.internalNotes ?? "", 1600),
    status: ["published", "viewed"].includes(existing.status) || editableTest ? "draft" : (existing.status || "draft"),
    publishedSnapshot: ["published", "viewed"].includes(existing.status) || editableTest ? null : (existing.publishedSnapshot || null),
    ...(editableTest ? { acceptance: null, acceptedAt: null, publishedAt: null, viewedAt: null, publishedHash: null, acceptanceEmails: null } : {}),
    createdAt: existing.createdAt || now,
    updatedAt: now,
  };

  await writeKvJson(env, privateQuoteKey(id), quote);
  const index = await readKvJson(env, privateQuotesIndexKey(), []);
  await writeKvJson(env, privateQuotesIndexKey(), [...new Set([id, ...index])]);
  return quote;
}

async function deletePrivateQuote(env, quoteId) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const id = String(quoteId || "").trim();
  const quote = await readKvJson(env, privateQuoteKey(id), null);
  if (!quote) return null;
  if (quote.status === "pending_payment" || (quote.status === "accepted" && !(await isTestQuote(env, quote)))) {
    throw Object.assign(
      new Error("Contratos aceitos ou aguardando pagamento devem ser preservados e não podem ser apagados."),
      { status: 409 }
    );
  }
  await env.LIKES_KV.delete(privateQuoteEventsKey(id));
  await env.LIKES_KV.delete(privateQuoteKey(id));
  const index = await readKvJson(env, privateQuotesIndexKey(), []);
  await writeKvJson(env, privateQuotesIndexKey(), index.filter((item) => item !== id));
  return quote;
}

function shouldRepairGalleryToEditing(gallery = {}, latestPayment = null, events = []) {
  if (gallery?.status !== "selection") return false;
  const reopenedAt = Date.parse(gallery.selectionReopenedAt || "") || 0;
  const completionTimes = [
    gallery.selectionCompletedAt,
    latestPayment?.status === "approved" ? latestPayment.selectionCompletedAt : null,
    ...events
      .filter((event) => event?.action === "concluir_selecao" || event?.action === "pix_aprovado")
      .map((event) => event.createdAt),
  ]
    .map((value) => Date.parse(value || "") || 0)
    .filter(Boolean);
  const latestCompletionAt = completionTimes.length ? Math.max(...completionTimes) : 0;
  return latestCompletionAt > reopenedAt;
}

async function getPrivateGalleryLatestPayment(env, galleryId = "") {
  if (!env.LIKES_KV || !galleryId) return null;
  const latestPaymentId = await readKvJson(env, privateGalleryLatestPaymentKey(galleryId), "");
  if (!latestPaymentId) return null;
  return readKvJson(env, privateGalleryPaymentKey(latestPaymentId), null);
}

async function getCurrentGalleryPayment(env, galleryId) {
  const intent = env.GALLERY_DB ? await readAsaasIntent(env, `gallery:${galleryId}`) : null;
  if (["creating", "pending"].includes(intent?.status) && intent.paymentId) {
    return await readKvJson(env, privateGalleryPaymentKey(intent.paymentId), null) || intent.payment || null;
  }
  return getPrivateGalleryLatestPayment(env, galleryId);
}

async function repairPrivateGalleryProgress(env, gallery = {}, latestPayment = null, events = []) {
  if (!gallery?.id || !shouldRepairGalleryToEditing(gallery, latestPayment, events)) return gallery;
  const completionEvent = events.find((event) => (
    event?.action === "concluir_selecao" ||
    event?.action === "pix_aprovado"
  ));
  const repaired = {
    ...gallery,
    status: "editing",
    selectionCompletedAt: gallery.selectionCompletedAt || latestPayment?.selectionCompletedAt || completionEvent?.createdAt || new Date().toISOString(),
    selectionPaymentId: gallery.selectionPaymentId || latestPayment?.id || null,
    updatedAt: new Date().toISOString(),
  };
  await writeKvJson(env, privateGalleryKey(gallery.id), repaired);
  return repaired;
}

async function savePrivateClient(env, input = {}) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const now = new Date().toISOString();
  const id = String(input.id || `cli_${randomToken(9)}`).replace(/[^a-zA-Z0-9_-]/g, "");
  const existing = await readKvJson(env, privateClientKey(id), {});
  if (input.isTest !== undefined && typeof input.isTest !== "boolean") {
    throw Object.assign(new Error("Tipo de cliente inválido."), { status: 400 });
  }
  if (existing.id && input.isTest !== undefined && input.isTest !== (existing.isTest === true)) {
    throw Object.assign(new Error("O tipo real ou teste é definido na criação e não pode ser alterado."), { status: 409 });
  }
  const client = {
    ...existing,
    id,
    isTest: existing.id ? existing.isTest === true : input.isTest === true,
    name: cleanDisplayName(input.name || existing.name || "Cliente"),
    email: normalizeEmail(input.email || existing.email || ""),
    phone: cleanDisplayName(input.phone || existing.phone || ""),
    document: cleanDisplayName(input.document || existing.document || ""),
    companyName: cleanDisplayName(input.companyName || existing.companyName || ""),
    address: {
      postalCode: cleanDisplayName(input.address?.postalCode || existing.address?.postalCode || ""),
      street: cleanDisplayName(input.address?.street || existing.address?.street || ""),
      number: cleanDisplayName(input.address?.number || existing.address?.number || ""),
      complement: cleanDisplayName(input.address?.complement || existing.address?.complement || ""),
      neighborhood: cleanDisplayName(input.address?.neighborhood || existing.address?.neighborhood || ""),
      city: cleanDisplayName(input.address?.city || existing.address?.city || ""),
      state: cleanDisplayName(input.address?.state || existing.address?.state || "").slice(0, 2).toUpperCase(),
    },
    notes: cleanGalleryText(input.notes || existing.notes || "", 600),
    createdAt: existing.createdAt || now,
    updatedAt: now,
  };
  await writeKvJson(env, privateClientKey(id), client);
  if (!existing.id) await changeStoredIds(env, privateClientsIndexKey(), [{ publicId: id, selected: true }]);
  return client;
}

async function listPrivateGalleries(env) {
  const ids = await readKvJson(env, privateGalleriesIndexKey(), []);
  const galleries = await Promise.all(ids.map(async (id) => {
    const gallery = await readKvJson(env, privateGalleryKey(id), null);
    if (!gallery) return null;
    return repairPrivateGalleryProgress(env, gallery, await getPrivateGalleryLatestPayment(env, gallery.id));
  }));
  return galleries.filter(Boolean).sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

async function savePrivateGallery(env, input = {}) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const now = new Date().toISOString();
  const id = String(input.id || `gal_${randomToken(9)}`).replace(/[^a-zA-Z0-9_-]/g, "");
  const existing = await readKvJson(env, privateGalleryKey(id), {});
  if (existing.id && await galleryPaymentPending(env, id)) {
    throw Object.assign(new Error("Há um pagamento em andamento nesta galeria. Aguarde a confirmação antes de editar."), { status: 409 });
  }
  const title = cleanDisplayName(input.title || existing.title || "Galeria privada");
  const requestedSlug = slugify(input.slug || existing.slug || title);
  const previousSlug = existing.slug || "";
  let slug = requestedSlug;
  const slugOwner = await readKvJson(env, privateGalleryBySlugKey(slug), null);
  if (slugOwner && slugOwner !== id) slug = `${slug}-${randomToken(3).toLowerCase()}`;
  const commerce = normalizeGalleryCommerce(input, existing);
  const requestedStatus = ["selection", "editing", "final"].includes(input.status || existing.status)
    ? (input.status || existing.status)
    : "selection";
  const reopeningSelection = requestedStatus === "selection" && Boolean(
    existing.status && (
      existing.status !== "selection" ||
      existing.selectionCompletedAt ||
      existing.selectionLockedAt ||
      existing.allowDownload === true
    )
  );

  const gallery = {
    ...existing,
    id,
    clientId: String(input.clientId ?? existing.clientId ?? ""),
    slug,
    title,
    subtitle: cleanGalleryText(input.subtitle ?? existing.subtitle ?? "", 180),
    message: cleanGalleryText(input.message ?? existing.message ?? "", 1200),
    selectionLimit: normalizeSelectionLimit(input.selectionLimit ?? existing.selectionLimit, existing.selectionLimit ?? 0),
    ...commerce,
    status: requestedStatus,
    allowDownload: requestedStatus === "final",
    coverUrl: String(input.coverUrl || existing.coverUrl || ""),
    coverPublicId: sanitizePublicId(input.coverPublicId || existing.coverPublicId || ""),
    watermark: normalizeWatermark(input.watermark || existing.watermark || {}),
    createdAt: existing.createdAt || now,
    updatedAt: now,
  };

  // "link": aberta a quem tiver o link; deixa de pertencer a um cliente.
  gallery.accessMode = (input.accessMode ?? existing.accessMode) === "link" ? "link" : "client";
  if (gallery.accessMode === "link") {
    gallery.clientId = "";
    delete gallery.clientEmail;
    gallery.shareToken = !existing.shareToken || input.resetShareToken === true ? randomToken(18) : existing.shareToken;
  } else delete gallery.shareToken;

  if (reopeningSelection) {
    Object.assign(gallery, {
      selectionCompletedAt: null,
      selectionLockedPublicIds: [],
      selectionLockedPricing: null,
      selectionLockedAt: null,
      selectionPaymentId: null,
      selectionRevision: 0,
      selectionReopenedAt: now,
    });
  }

  await writeKvJson(env, privateGalleryKey(id), gallery);
  if (previousSlug !== slug) await writeKvJson(env, privateGalleryBySlugKey(slug), id);
  if (previousSlug && previousSlug !== slug) await deleteGalleryRecord(env, privateGalleryBySlugKey(previousSlug));
  if (reopeningSelection) {
    // Reopening changes the workflow, never the customer's saved favorites.
    await deleteGalleryRecord(env, privateGalleryLatestPaymentKey(id));
  }

  if (!existing.id) await changeStoredIds(env, privateGalleriesIndexKey(), [{ publicId: id, selected: true }]);
  // Trocar de modo ou gerar outro link invalida o anterior.
  if (existing.shareToken && existing.shareToken !== gallery.shareToken) {
    await deleteSecurityRecord(env, shareLinkKey(existing.shareToken));
  }
  if (gallery.shareToken) await writeSecurityRecord(env, shareLinkKey(gallery.shareToken), id);
  return gallery;
}

async function deletePrivateClient(env, clientId, options = {}) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const id = String(clientId || "").trim();
  if (!id) throw new Error("Cliente inválido.");

  const client = await readKvJson(env, privateClientKey(id), null);
  if (!client) return null;

  const galleries = await listPrivateGalleries(env);
  const linkedGalleries = galleries.filter((gallery) => gallery.clientId === id);
  const quotes = await listPrivateQuotes(env);
  const linkedQuotes = quotes.filter((quote) => quote.clientId === id);
  if (client.isTest === true) {
    if (options.confirmName !== client.name) {
      throw Object.assign(new Error("Digite o nome do cliente de teste para confirmar a limpeza."), { status: 400 });
    }
    // Refuse to delete any real contract, even if inconsistent data links it to a test client.
    if (linkedQuotes.some((quote) => quote.isTest !== true)) {
      throw Object.assign(new Error("Há orçamentos reais vinculados. Transfira-os antes de apagar o cliente de teste."), { status: 409 });
    }
    for (const quote of linkedQuotes) await deletePrivateQuote(env, quote.id);
    // Keep gallery images and settings. Only remove the deleted test client's access.
    for (const gallery of linkedGalleries) {
      await writeKvJson(env, privateGalleryKey(gallery.id), { ...gallery, clientId: "", updatedAt: new Date().toISOString() });
    }
  } else if (linkedGalleries.length || linkedQuotes.length) {
    throw Object.assign(
      new Error("Este cliente possui galerias ou orçamentos vinculados. Remova ou transfira esses registros antes."),
      {
        status: 409,
        linkedGalleries: linkedGalleries.length,
        linkedQuotes: linkedQuotes.length,
      }
    );
  }

  const clientEmail = normalizeEmail(client.email || "");
  const otherClients = (await listPrivateClients(env)).filter((item) => item.id !== id);
  const emailStillUsed = clientEmail && otherClients.some((item) => normalizeEmail(item.email || "") === clientEmail);
  if (clientEmail && !emailStillUsed) await env.LIKES_KV.delete(clientUserKey(clientEmail));
  await deleteGalleryRecord(env, privateClientKey(id));
  await changeStoredIds(env, privateClientsIndexKey(), [{ publicId: id, selected: false }]);

  return client;
}

async function deletePrivateGallery(env, galleryId) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const id = String(galleryId || "").trim();
  if (!id) throw new Error("Galeria inválida.");

  const gallery = await readKvJson(env, privateGalleryKey(id), null);
  if (!gallery) return null;
  if (await galleryPaymentPending(env, id)) {
    throw Object.assign(new Error("Há um pagamento em andamento nesta galeria. Aguarde a confirmação antes de apagar."), { status: 409 });
  }

  const images = await readKvJson(env, privateGalleryImagesKey(id), []);

  const cloudName = env.CLOUDINARY_CLOUD_NAME;
  const apiKey = env.CLOUDINARY_API_KEY;
  const apiSecret = env.CLOUDINARY_API_SECRET;

  if (images.length && (!cloudName || !apiKey || !apiSecret)) {
    throw Object.assign(new Error("Missing Cloudinary env vars"), { status: 500 });
  }

  // Batched like the photo removals: one request per 100 photos instead of one per photo.
  const publicIds = [...new Set(images.map((image) => sanitizePublicId(image.public_id || "")).filter(Boolean))];
  const { removed: deletedIds, failed } = publicIds.length
    ? await destroyCloudinaryImages(cloudName, apiKey, apiSecret, publicIds)
    : { removed: new Set(), failed: [] };

  const auth = cloudName && apiKey && apiSecret && gallery.slug ? btoa(`${apiKey}:${apiSecret}`) : "";
  // Cloudinary only removes empty folders, so the gallery folder goes after its subfolders.
  const removeFolders = async () => {
    if (!auth) return;
    await Promise.allSettled([
      deleteCloudinaryFolder(cloudName, auth, `clientes/${gallery.slug}/selecao`),
      deleteCloudinaryFolder(cloudName, auth, `clientes/${gallery.slug}/finais`),
    ]);
    await deleteCloudinaryFolder(cloudName, auth, `clientes/${gallery.slug}`);
  };
  const deleteOps = [
    deleteGalleryRecord(env, privateGalleryKey(id)),
    deleteGalleryRecord(env, privateGalleryImagesKey(id)),
    deleteGalleryRecord(env, privateGallerySelectionKey(id)),
    deleteGalleryRecord(env, privateGalleryEventsKey(id)),
    deleteGalleryRecord(env, privateGalleryLatestPaymentKey(id)),
    deleteGalleryRecord(env, privateGalleryBySlugKey(gallery.slug || "")),
    // A pending review e-mail would point the client to a gallery that no longer exists.
    // A review the client already sent stays, since it may be published on the site.
    deleteGalleryRecord(env, reviewRequestKey(id)),
    changeStoredIds(env, privateGalleriesIndexKey(), [{ publicId: id, selected: false }]),
    deleteShareRecords(env, gallery),
    removeFolders(),
  ];

  await Promise.allSettled(deleteOps);

  return {
    gallery,
    deleted: deletedIds.size,
    failed,
  };
}

async function getPrivateGalleryBySlug(env, slug = "") {
  const id = await readKvJson(env, privateGalleryBySlugKey(slugify(slug)), "");
  if (!id) return null;
  const gallery = await readKvJson(env, privateGalleryKey(id), null);
  if (!gallery) return null;
  return repairPrivateGalleryProgress(env, gallery, await getPrivateGalleryLatestPayment(env, gallery.id));
}

function getAlbumSlugFromPath(path = "") {
  return String(path).replace(/^portfolio\//, "");
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function sha1Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-1", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function signCloudinaryParams(params, apiSecret) {
  const serialized = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

  return sha1Hex(`${serialized}${apiSecret}`);
}

async function listCloudinaryFolders(cloudName, auth, path) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const res = await fetchWithTimeout(
    `https://api.cloudinary.com/v1_1/${cloudName}/folders/${encodedPath}`,
    { headers: { Authorization: `Basic ${auth}` } },
    12000
  );

  if (res.status === 404) return [];
  const text = await res.text();
  if (!res.ok) throw new Error(`Cloudinary folders ${res.status}: ${text}`);

  const data = JSON.parse(text);
  return data.folders || [];
}

async function searchCloudinaryImages(cloudName, auth, path) {
  const resources = [];
  let nextCursor = "";

  do {
    const body = {
      expression: `asset_folder="${path}" AND resource_type:image`,
      sort_by: [{ public_id: "asc" }],
      max_results: 500,
    };
    if (nextCursor) body.next_cursor = nextCursor;

    const res = await fetchWithTimeout(
      `https://api.cloudinary.com/v1_1/${cloudName}/resources/search`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      15000
    );

    const text = await res.text();
    if (!res.ok) throw new Error(`Cloudinary search ${res.status}: ${text}`);

    const data = JSON.parse(text);
    resources.push(...(data.resources || []));
    nextCursor = data.next_cursor || "";
  } while (nextCursor);

  return resources;
}

// The Admin API removes up to 100 assets per call. Deleting one by one hits the
// Worker subrequest limit (50 on the free plan) and leaves records behind.
async function destroyCloudinaryImages(cloudName, apiKey, apiSecret, publicIds) {
  const removed = new Set();
  const failed = [];
  const auth = btoa(`${apiKey}:${apiSecret}`);
  for (let start = 0; start < publicIds.length; start += 100) {
    const batch = publicIds.slice(start, start + 100);
    const query = new URLSearchParams({ invalidate: "true" });
    batch.forEach((publicId) => query.append("public_ids[]", sanitizePublicId(publicId)));
    try {
      const res = await fetchWithTimeout(
        `https://api.cloudinary.com/v1_1/${cloudName}/resources/image/upload?${query}`,
        { method: "DELETE", headers: { Authorization: `Basic ${auth}` } },
        30000
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Cloudinary delete ${res.status}: ${data?.error?.message || "requisição recusada"}`);
      batch.forEach((publicId) => {
        // "not_found" means the asset is already gone, e.g. after an interrupted earlier removal.
        const result = data.deleted?.[sanitizePublicId(publicId)];
        if (result === "deleted" || result === "not_found") removed.add(publicId);
        else failed.push({ public_id: publicId, error: String(result || "exclusão não confirmada") });
      });
    } catch (err) {
      batch.forEach((publicId) => failed.push({ public_id: publicId, error: String(err?.message || err || "unknown") }));
    }
  }
  return { removed, failed };
}

async function destroyCloudinaryImage(cloudName, apiKey, apiSecret, publicId) {
  const timestamp = Math.round(Date.now() / 1000);
  const params = {
    public_id: sanitizePublicId(publicId),
    invalidate: "true",
    timestamp,
  };
  const signature = await signCloudinaryParams(params, apiSecret);
  const body = new URLSearchParams({
    public_id: params.public_id,
    invalidate: params.invalidate,
    timestamp: String(params.timestamp),
    api_key: String(apiKey),
    signature: String(signature),
  });

  const res = await fetchWithTimeout(
    `https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
    15000
  );

  const text = await res.text();
  if (!res.ok) throw new Error(`Cloudinary destroy ${res.status}: ${text}`);
  return text;
}

async function generateCloudinaryArchive(cloudName, apiKey, apiSecret, publicIds = [], archiveName = "galeria-fotos") {
  const timestamp = Math.round(Date.now() / 1000);
  const cleanPublicIds = publicIds.map((publicId) => sanitizePublicId(publicId)).filter(Boolean);
  const params = {
    flatten_folders: "true",
    mode: "download",
    public_ids: cleanPublicIds.join(","),
    target_format: "zip",
    target_public_id: archiveName,
    use_original_filename: "true",
    timestamp,
  };
  const signature = await signCloudinaryParams(params, apiSecret);
  const body = new URLSearchParams({
    flatten_folders: params.flatten_folders,
    mode: params.mode,
    target_format: params.target_format,
    target_public_id: params.target_public_id,
    use_original_filename: params.use_original_filename,
    timestamp: String(params.timestamp),
    api_key: apiKey,
    signature,
  });
  cleanPublicIds.forEach((publicId) => body.append("public_ids[]", publicId));

  return fetchWithTimeout(
    `https://api.cloudinary.com/v1_1/${cloudName}/image/generate_archive`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
    60000
  );
}

async function deleteCloudinaryFolder(cloudName, auth, path) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const res = await fetchWithTimeout(
    `https://api.cloudinary.com/v1_1/${cloudName}/folders/${encodedPath}`,
    {
      method: "DELETE",
      headers: { Authorization: `Basic ${auth}` },
    },
    12000
  );

  const text = await res.text();
  if (res.status === 404) return { deleted: false, missing: true };
  if (!res.ok) throw new Error(`Cloudinary delete folder ${res.status}: ${text}`);

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function createCloudinaryFolder(cloudName, auth, path) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const res = await fetchWithTimeout(
    `https://api.cloudinary.com/v1_1/${cloudName}/folders/${encodedPath}`,
    {
      method: "POST",
      headers: { Authorization: `Basic ${auth}` },
    },
    12000
  );

  const text = await res.text();
  if (res.status === 409) return { existed: true };
  if (!res.ok) throw new Error(`Cloudinary create folder ${res.status}: ${text}`);

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function deleteAlbumRecursive(env, request, path, stats = { folders: 0, images: 0 }) {
  const cloudName = env.CLOUDINARY_CLOUD_NAME;
  const apiKey    = env.CLOUDINARY_API_KEY;
  const apiSecret = env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) throw new Error("Missing Cloudinary env vars");

  const auth = btoa(`${apiKey}:${apiSecret}`);
  const children = await listCloudinaryFolders(cloudName, auth, path);

  for (const child of children) {
    await deleteAlbumRecursive(env, request, child.path, stats);
  }

  const images = await searchCloudinaryImages(cloudName, auth, path);
  if (images.length) {
    const { removed, failed } = await destroyCloudinaryImages(cloudName, apiKey, apiSecret, images.map((image) => image.public_id));
    stats.images += removed.size;
    if (failed.length) throw new Error(`${failed.length} foto(s) de ${path} não puderam ser apagadas no Cloudinary.`);
  }

  await deleteCloudinaryFolder(cloudName, auth, path);
  stats.folders += 1;

  if (env.LIKES_KV) {
    const slug = getAlbumSlugFromPath(path);
    await Promise.allSettled([
      env.LIKES_KV.delete(albumCoverKey(path)),
      env.LIKES_KV.delete(albumOrderKey(path)),
      env.LIKES_KV.delete(deletedAssetsKey(path)),
      env.LIKES_KV.delete(`likes:${slug}`),
      env.LIKES_KV.delete(`asset_likes:${slug}`),
      deletePhotoLikes(env, slug),
    ]);
  }

  await clearWorkerCache(caches.default, request, path);
  return stats;
}

async function clearWorkerCache(cache, request, path = "") {
  const requestUrl = new URL(request.url);
  const origins = new Set([
    requestUrl.origin,
    "https://api.marcelconde.com.br",
    "https://cloudinary.marcel-conde.workers.dev",
  ]);
  const urls = new Set([
  ]);

  for (const origin of origins) {
    urls.add(`${origin}/albums`);
    urls.add(`${origin}/portfolio`);

    if (path) {
      urls.add(`${origin}/album?path=${encodeURIComponent(path)}`);

      const parts = path.split("/").filter(Boolean);
      for (let i = 1; i <= parts.length; i++) {
        urls.add(`${origin}/albums?path=${encodeURIComponent(parts.slice(0, i).join("/"))}`);
      }
    }
  }

  await Promise.allSettled([...urls].map((item) => cache.delete(makeCacheKey(item))));
}

function sanitizePublicId(publicId = "") {
  return String(publicId).trim().replace(/\.(jpg|jpeg|png|webp|gif|heic|avif)$/i, "");
}

function sanitizeDownloadName(value = "galeria") {
  return String(value || "galeria")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^-+|-+$/g, "") || "galeria";
}

function getBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return "";
}

function getAdminToken(request) {
  return request.headers.get("X-Admin-Token") || getBearerToken(request);
}

function normalizeEmail(email = "") {
  return String(email).trim().toLowerCase();
}

function bytesToBase64(bytes) {
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function randomToken(bytes = 32) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return bytesToBase64(data)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function generateTemporaryPassword(length = 12) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(Math.max(8, length)));
  const value = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
  return `MC-${value}`;
}

async function hashPassword(password, saltBase64 = "", pepper = "") {
  const saltBytes = saltBase64 ? base64ToBytes(saltBase64) : crypto.getRandomValues(new Uint8Array(16));
  const salt = bytesToBase64(saltBytes);
  const data = new TextEncoder().encode(`${salt}:${password}:${pepper}`);
  const digest = await crypto.subtle.digest("SHA-256", data);

  return {
    algorithm: "SHA-256",
    salt,
    hash: bytesToBase64(new Uint8Array(digest)),
  };
}

async function verifyPassword(password, stored, env) {
  if (!stored?.hash || !stored?.salt) return false;
  const candidate = await hashPassword(password, stored.salt, authPepper(env));
  return candidate.hash === stored.hash;
}

function authPepper(env) {
  return env.AUTH_PEPPER || env.ADMIN_KEY || env.ADMIN_PASSWORD || "";
}

function adminEmail(env) {
  return normalizeEmail(env.ADMIN_EMAIL || "marcel.conde@hotmail.com");
}

// ── PROTEÇÃO DE LOGIN ─────────────────────────────────────────
// After one wrong password the next attempts need a Turnstile token; after
// LOGIN_MAX_FAILURES the account stays locked until a new password is saved.
const LOGIN_MAX_FAILURES = 5;
const LOGIN_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

function loginGuardKey(scope, email) {
  return `login_guard:${scope}:${normalizeEmail(email).slice(0, 254)}`;
}

async function readLoginGuard(env, scope, email) {
  const key = loginGuardKey(scope, email);
  let guard = null;
  if (env.GALLERY_DB) {
    const row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
    guard = row ? JSON.parse(row.value) : null;
  } else if (env.LIKES_KV) {
    guard = await env.LIKES_KV.get(key, "json");
  }
  const failures = Number(guard?.failures || 0);
  const lockedAt = guard?.lockedAt || null;
  const recent = Number(guard?.lastFailureAt || 0) > Date.now() - LOGIN_FAILURE_WINDOW_MS;
  // lockedBy: "attempts" (too many wrong passwords) or "admin" (blocked in the admin panel).
  return {
    failures: lockedAt || recent ? failures : 0,
    lockedAt,
    lockedBy: lockedAt ? (guard.lockedBy === "admin" ? "admin" : "attempts") : null,
  };
}

function publicLoginLock(guard = {}) {
  return guard.lockedAt ? { by: guard.lockedBy, at: new Date(Number(guard.lockedAt)).toISOString() } : null;
}

async function isBlockedByAdmin(env, scope, email) {
  return (await readLoginGuard(env, scope, email)).lockedBy === "admin";
}

// An admin block survives password resets; only the admin can lift it.
async function setAdminLoginBlock(env, scope, email, adminUser = {}) {
  const key = loginGuardKey(scope, email);
  const value = JSON.stringify({ failures: 0, lockedAt: Date.now(), lockedBy: "admin", blockedBy: adminUser.email || "" });
  if (env.GALLERY_DB) {
    await env.GALLERY_DB.prepare("INSERT INTO gallery_records (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(key, value).run();
  } else if (env.LIKES_KV) await env.LIKES_KV.put(key, value);
}

async function recordLoginFailure(env, scope, email) {
  const key = loginGuardKey(scope, email);
  const now = Date.now();
  const cutoff = now - LOGIN_FAILURE_WINDOW_MS;
  if (env.GALLERY_DB) {
    // Atomic, so parallel guesses cannot share one counter value.
    await env.GALLERY_DB.prepare(`INSERT INTO gallery_records (key, value) VALUES (?, json_object('failures', 1, 'lastFailureAt', ?))
      ON CONFLICT(key) DO UPDATE SET value = json_set(value,
        '$.failures', CASE WHEN COALESCE(json_extract(value, '$.lastFailureAt'), 0) > ? THEN COALESCE(json_extract(value, '$.failures'), 0) + 1 ELSE 1 END,
        '$.lastFailureAt', ?)`).bind(key, now, cutoff, now).run();
    await env.GALLERY_DB.prepare(`UPDATE gallery_records SET value = json_set(value, '$.lockedAt', ?, '$.lockedBy', 'attempts')
      WHERE key = ? AND json_extract(value, '$.failures') >= ? AND json_extract(value, '$.lockedAt') IS NULL`)
      .bind(now, key, LOGIN_MAX_FAILURES).run();
    if (Math.random() < 0.05) {
      await env.GALLERY_DB.prepare(`DELETE FROM gallery_records WHERE key >= 'login_guard:' AND key < 'login_guard;'
        AND json_extract(value, '$.lockedAt') IS NULL AND COALESCE(json_extract(value, '$.lastFailureAt'), 0) < ?`).bind(cutoff).run();
    }
  } else if (env.LIKES_KV) {
    const current = await readLoginGuard(env, scope, email);
    const failures = current.failures + 1;
    const lockedAt = current.lockedAt || (failures >= LOGIN_MAX_FAILURES ? now : null);
    await env.LIKES_KV.put(key, JSON.stringify({
      failures, lastFailureAt: now, lockedAt, lockedBy: lockedAt ? current.lockedBy || "attempts" : null,
    }));
  }
  return readLoginGuard(env, scope, email);
}

// Saving a new password clears failed attempts and an attempts lock; `force` (admin
// unblocking in the panel) also lifts an admin block.
async function clearLoginGuard(env, scope, email, { force = false } = {}) {
  const key = loginGuardKey(scope, email);
  if (env.GALLERY_DB) {
    await env.GALLERY_DB.prepare(`DELETE FROM gallery_records WHERE key = ?
      AND (? = 1 OR COALESCE(json_extract(value, '$.lockedBy'), '') != 'admin')`).bind(key, force ? 1 : 0).run();
  } else if (env.LIKES_KV && (force || !await isBlockedByAdmin(env, scope, email))) {
    await env.LIKES_KV.delete(key);
  }
}

async function verifyTurnstile(env, request, token) {
  if (!token) return false;
  try {
    const res = await fetchWithTimeout("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET_KEY,
        response: String(token).slice(0, 2048),
        remoteip: request.headers.get("CF-Connecting-IP") || "",
      }),
    }, 8000);
    const data = await res.json().catch(() => ({}));
    return data.success === true;
  } catch (err) {
    console.error("Turnstile verification failed:", err);
    return false;
  }
}

// Unknown e-mails follow the same path as real accounts, so responses do not reveal which exist.
async function guardedLogin(env, request, scope, email, body, validate, notifyLocked) {
  const locked = (guard) => errorJson(guard.lockedBy === "admin"
    ? "Conta bloqueada pelo administrador. Entre em contato para liberar o acesso."
    : "Conta bloqueada por segurança após várias tentativas incorretas. Enviamos um e-mail com o link para redefinir a senha e desbloquear; se não chegar, use \"Esqueci minha senha\".",
    423, { locked: true });
  const guard = await readLoginGuard(env, scope, email);
  if (guard.lockedAt) return { response: locked(guard) };

  // Without the secret the captcha step is skipped; the lock still applies.
  const captcha = Boolean(env.TURNSTILE_SECRET_KEY);
  if (captcha && guard.failures >= 1 && !await verifyTurnstile(env, request, body.turnstileToken)) {
    return { response: errorJson("Confirme que você não é um robô para continuar.", 403, { captchaRequired: true }) };
  }

  const user = await validate();
  if (user) {
    if (guard.failures) await clearLoginGuard(env, scope, email);
    return { user };
  }
  const next = await recordLoginFailure(env, scope, email);
  if (next.lockedAt) {
    let emailQueued = false;
    try { emailQueued = Boolean(await notifyLocked?.()); }
    catch (err) { console.error("Account lock email error:", err); }
    await appendAuditLog(env, request, { email }, "conta_bloqueada", "auth", { scope, failures: next.failures, emailQueued });
    return { response: locked(next) };
  }
  return { response: errorJson("E-mail ou senha inválidos.", 401, { captchaRequired: captcha }) };
}

async function notifyAdminAccountLocked(env, request, email) {
  if (!env.LIKES_KV || !(await getAdminUser(env, email) || email === adminEmail(env))) return null;
  const token = randomToken(36);
  await env.LIKES_KV.put(`admin_reset:${token}`, JSON.stringify({
    email, createdAt: new Date().toISOString(), expiresAt: Date.now() + 1000 * 60 * 60,
  }), { expirationTtl: 60 * 60 });
  return sendResetEmail(env, request, email, token, { locked: true });
}

// ── Verificação de novo dispositivo ou local no login do admin ──────────
// Senha certa num dispositivo desconhecido, noutro país ou longe do último acesso
// não abre sessão: o dono da conta recebe um link por e-mail e autoriza aquele
// dispositivo. Os registros ficam no D1 (leitura consistente logo após autorizar;
// o KV pode levar até 60 s para propagar). Só o hash do ID do dispositivo e do
// token do link é guardado.
const ADMIN_DEVICE_APPROVAL_TTL_MS = 30 * 60 * 1000;
const ADMIN_DEVICE_EMAIL_COOLDOWN_MS = 10 * 60 * 1000;
const ADMIN_LOGIN_MAX_DISTANCE_KM = 500;
const ADMIN_TRUSTED_DEVICES_MAX = 20;

async function readSecurityRecord(env, key) {
  if (env.GALLERY_DB) {
    const row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
    return row ? JSON.parse(row.value) : null;
  }
  return env.LIKES_KV ? env.LIKES_KV.get(key, "json") : null;
}

async function writeSecurityRecord(env, key, value) {
  if (env.GALLERY_DB) {
    return env.GALLERY_DB.prepare("INSERT INTO gallery_records (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(key, JSON.stringify(value)).run();
  }
  return env.LIKES_KV.put(key, JSON.stringify(value));
}

async function deleteSecurityRecord(env, key) {
  if (env.GALLERY_DB) return env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key = ?").bind(key).run();
  return env.LIKES_KV?.delete(key);
}

const adminDevicesKey = (email) => `admin_devices:${normalizeEmail(email)}`;
const adminLastLoginKey = (email) => `admin_last_login:${normalizeEmail(email)}`;
const adminDevicePendingKey = (email, deviceHash) => `admin_device_pending:${normalizeEmail(email)}:${deviceHash}`;
const adminDevicePassKey = (email, deviceHash) => `admin_device_pass:${normalizeEmail(email)}:${deviceHash}`;
const adminDeviceApprovalKey = (tokenHash) => `admin_device_approval:${tokenHash}`;

function cleanDeviceId(value) {
  const id = String(value || "").trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(id) ? id : "";
}

function adminLoginContext(request) {
  const cf = request.cf || {};
  const latitude = Number.parseFloat(cf.latitude);
  const longitude = Number.parseFloat(cf.longitude);
  return {
    country: String(cf.country || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2),
    region: cleanDisplayName(cf.region || "").slice(0, 80),
    city: cleanDisplayName(cf.city || "").slice(0, 80),
    latitude: Number.isFinite(latitude) ? latitude : null,
    longitude: Number.isFinite(longitude) ? longitude : null,
    ip: String(request.headers.get("CF-Connecting-IP") || "").slice(0, 64),
    userAgent: String(request.headers.get("User-Agent") || "").slice(0, 300),
  };
}

function distanceKm(a, b) {
  if (![a?.latitude, a?.longitude, b?.latitude, b?.longitude].every((value) => Number.isFinite(value))) return null;
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Mesmo país e dentro do limite; sem localização conhecida, não acusa mudança.
function isNearLocation(reference, ctx) {
  if (!reference || !ctx.country) return true;
  if (reference.country && reference.country !== ctx.country) return false;
  const km = distanceKm(reference, ctx);
  return km === null || km <= ADMIN_LOGIN_MAX_DISTANCE_KM;
}

function describeUserAgent(userAgent = "") {
  const ua = String(userAgent);
  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
      : /Firefox\//.test(ua) ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
          : /Safari\//.test(ua) ? "Safari" : "Navegador";
  const os = /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) ? "iPad"
      : /Android/.test(ua) ? "Android"
        : /Windows/.test(ua) ? "Windows"
          : /Mac OS X|Macintosh/.test(ua) ? "Mac"
            : /Linux/.test(ua) ? "Linux" : "dispositivo desconhecido";
  return `${browser} no ${os}`;
}

function describeLocation(place = {}) {
  let country = place.country || "";
  try {
    if (country) country = new Intl.DisplayNames(["pt-BR"], { type: "region" }).of(country) || country;
  } catch {}
  const parts = [place.city, place.region, country].filter(Boolean);
  return parts.length ? [...new Set(parts)].join(", ") : "Local não identificado";
}

function describeLoginTime(value = Date.now()) {
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      dateStyle: "long", timeStyle: "short", timeZone: "America/Recife",
    }).format(new Date(value));
  } catch {
    return new Date(value).toISOString();
  }
}

function adminLoginDetailsHtml(ctx, when = Date.now()) {
  const row = (label, value) => `<tr><td style="padding:6px 16px 6px 0;color:#6e5940;font-size:13px;white-space:nowrap;">${emailHtml(label)}</td><td style="padding:6px 0;font-size:14px;"><strong>${emailHtml(value)}</strong></td></tr>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;border-collapse:collapse;">
    ${row("Dispositivo", describeUserAgent(ctx.userAgent))}
    ${row("Local aproximado", describeLocation(ctx))}
    ${ctx.ip ? row("IP", ctx.ip) : ""}
    ${row("Quando", `${describeLoginTime(when)} (horário de Recife)`)}
  </table>`;
}

// "" = pode entrar; senão, o motivo da verificação.
async function adminLoginRisk(env, email, deviceHash, ctx) {
  const [devices, last] = await Promise.all([
    readSecurityRecord(env, adminDevicesKey(email)),
    readSecurityRecord(env, adminLastLoginKey(email)),
  ]);
  if (!(devices || []).some((device) => device.hash === deviceHash)) return "new_device";
  if (last && ctx.country && last.country && last.country !== ctx.country) return "new_country";
  if (!isNearLocation(last, ctx)) return "far_location";
  return "";
}

async function sendAdminDeviceApprovalEmail(env, email, token, ctx, reason) {
  const url = `${siteOrigin(env)}/admin/?autorizar=${encodeURIComponent(token)}`;
  const why = reason === "new_device"
    ? "num dispositivo que ainda não foi usado para acessar o painel"
    : "a partir de um local muito diferente do último acesso";
  return sendResendMessage(env, {
    to: [email],
    subject: `Autorize o acesso ao painel — ${brandName(env)}`,
    html: emailLayout(env, {
      preheader: "Alguém entrou com a sua senha num novo dispositivo ou local. Autorize se foi você.",
      eyebrow: "Segurança",
      title: "Autorizar novo acesso",
      intro: `Sua senha do painel administrativo foi usada ${why}. Por segurança, o acesso ficou bloqueado até você autorizar.`,
      body: `${adminLoginDetailsHtml(ctx)}<p style="margin:0;">Se foi você, clique no botão abaixo e depois entre de novo no dispositivo onde tentou o acesso.</p>
        <p style="margin:14px 0 0;"><strong>Se não foi você, não autorize.</strong> Quem tentou entrar sabe a sua senha: troque-a agora pelo link "Esqueci minha senha" na tela de login.</p>`,
      ctaLabel: "Revisar e autorizar",
      ctaUrl: url,
      footerNote: "Este link expira em 30 minutos e só pode ser usado uma vez.",
      reason: "Você recebeu este e-mail porque houve uma tentativa de acesso ao painel administrativo com a sua senha.",
    }),
  });
}

async function sendAdminNewDeviceLoginEmail(env, email, ctx) {
  return sendResendMessage(env, {
    to: [email],
    subject: `Novo acesso ao painel — ${brandName(env)}`,
    html: emailLayout(env, {
      preheader: "O painel administrativo foi acessado num novo dispositivo ou local.",
      eyebrow: "Segurança",
      title: "Novo acesso ao painel",
      intro: "O dispositivo que você autorizou acabou de entrar no painel administrativo.",
      body: `${adminLoginDetailsHtml(ctx)}<p style="margin:0;">Se foi você, não precisa fazer nada. Se não reconhece este acesso, troque sua senha pelo link "Esqueci minha senha" na tela de login.</p>`,
      ctaLabel: "Abrir o painel",
      ctaUrl: `${siteOrigin(env)}/admin/`,
      reason: "Você recebeu este e-mail porque o painel administrativo foi acessado num novo dispositivo ou local.",
    }),
  });
}

// Senha já conferida. Devolve { response } quando o acesso precisa de autorização.
async function verifyAdminLoginDevice(env, request, user, deviceId) {
  const email = normalizeEmail(user.email);
  const ctx = adminLoginContext(request);
  if (!deviceId) {
    return { response: errorJson("Recarregue a página (Ctrl+Shift+R) e tente entrar de novo.", 400) };
  }
  const deviceHash = await sha256Hex(`admin-device:${deviceId}`);

  // Primeiro login depois de autorizar pelo link (vale uma vez, no local autorizado): entra e gera o aviso.
  const pass = await readSecurityRecord(env, adminDevicePassKey(email, deviceHash));
  if (pass && Number(pass.expiresAt || 0) > Date.now() && isNearLocation(pass, ctx)) {
    await deleteSecurityRecord(env, adminDevicePassKey(email, deviceHash));
    return { ctx, deviceHash, verified: true };
  }

  const reason = await adminLoginRisk(env, email, deviceHash, ctx);
  if (!reason) return { ctx, deviceHash, verified: false };

  const message = "Verifique o seu e-mail para autorizar o acesso.";
  const pendingKey = adminDevicePendingKey(email, deviceHash);
  const pending = await readSecurityRecord(env, pendingKey);
  if (pending && Date.now() - Number(pending.sentAt || 0) < ADMIN_DEVICE_EMAIL_COOLDOWN_MS && isNearLocation(pending, ctx)) {
    return { response: errorJson(`${message} O link foi enviado há poucos minutos.`, 403, { verificationRequired: true }) };
  }

  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  try {
    await sendAdminDeviceApprovalEmail(env, email, token, ctx, reason);
  } catch (err) {
    console.error("Device approval email error:", err);
    return { response: errorJson("Não consegui enviar o e-mail de autorização. Tente de novo em alguns minutos.", 503) };
  }
  if (pending?.tokenHash) await deleteSecurityRecord(env, adminDeviceApprovalKey(pending.tokenHash));
  await writeSecurityRecord(env, adminDeviceApprovalKey(tokenHash), {
    email, deviceHash, reason, createdAt: new Date(now).toISOString(), expiresAt: now + ADMIN_DEVICE_APPROVAL_TTL_MS,
    country: ctx.country, region: ctx.region, city: ctx.city, latitude: ctx.latitude, longitude: ctx.longitude,
    ip: ctx.ip, userAgent: ctx.userAgent,
  });
  await writeSecurityRecord(env, pendingKey, {
    tokenHash, sentAt: now, country: ctx.country, latitude: ctx.latitude, longitude: ctx.longitude,
  });
  await appendAuditLog(env, request, user, "login_requer_autorizacao", "auth", {
    email, reason, device: describeUserAgent(ctx.userAgent), location: describeLocation(ctx),
  });
  return { response: errorJson(message, 403, { verificationRequired: true }) };
}

// Login concluído: guarda o dispositivo e o local de referência; avisa se foi após autorização.
async function recordAdminLogin(env, user, { ctx, deviceHash, verified }) {
  const email = normalizeEmail(user.email);
  const now = new Date().toISOString();
  const devices = (await readSecurityRecord(env, adminDevicesKey(email))) || [];
  const device = devices.find((item) => item.hash === deviceHash);
  if (device) {
    Object.assign(device, { lastSeenAt: now, label: describeUserAgent(ctx.userAgent), lastLocation: describeLocation(ctx) });
    devices.sort((a, b) => String(b.lastSeenAt || b.approvedAt || "").localeCompare(String(a.lastSeenAt || a.approvedAt || "")));
    await writeSecurityRecord(env, adminDevicesKey(email), devices.slice(0, ADMIN_TRUSTED_DEVICES_MAX));
  }
  if (ctx.country) {
    await writeSecurityRecord(env, adminLastLoginKey(email), {
      country: ctx.country, region: ctx.region, city: ctx.city, latitude: ctx.latitude, longitude: ctx.longitude, at: now,
    });
  }
  if (!verified) return false;
  try {
    await sendAdminNewDeviceLoginEmail(env, email, ctx);
    return true;
  } catch (err) {
    console.error("New device login email error:", err);
    return false;
  }
}

async function readAdminDeviceApproval(env, token) {
  const clean = String(token || "").trim();
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(clean)) return null;
  const tokenHash = await sha256Hex(clean);
  const approval = await readSecurityRecord(env, adminDeviceApprovalKey(tokenHash));
  if (!approval || approval.usedAt || Number(approval.expiresAt || 0) < Date.now()) return null;
  return { approval, tokenHash };
}

function publicDeviceApproval(approval) {
  return {
    device: describeUserAgent(approval.userAgent),
    location: describeLocation(approval),
    ip: approval.ip || "",
    when: describeLoginTime(Date.parse(approval.createdAt) || Date.now()),
    reason: approval.reason,
  };
}

async function approveAdminDevice(env, request, tokenHash, approval) {
  const email = normalizeEmail(approval.email);
  const now = new Date();
  const devices = ((await readSecurityRecord(env, adminDevicesKey(email))) || []).filter((item) => item.hash !== approval.deviceHash);
  devices.unshift({
    hash: approval.deviceHash, label: describeUserAgent(approval.userAgent), approvedAt: now.toISOString(),
    lastSeenAt: null, lastLocation: describeLocation(approval),
  });
  await writeSecurityRecord(env, adminDevicesKey(email), devices.slice(0, ADMIN_TRUSTED_DEVICES_MAX));
  await writeSecurityRecord(env, adminDevicePassKey(email, approval.deviceHash), {
    expiresAt: now.getTime() + ADMIN_DEVICE_APPROVAL_TTL_MS,
    country: approval.country, latitude: approval.latitude, longitude: approval.longitude,
  });
  await writeSecurityRecord(env, adminDeviceApprovalKey(tokenHash), { ...approval, usedAt: now.toISOString(), result: "approved" });
  await deleteSecurityRecord(env, adminDevicePendingKey(email, approval.deviceHash));
  await appendAuditLog(env, request, { email }, "autorizar_dispositivo", "auth", {
    email, device: describeUserAgent(approval.userAgent), location: describeLocation(approval),
  });
}

// Quem tem conta mas não é cliente cadastrado (veio de uma galeria aberta por link)
// também precisa redefinir senha e ser avisado de bloqueio.
async function findAccountProfile(env, email, storedUser) {
  const clients = await listPrivateClients(env);
  const client = clients.find((item) => normalizeEmail(item.email || "") === normalizeEmail(email));
  if (client) return client;
  return storedUser?.passwordHash ? { id: "", email: normalizeEmail(email), name: storedUser.name || "" } : null;
}

async function notifyClientAccountLocked(env, email) {
  const storedUser = await getClientUser(env, email);
  const client = await findAccountProfile(env, email, storedUser);
  if (!storedUser?.passwordHash || !client) return null;
  const { token } = await createClientPasswordReset(env, client, "account_lock");
  return sendClientPasswordResetEmail(env, email, client, token, { locked: true });
}

async function validateAdminLogin(env, email, password) {
  const cleanEmail = normalizeEmail(email);
  const stored = await getAdminUser(env, cleanEmail);
  if (stored && stored.active === false) return null;
  if (stored?.passwordHash && await verifyPassword(password, stored.passwordHash, env)) {
    return publicUser(stored);
  }

  const initialPassword = env.ADMIN_PASSWORD || env.ADMIN_KEY || "";
  if (!stored && cleanEmail === adminEmail(env) && initialPassword && password === initialPassword) {
    const user = await saveUserPassword(env, cleanEmail, password, {
      name: env.ADMIN_NAME || "Marcel Conde",
      role: "admin",
    });
    return publicUser(user);
  }

  return null;
}

async function createSession(env, user) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const token = randomToken(36);
  const now = Date.now();
  const session = {
    email: user.email,
    name: user.name,
    role: normalizeRole(user.role || "editor"),
    createdAt: new Date(now).toISOString(),
    expiresAt: now + 1000 * 60 * 60 * 12,
  };
  await env.LIKES_KV.put(`admin_session:${token}`, JSON.stringify(session), {
    expirationTtl: 60 * 60 * 12,
  });
  return { token, user: publicUser(user) };
}

async function getSession(env, token) {
  if (!token || !env.LIKES_KV) return null;
  const session = await env.LIKES_KV.get(`admin_session:${token}`, "json");
  if (!session || Number(session.expiresAt || 0) < Date.now()) return null;
  return session;
}

async function getClientUser(env, email) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !env.LIKES_KV) return null;
  return env.LIKES_KV.get(clientUserKey(cleanEmail), "json");
}

function clientAccessSummary(user = {}) {
  return {
    hasPassword: Boolean(user.passwordHash || user.hasPassword),
    mustChangePassword: user.mustChangePassword === true,
    passwordUpdatedAt: user.passwordUpdatedAt || user.updatedAt || null,
  };
}

function hasPermanentClientAccess(user = {}) {
  return user?.active !== false &&
    Boolean(user?.passwordHash) &&
    user?.mustChangePassword !== true;
}

async function getClientAccessSummary(env, email) {
  const [user, guard] = await Promise.all([getClientUser(env, email), readLoginGuard(env, "client", email)]);
  return { ...clientAccessSummary(user || {}), lock: publicLoginLock(guard) };
}

async function saveClientPassword(env, email, password, profile = {}) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || password.length < 6) throw new Error("Dados de cliente inválidos");

  const existing = await getClientUser(env, cleanEmail);
  const now = new Date().toISOString();
  const user = {
    ...existing,
    email: cleanEmail,
    name: cleanDisplayName(profile.name || existing?.name || cleanEmail),
    passwordHash: await hashPassword(password, "", authPepper(env)),
    mustChangePassword: profile.mustChangePassword === true,
    passwordUpdatedAt: now,
    active: true,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  await writeKvJson(env, clientUserKey(cleanEmail), user);
  await clearLoginGuard(env, "client", cleanEmail);
  return publicClientUser(user);
}

async function issueClientTemporaryPassword(env, client = {}) {
  if (!client.email) throw new Error("Cliente sem e-mail cadastrado.");
  const temporaryPassword = generateTemporaryPassword();
  const user = await saveClientPassword(env, client.email, temporaryPassword, {
    name: client.name || client.email,
    mustChangePassword: true,
  });
  return {
    temporaryPassword,
    user,
    access: {
      hasPassword: true,
      mustChangePassword: true,
      passwordUpdatedAt: user.updatedAt || new Date().toISOString(),
    },
  };
}

async function validateClientLogin(env, email, password) {
  const cleanEmail = normalizeEmail(email);
  const stored = await getClientUser(env, cleanEmail);
  if (stored && stored.active === false) return null;
  if (stored?.passwordHash && await verifyPassword(password, stored.passwordHash, env)) {
    return publicClientUser(stored);
  }
  return null;
}

async function createClientSession(env, user) {
  if (!env.LIKES_KV) throw new Error("LIKES_KV not configured");
  const token = randomToken(36);
  const now = Date.now();
  const session = {
    email: normalizeEmail(user.email || ""),
    name: user.name || user.email || "Cliente",
    mustChangePassword: user.mustChangePassword === true,
    createdAt: new Date(now).toISOString(),
    expiresAt: now + 1000 * 60 * 60 * 24 * 30,
  };
  await writeKvJson(env, clientSessionKey(token), session, {
    expirationTtl: 60 * 60 * 24 * 30,
  });
  return { token, user: publicClientUser(session) };
}

async function getClientSession(env, token) {
  if (!token || !env.LIKES_KV) return null;
  const session = await env.LIKES_KV.get(clientSessionKey(token), "json");
  if (!session || Number(session.expiresAt || 0) < Date.now()) return null;
  return session;
}

async function getCurrentClient(request, env) {
  const session = await getClientSession(env, getBearerToken(request));
  if (!session || await isBlockedByAdmin(env, "client", session.email)) return null;
  return session;
}

async function requireClientGalleryAccess(request, env, gallery) {
  const token = getBearerToken(request);
  if (token.startsWith("preview_")) {
    const preview = await readKvJson(env, `gallery_preview:${token}`, null);
    const path = new URL(request.url).pathname;
    const readable = ["/client-gallery", "/client-gallery/download", "/client-gallery/download-all", "/client-gallery/download-list"];
    if (!preview || preview.expiresAt <= Date.now() || preview.galleryId !== gallery?.id) {
      return { error: errorJson("Prévia expirada. Abra novamente pelo admin.", 401) };
    }
    if (request.method !== "GET" || !readable.includes(path)) {
      return { error: errorJson("A prévia do administrador é somente leitura.", 403) };
    }
    return { preview: true, client: { email: preview.email, name: "Administrador" }, linkedClient: null };
  }

  const session = await getCurrentClient(request, env);
  if (!session) return { error: errorJson("Faça login para acessar esta galeria.", 401) };
  if (session.mustChangePassword === true) {
    return { error: errorJson("Crie sua senha definitiva antes de acessar esta galeria.", 403, { passwordChangeRequired: true }) };
  }

  const linkedClient = gallery?.clientId
    ? await readKvJson(env, privateClientKey(gallery.clientId), null)
    : null;
  const allowedEmail = normalizeEmail(linkedClient?.email || gallery?.clientEmail || "");

  if (!allowedEmail || normalizeEmail(session.email) !== allowedEmail) {
    return { error: errorJson("Esta galeria pertence a outro cliente.", 403) };
  }

  return { client: publicClientUser(session), linkedClient };
}

function clientGalleryInviteUrl(env, token) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  return `${origin}/clientes/login/?convite=${encodeURIComponent(token)}`;
}

function clientGalleryUrl(env, slug) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  return `${origin}/clientes/galeria/?slug=${encodeURIComponent(slug)}`;
}

// ── GALERIA ABERTA POR LINK ─────────────────────────────────
// Como "qualquer pessoa com o link": sem cliente vinculado, sem seleção nem
// cobrança; quem tem o link cria uma conta e baixa as fotos. O link usa um
// token aleatório (não o slug, que dá para adivinhar). A conta só nasce depois
// do código enviado por e-mail: sem isso, alguém poderia se cadastrar com o
// e-mail de um cliente e ver os orçamentos e galerias dele.
const SIGNUP_CODE_TTL_MS = 30 * 60 * 1000;
const SIGNUP_CODE_MAX_ATTEMPTS = 5;
const SIGNUP_COOLDOWN_MS = 60 * 1000;
const SIGNUP_EMAILS_PER_ADDRESS_PER_HOUR = 5;
const SIGNUP_EMAILS_PER_IP_PER_HOUR = 30;
// O Resend gratuito envia 100 e-mails por dia; o resto fica para senhas, orçamentos e pagamentos.
const SIGNUP_EMAILS_PER_DAY = 60;

const shareLinkKey = (token) => `share_link:${token}`;
const shareVisitorPrefix = (galleryId) => `share_visitor:${galleryId}:`;
const signupCodeKey = (emailHash) => `signup_code:${emailHash}`;

function sharedGalleryUrl(env, token) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  return `${origin}/clientes/fotos/?g=${encodeURIComponent(token)}`;
}

async function getSharedGallery(env, token) {
  const clean = String(token || "").trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(clean)) return null;
  const id = await readSecurityRecord(env, shareLinkKey(clean));
  if (!id) return null;
  const gallery = await readKvJson(env, privateGalleryKey(id), null);
  return gallery && gallery.accessMode === "link" && gallery.shareToken === clean ? gallery : null;
}

// Qualquer conta conferida entra; a prévia do admin entra só para leitura.
async function requireSharedAccess(request, env, gallery) {
  const token = getBearerToken(request);
  if (token.startsWith("preview_")) {
    const preview = await readKvJson(env, `gallery_preview:${token}`, null);
    if (!preview || preview.expiresAt <= Date.now() || preview.galleryId !== gallery.id) {
      return { error: errorJson("Prévia expirada. Abra novamente pelo admin.", 401) };
    }
    if (request.method !== "GET") return { error: errorJson("A prévia do administrador é somente leitura.", 403) };
    return { preview: true, client: { email: preview.email, name: "Administrador" } };
  }
  const session = await getCurrentClient(request, env);
  if (!session) return { error: errorJson("Entre ou crie sua conta para ver as fotos.", 401) };
  return { client: publicClientUser(session) };
}

async function shareVisitorKey(galleryId, email) {
  return `${shareVisitorPrefix(galleryId)}${(await sha256Hex(`visitor:${normalizeEmail(email)}`)).slice(0, 32)}`;
}

// Quem acessou cada galeria aberta, para o admin ver e para o painel do visitante.
async function recordShareVisitor(env, request, gallery, user, { downloads = 0 } = {}) {
  const key = await shareVisitorKey(gallery.id, user.email);
  const current = await readSecurityRecord(env, key);
  const now = new Date().toISOString();
  await writeSecurityRecord(env, key, {
    email: normalizeEmail(user.email),
    name: user.name || current?.name || "",
    firstAt: current?.firstAt || now,
    lastAt: now,
    downloads: Number(current?.downloads || 0) + downloads,
    // Link usado no último acesso: gerar outro link tira a galeria do painel de quem não o abriu.
    token: gallery.shareToken,
  });
  if (!current) await appendPrivateGalleryEvent(env, request, gallery.id, "visitante_abriu_galeria", {}, user);
}

async function listShareVisitors(env, galleryId) {
  if (!env.GALLERY_DB) return [];
  const prefix = shareVisitorPrefix(galleryId);
  const { results = [] } = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key >= ? AND key < ?")
    .bind(prefix, `${prefix.slice(0, -1)};`).all();
  return results.map((row) => JSON.parse(row.value)).filter(Boolean)
    .sort((a, b) => String(b.lastAt || "").localeCompare(String(a.lastAt || "")));
}

async function deleteShareRecords(env, gallery) {
  if (gallery.shareToken) await deleteSecurityRecord(env, shareLinkKey(gallery.shareToken));
  if (!env.GALLERY_DB) return;
  const prefix = shareVisitorPrefix(gallery.id);
  await env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key >= ? AND key < ?")
    .bind(prefix, `${prefix.slice(0, -1)};`).run();
}

// Galerias abertas que esta conta já visitou, para aparecerem no painel dela.
async function listVisitedSharedGalleries(env, email) {
  if (!env.GALLERY_DB) return [];
  const { results = [] } = await env.GALLERY_DB.prepare(
    "SELECT key, value FROM gallery_records WHERE key >= 'share_visitor:' AND key < 'share_visitor;' AND json_extract(value, '$.email') = ?"
  ).bind(normalizeEmail(email)).all();
  const galleries = await Promise.all(results.map(async (row) => {
    const gallery = await readKvJson(env, privateGalleryKey(row.key.split(":")[1]), null);
    return gallery?.accessMode === "link" && gallery.shareToken && JSON.parse(row.value).token === gallery.shareToken ? gallery : null;
  }));
  return galleries.filter(Boolean);
}

async function bumpSignupCounter(env, key) {
  await env.GALLERY_DB.prepare(`INSERT INTO gallery_records (key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`).bind(key).run();
  const row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
  return Number(row ? JSON.parse(row.value) : 0);
}

// Limita os e-mails de cadastro por endereço, por rede e no total do dia.
async function signupEmailAllowed(env, request, emailHash) {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const hour = now.toISOString().slice(0, 13);
  if (Math.random() < 0.05) {
    await env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key >= 'signup_rate:' AND key < ?")
      .bind(`signup_rate:${day}`).run();
  }
  if (await bumpSignupCounter(env, `signup_rate:${hour}:email:${emailHash}`) > SIGNUP_EMAILS_PER_ADDRESS_PER_HOUR) return false;
  if (await bumpSignupCounter(env, `signup_rate:${hour}:ip:${await visitorHash(env, request)}`) > SIGNUP_EMAILS_PER_IP_PER_HOUR) return false;
  return await bumpSignupCounter(env, `signup_rate:${day}:all`) <= SIGNUP_EMAILS_PER_DAY;
}

function randomSixDigits() {
  const [value] = crypto.getRandomValues(new Uint32Array(1));
  return String(value % 1000000).padStart(6, "0");
}

async function signupCodeHash(env, email, code) {
  return sha256Hex(`signup:${normalizeEmail(email)}:${code}:${authPepper(env)}`);
}

async function sendSignupCodeEmail(env, email, name, code, gallery) {
  return sendResendMessage(env, {
    to: [email],
    subject: `${code} é o seu código — ${brandName(env)}`,
    html: emailLayout(env, {
      preheader: `Use o código ${code} para ver as fotos.`,
      eyebrow: "Confirmação de e-mail",
      title: "Seu código de acesso",
      intro: `Olá ${emailHtml(firstName(name) || "!")}, use o código abaixo para criar sua conta e ver as fotos de <strong>${emailHtml(gallery.title || "a galeria")}</strong>.`,
      body: `<p style="margin:0 0 6px;font-size:34px;font-weight:800;letter-spacing:.32em;color:#151515;">${emailHtml(code)}</p>
        <p style="margin:0;">O código vale por 30 minutos. Se não foi você, pode ignorar este e-mail.</p>`,
      reason: "Você recebeu este e-mail porque este endereço foi informado para acessar uma galeria de fotos.",
    }),
  });
}

async function sendSignupExistingAccountEmail(env, email, gallery) {
  return sendResendMessage(env, {
    to: [email],
    subject: `Você já tem conta — ${brandName(env)}`,
    html: emailLayout(env, {
      preheader: "Entre com sua senha para ver as fotos.",
      eyebrow: "Área do cliente",
      title: "Você já tem uma conta",
      intro: `Para ver as fotos de <strong>${emailHtml(gallery.title || "a galeria")}</strong>, não precisa criar outra conta.`,
      body: `<p style="margin:0;">Abra o link abaixo, toque em “Já tenho conta” e entre com sua senha. Se não lembrar, use “Esqueci minha senha”.</p>`,
      ctaLabel: "Abrir as fotos",
      ctaUrl: sharedGalleryUrl(env, gallery.shareToken),
      reason: "Você recebeu este e-mail porque este endereço foi informado para acessar uma galeria de fotos.",
    }),
  });
}

// ── AVALIAÇÕES ──────────────────────────────────────────────
// ── AVALIAÇÕES DO GOOGLE ─────────────────────────────────────
// Clients review only on Google; the site shows those reviews. Places API (New)
// returns at most five; they are cached in KV and refreshed in the background
// twice a day, so the site makes about 60 calls a month.
const GOOGLE_REVIEWS_KEY = "google_reviews_cache";
const GOOGLE_REVIEWS_MAX_AGE_MS = 12 * 3600000;

async function fetchGoogleReviews(env) {
  const placeId = String(env.GOOGLE_PLACE_ID || "").trim();
  const res = await fetchWithTimeout(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=pt-BR`, {
    headers: {
      "X-Goog-Api-Key": env.GOOGLE_PLACES_API_KEY,
      "X-Goog-FieldMask": "rating,userRatingCount,reviews,googleMapsUri",
    },
  }, 10000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Places ${res.status}: ${data?.error?.message || "erro"}`);
  return {
    source: "google",
    rating: Number(data.rating || 0),
    total: Number(data.userRatingCount || 0),
    googleUrl: data.googleMapsUri || env.GOOGLE_REVIEW_URL || "",
    reviewUrl: env.GOOGLE_REVIEW_URL || "",
    reviews: (data.reviews || [])
      .map((review) => ({
        source: "google",
        name: review.authorAttribution?.displayName || "Cliente",
        authorUrl: review.authorAttribution?.uri || "",
        avatar: review.authorAttribution?.photoUri || "",
        rating: Math.max(1, Math.min(5, Math.round(Number(review.rating) || 5))),
        text: String(review.text?.text || review.originalText?.text || "").slice(0, REVIEW_MAX_TEXT),
        when: review.relativePublishTimeDescription || "",
      }))
      .filter((review) => review.text),
    fetchedAt: new Date().toISOString(),
  };
}

async function getGoogleReviews(env, ctx) {
  if (!env.GOOGLE_PLACES_API_KEY || !env.GOOGLE_PLACE_ID || !env.LIKES_KV) return null;
  const cached = await env.LIKES_KV.get(GOOGLE_REVIEWS_KEY, "json").catch(() => null);
  const refresh = async () => {
    const fresh = await fetchGoogleReviews(env);
    await env.LIKES_KV.put(GOOGLE_REVIEWS_KEY, JSON.stringify(fresh));
    return fresh;
  };
  if (!cached) return refresh().catch((err) => { console.error("Google reviews failed:", err); return null; });
  if (Date.now() - Date.parse(cached.fetchedAt || 0) > GOOGLE_REVIEWS_MAX_AGE_MS) {
    ctx?.waitUntil?.(refresh().catch((err) => console.error("Google reviews refresh failed:", err)));
  }
  return cached;
}

// Depois da entrega final, o cliente recebe no dia seguinte, às 10h de Recife, um pedido de avaliação.
// A avaliação fica pendente até o admin publicar; só as publicadas e autorizadas aparecem no site.
const REVIEW_MAX_TEXT = 1000;

function reviewRequestKey(galleryId) {
  return `review_request:${galleryId}`;
}

function reviewKey(galleryId) {
  return `review:${galleryId}`;
}

// 10h em Recife (UTC-3, sem horário de verão) do dia seguinte.
function nextReviewSendAt(now = new Date()) {
  const recife = new Date(now.getTime() - 3 * 3600000);
  return new Date(Date.UTC(recife.getUTCFullYear(), recife.getUTCMonth(), recife.getUTCDate() + 1, 13, 0, 0)).toISOString();
}

function firstName(name = "") {
  return String(name || "").trim().split(/\s+/)[0] || "";
}

async function scheduleReviewRequest(env, gallery, client, { sendAt = nextReviewSendAt(), resend = false } = {}) {
  if (!env.GALLERY_DB || !gallery?.id || !client?.email) return null;
  if (await readKvJson(env, reviewKey(gallery.id), null)) return null; // já avaliou
  const current = await readKvJson(env, reviewRequestKey(gallery.id), null);
  if (current?.sentAt && !resend) return current; // um pedido automático por galeria
  const request = {
    galleryId: gallery.id,
    clientId: client.id || gallery.clientId || "",
    email: normalizeEmail(client.email),
    name: client.name || "",
    galleryTitle: gallery.title || gallery.slug || "sua galeria",
    token: current?.token || randomToken(18),
    isTest: client.isTest === true,
    createdAt: current?.createdAt || new Date().toISOString(),
    sendAt,
    sentAt: null,
    attempts: 0,
    lastError: "",
  };
  await writeKvJson(env, reviewRequestKey(gallery.id), request);
  return request;
}

function reviewPageUrl(env, token) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  return `${origin}/avaliar/?t=${encodeURIComponent(token)}`;
}

async function sendReviewRequestEmail(env, request) {
  if (!env.RESEND_API_KEY) throw new Error("RESEND_API_KEY não configurada no Worker.");
  const name = firstName(request.name);
  const html = emailLayout(env, {
    preheader: "Leva menos de um minuto e ajuda muito o meu trabalho.",
    eyebrow: "Sua opinião",
    title: "Como foi a sua experiência?",
    intro: `${name ? `Olá ${emailHtml(name)}, ` : "Olá, "}espero que você tenha gostado das fotos de <strong>${emailHtml(request.galleryTitle)}</strong>.`,
    body: `<p style="margin:0;">A avaliação é feita no Google, leva menos de um minuto e ajuda outras pessoas a encontrarem o meu trabalho. Ela também aparece no meu site.</p>`,
    // One place only: the client reviews on Google and the site shows those reviews.
    ctaLabel: "Avaliar no Google",
    ctaUrl: env.GOOGLE_REVIEW_URL || reviewPageUrl(env, request.token),
  });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}` },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [request.email],
      subject: `Como foram suas fotos? — ${request.galleryTitle}`,
      html,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

async function deliverReviewRequest(env, request) {
  try {
    await sendReviewRequestEmail(env, request);
    const sent = { ...request, sentAt: new Date().toISOString(), lastError: "" };
    await writeKvJson(env, reviewRequestKey(request.galleryId), sent);
    return sent;
  } catch (err) {
    const failed = { ...request, attempts: Number(request.attempts || 0) + 1, lastError: String(err?.message || err).slice(0, 300) };
    await writeKvJson(env, reviewRequestKey(request.galleryId), failed);
    throw err;
  }
}

// Chamado de hora em hora pelo agendamento do Worker (wrangler.jsonc → triggers.crons).
async function sendDueReviewRequests(env, now = new Date()) {
  if (!env.GALLERY_DB) return { sent: 0, failed: 0 };
  const { results = [] } = await env.GALLERY_DB.prepare(
    `SELECT value FROM gallery_records WHERE key LIKE 'review_request:%'
       AND json_extract(value, '$.sentAt') IS NULL
       AND json_extract(value, '$.sendAt') <= ?
       AND COALESCE(json_extract(value, '$.attempts'), 0) < 3
     LIMIT 20`
  ).bind(now.toISOString()).all();
  let sent = 0, failed = 0;
  for (const row of results) {
    const request = JSON.parse(row.value);
    if (await readKvJson(env, reviewKey(request.galleryId), null)) {
      await writeKvJson(env, reviewRequestKey(request.galleryId), { ...request, sentAt: now.toISOString(), skipped: "already_reviewed" });
      continue;
    }
    try {
      await deliverReviewRequest(env, request);
      sent++;
    } catch (err) {
      failed++;
      console.error("Review request email failed:", request.galleryId, err);
    }
  }
  return { sent, failed };
}

async function findReviewRequestByToken(env, token) {
  const row = await env.GALLERY_DB.prepare(
    "SELECT value FROM gallery_records WHERE key LIKE 'review_request:%' AND json_extract(value, '$.token') = ?"
  ).bind(token).first();
  return row ? JSON.parse(row.value) : null;
}

async function listReviewRecords(env, prefix) {
  const { results = [] } = await env.GALLERY_DB.prepare(
    "SELECT value FROM gallery_records WHERE key LIKE ?"
  ).bind(`${prefix}%`).all();
  return results.map((row) => JSON.parse(row.value)).filter(Boolean)
    .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
}

function publicReview(review) {
  return {
    name: review.name,
    rating: review.rating,
    text: review.text,
    photo: review.photo?.url ? review.photo.url.replace("/upload/", "/upload/f_auto,q_auto,w_720/") : null,
    createdAt: review.createdAt,
  };
}

function cleanReviewName(value = "") {
  return String(value || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

function clientLoginUrl(env) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  return `${origin}/clientes/login/`;
}

function clientGalleryLoginUrl(env, slug) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  const next = `/clientes/galeria/?slug=${encodeURIComponent(slug || "")}`;
  return `${origin}/clientes/login/?next=${encodeURIComponent(next)}`;
}

function clientQuoteUrl(env, quoteId) {
  const origin = siteOrigin(env);
  return `${origin}/clientes/orcamento/?id=${encodeURIComponent(quoteId || "")}`;
}

function clientQuoteLoginUrl(env, quoteId) {
  const next = `/clientes/orcamento/?id=${encodeURIComponent(quoteId || "")}`;
  return `${clientLoginUrl(env)}?next=${encodeURIComponent(next)}`;
}

function clientQuoteInviteUrl(env, token) {
  return `${clientLoginUrl(env)}?convite=${encodeURIComponent(token)}`;
}

async function createClientContentInvite(env, kind, clientId, contentId) {
  const token = randomToken(36);
  const now = Date.now();
  const invite = {
    clientId,
    ...(kind === "quote" ? { quoteId: contentId } : { galleryId: contentId }),
    createdAt: new Date(now).toISOString(),
    expiresAt: now + 1000 * 60 * 60 * 24 * 7,
  };

  if (kind === "quote") {
    await writeKvJson(env, clientQuoteInviteKey(token), invite, { expirationTtl: 60 * 60 * 24 * 7 });
    return { token, url: clientQuoteInviteUrl(env, token) };
  }

  await writeKvJson(env, clientGalleryInviteKey(token), invite, { expirationTtl: 60 * 60 * 24 * 7 });
  return { token, url: clientGalleryInviteUrl(env, token) };
}

function clientPasswordResetUrl(env, token) {
  return `${clientLoginUrl(env)}?redefinir=${encodeURIComponent(token)}`;
}

async function requireClientQuoteAccess(request, env, quote) {
  const session = await getCurrentClient(request, env);
  if (!session) return { error: errorJson("Faça login para acessar este orçamento.", 401) };
  if (session.mustChangePassword === true) {
    return { error: errorJson("Crie sua senha definitiva antes de acessar este orçamento.", 403, { passwordChangeRequired: true }) };
  }
  const linkedClient = quote?.clientId
    ? await readKvJson(env, privateClientKey(quote.clientId), null)
    : null;
  const allowedEmail = normalizeEmail(linkedClient?.email || quote?.publishedSnapshot?.client?.email || "");
  if (!allowedEmail || normalizeEmail(session.email) !== allowedEmail) {
    return { error: errorJson("Este orçamento pertence a outro cliente.", 403) };
  }
  return { client: publicClientUser(session), linkedClient };
}

function emailHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function siteOrigin(env) {
  return String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
}

function brandName(env) {
  return env.BRAND_NAME || "Marcel Conde | Photography";
}

function resendFrom(env) {
  const configured = String(env.RESEND_FROM || env.CONTACT_EMAIL || "contato@marcelconde.com.br").trim();
  const match = configured.match(/<([^>]+)>/);
  const email = match?.[1] || configured;
  return `${brandName(env)} <${email}>`;
}

function emailButton(label, href, variant = "primary") {
  const styles = variant === "secondary"
    ? "background:#151515;color:#f7f3ed;border:1px solid #2a2a2a;"
    : "background:#c6a376;color:#0b0a08;border:1px solid #c6a376;";
  return `<a href="${emailHtml(href)}" style="${styles}display:inline-block;padding:15px 22px;text-decoration:none;border-radius:0;font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;">${emailHtml(label)}</a>`;
}

function emailSocialIcon(label, href, iconUrl) {
  return `<a href="${emailHtml(href)}" title="${emailHtml(label)}" style="display:inline-block;width:44px;height:44px;border-radius:44px;background:#0b0a08;border:1px solid rgba(198,163,118,.55);text-align:center;text-decoration:none;">
    <img src="${emailHtml(iconUrl)}" width="22" height="22" alt="${emailHtml(label)}" style="display:block;width:22px;height:22px;margin:11px auto;border:0;outline:none;text-decoration:none;">
  </a>`;
}

function emailLayout(env, {
  preheader = "",
  eyebrow = "",
  title = "",
  intro = "",
  body = "",
  ctaLabel = "",
  ctaUrl = "",
  secondaryCtaLabel = "",
  secondaryCtaUrl = "",
  footerNote = "",
  reason = "Você recebeu este e-mail porque existe uma galeria vinculada ao seu cadastro na área do cliente.",
} = {}) {
  const origin = siteOrigin(env);
  const logoUrl = env.EMAIL_LOGO_URL || `${origin}/images/logo.png`;
  const instagramUrl = env.INSTAGRAM_URL || "https://www.instagram.com/mconde.foto/";
  const pinterestUrl = env.PINTEREST_URL || "https://br.pinterest.com/marcelconde/";
  const whatsappUrl = env.WHATSAPP_URL || "https://wa.me/5581984094212?text=Ol%C3%A1%21%20Vim%20pela%20%C3%A1rea%20do%20cliente.";
  const instagramIconUrl = env.EMAIL_INSTAGRAM_ICON_URL || "https://img.icons8.com/ios-glyphs/90/c6a376/instagram-new.png";
  const pinterestIconUrl = env.EMAIL_PINTEREST_ICON_URL || "https://img.icons8.com/ios-glyphs/90/c6a376/pinterest.png";
  const whatsappIconUrl = env.EMAIL_WHATSAPP_ICON_URL || "https://img.icons8.com/ios-glyphs/90/c6a376/whatsapp.png";
  const contactEmail = env.CONTACT_EMAIL || "contato@marcelconde.com.br";
  const cnpj = env.BRAND_CNPJ || "67.096.533/0001-90";
  const safeBrand = emailHtml(brandName(env));

  return `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <title>${title ? emailHtml(title) : safeBrand}</title>
  </head>
  <body style="margin:0;padding:0;background:#0b0a08;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${emailHtml(preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#0b0a08;margin:0;padding:0;">
      <tr>
        <td align="center" style="padding:34px 14px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:660px;background:#f7f3ed;border:1px solid rgba(198,163,118,.38);">
            <tr>
              <td style="padding:28px 30px 22px;background:#0b0a08;border-bottom:1px solid rgba(198,163,118,.38);">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td style="vertical-align:middle;">
                      <img src="${emailHtml(logoUrl)}" width="64" alt="${safeBrand}" style="display:block;width:64px;height:auto;border:0;outline:none;text-decoration:none;">
                    </td>
                    <td align="right" style="vertical-align:middle;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.4;color:#c6a376;letter-spacing:.18em;text-transform:uppercase;">
                      ${safeBrand}
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:38px 30px 12px;">
                ${eyebrow ? `<p style="margin:0 0 14px;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:#a98758;">${emailHtml(eyebrow)}</p>` : ""}
                <h1 style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:38px;line-height:1.02;font-weight:400;color:#151515;letter-spacing:0;">${emailHtml(title)}</h1>
                ${intro ? `<p style="margin:18px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.7;color:#4b4741;">${intro}</p>` : ""}
              </td>
            </tr>
            <tr>
              <td style="padding:10px 30px 34px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.75;color:#2a2926;">
                ${body}
                ${ctaLabel && ctaUrl ? `<div style="margin:28px 0 0;">${emailButton(ctaLabel, ctaUrl)}</div>` : ""}
                ${secondaryCtaLabel && secondaryCtaUrl ? `<div style="margin:14px 0 0;">${emailButton(secondaryCtaLabel, secondaryCtaUrl, "secondary")}</div>` : ""}
                ${footerNote ? `<p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#6f6960;">${footerNote}</p>` : ""}
              </td>
            </tr>
            <tr>
              <td style="padding:24px 30px;background:#151515;border-top:1px solid rgba(198,163,118,.38);">
                <p style="margin:0 0 16px;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:800;letter-spacing:.16em;text-transform:uppercase;color:#c6a376;">Acompanhe o trabalho</p>
                <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td style="padding:0 12px 8px 0;">${emailSocialIcon("Instagram", instagramUrl, instagramIconUrl)}</td>
                    <td style="padding:0 12px 8px 0;">${emailSocialIcon("Pinterest", pinterestUrl, pinterestIconUrl)}</td>
                    <td style="padding:0 0 8px 0;">${emailSocialIcon("WhatsApp", whatsappUrl, whatsappIconUrl)}</td>
                  </tr>
                </table>
                <p style="margin:12px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.7;color:#b9b1a6;">
                  ${safeBrand}<br>
                  CNPJ ${emailHtml(cnpj)} · Recife, PE · <a href="mailto:${emailHtml(contactEmail)}" style="color:#c6a376;text-decoration:none;">${emailHtml(contactEmail)}</a>
                </p>
                <p style="margin:12px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.6;color:#7f776d;">
                  ${emailHtml(reason)}
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

async function sendClientGalleryInviteEmail(env, email, token, gallery = {}, client = {}) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const inviteUrl = clientGalleryInviteUrl(env, token);
  const galleryTitle = gallery.title || "sua galeria";
  const clientName = emailHtml(client.name || email);
  const html = emailLayout(env, {
    preheader: `Crie sua senha para acessar ${galleryTitle}.`,
    eyebrow: "Galeria privada",
    title: "Sua galeria está pronta",
    intro: `Olá ${clientName}, sua galeria <strong>${emailHtml(galleryTitle)}</strong> está disponível na área do cliente.`,
    body: `<p style="margin:0;">Para o primeiro acesso, crie sua senha pelo botão abaixo. Depois disso, você poderá voltar quando quiser usando seu e-mail e senha.</p>`,
    ctaLabel: "Criar senha e acessar",
    ctaUrl: inviteUrl,
    secondaryCtaLabel: "Abrir área do cliente",
    secondaryCtaUrl: clientLoginUrl(env),
    footerNote: "Este link de primeiro acesso expira em 7 dias.",
  });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [email],
      subject: `Sua galeria está disponível — ${galleryTitle}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function sendClientGalleryLoginEmail(env, email, gallery = {}, client = {}) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const galleryLoginUrl = clientGalleryLoginUrl(env, gallery.slug || "");
  const areaLoginUrl = clientLoginUrl(env);
  const galleryTitle = gallery.title || "sua galeria";
  const clientName = emailHtml(client.name || email);
  const html = emailLayout(env, {
    preheader: `Acesse ${galleryTitle} com seu e-mail e senha.`,
    eyebrow: "Área do cliente",
    title: "Sua galeria está disponível",
    intro: `Olá ${clientName}, sua galeria <strong>${emailHtml(galleryTitle)}</strong> está disponível na área do cliente.`,
    body: `<p style="margin:0;">Como você já possui senha cadastrada, entre pelo botão abaixo usando seu e-mail e senha.</p>`,
    ctaLabel: "Entrar e acessar galeria",
    ctaUrl: galleryLoginUrl,
    secondaryCtaLabel: "Área do cliente",
    secondaryCtaUrl: areaLoginUrl,
  });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [email],
      subject: `Sua galeria está disponível — ${gallery.title || "galeria"}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function sendClientFinalDeliveryEmail(env, email, gallery = {}, client = {}, accessUrl = "", firstAccess = false) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const galleryUrl = accessUrl || clientGalleryLoginUrl(env, gallery.slug || "");
  const loginUrl = clientLoginUrl(env);
  const galleryTitle = gallery.title || "sua galeria";
  const clientName = emailHtml(client.name || email);
  const html = emailLayout(env, {
    preheader: `As fotos de ${galleryTitle} estão prontas para download.`,
    eyebrow: "Entrega final",
    title: "Suas fotos estão prontas",
    intro: `Olá ${clientName}, as fotos da galeria <strong>${emailHtml(galleryTitle)}</strong> estão prontas para download.`,
    body: firstAccess
      ? `<p style="margin:0;">Como este é seu primeiro acesso, crie sua senha pelo botão abaixo. Depois disso, as fotos serão abertas automaticamente.</p>`
      : `<p style="margin:0;">Acesse a galeria pelo botão abaixo e entre com seu e-mail e senha.</p>`,
    ctaLabel: firstAccess ? "Criar senha e baixar fotos" : "Acessar e baixar fotos",
    ctaUrl: galleryUrl,
    secondaryCtaLabel: "Área do cliente",
    secondaryCtaUrl: loginUrl,
    footerNote: firstAccess ? "Este link de primeiro acesso expira em 7 dias e pode ser usado uma única vez." : "",
  });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [email],
      subject: `Suas fotos estão prontas — ${gallery.title || "galeria"}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function formatQuoteDate(value, includeTime = false) {
  if (!value) return "Não informado";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(value))
    ? new Date(`${value}T12:00:00-03:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Recife",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    ...(includeTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(date);
}

async function sendResendMessage(env, payload = {}) {
  if (!env.RESEND_API_KEY) throw new Error("RESEND_API_KEY não configurada no Worker.");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({ from: resendFrom(env), ...payload }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function temporaryPasswordEmailBlock(email, temporaryPassword) {
  if (!temporaryPassword) return "";
  return `<div style="margin:18px 0;padding:16px;border:1px solid #d2b488;background:#f7f0e5;">
    <p style="margin:0 0 8px;font-size:12px;font-weight:700;text-transform:uppercase;color:#6e5940;">Dados do primeiro acesso</p>
    <p style="margin:0 0 5px;">E-mail: <strong>${emailHtml(email)}</strong></p>
    <p style="margin:0;">Senha temporária: <strong style="font-size:18px;letter-spacing:.05em;">${emailHtml(temporaryPassword)}</strong></p>
  </div>`;
}

async function sendClientTemporaryPasswordEmail(env, email, client = {}, temporaryPassword = "") {
  const loginUrl = clientLoginUrl(env);
  const html = emailLayout(env, {
    preheader: "Sua senha temporária da Área do Cliente foi criada.",
    eyebrow: "Área do cliente",
    title: "Seu acesso temporário",
    intro: `Olá ${emailHtml(client.name || email)}, seu acesso à Área do Cliente está pronto.`,
    body: `<p style="margin:0;">Use os dados abaixo para entrar. Por segurança, você deverá criar uma senha definitiva no primeiro acesso.</p>${temporaryPasswordEmailBlock(email, temporaryPassword)}`,
    ctaLabel: "Entrar na Área do Cliente",
    ctaUrl: loginUrl,
    footerNote: "A senha temporária deixa de funcionar assim que você cadastrar a senha definitiva.",
    reason: "Você recebeu este e-mail porque foi criado ou renovado um acesso para o seu cadastro.",
  });
  return sendResendMessage(env, {
    to: [email],
    subject: `Seu acesso temporário — ${brandName(env)}`,
    html,
  });
}

async function sendClientPasswordResetEmail(env, email, client = {}, token = "", { locked = false } = {}) {
  const resetUrl = clientPasswordResetUrl(env, token);
  const html = emailLayout(env, locked ? {
    preheader: "Sua conta foi bloqueada por segurança. Crie uma nova senha para voltar a acessar.",
    eyebrow: "Segurança",
    title: "Conta bloqueada por segurança",
    intro: `Olá ${emailHtml(client.name || email)}, sua conta da Área do Cliente foi bloqueada após ${LOGIN_MAX_FAILURES} tentativas de acesso com senha incorreta.`,
    body: `<p style="margin:0;">Para desbloquear, crie uma nova senha pelo botão abaixo. Se não foi você quem tentou entrar, a nova senha também mantém sua conta protegida.</p>`,
    ctaLabel: "Redefinir senha",
    ctaUrl: resetUrl,
    footerNote: "Este link expira em 1 hora e pode ser utilizado uma única vez. Depois disso, use \"Esqueci minha senha\" na tela de login.",
    reason: "Você recebeu este e-mail porque sua conta da Área do Cliente foi bloqueada por excesso de tentativas de acesso.",
  } : {
    preheader: "Use este link para criar uma nova senha da Área do Cliente.",
    eyebrow: "Segurança",
    title: "Redefinir sua senha",
    intro: `Olá ${emailHtml(client.name || email)}, recebemos uma solicitação para redefinir sua senha.`,
    body: `<p style="margin:0;">Clique no botão abaixo para criar uma nova senha. Se você não solicitou a alteração, ignore este e-mail.</p>`,
    ctaLabel: "Criar nova senha",
    ctaUrl: resetUrl,
    footerNote: "Este link expira em 1 hora e pode ser utilizado uma única vez.",
    reason: "Você recebeu este e-mail porque foi solicitada uma redefinição de senha para a Área do Cliente.",
  });
  return sendResendMessage(env, {
    to: [email],
    subject: `${locked ? "Conta bloqueada — redefina sua senha" : "Redefinir senha"} — ${brandName(env)}`,
    html,
  });
}

async function createClientPasswordReset(env, client = {}, requestedBy = "client") {
  if (!client.email || !env.LIKES_KV) throw new Error("Acesso do cliente indisponível.");
  const token = randomToken(36);
  const reset = {
    token,
    email: normalizeEmail(client.email),
    clientId: client.id || "",
    requestedBy,
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + 1000 * 60 * 60,
  };
  await writeKvJson(env, clientPasswordResetKey(token), reset, { expirationTtl: 60 * 60 });
  return { token, reset };
}

async function sendQuotePublishedEmail(env, email, quote = {}, client = {}, accessUrl = "", firstAccess = false) {
  const clientName = emailHtml(client.name || email);
  const total = formatCurrencyFromCents(calculateQuoteTotals(quote).totalCents);
  const html = emailLayout(env, {
    preheader: `Seu orçamento ${quote.number || ""} está disponível para análise.`,
    eyebrow: "Orçamento e contrato",
    title: quote.isTest ? "Orçamento de teste — sem validade contratual" : "Seu orçamento está pronto",
    intro: `Olá ${clientName}, preparei o orçamento para <strong>${emailHtml(quote.title || "o serviço solicitado")}</strong>.`,
    body: `<p style="margin:0 0 12px;">Valor total: <strong>${emailHtml(total)}</strong></p>
      <p style="margin:0;">Confira o escopo, as formas de pagamento e todas as cláusulas. Se estiver de acordo, o aceite é feito na própria página.</p>
      ${firstAccess ? `<p style="margin:14px 0 0;">Como este é seu primeiro acesso, o botão abaixo abrirá a criação da sua senha antes de mostrar o orçamento.</p>` : ""}`,
    ctaLabel: firstAccess ? "Criar senha e ver orçamento" : "Ver orçamento",
    ctaUrl: accessUrl,
    secondaryCtaLabel: "Área do cliente",
    secondaryCtaUrl: clientLoginUrl(env),
    footerNote: firstAccess
      ? "Este link de primeiro acesso expira em 7 dias e pode ser usado uma única vez."
      : `Proposta válida até ${formatQuoteDate(quote.validUntil)}.`,
    reason: "Você recebeu este e-mail porque existe um orçamento vinculado ao seu cadastro na área do cliente.",
  });
  return sendResendMessage(env, {
    to: [email],
    subject: `${quote.isTest ? "[TESTE] " : ""}Orçamento ${quote.number || ""} — ${quote.title || "Marcel Conde Fotografia"}`,
    html,
  });
}

// Admin settings (aba Configurações). Stored as one record; missing fields
// fall back to the defaults so new settings never need a migration.
const SITE_SETTINGS_KEY = "site_settings";
const DEFAULT_SITE_SETTINGS = { quoteReminderEnabled: true, quoteReminderDays: 3, deliveryAlertDays: 15 };
const QUOTE_REMINDER_MAX_DAYS = 60;
const QUOTE_REMINDER_MAX_ATTEMPTS = 3;
const DELIVERY_ALERT_MAX_DAYS = 120;

async function readSiteSettings(env) {
  const stored = await readKvJson(env, SITE_SETTINGS_KEY, null) || {};
  const days = Math.round(Number(stored.quoteReminderDays));
  const deliveryDays = Math.round(Number(stored.deliveryAlertDays));
  return {
    quoteReminderEnabled: stored.quoteReminderEnabled !== false,
    quoteReminderDays: days >= 1 && days <= QUOTE_REMINDER_MAX_DAYS ? days : DEFAULT_SITE_SETTINGS.quoteReminderDays,
    deliveryAlertDays: deliveryDays >= 1 && deliveryDays <= DELIVERY_ALERT_MAX_DAYS ? deliveryDays : DEFAULT_SITE_SETTINGS.deliveryAlertDays,
  };
}

// ── Painel "Visão do negócio" ───────────────────────────────────────────
// Dinheiro, funil de orçamentos, prazos das galerias, agenda e próximas ações,
// calculados a partir dos registros que o site já guarda. Orçamentos e clientes
// de teste ficam de fora. Recife é UTC-3 o ano todo.
const DAY_MS = 86400000;
const RECIFE_OFFSET_MS = 3 * 3600000;

function recifeDateKey(time) {
  return new Date(time - RECIFE_OFFSET_MS).toISOString().slice(0, 10);
}

function recifeMonthKey(value) {
  const time = typeof value === "number" ? value : Date.parse(value || "");
  return Number.isFinite(time) ? recifeDateKey(time).slice(0, 7) : "";
}

function daysSince(value, now) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? Math.max(0, Math.floor((now - time) / DAY_MS)) : null;
}

// Dias de calendário (em Recife) até uma data AAAA-MM-DD; negativo se já passou.
function daysUntilDate(dateKey, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey || "")) return null;
  const today = Date.parse(`${recifeDateKey(now)}T00:00:00Z`);
  return Math.round((Date.parse(`${dateKey}T00:00:00Z`) - today) / DAY_MS);
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function buildDashboard({
  quotes = [], clients = [], galleries = [], galleryEvents = {}, reviewRequests = {}, reviews = {},
  likes = { top: [], total: 0, photos: 0 }, settings = {}, cloudName = "", now = Date.now(),
} = {}) {
  const clientById = new Map(clients.filter(Boolean).map((client) => [client.id, client]));
  const isTestClient = (id) => clientById.get(id)?.isTest === true;
  const clientName = (id) => clientById.get(id)?.name || "Cliente";
  const alertDays = Number(settings.deliveryAlertDays) || DEFAULT_SITE_SETTINGS.deliveryAlertDays;
  const yearAgo = now - 365 * DAY_MS;
  const monthNow = recifeMonthKey(now);
  const yearNow = monthNow.slice(0, 4);
  const [year, month] = monthNow.split("-").map(Number);
  const months = Array.from({ length: 12 }, (_, index) => (
    new Date(Date.UTC(year, month - 12 + index, 1)).toISOString().slice(0, 7)
  ));
  const series = new Map(months.map((key) => [key, { month: key, contractedCents: 0, receivedCents: 0 }]));
  const addToMonth = (when, field, cents) => {
    const entry = series.get(recifeMonthKey(when));
    if (entry) entry[field] += cents;
  };

  const quoteHref = (quote) => `/admin/orcamentos/detalhe/?id=${encodeURIComponent(quote.id)}`;
  const galleryHref = (gallery) => `/admin/galerias/detalhe/?id=${encodeURIComponent(gallery.id)}`;
  const quoteTotal = (quote) => Number(quote.publishedSnapshot?.totalCents ?? calculateQuoteTotals(quote).totalCents) || 0;
  const realQuotes = quotes
    .filter((quote) => quote && quote.isTest !== true && !isTestClient(quote.clientId))
    .map((quote) => ({ quote, status: effectiveQuoteStatus(quote), total: quoteTotal(quote) }));

  const money = {
    receivedMonthCents: 0, receivedYearCents: 0, contractedMonthCents: 0, contractedYearCents: 0,
    extrasYearCents: 0, openPipelineCents: 0, toReceiveCents: 0, averageTicketCents: 0,
  };
  const funnel = { sent: 0, viewed: 0, accepted: 0, paid: 0, conversionPercent: 0, averageDaysToAccept: null };
  const acceptDays = [];
  const ticketTotals = [];
  const actions = [];
  const agenda = [];
  const balances = [];
  const latestAcceptedByClient = new Map();

  const receive = (when, cents, { extra = false } = {}) => {
    if (!cents || !when) return;
    addToMonth(when, "receivedCents", cents);
    if (recifeMonthKey(when) === monthNow) money.receivedMonthCents += cents;
    if (recifeMonthKey(when).startsWith(yearNow)) {
      money.receivedYearCents += cents;
      if (extra) money.extrasYearCents += cents;
    }
  };

  for (const { quote, status, total } of realQuotes) {
    const client = clientName(quote.clientId);
    const paid = quote.paymentStatus === "approved";
    if (status === "accepted" && quote.acceptedAt) {
      addToMonth(quote.acceptedAt, "contractedCents", total);
      if (recifeMonthKey(quote.acceptedAt) === monthNow) money.contractedMonthCents += total;
      if (recifeMonthKey(quote.acceptedAt).startsWith(yearNow)) money.contractedYearCents += total;
      if (Date.parse(quote.acceptedAt) >= yearAgo) ticketTotals.push(total);
      const previous = latestAcceptedByClient.get(quote.clientId);
      if (!previous || String(quote.acceptedAt) > String(previous.acceptedAt)) latestAcceptedByClient.set(quote.clientId, quote);
    }
    if (paid) receive(quote.paymentApprovedAt || quote.acceptedAt, Number(quote.paymentAmountCents) || 0);
    if (["published", "viewed"].includes(status)) money.openPipelineCents += total;

    if (quote.publishedAt && Date.parse(quote.publishedAt) >= yearAgo) {
      const agreed = ["accepted", "pending_payment"].includes(status);
      funnel.sent += 1;
      if (quote.viewedAt || agreed) funnel.viewed += 1;
      if (agreed) funnel.accepted += 1;
      if (paid) funnel.paid += 1;
      const days = quote.acceptedAt ? (Date.parse(quote.acceptedAt) - Date.parse(quote.publishedAt)) / DAY_MS : NaN;
      if (agreed && Number.isFinite(days) && days >= 0) acceptDays.push(days);
    }

    const serviceIn = daysUntilDate(quote.serviceDate, now);
    if (["accepted", "pending_payment"].includes(status) && serviceIn !== null && serviceIn >= 0 && serviceIn <= 60) {
      agenda.push({
        quoteId: quote.id, href: quoteHref(quote), title: quote.title || "Serviço fotográfico", client,
        date: quote.serviceDate, location: quote.serviceLocation || "", daysUntil: serviceIn,
        balanceCents: paid ? Number(quote.paymentBalanceCents) || 0 : 0,
      });
      if (serviceIn <= 7) {
        actions.push({
          tone: "info", kind: "session", href: quoteHref(quote), sort: 7 - serviceIn,
          title: serviceIn === 0 ? `Sessão de ${client} é hoje` : `Sessão de ${client} em ${plural(serviceIn, "dia", "dias")}`,
          detail: [quote.title, quote.serviceLocation].filter(Boolean).join(" · "),
        });
      }
    }

    // Saldo das entradas: some do painel 30 dias depois da data do serviço.
    const balance = paid ? Number(quote.paymentBalanceCents) || 0 : 0;
    const recentNoDate = serviceIn === null && daysSince(quote.acceptedAt, now) !== null && daysSince(quote.acceptedAt, now) <= 90;
    if (status === "accepted" && balance > 0 && ((serviceIn !== null && serviceIn >= -30) || recentNoDate)) {
      money.toReceiveCents += balance;
      balances.push({ quoteId: quote.id, href: quoteHref(quote), client, title: quote.title || "", balanceCents: balance, date: quote.serviceDate || "" });
      if (serviceIn !== null && serviceIn <= 7) {
        actions.push({
          tone: "warning", kind: "balance", href: quoteHref(quote), sort: 30 - serviceIn,
          title: `Combinar o saldo de ${formatCurrencyFromCents(balance)} com ${client}`,
          detail: serviceIn < 0 ? `Serviço foi há ${plural(-serviceIn, "dia", "dias")}` : serviceIn === 0 ? "Serviço é hoje" : `Serviço em ${plural(serviceIn, "dia", "dias")}`,
        });
      }
    }

    if (status === "viewed") {
      const days = daysSince(quote.viewedAt, now);
      if (days !== null && days >= 2) {
        actions.push({
          tone: "warning", kind: "quote_viewed", href: quoteHref(quote), sort: days,
          title: `${client} viu o orçamento há ${plural(days, "dia", "dias")} e não respondeu`,
          detail: `${quote.title || "Orçamento"} · ${formatCurrencyFromCents(total)}`,
        });
      }
    }
    if (status === "published") {
      const days = daysSince(quote.publishedAt, now);
      if (days !== null && days >= 3) {
        actions.push({
          tone: "info", kind: "quote_unopened", href: quoteHref(quote), sort: days,
          title: `${client} ainda não abriu o orçamento`,
          detail: `Enviado há ${plural(days, "dia", "dias")} · ${formatCurrencyFromCents(total)}`,
        });
      }
    }
    const expiresIn = daysUntilDate(quote.validUntil, now);
    if (["published", "viewed"].includes(status) && expiresIn !== null && expiresIn <= 3) {
      actions.push({
        tone: "warning", kind: "quote_expiring", href: quoteHref(quote), sort: 10 - expiresIn,
        title: expiresIn === 0 ? `Orçamento de ${client} vence hoje` : `Orçamento de ${client} vence em ${plural(expiresIn, "dia", "dias")}`,
        detail: `${quote.title || "Orçamento"} · ${formatCurrencyFromCents(total)}`,
      });
    }
    if (status === "pending_payment") {
      const days = daysSince(quote.acceptedAt || quote.updatedAt, now);
      if (days !== null && days >= 1) {
        actions.push({
          tone: "warning", kind: "quote_unpaid", href: quoteHref(quote), sort: days,
          title: `${client} aceitou, mas não pagou`,
          detail: `Aceito há ${plural(days, "dia", "dias")} · ${formatCurrencyFromCents(Number(quote.paymentAmountCents) || total)}`,
        });
      }
    }
    if (status === "expired" && quote.validUntil) {
      const days = -daysUntilDate(quote.validUntil, now);
      if (days >= 1 && days <= 14) {
        actions.push({
          tone: "info", kind: "quote_expired", href: quoteHref(quote), sort: 0,
          title: `Orçamento de ${client} expirou sem resposta`,
          detail: `Venceu há ${plural(days, "dia", "dias")} · vale um contato?`,
        });
      }
    }
  }

  funnel.conversionPercent = funnel.sent ? Math.round((funnel.accepted / funnel.sent) * 100) : 0;
  funnel.averageDaysToAccept = acceptDays.length
    ? Math.round((acceptDays.reduce((sum, days) => sum + days, 0) / acceptDays.length) * 10) / 10
    : null;
  money.averageTicketCents = ticketTotals.length ? Math.round(ticketTotals.reduce((sum, cents) => sum + cents, 0) / ticketTotals.length) : 0;

  const pipeline = [];
  const deliveryDays = [];
  let deliveredYear = 0;
  for (const gallery of galleries) {
    // Galerias abertas por link não têm prazo, seleção nem cliente para acompanhar.
    if (!gallery?.id || gallery.accessMode === "link" || isTestClient(gallery.clientId)) continue;
    const events = Array.isArray(galleryEvents[gallery.id]) ? galleryEvents[gallery.id] : [];
    const client = clientName(gallery.clientId);
    const seenPayments = new Set();
    for (const event of events) {
      if (!["pagamento_aprovado", "pix_aprovado"].includes(event?.action)) continue;
      const paymentId = event.details?.paymentId || event.id;
      if (seenPayments.has(paymentId)) continue;
      seenPayments.add(paymentId);
      receive(event.createdAt, Number(event.details?.amountCents) || 0, { extra: true });
    }

    const status = ["selection", "editing", "final"].includes(gallery.status) ? gallery.status : "selection";
    if (status === "final") {
      const deliveredAt = events.find((event) => event?.action === "admin_concluiu_entrega")?.createdAt || gallery.updatedAt;
      if (Date.parse(deliveredAt) >= yearAgo) {
        deliveredYear += 1;
        const days = (Date.parse(deliveredAt) - Date.parse(gallery.selectionCompletedAt || "")) / DAY_MS;
        if (Number.isFinite(days) && days >= 0) deliveryDays.push(days);
      }
      const sinceDelivery = daysSince(deliveredAt, now);
      if (!reviews[gallery.id] && !reviewRequests[gallery.id] && sinceDelivery !== null && sinceDelivery <= 60) {
        actions.push({
          tone: "info", kind: "review", href: galleryHref(gallery), sort: 0,
          title: `Pedir avaliação no Google para ${client}`,
          detail: `${gallery.title || "Galeria"} entregue há ${plural(sinceDelivery, "dia", "dias")}`,
        });
      }
      continue;
    }

    const publishedAt = events.find((event) => event?.action === "admin_publicou_galeria")?.createdAt || "";
    const opened = events.some((event) => event?.action === "cliente_abriu_galeria");
    const stage = status === "editing" ? "editing" : publishedAt ? "selection" : "preparing";
    const since = stage === "editing" ? gallery.selectionCompletedAt || gallery.updatedAt
      : stage === "selection" ? (gallery.selectionReopenedAt && gallery.selectionReopenedAt > publishedAt ? gallery.selectionReopenedAt : publishedAt)
        : gallery.createdAt;
    const days = daysSince(since, now) ?? 0;
    const late = stage === "editing" && days > alertDays;
    pipeline.push({
      id: gallery.id, href: galleryHref(gallery), title: gallery.title || "Galeria", client, stage, days, late,
      dueInDays: stage === "editing" ? alertDays - days : null, opened,
      coverUrl: gallery.coverUrl || "", deliveryEstimate: latestAcceptedByClient.get(gallery.clientId)?.deliveryEstimate || "",
    });

    if (stage === "editing") {
      actions.push({
        tone: late ? "danger" : days >= alertDays - 3 ? "warning" : "info", kind: "editing", href: galleryHref(gallery), sort: days,
        title: late ? `Galeria de ${client} atrasada: ${plural(days, "dia", "dias")} em edição` : `Editar a galeria de ${client}`,
        detail: late ? `Prazo de ${alertDays} dias passou` : `Seleção feita há ${plural(days, "dia", "dias")} · prazo de ${alertDays} dias`,
      });
    } else if (stage === "selection" && days >= 7) {
      actions.push({
        tone: opened ? "info" : "warning", kind: opened ? "selection_waiting" : "gallery_unopened", href: galleryHref(gallery), sort: days,
        title: opened ? `${client} ainda não terminou a seleção` : `${client} ainda não abriu a galeria`,
        detail: `${gallery.title || "Galeria"} publicada há ${plural(days, "dia", "dias")}`,
      });
    } else if (stage === "preparing" && days >= 3) {
      actions.push({
        tone: "info", kind: "gallery_unpublished", href: galleryHref(gallery), sort: days,
        title: `Publicar a galeria de ${client}`,
        detail: `${gallery.title || "Galeria"} criada há ${plural(days, "dia", "dias")} e ainda não enviada`,
      });
    }
  }

  const stageOrder = { editing: 0, selection: 1, preparing: 2 };
  pipeline.sort((a, b) => (Number(b.late) - Number(a.late)) || (stageOrder[a.stage] - stageOrder[b.stage]) || (b.days - a.days));
  const toneOrder = { danger: 0, warning: 1, info: 2 };
  actions.sort((a, b) => (toneOrder[a.tone] - toneOrder[b.tone]) || (b.sort - a.sort));
  agenda.sort((a, b) => a.daysUntil - b.daysUntil);
  const realClients = clients.filter((client) => client && client.isTest !== true);
  const thumb = (publicId) => (cloudName && publicId
    ? `https://res.cloudinary.com/${cloudName}/image/upload/c_fill,g_auto,w_320,h_320,q_auto,f_auto/${encodeURI(publicId)}`
    : "");

  return {
    generatedAt: new Date(now).toISOString(),
    month: monthNow,
    year: yearNow,
    settings: { deliveryAlertDays: alertDays },
    money,
    monthly: [...series.values()],
    funnel,
    galleries: {
      editing: pipeline.filter((item) => item.stage === "editing").length,
      selection: pipeline.filter((item) => item.stage === "selection").length,
      preparing: pipeline.filter((item) => item.stage === "preparing").length,
      late: pipeline.filter((item) => item.late).length,
      deliveredYear,
      averageDeliveryDays: deliveryDays.length
        ? Math.round((deliveryDays.reduce((sum, days) => sum + days, 0) / deliveryDays.length) * 10) / 10
        : null,
      items: pipeline,
    },
    agenda: agenda.slice(0, 10),
    balances,
    actions: actions.slice(0, 15).map(({ sort, ...action }) => action),
    actionsTotal: actions.length,
    clients: {
      total: realClients.length,
      newThisYear: realClients.filter((client) => recifeMonthKey(client.createdAt).startsWith(yearNow)).length,
    },
    likes: {
      total: Number(likes.total) || 0,
      photos: Number(likes.photos) || 0,
      top: (likes.top || []).map((item) => ({
        ...item,
        albumName: String(item.album || "").split("/").filter(Boolean).pop() || "Portfólio",
        thumbUrl: thumb(item.publicId),
      })),
    },
  };
}

async function loadDashboardData(env) {
  const [quotes, clients, galleries, settings] = await Promise.all([
    listPrivateQuotes(env), listPrivateClients(env), listPrivateGalleries(env), readSiteSettings(env),
  ]);
  const galleryEvents = Object.fromEntries(await Promise.all(galleries.map(async (gallery) => (
    [gallery.id, await readKvJson(env, privateGalleryEventsKey(gallery.id), [])]
  ))));
  const data = { quotes, clients, galleries, settings, galleryEvents, reviewRequests: {}, reviews: {}, likes: { top: [], total: 0, photos: 0 } };
  if (!env.GALLERY_DB) return data;

  const db = env.GALLERY_DB;
  const range = (prefix) => db.prepare("SELECT key, value FROM gallery_records WHERE key >= ? AND key < ?")
    .bind(`${prefix}:`, `${prefix};`).all();
  const [requests, reviews, top, likeTotals] = await Promise.all([
    range("review_request"),
    range("review"),
    db.prepare("SELECT key, value FROM gallery_records WHERE key >= 'photo_like:' AND key < 'photo_like;' ORDER BY CAST(value AS INTEGER) DESC, key LIMIT 8").all(),
    db.prepare("SELECT COALESCE(SUM(CAST(value AS INTEGER)), 0) AS total, COUNT(*) AS photos FROM gallery_records WHERE key >= 'photo_like:' AND key < 'photo_like;'").first(),
  ]);
  const byGallery = (rows, prefix) => Object.fromEntries((rows.results || [])
    .map((row) => [row.key.slice(prefix.length), JSON.parse(row.value)])
    .filter(([, value]) => value));
  data.reviewRequests = byGallery(requests, "review_request:");
  data.reviews = byGallery(reviews, "review:");
  data.likes = {
    total: Number(likeTotals?.total) || 0,
    photos: Number(likeTotals?.photos) || 0,
    top: (top.results || []).map((row) => {
      const rest = row.key.slice("photo_like:".length);
      const split = rest.indexOf(":");
      return { album: rest.slice(0, split), publicId: rest.slice(split + 1), likes: Number(JSON.parse(row.value)) || 0 };
    }).filter((item) => item.likes > 0 && item.publicId),
  };
  return data;
}

async function sendQuoteReminderEmail(env, email, quote = {}, client = {}, accessUrl = "", firstAccess = false) {
  const snapshot = quote.publishedSnapshot || {};
  const total = formatCurrencyFromCents(snapshot.totalCents ?? calculateQuoteTotals(quote).totalCents);
  const validUntil = snapshot.validUntil || quote.validUntil;
  const html = emailLayout(env, {
    preheader: `Seu orçamento ${quote.number || ""} continua disponível.`,
    eyebrow: "Lembrete de orçamento",
    title: quote.isTest ? "Lembrete de teste — sem validade contratual" : "Seu orçamento continua disponível",
    intro: `Olá ${emailHtml(client.name || email)}, passando para lembrar do orçamento de <strong>${emailHtml(quote.title || "o serviço solicitado")}</strong> que preparei para você.`,
    body: `<p style="margin:0 0 12px;">Valor total: <strong>${emailHtml(total)}</strong>${validUntil ? `<br>Válido até: <strong>${emailHtml(formatQuoteDate(validUntil))}</strong>` : ""}</p>
      <p style="margin:0;">Se quiser ajustar algo ou tirar alguma dúvida, é só responder a este e-mail. Se estiver tudo certo, o aceite é feito na própria página do orçamento.</p>
      ${firstAccess ? `<p style="margin:14px 0 0;">Como este é seu primeiro acesso, o botão abaixo abrirá a criação da sua senha antes de mostrar o orçamento.</p>` : ""}`,
    ctaLabel: firstAccess ? "Criar senha e ver orçamento" : "Ver orçamento",
    ctaUrl: accessUrl,
    secondaryCtaLabel: "Área do cliente",
    secondaryCtaUrl: clientLoginUrl(env),
    footerNote: firstAccess ? "Este link de primeiro acesso expira em 7 dias e pode ser usado uma única vez." : "",
    reason: "Você recebeu este e-mail porque existe um orçamento vinculado ao seu cadastro na área do cliente.",
  });
  return sendResendMessage(env, {
    to: [email],
    subject: `${quote.isTest ? "[TESTE] " : ""}Lembrete: orçamento ${quote.number || ""} — ${quote.title || "Marcel Conde Fotografia"}`,
    html,
  });
}

// Reminds the client of a published quote still waiting for an answer and
// records it on the quote. Used by the hourly cron and by the admin button.
async function sendQuoteReminder(env, request, quoteId, { manual = false, actor = {} } = {}) {
  const quote = await readKvJson(env, privateQuoteKey(String(quoteId || "").trim()), null);
  if (!quote) throw Object.assign(new Error("Orçamento não encontrado."), { status: 404 });
  const status = effectiveQuoteStatus(quote);
  if (!["published", "viewed"].includes(status)) {
    const message = status === "draft"
      ? "Este orçamento está fora do ar (rascunho) e o cliente não consegue abri-lo. Publique a versão atual antes de enviar o lembrete."
      : status === "expired"
        ? "A validade deste orçamento acabou. Atualize a validade e reenvie a versão antes de lembrar o cliente."
        : "O cliente já respondeu a este orçamento.";
    throw Object.assign(new Error(message), { status: 409 });
  }
  const client = quote.clientId ? await readKvJson(env, privateClientKey(quote.clientId), null) : null;
  if (!client?.email) throw Object.assign(new Error("Vincule um cliente com e-mail ao orçamento."), { status: 400 });
  const firstAccess = !hasPermanentClientAccess(await getClientUser(env, client.email));
  const accessUrl = firstAccess
    ? (await createClientContentInvite(env, "quote", client.id, quote.id)).url
    : clientQuoteLoginUrl(env, quote.id);
  const result = await sendQuoteReminderEmail(env, client.email, quote, client, accessUrl, firstAccess);
  const fresh = await readKvJson(env, privateQuoteKey(quote.id), quote);
  fresh.reminderSentAt = new Date().toISOString();
  fresh.reminderCount = Number(fresh.reminderCount || 0) + 1;
  fresh.reminderError = null;
  await writeKvJson(env, privateQuoteKey(quote.id), fresh);
  await appendPrivateQuoteEvent(env, request, quote.id, "lembrete_orcamento_enviado", {
    manual, email: client.email, firstAccess, resendId: result?.id || null,
  }, actor);
  return fresh;
}

// One automatic reminder per publication, X days (Configurações) after it was
// sent, only between 9h and 20h in Recife. A manual reminder counts as sent.
async function sendDueQuoteReminders(env, now = Date.now()) {
  if (!env.LIKES_KV || !env.RESEND_API_KEY) return 0;
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Recife", hour: "numeric", hourCycle: "h23" }).format(now));
  if (hour < 9 || hour >= 20) return 0;
  const settings = await readSiteSettings(env);
  if (!settings.quoteReminderEnabled) return 0;
  const request = new Request(`${siteOrigin(env)}/cron/quote-reminders`);
  let sent = 0;
  for (const quote of await listPrivateQuotes(env)) {
    if (!["published", "viewed"].includes(effectiveQuoteStatus(quote))) continue;
    if (quote.reminderSentAt || Number(quote.reminderAttempts || 0) >= QUOTE_REMINDER_MAX_ATTEMPTS) continue;
    const publishedAt = Date.parse(quote.publishedAt || "");
    if (!publishedAt || now - publishedAt < settings.quoteReminderDays * 86400000) continue;
    try {
      await sendQuoteReminder(env, request, quote.id, { actor: { name: "Lembrete automático" } });
      sent += 1;
    } catch (err) {
      console.error("Quote reminder failed:", quote.id, err);
      const fresh = await readKvJson(env, privateQuoteKey(quote.id), null);
      if (fresh) {
        await writeKvJson(env, privateQuoteKey(quote.id), {
          ...fresh,
          reminderAttempts: Number(fresh.reminderAttempts || 0) + 1,
          reminderError: String(err?.message || err || "Erro ao enviar").slice(0, 300),
        });
      }
    }
  }
  return sent;
}

function pdfCleanText(value = "") {
  return String(value || "")
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/•/g, "-")
    .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, "?");
}

function pdfEscapeText(value = "") {
  return pdfCleanText(value)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function wrapPdfText(value = "", maxChars = 92) {
  const paragraphs = pdfCleanText(value).split(/\n/);
  const lines = [];
  paragraphs.forEach((paragraph) => {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      return;
    }
    let line = "";
    words.forEach((word) => {
      if (!line) {
        line = word;
      } else if (`${line} ${word}`.length <= maxChars) {
        line += ` ${word}`;
      } else {
        lines.push(line);
        line = word;
      }
    });
    if (line) lines.push(line);
  });
  return lines;
}

function pdfBytesFromString(value = "") {
  return Uint8Array.from(value, (char) => char.charCodeAt(0) & 0xff);
}

function buildQuotePdf(env, quote = {}, client = {}, acceptance = null) {
  const snapshot = acceptance?.snapshot || quote.publishedSnapshot || quotePublishedSnapshot(env, quote, client);
  const pages = [[]];
  let pageIndex = 0;
  let y = 780;

  const newPage = () => {
    pages.push([]);
    pageIndex += 1;
    y = 780;
  };
  const draw = (text, options = {}) => {
    const font = options.font || "F1";
    const size = Number(options.size || 10);
    const leading = Number(options.leading || Math.max(13, size * 1.35));
    const x = Number(options.x || 46);
    const maxChars = Number(options.maxChars || Math.max(38, Math.floor(96 * (10 / size))));
    const color = options.color || "0.12 0.11 0.09";
    const lines = wrapPdfText(text, maxChars);

    lines.forEach((line) => {
      if (y - leading < 58) newPage();
      if (line) {
        pages[pageIndex].push(`BT /${font} ${size} Tf ${color} rg ${x} ${y.toFixed(2)} Td (${pdfEscapeText(line)}) Tj ET`);
      }
      y -= leading;
    });
    y -= Number(options.gap || 0);
  };
  const rule = () => {
    if (y < 70) newPage();
    pages[pageIndex].push(`0.70 0.58 0.40 RG 0.7 w 46 ${y.toFixed(2)} m 549 ${y.toFixed(2)} l S`);
    y -= 15;
  };

  if (quote.isTest === true) draw("DOCUMENTO DE TESTE - SEM VALIDADE CONTRATUAL", { font: "F2", size: 11, gap: 12 });
  draw(snapshot.contractor?.name || brandName(env), { font: "F3", size: 17, leading: 21, color: "0.33 0.25 0.16", gap: 3 });
  draw(`ORÇAMENTO E CONTRATO DE PRESTAÇÃO DE SERVIÇOS | ${snapshot.number || quote.number || ""}`, { font: "F2", size: 8.5, leading: 12, color: "0.45 0.40 0.34", gap: 8 });
  rule();
  draw(snapshot.title || "Serviços fotográficos", { font: "F3", size: 25, leading: 29, maxChars: 46, gap: 4 });
  draw(`Versão ${snapshot.version || quote.version || 1} | Validade: ${formatQuoteDate(snapshot.validUntil)}`, { size: 9, color: "0.42 0.39 0.34", gap: 15 });

  draw("PARTES", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 4 });
  draw(`CONTRATANTE: ${snapshot.client?.name || client.name || "Cliente"}${snapshot.client?.document ? ` | CPF/CNPJ: ${snapshot.client.document}` : ""}`, { font: "F2", size: 9.5, leading: 14 });
  draw(`${snapshot.client?.email || client.email || ""}${snapshot.client?.phone ? ` | ${snapshot.client.phone}` : ""}`, { size: 9, leading: 13, color: "0.38 0.35 0.31", gap: 4 });
  draw(`CONTRATADO: ${snapshot.contractor?.name || brandName(env)} | CNPJ: ${snapshot.contractor?.document || ""}`, { font: "F2", size: 9.5, leading: 14 });
  draw(`${snapshot.contractor?.email || ""}${snapshot.contractor?.phone ? ` | ${snapshot.contractor.phone}` : ""} | ${snapshot.contractor?.city || ""}`, { size: 9, leading: 13, color: "0.38 0.35 0.31", gap: 14 });

  draw("ESCOPO", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 4 });
  draw(snapshot.serviceDescription || "Serviço conforme os itens discriminados abaixo.", { size: 10, leading: 14, gap: 7 });
  draw(`Data prevista: ${snapshot.serviceDate ? formatQuoteDate(snapshot.serviceDate) : "A definir"}`, { font: "F2", size: 9.5, leading: 13 });
  if (snapshot.serviceLocation) draw(`Local: ${snapshot.serviceLocation}`, { size: 9.5, leading: 13 });
  if (snapshot.deliveryEstimate) draw(`Previsão de entrega: ${snapshot.deliveryEstimate}`, { size: 9.5, leading: 13 });
  y -= 9;

  draw("INVESTIMENTO", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 5 });
  (snapshot.items || []).forEach((item) => {
    const amount = Math.round(Number(item.quantity || 0) * Number(item.unitPriceCents || 0));
    draw(`${item.description} | ${item.quantity} x ${formatCurrencyFromCents(item.unitPriceCents)} = ${formatCurrencyFromCents(amount)}`, { size: 9.5, leading: 14 });
  });
  y -= 3;
  draw(`Subtotal: ${formatCurrencyFromCents(snapshot.subtotalCents)}`, { size: 9.5, leading: 14 });
  if (snapshot.discountCents > 0) draw(`Desconto: -${formatCurrencyFromCents(snapshot.discountCents)}`, { size: 9.5, leading: 14 });
  draw(`TOTAL: ${formatCurrencyFromCents(snapshot.totalCents)}`, { font: "F2", size: 13, leading: 17, color: "0.33 0.25 0.16", gap: 13 });

  draw("PAGAMENTO", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 5 });
  (snapshot.paymentMethods || []).forEach((method) => {
    draw(`${method.label}${method.details ? `: ${method.details}` : ""}`, { size: 9.5, leading: 14 });
  });
  const reserve = quoteReserve(snapshot, snapshot.totalCents);
  if (reserve) draw(`Reserva mínima: ${reserve.percent}% (${formatCurrencyFromCents(reserve.amountCents)})`, { font: "F2", size: 9.5, leading: 14 });
  if (snapshot.paymentTerms) draw(snapshot.paymentTerms, { size: 9.5, leading: 14 });
  y -= 10;

  draw("CLÁUSULAS CONTRATUAIS", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 7 });
  (snapshot.clauses || []).forEach((clause, index) => {
    draw(`${index + 1}. ${clause.title}`, { font: "F2", size: 9.8, leading: 14, gap: 2 });
    draw(clause.text, { size: 9.2, leading: 13.2, gap: 8 });
  });

  if (snapshot.notesForClient) {
    draw("OBSERVAÇÕES", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 5 });
    draw(snapshot.notesForClient, { size: 9.5, leading: 14, gap: 12 });
  }

  if (acceptance) {
    rule();
    draw("ACEITE ELETRÔNICO", { font: "F2", size: 10, leading: 14, color: "0.55 0.40 0.23", gap: 5 });
    draw(`Aceito por ${acceptance.name} (${acceptance.email}) em ${formatQuoteDate(acceptance.acceptedAt, true)}.`, { font: "F2", size: 9.5, leading: 14 });
    if (acceptance.document) draw(`CPF/CNPJ informado: ${acceptance.document}`, { size: 9.2, leading: 13 });
    draw(`Código de aceite: ${acceptance.code}`, { size: 9.2, leading: 13 });
    draw(`Hash de integridade: ${acceptance.hash}`, { size: 7.5, leading: 11, maxChars: 120 });
    draw(`IP registrado: ${acceptance.ip || "não disponível"}`, { size: 8, leading: 12, color: "0.38 0.35 0.31" });
  } else {
    rule();
    draw("DOCUMENTO AINDA NÃO ACEITO", { font: "F2", size: 9.5, leading: 14, color: "0.55 0.40 0.23" });
  }

  pages.forEach((commands, index) => {
    commands.unshift(`BT /F2 7.5 Tf 0.45 0.40 0.34 rg 46 815 Td (${pdfEscapeText(snapshot.number || quote.number || "ORÇAMENTO")}) Tj ET`);
    commands.push(`BT /F1 7.5 Tf 0.45 0.40 0.34 rg 46 28 Td (${pdfEscapeText(`${quote.isTest ? "TESTE | " : ""}${brandName(env)} | Página ${index + 1} de ${pages.length}`)}) Tj ET`);
  });

  const objects = [];
  const fontRegularId = 3;
  const fontBoldId = 4;
  const fontSerifId = 5;
  const pageIds = pages.map((_, index) => 6 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[fontRegularId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[fontBoldId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objects[fontSerifId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>";

  pages.forEach((commands, index) => {
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    const stream = commands.join("\n");
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R /F3 ${fontSerifId} 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });

  let pdf = "%PDF-1.4\n%âãÏÓ\n";
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) {
    pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdfBytesFromString(pdf);
}

async function sendQuoteAcceptedEmails(env, quote = {}, client = {}, acceptance = {}, pdfBytes = new Uint8Array()) {
  const filename = `${sanitizeDownloadName(quote.number || "contrato")}-aceito.pdf`;
  const attachment = { filename, content: bytesToBase64(pdfBytes) };
  const total = formatCurrencyFromCents(acceptance.snapshot?.totalCents || calculateQuoteTotals(quote).totalCents);
  const quoteUrl = clientQuoteUrl(env, quote.id);
  const clientHtml = emailLayout(env, {
    preheader: `Seu aceite do orçamento ${quote.number || ""} foi registrado.`,
    eyebrow: "Contrato aceito",
    title: quote.isTest ? "Aceite de teste — sem validade contratual" : "Aceite confirmado",
    intro: `Olá ${emailHtml(client.name || client.email)}, o aceite do orçamento <strong>${emailHtml(quote.number || "")}</strong> foi registrado com sucesso.`,
    body: `<p style="margin:0 0 12px;">Serviço: <strong>${emailHtml(quote.title || "")}</strong><br>Valor: <strong>${emailHtml(total)}</strong></p><p style="margin:0;">A cópia do contrato aceito está anexada a este e-mail.</p>`,
    ctaLabel: "Consultar na área do cliente",
    ctaUrl: quoteUrl,
    footerNote: `Código de aceite: ${emailHtml(acceptance.code || "")}`,
    reason: "Você recebeu este e-mail porque aceitou eletronicamente um orçamento na área do cliente.",
  });
  const adminHtml = emailLayout(env, {
    preheader: `${client.name || client.email} aceitou o orçamento ${quote.number || ""}.`,
    eyebrow: "Novo aceite",
    title: quote.isTest ? "Orçamento de teste aprovado" : "Orçamento aprovado",
    intro: `<strong>${emailHtml(client.name || client.email)}</strong> aceitou o orçamento <strong>${emailHtml(quote.number || "")}</strong>.`,
    body: `<p style="margin:0 0 12px;">Serviço: ${emailHtml(quote.title || "")}<br>Valor: <strong>${emailHtml(total)}</strong><br>Data do aceite: ${emailHtml(formatQuoteDate(acceptance.acceptedAt, true))}</p><p style="margin:0;">A cópia aceita está anexada.</p>`,
    ctaLabel: "Abrir orçamento no admin",
    ctaUrl: `${siteOrigin(env)}/admin/orcamentos/detalhe/?id=${encodeURIComponent(quote.id || "")}`,
    footerNote: `Código de aceite: ${emailHtml(acceptance.code || "")}`,
    reason: "Notificação administrativa da plataforma Marcel Conde.",
  });

  const [clientResult, adminResult] = await Promise.allSettled([
    sendResendMessage(env, {
      to: [client.email],
      subject: `${quote.isTest ? "[TESTE] " : ""}Contrato aceito — ${quote.number || quote.title || "Orçamento"}`,
      html: clientHtml,
      attachments: [attachment],
    }),
    sendResendMessage(env, {
      to: [adminEmail(env)],
      subject: `${quote.isTest ? "[TESTE] " : ""}Orçamento aprovado por ${client.name || client.email} — ${quote.number || ""}`,
      html: adminHtml,
      attachments: [attachment],
    }),
  ]);

  return {
    client: clientResult.status === "fulfilled" ? clientResult.value : null,
    admin: adminResult.status === "fulfilled" ? adminResult.value : null,
    errors: [clientResult, adminResult]
      .filter((result) => result.status === "rejected")
      .map((result) => String(result.reason?.message || result.reason || "Erro de e-mail")),
  };
}

// Business notice (contato@, as every site notice) sent the first time the
// client opens a quote, so Marcel knows when to follow up.
async function sendQuoteViewedEmail(env, quote = {}, client = {}) {
  const snapshot = quote.publishedSnapshot || {};
  const total = formatCurrencyFromCents(snapshot.totalCents ?? calculateQuoteTotals(quote).totalCents);
  const who = client.name || client.email || "O cliente";
  const validUntil = snapshot.validUntil || quote.validUntil;
  const html = emailLayout(env, {
    preheader: `${who} abriu o orçamento ${quote.number || ""}.`,
    eyebrow: "Orçamento visualizado",
    title: quote.isTest ? "Orçamento de teste visualizado" : "O cliente abriu o orçamento",
    intro: `<strong>${emailHtml(who)}</strong> abriu o orçamento <strong>${emailHtml(quote.number || "")}</strong> pela primeira vez.`,
    body: `<p style="margin:0;">Serviço: ${emailHtml(quote.title || "")}<br>Valor: <strong>${emailHtml(total)}</strong><br>Aberto em: ${emailHtml(formatQuoteDate(quote.viewedAt, true))}${validUntil ? `<br>Válido até: ${emailHtml(formatQuoteDate(validUntil))}` : ""}</p>`,
    ctaLabel: "Abrir orçamento no admin",
    ctaUrl: `${siteOrigin(env)}/admin/orcamentos/detalhe/?id=${encodeURIComponent(quote.id || "")}`,
    reason: "Notificação administrativa da plataforma Marcel Conde.",
  });
  return sendResendMessage(env, {
    to: ["contato@marcelconde.com.br"],
    subject: `${quote.isTest ? "[TESTE] " : ""}Orçamento visualizado por ${who} — ${quote.number || quote.title || ""}`,
    html,
  });
}

function formatCurrencyFromCents(cents = 0) {
  return `R$ ${(Number(cents || 0) / 100).toFixed(2).replace(".", ",")}`;
}

function selectedImagesFromPublicIds(images = [], publicIds = []) {
  const wanted = new Set(publicIds);
  return images.filter((image) => wanted.has(image.public_id));
}

async function sendSelectionCompletedEmail(env, gallery = {}, client = {}, selectedImages = [], pricing = {}, payment = null) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const to = adminEmail(env) || "contato@marcelconde.com.br";
  const galleryTitle = emailHtml(gallery.title || "galeria");
  const clientName = emailHtml(client.name || client.email || "Cliente");
  const clientEmail = emailHtml(client.email || "");
  const fileList = selectedImages
    .map((image) => image.filename || image.display_name || String(image.public_id || "").split("/").pop())
    .filter(Boolean)
    .map((name) => `<li style="margin:0 0 6px;">${emailHtml(name)}</li>`)
    .join("");
  const paymentHtml = payment
    ? `<p style="margin:16px 0 0;"><strong>Pagamento${payment.environment === "sandbox" ? " de teste" : ""}:</strong> ${formatCurrencyFromCents(payment.amountCents)} (${emailHtml(payment.providerPaymentId || payment.id || "")})</p>`
    : `<p style="margin:16px 0 0;"><strong>Pagamento:</strong> não houve fotos extras.</p>`;
  const html = emailLayout(env, {
    preheader: `Seleção concluída por ${client.name || client.email || "cliente"}.`,
    eyebrow: "Seleção de fotos",
    title: "Seleção concluída",
    intro: `A galeria <strong>${galleryTitle}</strong> recebeu uma seleção de fotos.`,
    body: `<p style="margin:0;"><strong>Cliente:</strong> ${clientName} (${clientEmail})</p>
           <p style="margin:14px 0 0;"><strong>Total selecionado:</strong> ${Number(pricing.selectedTotal || selectedImages.length)} foto(s)</p>
           <p style="margin:8px 0 0;"><strong>Fotos inclusas:</strong> ${Number(pricing.includedPhotos || 0)} · <strong>Extras:</strong> ${Number(pricing.extraCount || 0)}</p>
           <p style="margin:8px 0 0;"><strong>Desconto:</strong> ${Number(pricing.discountPercent || 0)}% (${emailHtml(pricing.discountLabel || "sem desconto")})</p>
           <p style="margin:8px 0 0;"><strong>Total bruto extras:</strong> ${formatCurrencyFromCents(pricing.subtotalCents || 0)} · <strong>Total final:</strong> ${formatCurrencyFromCents(pricing.totalCents || 0)}</p>
           ${paymentHtml}
           <p style="margin:20px 0 8px;"><strong>Arquivos selecionados:</strong></p>
           <ol style="margin:0;padding-left:22px;">${fileList || "<li>Nenhum arquivo encontrado.</li>"}</ol>`,
    ctaLabel: "Abrir área administrativa",
    ctaUrl: `${siteOrigin(env)}/admin/`,
    reason: "Você recebeu este e-mail porque este endereço recebe notificações administrativas da plataforma.",
  });

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [to],
      subject: `${payment?.environment === "sandbox" ? "[TESTE] " : ""}Seleção concluída — ${gallery.title || "galeria"}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${text}`);

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function sendPaymentApprovedEmail(env, gallery = {}, client = {}, payment = {}, pricing = {}) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const to = adminEmail(env) || "contato@marcelconde.com.br";
  const galleryTitle = emailHtml(gallery.title || gallery.slug || "galeria");
  const clientName = emailHtml(client.name || client.email || "Cliente");
  const clientEmail = emailHtml(client.email || payment.clientEmail || "");
  const galleryUrl = clientGalleryUrl(env, gallery.slug || payment.gallerySlug || "");
  const amountCents = payment.amountCents ?? pricing.totalCents ?? 0;
  const providerPaymentId = emailHtml(payment.providerPaymentId || "");
  const internalPaymentId = emailHtml(payment.id || "");
  const description = emailHtml(payment.description || `Fotos extras — ${gallery.title || gallery.slug || "galeria"}`);
  const paymentLabel = "Pagamento";
  const providerLabel = "Asaas";
  const sandbox = payment.environment === "sandbox";
  const html = emailLayout(env, {
    preheader: `${sandbox ? "Pagamento fictício" : paymentLabel + " aprovado"} para ${gallery.title || gallery.slug || "galeria"}.`,
    eyebrow: sandbox ? "Ambiente de teste" : "Pagamento aprovado",
    title: sandbox ? "Pagamento fictício confirmado" : `${paymentLabel} aprovado`,
    intro: `${sandbox ? "Pagamento fictício confirmado" : paymentLabel + " aprovado"} para fotos extras da galeria <strong>${galleryTitle}</strong>.`,
    body: `<p style="margin:0;"><strong>Cliente:</strong> ${clientName} (${clientEmail})</p>
           <p style="margin:14px 0 0;"><strong>Valor aprovado:</strong> ${formatCurrencyFromCents(amountCents)}</p>
           <p style="margin:8px 0 0;"><strong>Fotos selecionadas:</strong> ${Number(pricing.selectedTotal || 0)} · <strong>Fotos extras:</strong> ${Number(pricing.extraCount || 0)}</p>
           <p style="margin:8px 0 0;"><strong>Descrição:</strong> ${description}</p>
           <p style="margin:8px 0 0;"><strong>ID ${providerLabel}:</strong> ${providerPaymentId || "não informado"}<br>
              <strong>ID interno:</strong> ${internalPaymentId || "não informado"}</p>`,
    ctaLabel: "Abrir galeria do cliente",
    ctaUrl: galleryUrl,
    secondaryCtaLabel: "Abrir admin",
    secondaryCtaUrl: `${siteOrigin(env)}/admin/`,
    reason: "Você recebeu este e-mail porque este endereço recebe notificações administrativas da plataforma.",
  });

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [to],
      subject: `${sandbox ? "[TESTE] " : ""}${paymentLabel} aprovado — ${gallery.title || gallery.slug || "galeria"}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${text}`);

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function ensureCompletedSelectionBaseline(env, gallery = {}, images = [], currentSelection = []) {
  if (!gallery.selectionCompletedAt) return [];

  const existing = uniquePublicIds(gallery.selectionLockedPublicIds || []);
  if (existing.length) return existing;

  const lockedPublicIds = uniquePublicIds(currentSelection);
  gallery.selectionLockedPublicIds = lockedPublicIds;
  gallery.selectionLockedPricing = calculateSelectionPricingRaw(gallery, images, lockedPublicIds);
  gallery.selectionLockedAt = gallery.selectionCompletedAt;
  gallery.updatedAt = new Date().toISOString();
  await writeKvJson(env, privateGalleryKey(gallery.id), gallery);
  return lockedPublicIds;
}

async function completePrivateGallerySelection(env, request, gallery, client, images, selectedPublicIds, payment = null) {
  const now = new Date().toISOString();
  const cleanSelection = uniquePublicIds(selectedPublicIds);
  const pricing = calculateSelectionPricingRaw(gallery, images, cleanSelection);
  const previousLockedPublicIds = completedSelectionBaseline(gallery, []);
  const diff = selectionDiff(previousLockedPublicIds, cleanSelection);
  const selectionRevision = Math.max(0, Number(gallery.selectionRevision || 0)) + 1;
  const previousStatus = gallery.status || "selection";
  const nextStatus = previousStatus === "final" ? "final" : "editing";

  // The confirmed/payment snapshot is separate from favorites added while payment was pending.
  const nextGallery = {
    ...gallery,
    status: nextStatus,
    selectionCompletedAt: gallery.selectionCompletedAt || now,
    selectionLockedPublicIds: cleanSelection,
    selectionLockedPricing: pricing,
    selectionLockedAt: now,
    selectionRevision,
    selectionPaymentId: payment?.id || gallery.selectionPaymentId || null,
    updatedAt: now,
  };
  await writeKvJson(env, privateGalleryKey(gallery.id), nextGallery);

  let emailQueued = false;
  let emailError = "";
  try {
    await sendSelectionCompletedEmail(
      env,
      nextGallery,
      client,
      selectedImagesFromPublicIds(images, cleanSelection),
      pricing,
      payment
    );
    emailQueued = true;
  } catch (err) {
    emailError = String(err?.message || err || "unknown");
    console.error("Selection completed email error:", err);
  }

  await appendPrivateGalleryEvent(env, request, gallery.id, "concluir_selecao", {
    selectionRevision,
    previousStatus,
    nextStatus,
    previousLockedPublicIds,
    totalSelected: cleanSelection.length,
    selectedPublicIds: cleanSelection,
    addedPublicIds: diff.addedPublicIds,
    removedPublicIds: diff.removedPublicIds,
    pricing,
    paymentId: payment?.id || null,
    providerPaymentId: payment?.providerPaymentId || null,
    emailQueued,
    emailError,
  }, client);

  return {
    gallery: nextGallery,
    pricing,
    emailQueued,
    emailError,
  };
}

function publicPayment(payment = {}) {
  return {
    id: payment.id,
    environment: payment.environment || null,
    status: payment.status,
    amountCents: payment.amountCents || 0,
    providerPaymentId: payment.providerPaymentId || "",
    billingType: payment.billingType || "",
    pixAvailable: payment.pixRefused !== true,
    qrCode: payment.qrCode || "",
    qrCodeBase64: payment.qrCodeBase64 || "",
    ticketUrl: payment.ticketUrl || "",
    approvedAt: payment.approvedAt || null,
    cancelledAt: payment.cancelledAt || null,
    expiresAt: payment.expiresAt || null,
    selectionCompletedAt: payment.selectionCompletedAt || null,
  };
}

function asaasEnvironmentForClient(client) {
  return client?.isTest === true ? "sandbox" : "production";
}

function asaasApiConfig(env, environment) {
  if (environment === "sandbox") {
    if (!env.ASAAS_SANDBOX_API_KEY) throw new Error("Asaas Sandbox indisponível.");
    return { base: "https://api-sandbox.asaas.com/v3", key: env.ASAAS_SANDBOX_API_KEY };
  }
  if (environment === "production") {
    if (!env.ASAAS_API_KEY) throw new Error("Pagamento Asaas indisponível.");
    return { base: "https://api.asaas.com/v3", key: env.ASAAS_API_KEY };
  }
  throw new Error("Ambiente Asaas inválido.");
}

async function asaasRequest(env, environment, path, options = {}) {
  const config = asaasApiConfig(env, environment);
  const response = await fetchWithTimeout(`${config.base}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "MarcelCondeSite/1.0 (https://marcelconde.com.br)",
      access_token: config.key,
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = Array.isArray(data.errors) ? data.errors.map((item) => item.description).filter(Boolean).join("; ") : "";
    throw Object.assign(new Error(`Asaas ${response.status}: ${reason || "requisição recusada"}`), {
      status: response.status,
      definitiveFailure: options.method === "POST" && response.status >= 400 && response.status < 500 && response.status !== 429,
    });
  }
  return data;
}

// Check digits of a CPF (11) or numeric CNPJ (14). Asaas refuses any other,
// so a typo must be caught before the quote is accepted and locked for payment.
function isValidCpfCnpj(value = "") {
  const digits = String(value || "").replace(/\D/g, "");
  if (![11, 14].includes(digits.length) || /^(\d)\1+$/.test(digits)) return false;
  const nums = [...digits].map(Number);
  const checkDigit = (weights) => {
    const rest = weights.reduce((total, weight, index) => total + nums[index] * weight, 0) % 11;
    return digits.length === 11 ? (rest * 10) % 11 % 10 : rest < 2 ? 0 : 11 - rest;
  };
  if (digits.length === 11) {
    return checkDigit([10, 9, 8, 7, 6, 5, 4, 3, 2]) === nums[9]
      && checkDigit([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) === nums[10];
  }
  return checkDigit([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === nums[12]
    && checkDigit([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === nums[13];
}

async function ensureAsaasCustomer(env, environment, client = {}, document = "") {
  const clientId = String(client.id || "").trim();
  const cpfCnpj = String(document || client.document || "").replace(/\D/g, "");
  if (!clientId) throw new Error("Cliente do pagamento não identificado.");
  if (![11, 14].includes(cpfCnpj.length)) throw new Error("Informe o CPF ou CNPJ para pagar pelo Asaas.");
  const reference = `marcelconde-site:${clientId}`;
  const matching = await asaasRequest(env, environment, `/customers?externalReference=${encodeURIComponent(reference)}&limit=100`);
  const existing = Array.isArray(matching.data) ? matching.data.find((item) => item.externalReference === reference) : null;
  if (existing && String(existing.cpfCnpj || "").replace(/\D/g, "") !== cpfCnpj) {
    throw Object.assign(new Error("O CPF ou CNPJ não corresponde ao cadastro de pagamento deste cliente."), { definitiveFailure: true });
  }
  const customer = existing || await asaasRequest(env, environment, "/customers", {
    method: "POST",
    body: JSON.stringify({
      name: String(client.name || "Cliente").slice(0, 120),
      cpfCnpj,
      email: normalizeEmail(client.email || "") || undefined,
      externalReference: reference,
      notificationDisabled: true,
    }),
  });
  if (!customer.id) throw new Error("Asaas não retornou o ID do cliente.");
  return customer.id;
}

function validateAsaasCharge(charge, payment, customer) {
  let invoiceUrl;
  try { invoiceUrl = new URL(charge.invoiceUrl); } catch { /* Invalid provider response. */ }
  const allowedHosts = payment.environment === "sandbox"
    ? ["sandbox.asaas.com"] : ["www.asaas.com", "asaas.com"];
  if (!charge.id || invoiceUrl?.protocol !== "https:" || !allowedHosts.includes(invoiceUrl.hostname)) {
    throw new Error("Asaas não retornou uma página de pagamento válida.");
  }
  if (charge.externalReference !== payment.id || charge.customer !== customer
    || Math.round(Number(charge.value) * 100) !== payment.amountCents) {
    throw new Error("Cobrança Asaas existente não corresponde ao pagamento solicitado.");
  }
  return {
    providerPaymentId: charge.id, ticketUrl: charge.invoiceUrl,
    providerStatus: charge.status || "PENDING", billingType: charge.billingType || "",
  };
}

// The QR Code is read from Asaas whenever the client opens the payment and is
// never stored: Asaas issues a new one each time the charge is updated.
async function asaasPixQr(env, payment) {
  try {
    const qr = await asaasRequest(env, payment.environment,
      `/payments/${encodeURIComponent(payment.providerPaymentId)}/pixQrCode`);
    const image = String(qr.encodedImage || "");
    if (!qr.payload || !image || image.length > 200000 || !/^[A-Za-z0-9+/=]+$/.test(image)) return {};
    return { qrCode: String(qr.payload), qrCodeBase64: image };
  } catch (err) {
    console.error("Asaas Pix QR error:", err);
    return {};
  }
}

async function publicPaymentWithPix(env, payment) {
  const pix = payment.status === "pending" && payment.billingType === "PIX" && payment.providerPaymentId
    ? await asaasPixQr(env, payment) : {};
  return publicPayment({ ...payment, ...pix });
}

async function findAsaasCharge(env, payment, client, document = "") {
  const customer = await ensureAsaasCustomer(env, payment.environment, client, document);
  const matching = await asaasRequest(env, payment.environment, `/payments?externalReference=${encodeURIComponent(payment.id)}&limit=100`);
  const charge = Array.isArray(matching.data) ? matching.data.find((item) => item.externalReference === payment.id) : null;
  return { customer, charge };
}

async function createAsaasCharge(env, payment, client, document = "", billingType = "UNDEFINED") {
  if (!Number.isSafeInteger(payment.amountCents) || payment.amountCents < 500) {
    throw new Error("O Asaas exige valor mínimo de R$ 5,00 por cobrança.");
  }
  let customer;
  let existing;
  try {
    ({ customer, charge: existing } = await findAsaasCharge(env, payment, client, document));
  } catch (err) {
    // No payment POST has happened yet. Release the intent so a failed
    // customer lookup cannot leave the gallery permanently locked.
    err.definitiveFailure = true;
    throw err;
  }
  const dueDate = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const create = (type) => asaasRequest(env, payment.environment, "/payments", {
    method: "POST",
    body: JSON.stringify({
      customer,
      billingType: type,
      value: Number((payment.amountCents / 100).toFixed(2)),
      dueDate,
      description: String(payment.description || "Pagamento Marcel Conde Fotografia").slice(0, 500),
      externalReference: payment.id,
    }),
  });
  let charge = existing;
  let pixRefused = false;
  if (!charge) {
    try {
      charge = await create(billingType);
    } catch (err) {
      // Pix depends on the Asaas account (key, approval). A refused POST created
      // no charge, so the card page can replace it without risking a duplicate.
      if (billingType !== "PIX" || !err.definitiveFailure) throw err;
      pixRefused = true;
      charge = await create("CREDIT_CARD");
    }
  }
  return { ...validateAsaasCharge(charge, payment, customer), ...(pixRefused ? { pixRefused } : {}) };
}

// D1 owns the unique charge-creation claim. KV reads alone cannot prevent two
// simultaneous Worker requests from creating different charges for one sale.
async function claimAsaasIntent(env, scope, payment) {
  if (!env.GALLERY_DB) throw new Error("Banco transacional indisponível para criar cobrança.");
  const key = `asaas_intent:${scope}`;
  const value = JSON.stringify({ paymentId: payment.id, payment, status: "creating", createdAt: Date.now() });
  const inserted = await env.GALLERY_DB.prepare("INSERT OR IGNORE INTO gallery_records (key, value) VALUES (?, ?)")
    .bind(key, value).run();
  if ((inserted.meta?.changes ?? inserted.changes) === 1) return true;
  const row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
  if (!row) return false;
  const previous = JSON.parse(row.value);
  if (!["rejected", "cancelled"].includes(previous.status)) return false;
  const replaced = await env.GALLERY_DB.prepare("UPDATE gallery_records SET value = ? WHERE key = ? AND value = ?")
    .bind(value, key, row.value).run();
  return (replaced.meta?.changes ?? replaced.changes) === 1;
}

async function setAsaasIntentStatus(env, scope, paymentId, status) {
  if (!env.GALLERY_DB) return;
  await env.GALLERY_DB.prepare("UPDATE gallery_records SET value = json_set(value, '$.status', ?) WHERE key = ? AND json_extract(value, '$.paymentId') = ?")
    .bind(status, `asaas_intent:${scope}`, paymentId).run();
}

async function readAsaasIntent(env, scope) {
  const row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?")
    .bind(`asaas_intent:${scope}`).first();
  return row ? JSON.parse(row.value) : null;
}

async function hasAsaasIntentForPayment(env, paymentId) {
  if (!env.GALLERY_DB || !paymentId) return false;
  const row = await env.GALLERY_DB.prepare(
    "SELECT key FROM gallery_records WHERE key LIKE 'asaas_intent:%' AND json_extract(value, '$.payment.id') = ? LIMIT 1"
  ).bind(paymentId).first();
  return Boolean(row);
}

async function galleryPaymentPending(env, galleryId) {
  if (env.GALLERY_DB) {
    const intent = await readAsaasIntent(env, `gallery:${galleryId}`);
    if (["creating", "pending"].includes(intent?.status)) return true;
  }
  return false;
}

// A timed-out POST may already have created a charge. Recover by reference;
// never issue a second POST for an uncertain attempt.
async function recoverAsaasCharge(env, scope, payment, client, document, kind, referenceId) {
  const intent = await readAsaasIntent(env, scope);
  if (!intent || intent.paymentId !== payment.id || !["creating", "pending"].includes(intent.status)) return null;
  if (intent.status === "creating" && Date.now() - Number(intent.createdAt || 0) < 20000) return null;
  const { customer, charge } = await findAsaasCharge(env, payment, client, document);
  if (!charge) return null;
  const saved = {
    ...payment, ...validateAsaasCharge(charge, payment, customer),
    status: "pending", updatedAt: new Date().toISOString(),
  };
  const key = kind === "quote" ? privateQuotePaymentKey(referenceId) : privateGalleryPaymentKey(payment.id);
  await writeKvJson(env, key, saved);
  await writeKvJson(env, asaasPaymentKey(saved.providerPaymentId, saved.environment), { kind, id: referenceId });
  if (kind === "gallery") await writeKvJson(env, privateGalleryLatestPaymentKey(referenceId), payment.id);
  await setAsaasIntentStatus(env, scope, payment.id, "pending");
  return saved;
}

async function rejectFailedAsaasCreation(env, scope, payment, key, error) {
  if (!error.definitiveFailure) return;
  await writeKvJson(env, key, { ...payment, status: "rejected", updatedAt: new Date().toISOString() });
  await setAsaasIntentStatus(env, scope, payment.id, "rejected");
}

async function withPaymentReconciliationLock(env, environment, providerPaymentId, work) {
  if (!env.GALLERY_DB) throw new Error("Banco transacional indisponível para conferir pagamento.");
  const key = `asaas_reconcile:${environment}:${providerPaymentId}`;
  const value = JSON.stringify({ token: randomToken(12), expiresAt: Date.now() + 120000 });
  const inserted = await env.GALLERY_DB.prepare("INSERT OR IGNORE INTO gallery_records (key, value) VALUES (?, ?)")
    .bind(key, value).run();
  if ((inserted.meta?.changes ?? inserted.changes) !== 1) {
    const row = await env.GALLERY_DB.prepare("SELECT value FROM gallery_records WHERE key = ?").bind(key).first();
    if (!row || Number(JSON.parse(row.value).expiresAt || 0) > Date.now()) {
      return { ok: false, reason: "reconciliation_in_progress" };
    }
    const replaced = await env.GALLERY_DB.prepare("UPDATE gallery_records SET value = ? WHERE key = ? AND value = ?")
      .bind(value, key, row.value).run();
    if ((replaced.meta?.changes ?? replaced.changes) !== 1) return { ok: false, reason: "reconciliation_in_progress" };
  }
  try {
    return await work();
  } finally {
    await env.GALLERY_DB.prepare("DELETE FROM gallery_records WHERE key = ? AND value = ?").bind(key, value).run();
  }
}

// Asaas has no DELETED status: a removed charge keeps its last status and sets `deleted`.
function asaasChargeDeleted(charge = {}) {
  return charge.deleted === true;
}

function asaasChargeIsPaid(charge, payment) {
  return ["CONFIRMED", "RECEIVED"].includes(charge.status)
    && charge.id === payment.providerPaymentId
    && charge.externalReference === payment.id
    && Math.round(Number(charge.value) * 100) === payment.amountCents;
}

function timingSafeEqualString(a = "", b = "") {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  if (left.length !== right.length) return false;
  let result = 0;
  for (let i = 0; i < left.length; i++) result |= left[i] ^ right[i];
  return result === 0;
}

async function reconcileAsaasPayment(env, request, providerPaymentId, environment) {
  return withPaymentReconciliationLock(env, environment, providerPaymentId,
    () => reconcileAsaasPaymentLocked(env, request, providerPaymentId, environment));
}

async function reconcileAsaasPaymentLocked(env, request, providerPaymentId, environment) {
  const reference = await readKvJson(env, asaasPaymentKey(providerPaymentId, environment), null);
  if (!reference || !["quote", "gallery"].includes(reference.kind)) return { ok: false, reason: "payment_not_found" };
  const key = reference.kind === "quote" ? privateQuotePaymentKey(reference.id) : privateGalleryPaymentKey(reference.id);
  const payment = await readKvJson(env, key, null);
  if (!payment || payment.providerPaymentId !== providerPaymentId || payment.environment !== environment) {
    return { ok: false, reason: "payment_record_not_found" };
  }
  if (reference.kind === "quote") {
    const quote = await readKvJson(env, privateQuoteKey(reference.id), null);
    const client = quote?.clientId ? await readKvJson(env, privateClientKey(quote.clientId), null) : null;
    if (!client || asaasEnvironmentForClient(client) !== environment || (quote.isTest === true) !== (client.isTest === true)) {
      return { ok: false, reason: "payment_client_changed" };
    }
  } else {
    const gallery = await readKvJson(env, privateGalleryKey(payment.galleryId), null);
    const client = gallery?.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
    if (!client || asaasEnvironmentForClient(client) !== environment) {
      return { ok: false, reason: "payment_client_changed" };
    }
  }
  const charge = await asaasRequest(env, environment, `/payments/${encodeURIComponent(providerPaymentId)}`);
  if (payment.status === "cancelled" && !asaasChargeDeleted(charge)) {
    console.error("Asaas cancelled payment changed; manual reconciliation required", payment.id);
    return { ok: false, reason: "cancelled_payment_changed", payment };
  }
  if (payment.status === "approved" && !asaasChargeIsPaid(charge, payment)) {
    console.error("Asaas approved payment changed; manual reconciliation required", payment.id);
    return { ok: false, reason: "approved_payment_changed", payment };
  }
  if (payment.status === "approved" && reference.kind === "gallery" && payment.selectionCompletedAt) {
    if (!asaasChargeIsPaid(charge, payment)) {
      console.error("Asaas approved payment changed or mismatched; manual reconciliation required", payment.id);
      return { ok: false, reason: "approved_payment_changed", payment };
    }
    return { ok: true, approved: true, payment };
  }
  const now = new Date().toISOString();
  const nextPayment = { ...payment, providerStatus: asaasChargeDeleted(charge) ? "DELETED" : charge.status || "", updatedAt: now };
  if (["CONFIRMED", "RECEIVED"].includes(charge.status) && !asaasChargeIsPaid(charge, payment)) {
    console.error("Asaas paid charge does not match local payment; manual reconciliation required", payment.id);
    return { ok: false, reason: "paid_charge_mismatch", payment };
  }
  if (!asaasChargeIsPaid(charge, payment)) {
    nextPayment.status = asaasChargeDeleted(charge) && payment.status === "cancelled"
      ? "cancelled" : asaasChargeDeleted(charge) || ["REFUNDED", "REPROVED_BY_RISK_ANALYSIS"].includes(charge.status)
        ? "rejected" : "pending";
    await writeKvJson(env, key, nextPayment);
    await setAsaasIntentStatus(env, `${reference.kind}:${reference.kind === "quote" ? reference.id : payment.galleryId}`, payment.id, nextPayment.status);
    return { ok: true, approved: false, payment: nextPayment };
  }

  if (reference.kind === "quote") {
    const quote = await readKvJson(env, privateQuoteKey(reference.id), null);
    if (!quote || quote.version !== payment.quoteVersion || quote.acceptance?.hash !== payment.acceptanceHash
      || !["pending_payment", "accepted"].includes(quote.status)) {
      console.error("Asaas quote payment needs manual reconciliation", reference.id);
      return { ok: false, reason: "quote_changed_after_payment" };
    }
    const alreadyAccepted = quote.status === "accepted";
    if (alreadyAccepted && quote.paymentStatus !== "approved") {
      return { ok: false, reason: "quote_changed_after_payment" };
    }
    if (!alreadyAccepted) {
      quote.status = "accepted";
      quote.paymentStatus = "approved";
      quote.paymentApprovedAt = now;
      quote.paymentChoice = payment.choice;
      quote.paymentAmountCents = payment.amountCents;
      quote.paymentBalanceCents = Math.max(0,
        Number(quote.publishedSnapshot?.totalCents || calculateQuoteTotals(quote).totalCents) - payment.amountCents);
      quote.updatedAt = now;
      await writeKvJson(env, privateQuoteKey(quote.id), quote);
    }
    nextPayment.status = "approved";
    nextPayment.approvedAt = payment.approvedAt || quote.paymentApprovedAt || now;
    await writeKvJson(env, key, nextPayment);
    await setAsaasIntentStatus(env, `quote:${quote.id}`, payment.id, "approved");
    if (!alreadyAccepted) {
      await appendPrivateQuoteEvent(env, request, quote.id, "pagamento_aprovado", {
        paymentId: payment.id,
        providerPaymentId,
        amountCents: payment.amountCents,
        choice: payment.choice,
      });
    }
    if (!quote.acceptanceEmails?.sentAt) {
      try {
        const client = quote.clientId ? await readKvJson(env, privateClientKey(quote.clientId), null) : null;
        const pdf = buildQuotePdf(env, quote, client || {}, quote.acceptance);
        const sent = await sendQuoteAcceptedEmails(env, quote, client || {}, quote.acceptance, pdf);
        quote.acceptanceEmails = {
          sentAt: new Date().toISOString(),
          clientQueued: Boolean(sent.client),
          adminQueued: Boolean(sent.admin),
          errors: sent.errors || [],
        };
        await writeKvJson(env, privateQuoteKey(quote.id), quote);
      } catch (err) {
        console.error("Quote payment email error:", err);
      }
    }
    return { ok: true, approved: true, payment: nextPayment };
  }

  const gallery = await readKvJson(env, privateGalleryKey(payment.galleryId), null);
  if (!gallery) return { ok: false, reason: "gallery_not_found" };
  if (gallery.selectionPaymentId === payment.id && gallery.selectionCompletedAt) {
    nextPayment.status = "approved";
    nextPayment.approvedAt = payment.approvedAt || gallery.selectionCompletedAt;
    nextPayment.selectionCompletedAt = gallery.selectionCompletedAt;
    await writeKvJson(env, key, nextPayment);
    await setAsaasIntentStatus(env, `gallery:${gallery.id}`, payment.id, "approved");
    const client = gallery.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
    const paymentClient = client || { name: payment.clientName || "Cliente", email: payment.clientEmail || "" };
    if (!payment.approvedNotificationSentAt) {
      try {
        const sent = await sendPaymentApprovedEmail(env, gallery, paymentClient,
          nextPayment, gallery.selectionLockedPricing || payment.pricing || {});
        nextPayment.approvedNotificationSentAt = new Date().toISOString();
        nextPayment.approvedNotificationResendId = sent?.id || null;
        await writeKvJson(env, key, nextPayment);
      } catch (err) {
        console.error("Gallery payment recovery email error:", err);
      }
    }
    const events = await readKvJson(env, privateGalleryEventsKey(gallery.id), []);
    if (!events.some((event) => event.action === "pagamento_aprovado" && event.details?.paymentId === payment.id)) {
      await appendPrivateGalleryEvent(env, request, gallery.id, "pagamento_aprovado", {
        paymentId: payment.id, providerPaymentId, amountCents: payment.amountCents,
      }, paymentClient);
    }
    return { ok: true, approved: true, payment: nextPayment };
  }
  const currentSelection = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
  if (gallery.status !== "selection" || JSON.stringify([...new Set(currentSelection)]) !== JSON.stringify(payment.selectedPublicIds || [])) {
    console.error("Asaas gallery selection changed after charge; manual reconciliation required", payment.id);
    return { ok: false, reason: "gallery_selection_changed", payment };
  }
  const client = gallery.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
  const paymentClient = client || { name: payment.clientName || "Cliente", email: payment.clientEmail || "" };
  const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
  const lockedSelection = await ensureCompletedSelectionBaseline(env, gallery, images, currentSelection);
  const pricing = calculateSelectionPricing(gallery, images, currentSelection, lockedSelection);
  if (pricing.totalCents !== payment.amountCents || !pricing.requiresPayment) {
    console.error("Asaas gallery price changed after charge; manual reconciliation required", payment.id);
    return { ok: false, reason: "gallery_price_changed", payment };
  }
  const completed = await completePrivateGallerySelection(env, request, gallery, paymentClient, images, payment.selectedPublicIds || [], {
    ...nextPayment, status: "approved", approvedAt: now,
  });
  nextPayment.status = "approved";
  nextPayment.approvedAt = now;
  nextPayment.selectionCompletedAt = completed.gallery.selectionCompletedAt;
  await writeKvJson(env, key, nextPayment);
  await setAsaasIntentStatus(env, `gallery:${gallery.id}`, payment.id, "approved");
  try {
    const resend = await sendPaymentApprovedEmail(env, completed.gallery, paymentClient, nextPayment, completed.pricing);
    nextPayment.approvedNotificationSentAt = new Date().toISOString();
    nextPayment.approvedNotificationResendId = resend?.id || null;
    await writeKvJson(env, key, nextPayment);
  } catch (err) {
    console.error("Gallery payment email error:", err);
  }
  await appendPrivateGalleryEvent(env, request, gallery.id, "pagamento_aprovado", {
    paymentId: payment.id, providerPaymentId, amountCents: payment.amountCents,
  }, paymentClient);
  return { ok: true, approved: true, payment: nextPayment };
}

function paymentConflict(message) {
  throw Object.assign(new Error(message), { status: 409 });
}

// Saves the CPF/CNPJ the Asaas accepted on a client record that has none, so the
// client is not asked again on the next payment. Never fails the payment itself.
async function rememberClientDocument(env, clientId, document) {
  const digits = String(document || "").replace(/\D/g, "");
  if (!clientId || ![11, 14].includes(digits.length)) return;
  try {
    const client = await readKvJson(env, privateClientKey(clientId), null);
    if (!client || String(client.document || "").replace(/\D/g, "")) return;
    await writeKvJson(env, privateClientKey(clientId), { ...client, document: digits, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error("Client document save error:", err);
  }
}

// ── WEBHOOK ASAAS: FALHAS ─────────────────────────────────────
// Asaas pauses the whole webhook queue after 15 failed deliveries in a row, so one
// event the site can never process would block every later payment confirmation.

const ASAAS_WEBHOOK_MAX_RETRIES = 3;

const ASAAS_WEBHOOK_REASONS = {
  site_charge_not_saved: "a cobrança é do site, mas o registro dela não foi encontrado depois de várias tentativas",
  processing_error: "o site não conseguiu processar o evento depois de várias tentativas",
  payment_record_not_found: "o registro da cobrança não existe mais no site",
  payment_client_changed: "o cliente, a galeria ou o orçamento desta cobrança foi apagado ou mudou de ambiente",
  cancelled_payment_changed: "uma cobrança cancelada no site mudou no Asaas",
  approved_payment_changed: "uma cobrança já aprovada mudou no Asaas (estorno ou alteração)",
  paid_charge_mismatch: "o pagamento chegou com valor ou referência diferente da cobrança do site",
  quote_changed_after_payment: "o orçamento mudou depois do pagamento",
  gallery_not_found: "a galeria desta cobrança não existe mais",
  gallery_selection_changed: "a seleção de fotos mudou depois da cobrança",
  gallery_price_changed: "o preço da seleção mudou depois da cobrança",
};

// Retries a passing failure a few times, then acknowledges it so the queue keeps flowing.
async function retryAsaasWebhook(env, issue) {
  const key = `asaas_webhook_retry:${issue.environment}:${issue.providerPaymentId}:${issue.reason}`;
  let attempts = 1;
  try {
    attempts = Number(await env.LIKES_KV.get(key) || 0) + 1;
    await env.LIKES_KV.put(key, String(attempts), { expirationTtl: 3 * 86400 });
  } catch (err) {
    console.error("Asaas webhook retry counter error:", err);
  }
  if (attempts <= ASAAS_WEBHOOK_MAX_RETRIES) return errorJson("Asaas payment pending reconciliation", 503);
  await alertAsaasWebhookIssue(env, { ...issue, attempts });
  return json({ ok: true, ignored: true, reason: issue.reason }, 200, { "Cache-Control": "no-store" });
}

async function alertAsaasWebhookIssue(env, issue) {
  console.error("Asaas webhook needs manual review:", JSON.stringify(issue));
  const key = `asaas_webhook_alert:${issue.environment}:${issue.providerPaymentId}:${issue.reason}`;
  try {
    if (!env.RESEND_API_KEY || !env.LIKES_KV || await env.LIKES_KV.get(key)) return;
    await env.LIKES_KV.put(key, new Date().toISOString(), { expirationTtl: 7 * 86400 });
    const sandbox = issue.environment === "sandbox";
    const reason = ASAAS_WEBHOOK_REASONS[issue.reason] || issue.reason;
    const html = emailLayout(env, {
      preheader: `Um aviso do Asaas precisa de conferência: ${reason}.`,
      eyebrow: sandbox ? "Ambiente de teste" : "Pagamentos",
      title: "Aviso do Asaas para conferir",
      intro: `O site recebeu um aviso do Asaas que não pôde aplicar sozinho: <strong>${emailHtml(reason)}</strong>. O aviso foi aceito para não travar a fila de confirmações; confira a cobrança no painel do Asaas.`,
      body: `<p style="margin:0;"><strong>Evento:</strong> ${emailHtml(issue.event || "não informado")}</p>
             <p style="margin:8px 0 0;"><strong>ID Asaas:</strong> ${emailHtml(issue.providerPaymentId)}</p>
             <p style="margin:8px 0 0;"><strong>ID interno:</strong> ${emailHtml(issue.paymentId || "não encontrado")}</p>
             ${issue.attempts ? `<p style="margin:8px 0 0;"><strong>Tentativas:</strong> ${Number(issue.attempts)}</p>` : ""}
             ${issue.detail ? `<p style="margin:8px 0 0;"><strong>Detalhe:</strong> ${emailHtml(issue.detail)}</p>` : ""}`,
      ctaLabel: "Abrir admin",
      ctaUrl: `${siteOrigin(env)}/admin/`,
      reason: "Você recebeu este e-mail porque este endereço recebe notificações administrativas da plataforma.",
    });
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: resendFrom(env),
        to: ["contato@marcelconde.com.br"],
        subject: `${sandbox ? "[TESTE] " : ""}Aviso do Asaas para conferir — ${issue.providerPaymentId}`,
        html,
      }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
  } catch (err) {
    console.error("Asaas webhook alert error:", err);
  }
}

async function cancelGalleryPayment(env, request, gallery, paymentId, actor) {
  if (!env.GALLERY_DB) throw Object.assign(new Error("Cancelamento temporariamente indisponível."), { status: 503 });
  const key = privateGalleryPaymentKey(paymentId);
  const stored = await readKvJson(env, key, null);
  if (!stored || stored.galleryId !== gallery.id) paymentConflict("Cobrança não encontrada nesta galeria.");
  if (stored.status === "cancelled") {
    if (stored.provider === "asaas") await setAsaasIntentStatus(env, `gallery:${gallery.id}`, paymentId, "cancelled");
    return stored;
  }
  if (stored.status !== "pending" || !stored.providerPaymentId) {
    paymentConflict("Esta cobrança não está pendente e não pode ser cancelada.");
  }
  const current = await getCurrentGalleryPayment(env, gallery.id);
  if (current?.id !== paymentId) paymentConflict("Esta cobrança não é mais a cobrança pendente da galeria.");

  if (stored.provider !== "asaas") paymentConflict("Provedor da cobrança inválido.");
  const environment = stored.environment;
  if (!["sandbox", "production"].includes(environment)) paymentConflict("Ambiente da cobrança inválido.");

  const result = await withPaymentReconciliationLock(env, environment, stored.providerPaymentId, async () => {
    const payment = await readKvJson(env, key, null);
    if (payment?.status === "cancelled") {
      if (payment.provider === "asaas") await setAsaasIntentStatus(env, `gallery:${gallery.id}`, paymentId, "cancelled");
      return payment;
    }
    if (payment?.status !== "pending" || payment.providerPaymentId !== stored.providerPaymentId) {
      paymentConflict("Esta cobrança mudou de estado. Atualize a página.");
    }
    const active = await getCurrentGalleryPayment(env, gallery.id);
    if (active?.id !== paymentId) paymentConflict("Esta cobrança não é mais a cobrança pendente da galeria.");
    if (payment.provider === "asaas") {
      const intent = await readAsaasIntent(env, `gallery:${gallery.id}`);
      if (intent?.paymentId !== paymentId || intent.status !== "pending") {
        paymentConflict("A cobrança ainda está sendo processada. Tente novamente em instantes.");
      }
      const charge = await asaasRequest(env, environment, `/payments/${encodeURIComponent(payment.providerPaymentId)}`);
      if (charge.id !== payment.providerPaymentId || charge.externalReference !== payment.id
        || Math.round(Number(charge.value) * 100) !== payment.amountCents) {
        paymentConflict("Dados da cobrança divergentes. Entre em contato antes de cancelar.");
      }
      if (asaasChargeIsPaid(charge, payment)) {
        await reconcileAsaasPaymentLocked(env, request, payment.providerPaymentId, environment);
        paymentConflict("O pagamento já foi confirmado e não pode ser cancelado. Entre em contato para solicitar estorno.");
      }
      if (!asaasChargeDeleted(charge)) {
        if (!["PENDING", "OVERDUE"].includes(charge.status)) {
          paymentConflict("O Asaas não permite cancelar esta cobrança no estado atual.");
        }
        const deletion = await asaasRequest(env, environment, `/payments/${encodeURIComponent(payment.providerPaymentId)}`, { method: "DELETE" });
        if (deletion.deleted === false) throw new Error("O Asaas não confirmou o cancelamento. Tente novamente mais tarde.");
      }
    }

    const cancelled = { ...payment, status: "cancelled", providerStatus: payment.provider === "asaas" ? "DELETED" : "cancelled",
      cancelledAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await writeKvJson(env, key, cancelled);
    if (payment.provider === "asaas") await setAsaasIntentStatus(env, `gallery:${gallery.id}`, payment.id, "cancelled");
    try {
      await appendPrivateGalleryEvent(env, request, gallery.id, "pagamento_cancelado", {
        paymentId: payment.id, providerPaymentId: payment.providerPaymentId, amountCents: payment.amountCents,
      }, actor);
    } catch (err) { console.error("Gallery cancellation event error:", err); }
    return cancelled;
  });
  if (result?.reason === "reconciliation_in_progress") paymentConflict("A cobrança está sendo atualizada. Tente novamente em instantes.");
  return result;
}

// Pix and card share one Asaas charge: changing its billing type keeps a single
// payable charge and leaves boleto out of the hosted page.
async function changeGalleryPaymentMethod(env, gallery, paymentId, method) {
  const billingType = method === "pix" ? "PIX" : method === "card" ? "CREDIT_CARD" : "";
  if (!billingType) throw Object.assign(new Error("Forma de pagamento inválida."), { status: 400 });
  if (!env.GALLERY_DB) throw Object.assign(new Error("Pagamento temporariamente indisponível."), { status: 503 });
  const key = privateGalleryPaymentKey(paymentId);
  const stored = await readKvJson(env, key, null);
  if (!stored || stored.galleryId !== gallery.id) paymentConflict("Cobrança não encontrada nesta galeria.");
  if (stored.provider !== "asaas" || stored.status !== "pending" || !stored.providerPaymentId
    || !["sandbox", "production"].includes(stored.environment)) {
    paymentConflict("Esta cobrança não está pendente. Atualize a página.");
  }

  const result = await withPaymentReconciliationLock(env, stored.environment, stored.providerPaymentId, async () => {
    const payment = await readKvJson(env, key, null);
    if (payment?.status !== "pending" || payment.providerPaymentId !== stored.providerPaymentId) {
      paymentConflict("Esta cobrança mudou de estado. Atualize a página.");
    }
    const active = await getCurrentGalleryPayment(env, gallery.id);
    if (active?.id !== paymentId) paymentConflict("Esta cobrança não é mais a cobrança pendente da galeria.");
    const path = `/payments/${encodeURIComponent(payment.providerPaymentId)}`;
    const charge = await asaasRequest(env, payment.environment, path);
    if (charge.id !== payment.providerPaymentId || charge.externalReference !== payment.id
      || Math.round(Number(charge.value) * 100) !== payment.amountCents) {
      paymentConflict("Dados da cobrança divergentes. Entre em contato.");
    }
    if (asaasChargeDeleted(charge) || !["PENDING", "OVERDUE"].includes(charge.status)) {
      paymentConflict("Esta cobrança não pode mais mudar de forma de pagamento. Atualize a página.");
    }
    const updated = charge.billingType === billingType ? charge : await asaasRequest(env, payment.environment, path, {
      method: "PUT",
      body: JSON.stringify({ billingType, value: charge.value, dueDate: charge.dueDate }),
    });
    const saved = {
      ...payment, ...validateAsaasCharge(updated, payment, charge.customer),
      ...(billingType === "PIX" ? { pixRefused: false } : {}), updatedAt: new Date().toISOString(),
    };
    await writeKvJson(env, key, saved);
    return saved;
  });
  if (result?.reason === "reconciliation_in_progress") paymentConflict("A cobrança está sendo atualizada. Tente novamente em instantes.");
  return result;
}

// While the photographer edits, the client sees only a status message. Reopening
// the selection in the admin shows the photos again.
function galleryHiddenFromClient(gallery = {}) {
  return gallery.status === "editing" && gallery.allowDownload !== true;
}

function visibleGalleryImages(gallery = {}, images = []) {
  if (gallery.status === "final") {
    const finalImages = images.filter((image) => image.phase === "final");
    return finalImages.length ? finalImages : images;
  }
  return images.filter((image) => image.phase !== "final");
}

function cloudinaryAttachmentUrl(src = "") {
  if (!src || !src.includes("/upload/")) return src;
  return src.replace(/\/upload\/(?:[a-z]+_[^,/]+(?:,[a-z]+_[^,/]+)*\/)?/, "/upload/fl_attachment/");
}

async function sendResetEmail(env, request, email, token, { locked = false } = {}) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  const resetUrl = `${origin}/admin/?reset=${encodeURIComponent(token)}`;
  const html = emailLayout(env, locked ? {
    preheader: "Sua conta do painel foi bloqueada por segurança. Crie uma nova senha para voltar a acessar.",
    eyebrow: "Segurança",
    title: "Conta bloqueada por segurança",
    intro: `Sua conta do painel administrativo foi bloqueada após ${LOGIN_MAX_FAILURES} tentativas de acesso com senha incorreta.`,
    body: `<p style="margin:0;">Para desbloquear, crie uma nova senha pelo botão abaixo. Se não foi você quem tentou entrar, a nova senha também mantém sua conta protegida.</p>`,
    ctaLabel: "Redefinir senha",
    ctaUrl: resetUrl,
    footerNote: "Este link expira em 1 hora. Depois disso, use \"Esqueci minha senha\" na tela de login.",
    reason: "Você recebeu este e-mail porque sua conta do painel administrativo foi bloqueada por excesso de tentativas de acesso.",
  } : {
    preheader: "Use este link para criar uma nova senha do painel administrativo.",
    eyebrow: "Segurança",
    title: "Redefinir senha",
    intro: "Recebemos uma solicitação para redefinir a senha do painel administrativo.",
    body: `<p style="margin:0;">Se foi você, clique no botão abaixo para criar uma nova senha.</p>`,
    ctaLabel: "Criar nova senha",
    ctaUrl: resetUrl,
    footerNote: "Este link expira em 1 hora. Se você não solicitou esta alteração, ignore este e-mail.",
    reason: "Você recebeu este e-mail porque foi solicitada uma redefinição de senha para o painel administrativo.",
  });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [email],
      subject: `${locked ? "Conta bloqueada — redefina sua senha do admin" : "Redefinir senha do admin"} — ${brandName(env)}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function sendInviteEmail(env, email, token, inviterName = "Marcel Conde") {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY não configurada no Worker.");
  }

  const inviteUrl = adminInviteUrl(env, token);
  const safeInviterName = emailHtml(inviterName);
  const html = emailLayout(env, {
    preheader: `${inviterName} convidou você para acessar o painel administrativo.`,
    eyebrow: "Convite administrativo",
    title: "Acesso ao painel",
    intro: `<strong>${safeInviterName}</strong> convidou você para acessar o painel administrativo ${emailHtml(brandName(env))}.`,
    body: `<p style="margin:0;">Clique no botão abaixo para criar sua senha e aceitar o convite.</p>`,
    ctaLabel: "Aceitar convite",
    ctaUrl: inviteUrl,
    footerNote: "Este link expira em 48 horas.",
    reason: "Você recebeu este e-mail porque foi convidado para acessar o painel administrativo.",
  });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: resendFrom(env),
      to: [email],
      subject: `Convite para o admin — ${brandName(env)}`,
      html,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function adminInviteUrl(env, token) {
  const origin = String(env.SITE_URL || "https://marcelconde.com.br").replace(/\/+$/, "");
  return `${origin}/admin/?invite=${encodeURIComponent(token)}`;
}

export default {
  // De hora em hora (wrangler.jsonc → triggers.crons): envia os pedidos de avaliação que venceram.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(sendDueReviewRequests(env).catch((err) => console.error("Review requests failed:", err)));
    ctx.waitUntil(sendLikeDigest(env, new Date(controller.scheduledTime || Date.now())).catch((err) => console.error("Like digest failed:", err)));
    ctx.waitUntil(sendDueQuoteReminders(env, controller.scheduledTime || Date.now()).catch((err) => console.error("Quote reminders failed:", err)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (["/payments/asaas/webhook", "/payments/asaas/sandbox/webhook"].includes(url.pathname) && request.method === "POST") {
      const environment = url.pathname.includes("/sandbox/") ? "sandbox" : "production";
      const webhookToken = environment === "sandbox" ? env.ASAAS_SANDBOX_WEBHOOK_TOKEN : env.ASAAS_WEBHOOK_TOKEN;
      if (!webhookToken || !timingSafeEqualString(request.headers.get("asaas-access-token") || "", webhookToken)) {
        return errorJson("Invalid Asaas webhook token", 401);
      }
      const body = await readJson(request);
      const providerPaymentId = String(body?.payment?.id || "").trim();
      // Any non-200 answer counts as a failure, and Asaas pauses the whole queue
      // after 15 of them. Only answer an error when retrying can still help.
      if (!providerPaymentId) return json({ ok: true, ignored: true }, 200, { "Cache-Control": "no-store" });
      const issue = { environment, providerPaymentId, event: String(body?.event || "") };
      try {
        const result = await reconcileAsaasPayment(env, request, providerPaymentId, environment);
        if (result.reason === "payment_not_found") {
          // One Asaas account may also receive Fotop payments. Acknowledge
          // unrelated events, but retry a site charge that reached us before
          // its provider ID was saved in KV.
          let localPaymentId = String(body?.payment?.externalReference || "").trim();
          if (!localPaymentId) {
            const charge = await asaasRequest(env, environment, `/payments/${encodeURIComponent(providerPaymentId)}`);
            localPaymentId = String(charge.externalReference || "").trim();
          }
          if (!await hasAsaasIntentForPayment(env, localPaymentId)) {
            return json({ ok: true, ignored: true }, 200, { "Cache-Control": "no-store" });
          }
          return retryAsaasWebhook(env, { ...issue, reason: "site_charge_not_saved" });
        }
        if (!result.ok) {
          // Deleted or changed site records never fix themselves: acknowledge and tell the admin.
          await alertAsaasWebhookIssue(env, { ...issue, reason: result.reason, paymentId: result.payment?.id || "" });
          return json({ ok: true, ignored: true, reason: result.reason }, 200, { "Cache-Control": "no-store" });
        }
        return json({ ok: true }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        console.error("Asaas webhook error:", err);
        return retryAsaasWebhook(env, { ...issue, reason: "processing_error", detail: String(err?.message || err).slice(0, 300) });
      }
    }

    // ── GALERIA ABERTA POR LINK ──────────────────────────────────

    if (url.pathname === "/client-auth/register" && request.method === "POST") {
      const body = await readJson(request);
      const gallery = await getSharedGallery(env, body.t);
      if (!gallery) return errorJson("Este link não está mais disponível.", 404);
      const email = normalizeEmail(body.email || "");
      const name = cleanDisplayName(body.name || "").slice(0, 80);
      if (name.length < 2) return errorJson("Informe seu nome.", 400);
      if (email.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(email)) return errorJson("Informe um e-mail válido.", 400);
      if (!env.GALLERY_DB || !env.LIKES_KV) return errorJson("Cadastro indisponível no momento.", 503);
      if (env.TURNSTILE_SECRET_KEY && !await verifyTurnstile(env, request, body.turnstileToken)) {
        return errorJson("Confirme que você não é um robô para continuar.", 403, { captchaRequired: true });
      }

      const emailHash = await sha256Hex(`visitor:${email}`);
      const key = signupCodeKey(emailHash);
      const pending = await readSecurityRecord(env, key);
      if (pending && Date.now() - Number(pending.sentAt || 0) < SIGNUP_COOLDOWN_MS) {
        return errorJson("Acabamos de enviar um e-mail. Aguarde um minuto para pedir outro.", 429);
      }
      if (!await signupEmailAllowed(env, request, emailHash)) {
        return errorJson("Muitos cadastros em pouco tempo. Tente de novo mais tarde.", 429);
      }

      // A resposta é a mesma para quem já tem conta ou foi bloqueado: não revela cadastros.
      const done = () => json({ ok: true }, 200, { "Cache-Control": "no-store" });
      if (await isBlockedByAdmin(env, "client", email)) return done();
      const existing = await getClientUser(env, email);
      try {
        if (hasPermanentClientAccess(existing)) {
          await writeSecurityRecord(env, key, { sentAt: Date.now(), expiresAt: 0 });
          await sendSignupExistingAccountEmail(env, email, gallery);
        } else {
          const code = randomSixDigits();
          await writeSecurityRecord(env, key, {
            codeHash: await signupCodeHash(env, email, code),
            sentAt: Date.now(),
            expiresAt: Date.now() + SIGNUP_CODE_TTL_MS,
            attempts: 0,
          });
          await sendSignupCodeEmail(env, email, name, code, gallery);
        }
      } catch (err) {
        console.error("Signup email error:", err);
        await deleteSecurityRecord(env, key);
        return errorJson("Não consegui enviar o e-mail agora. Tente de novo em alguns minutos.", 503);
      }
      return done();
    }

    if (url.pathname === "/client-auth/register/confirm" && request.method === "POST") {
      const body = await readJson(request);
      const gallery = await getSharedGallery(env, body.t);
      if (!gallery) return errorJson("Este link não está mais disponível.", 404);
      const email = normalizeEmail(body.email || "");
      const name = cleanDisplayName(body.name || "").slice(0, 80);
      const password = String(body.password || "");
      const code = String(body.code || "").replace(/\D/g, "");
      if (!email || name.length < 2) return errorJson("Informe nome e e-mail.", 400);
      if (password.length < 6) return errorJson("Use uma senha com pelo menos 6 caracteres.", 400);
      if (code.length !== 6) return errorJson("Digite o código de 6 números.", 400);
      if (!env.GALLERY_DB || !env.LIKES_KV) return errorJson("Cadastro indisponível no momento.", 503);

      const key = signupCodeKey(await sha256Hex(`visitor:${email}`));
      // Conta a tentativa antes de conferir, para chutes em paralelo não passarem.
      await env.GALLERY_DB.prepare("UPDATE gallery_records SET value = json_set(value, '$.attempts', COALESCE(json_extract(value, '$.attempts'), 0) + 1) WHERE key = ?")
        .bind(key).run();
      const pending = await readSecurityRecord(env, key);
      if (!pending?.codeHash || Number(pending.expiresAt || 0) < Date.now()) {
        return errorJson("Código expirado. Peça um novo.", 400, { restart: true });
      }
      if (Number(pending.attempts || 0) > SIGNUP_CODE_MAX_ATTEMPTS) {
        await deleteSecurityRecord(env, key);
        return errorJson("Muitas tentativas. Peça um novo código.", 429, { restart: true });
      }
      if (pending.codeHash !== await signupCodeHash(env, email, code)) return errorJson("Código incorreto.", 400);
      if (await isBlockedByAdmin(env, "client", email)) return errorJson("Conta bloqueada pelo administrador.", 423);
      if (hasPermanentClientAccess(await getClientUser(env, email))) {
        return errorJson("Este e-mail já tem conta. Use “Já tenho conta”.", 409);
      }

      await deleteSecurityRecord(env, key);
      const user = await saveClientPassword(env, email, password, { name });
      const session = await createClientSession(env, user);
      await recordShareVisitor(env, request, gallery, user);
      return json({ ok: true, ...session }, 201, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/shared-gallery" && request.method === "GET") {
      const gallery = await getSharedGallery(env, url.searchParams.get("t"));
      if (!gallery) return errorJson("Este link não está mais disponível.", 404);
      const images = await readKvJson(env, privateGalleryImagesKey(gallery.id), []);
      return json({
        gallery: {
          title: gallery.title || "Galeria de fotos",
          subtitle: gallery.subtitle || "",
          message: gallery.message || "",
          coverUrl: gallery.coverUrl || images[0]?.url || "",
          totalImages: images.length,
        },
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/shared-gallery/photos" && request.method === "GET") {
      const gallery = await getSharedGallery(env, url.searchParams.get("t"));
      if (!gallery) return errorJson("Este link não está mais disponível.", 404);
      const access = await requireSharedAccess(request, env, gallery);
      if (access.error) return access.error;
      const images = sortImagesByFilename(await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      if (!access.preview) await recordShareVisitor(env, request, gallery, access.client);
      return json({
        user: { name: access.client.name, email: access.client.email },
        adminPreview: Boolean(access.preview),
        images: images.map((image) => ({ ...thumbnailImage(image), downloadUrl: cloudinaryAttachmentUrl(image.url) })),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/shared-gallery/download-event" && request.method === "POST") {
      const body = await readJson(request);
      const gallery = await getSharedGallery(env, body.t);
      if (!gallery) return errorJson("Este link não está mais disponível.", 404);
      const access = await requireSharedAccess(request, env, gallery);
      if (access.error) return access.error;
      if (!access.preview) await recordShareVisitor(env, request, gallery, access.client, { downloads: 1 });
      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/shared-gallery/download-all" && request.method === "GET") {
      const gallery = await getSharedGallery(env, url.searchParams.get("t"));
      if (!gallery) return errorJson("Este link não está mais disponível.", 404);
      const access = await requireSharedAccess(request, env, gallery);
      if (access.error) return access.error;
      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);
      const publicIds = (await readKvJson(env, privateGalleryImagesKey(gallery.id), [])).map((image) => image.public_id).filter(Boolean);
      if (!publicIds.length) return errorJson("Nenhuma foto para baixar.", 404);

      const archiveName = sanitizeDownloadName(`${gallery.slug || "galeria"}-fotos`);
      const archive = await generateCloudinaryArchive(cloudName, apiKey, apiSecret, publicIds, archiveName);
      if (!archive.ok) {
        console.error("Shared gallery ZIP error:", archive.status, (await archive.text()).slice(0, 300));
        return errorJson("Não deu para juntar todas num arquivo só. Baixe as fotos uma a uma.", 502);
      }
      if (!access.preview) await recordShareVisitor(env, request, gallery, access.client, { downloads: publicIds.length });
      return new Response(archive.body, {
        status: 200,
        headers: {
          ...corsHeaders(),
          "Content-Type": archive.headers.get("Content-Type") || "application/zip",
          "Content-Disposition": `attachment; filename="${archiveName}.zip"`,
          "Cache-Control": "no-store",
        },
      });
    }

    // ── ÁREA PRIVADA: ACESSO DO CLIENTE ──────────────────────────

    if (url.pathname === "/client-auth/invite" && request.method === "GET") {
      const token = String(url.searchParams.get("token") || "").trim();
      if (!token || !env.LIKES_KV) return errorJson("Convite inválido.", 400);

      const galleryInvite = await readKvJson(env, clientGalleryInviteKey(token), null);
      const quoteInvite = galleryInvite ? null : await readKvJson(env, clientQuoteInviteKey(token), null);
      const invite = galleryInvite || quoteInvite;
      if (!invite || invite.usedAt || Number(invite.expiresAt || 0) < Date.now()) {
        return errorJson("Convite inválido ou expirado.", 400);
      }

      const client = await readKvJson(env, privateClientKey(invite.clientId), null);
      if (!client) return errorJson("Acesso indisponível.", 404);

      const existingUser = await getClientUser(env, client.email);
      if (hasPermanentClientAccess(existingUser)) {
        return errorJson("Este cliente já possui uma senha. Entre com seu e-mail e senha.", 409, {
          loginUrl: clientLoginUrl(env),
        });
      }
      if (quoteInvite) {
        const quote = await readKvJson(env, privateQuoteKey(invite.quoteId), null);
        if (!quote) return errorJson("Orçamento indisponível.", 404);
        return json({
          kind: "quote",
          email: client.email,
          clientName: client.name || client.email,
          quoteTitle: quote.title || "Orçamento",
          quoteId: quote.id,
          hasPassword: Boolean(existingUser?.passwordHash),
        }, 200, { "Cache-Control": "no-store" });
      }

      const gallery = await readKvJson(env, privateGalleryKey(invite.galleryId), null);
      if (!gallery) return errorJson("Galeria indisponível.", 404);
      return json({
        kind: "gallery",
        email: client.email,
        clientName: client.name || client.email,
        galleryTitle: gallery.title || "Galeria privada",
        gallerySlug: gallery.slug,
        hasPassword: Boolean(existingUser?.passwordHash),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/setup" && request.method === "POST") {
      const body = await readJson(request);
      const token = String(body.token || "").trim();
      const password = String(body.password || "");

      if (!token || password.length < 6) return errorJson("Token ou senha inválidos.", 400);
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const galleryInvite = await readKvJson(env, clientGalleryInviteKey(token), null);
      const quoteInvite = galleryInvite ? null : await readKvJson(env, clientQuoteInviteKey(token), null);
      const invite = galleryInvite || quoteInvite;
      if (!invite || invite.usedAt || Number(invite.expiresAt || 0) < Date.now()) {
        return errorJson("Convite inválido ou expirado.", 400);
      }

      const client = await readKvJson(env, privateClientKey(invite.clientId), null);
      if (!client?.email) return errorJson("Acesso indisponível.", 404);

      const existingUser = await getClientUser(env, client.email);
      if (hasPermanentClientAccess(existingUser)) {
        return errorJson("Este cliente já possui uma senha. Entre com seu e-mail e senha.", 409, {
          loginUrl: clientLoginUrl(env),
        });
      }

      const user = await saveClientPassword(env, client.email, password, {
        name: client.name || client.email,
      });
      invite.usedAt = new Date().toISOString();
      const session = await createClientSession(env, user);

      if (quoteInvite) {
        const quote = await readKvJson(env, privateQuoteKey(invite.quoteId), null);
        if (!quote) return errorJson("Orçamento indisponível.", 404);
        await writeKvJson(env, clientQuoteInviteKey(token), invite, { expirationTtl: 60 * 60 * 24 * 7 });
        await appendPrivateQuoteEvent(env, request, quote.id, "cliente_criou_senha", {}, user);
        return json({
          ok: true,
          ...session,
          quote: {
            id: quote.id,
            url: clientQuoteUrl(env, quote.id),
          },
        }, 200, { "Cache-Control": "no-store" });
      }

      const gallery = await readKvJson(env, privateGalleryKey(invite.galleryId), null);
      if (!gallery) return errorJson("Galeria indisponível.", 404);
      await writeKvJson(env, clientGalleryInviteKey(token), invite, { expirationTtl: 60 * 60 * 24 * 7 });
      await appendPrivateGalleryEvent(env, request, gallery.id, "cliente_criou_senha", {}, user);

      return json({
        ok: true,
        ...session,
        gallery: {
          slug: gallery.slug,
          url: clientGalleryUrl(env, gallery.slug),
        },
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/forgot" && request.method === "POST") {
      const body = await readJson(request);
      const email = normalizeEmail(body.email || "");
      if (!email) return errorJson("Informe seu e-mail.", 400);

      try {
        const storedUser = await getClientUser(env, email);
        const client = await findAccountProfile(env, email, storedUser);
        if (storedUser?.passwordHash && client && !await isBlockedByAdmin(env, "client", email)) {
          const { token } = await createClientPasswordReset(env, client, "client");
          await sendClientPasswordResetEmail(env, email, client, token);
        }
      } catch (err) {
        console.error("Client forgot password error:", err);
      }

      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/reset" && request.method === "GET") {
      const token = String(url.searchParams.get("token") || "").trim();
      const reset = token ? await readKvJson(env, clientPasswordResetKey(token), null) : null;
      if (!reset || Number(reset.expiresAt || 0) < Date.now()) {
        return errorJson("Link de redefinição inválido ou expirado.", 400);
      }
      return json({ email: reset.email }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/reset" && request.method === "POST") {
      const body = await readJson(request);
      const token = String(body.token || "").trim();
      const password = String(body.password || "");
      if (!token || password.length < 6) return errorJson("Token ou senha inválidos.", 400);
      const reset = await readKvJson(env, clientPasswordResetKey(token), null);
      if (!reset || Number(reset.expiresAt || 0) < Date.now()) {
        return errorJson("Link de redefinição inválido ou expirado.", 400);
      }
      if (await isBlockedByAdmin(env, "client", reset.email)) return errorJson("Conta bloqueada pelo administrador.", 423);
      const client = await findAccountProfile(env, reset.email, await getClientUser(env, reset.email));
      if (!client) return errorJson("Cadastro do cliente não encontrado.", 404);
      await saveClientPassword(env, client.email, password, {
        name: client.name || client.email,
        mustChangePassword: false,
      });
      await env.LIKES_KV.delete(clientPasswordResetKey(token));
      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/login" && request.method === "POST") {
      const body = await readJson(request);
      const email = normalizeEmail(body.email || "");
      const password = String(body.password || "");
      if (!email || !password) return errorJson("E-mail e senha são obrigatórios.", 400);

      const { user, response } = await guardedLogin(env, request, "client", email, body,
        () => validateClientLogin(env, email, password),
        () => notifyClientAccountLocked(env, email));
      if (response) return response;

      const session = await createClientSession(env, user);
      return json(session, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/change-password" && request.method === "POST") {
      const sessionToken = getBearerToken(request);
      const session = await getClientSession(env, sessionToken);
      if (!session) return errorJson("Faça login novamente para alterar sua senha.", 401);
      const body = await readJson(request);
      const password = String(body.password || "");
      if (password.length < 6) return errorJson("Use uma senha com pelo menos 6 caracteres.", 400);

      const client = await findAccountProfile(env, session.email, await getClientUser(env, session.email));
      if (!client) return errorJson("Cadastro do cliente não encontrado.", 404);
      const user = await saveClientPassword(env, client.email, password, {
        name: client.name || client.email,
        mustChangePassword: false,
      });
      if (sessionToken) await env.LIKES_KV.delete(clientSessionKey(sessionToken));
      const nextSession = await createClientSession(env, user);
      return json({ ok: true, ...nextSession }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/me" && request.method === "GET") {
      const session = await getCurrentClient(request, env);
      if (!session) return errorJson("Unauthorized", 401);
      return json({ user: publicClientUser(session) }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-auth/logout" && request.method === "POST") {
      const token = getBearerToken(request);
      if (token && env.LIKES_KV) await env.LIKES_KV.delete(clientSessionKey(token));
      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-quotes" && request.method === "GET") {
      const session = await getCurrentClient(request, env);
      if (!session) return errorJson("Faça login para acessar seus orçamentos.", 401);
      if (session.mustChangePassword === true) {
        return errorJson("Crie sua senha definitiva antes de acessar seus orçamentos.", 403, { passwordChangeRequired: true });
      }
      const quotes = await listPrivateQuotes(env);
      const items = [];
      for (const quote of quotes) {
        const client = quote.clientId ? await readKvJson(env, privateClientKey(quote.clientId), null) : null;
        if (normalizeEmail(client?.email || "") !== normalizeEmail(session.email)) continue;
        const item = publicQuote(quote);
        if (["draft", "cancelled"].includes(item.status)) continue;
        items.push({
          id: item.id,
          number: item.number,
          title: item.title,
          status: item.status,
          totalCents: item.totalCents,
          validUntil: item.validUntil,
          acceptedAt: item.acceptedAt,
          updatedAt: item.updatedAt,
          url: clientQuoteUrl(env, item.id),
        });
      }
      return json({ quotes: items }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-quote" && request.method === "GET") {
      const id = String(url.searchParams.get("id") || "").trim();
      const quote = await readKvJson(env, privateQuoteKey(id), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const access = await requireClientQuoteAccess(request, env, quote);
      if (access.error) return access.error;
      const status = effectiveQuoteStatus(quote);
      if (["draft", "cancelled"].includes(status)) return errorJson("Este orçamento ainda não está disponível.", 404);

      if (quote.status === "published" && !quote.viewedAt) {
        quote.status = "viewed";
        quote.viewedAt = new Date().toISOString();
        quote.updatedAt = quote.viewedAt;
        await writeKvJson(env, privateQuoteKey(quote.id), quote);
        ctx.waitUntil(appendPrivateQuoteEvent(env, request, quote.id, "cliente_abriu_orcamento", {}, access.client));
        ctx.waitUntil(sendQuoteViewedEmail(env, quote, access.linkedClient || access.client)
          .catch((err) => console.error("Quote viewed email error:", err)));
      }

      return json({
        quote: publicQuote(quote),
        payment: quote.paymentRequired ? publicPayment(await readKvJson(env, privateQuotePaymentKey(quote.id), {})) : null,
        client: quoteClientSnapshot(access.linkedClient || {}),
        contractor: quote.contractor || quote.publishedSnapshot?.contractor || quoteContractor(env),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-quote/pdf" && request.method === "GET") {
      const id = String(url.searchParams.get("id") || "").trim();
      const quote = await readKvJson(env, privateQuoteKey(id), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const access = await requireClientQuoteAccess(request, env, quote);
      if (access.error) return access.error;
      if (["draft", "cancelled"].includes(effectiveQuoteStatus(quote))) return errorJson("Orçamento indisponível.", 404);
      const bytes = buildQuotePdf(env, quote, access.linkedClient || {}, quote.acceptance || null);
      return new Response(bytes, {
        status: 200,
        headers: {
          ...corsHeaders(),
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${sanitizeDownloadName(quote.number || "orcamento")}.pdf"`,
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (url.pathname === "/client-quote/accept" && request.method === "POST") {
      const body = await readJson(request);
      const id = String(body.id || body.quoteId || "").trim();
      const quote = await readKvJson(env, privateQuoteKey(id), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const access = await requireClientQuoteAccess(request, env, quote);
      if (access.error) return access.error;
      const status = effectiveQuoteStatus(quote);
      if (["accepted", "pending_payment"].includes(status)) return json({ ok: true, alreadyAccepted: true, quote: publicQuote(quote) }, 200, { "Cache-Control": "no-store" });
      if (status === "expired") return errorJson("Este orçamento expirou. Solicite uma nova validade antes de aceitar.", 409);
      if (!["published", "viewed"].includes(status)) return errorJson("Este orçamento não está disponível para aceite.", 409);

      const signerName = cleanDisplayName(body.name || "");
      const signerDocument = cleanDisplayName(body.document || access.linkedClient?.document || "");
      if (signerName.length < 3) return errorJson("Informe o nome completo de quem está aceitando.", 400);
      if (signerDocument.length < 5) return errorJson("Informe o CPF ou CNPJ de quem está aceitando.", 400);
      if (body.confirmContract !== true || body.confirmElectronicSignature !== true) {
        return errorJson("Confirme a leitura do contrato e o aceite eletrônico.", 400);
      }

      const acceptedAt = new Date().toISOString();
      const snapshot = quote.publishedSnapshot || quotePublishedSnapshot(env, quote, access.linkedClient || {});
      const linkedClient = access.linkedClient || await readKvJson(env, privateClientKey(quote.clientId), null);
      if (!linkedClient || (quote.isTest === true) !== (linkedClient.isTest === true)) {
        return errorJson("Tipo de cliente e orçamento incompatíveis.", 409);
      }
      const environment = asaasEnvironmentForClient(linkedClient);
      // Asaas is the only payment provider: test clients use Sandbox, real clients production.
      const paymentRequired = snapshot.totalCents > 0;
      if (paymentRequired && !isValidCpfCnpj(signerDocument)) {
        return errorJson("CPF ou CNPJ inválido. Confira os números antes de aceitar.", 400);
      }
      if (paymentRequired) {
        try { asaasApiConfig(env, environment); }
        catch { return errorJson("Pagamento Asaas temporariamente indisponível.", 503); }
      }
      const evidence = {
        quoteId: quote.id,
        number: quote.number,
        version: snapshot.version || quote.version || 1,
        snapshot,
        name: signerName,
        email: normalizeEmail(access.client.email || ""),
        document: signerDocument,
        acceptedAt,
        ip: request.headers.get("CF-Connecting-IP") || "",
        userAgent: request.headers.get("User-Agent") || "",
      };
      const hash = await sha256Hex(JSON.stringify(evidence));
      const acceptance = {
        ...evidence,
        code: `ACE-${randomToken(6).slice(0, 9).toUpperCase()}`,
        hash,
      };

      if (paymentRequired && !env.GALLERY_DB) return errorJson("Pagamento indisponível: banco transacional não configurado.", 503);
      if (paymentRequired && snapshot.totalCents < 500) return errorJson("O Asaas exige valor mínimo de R$ 5,00 por cobrança.", 400);
      quote.status = paymentRequired ? "pending_payment" : "accepted";
      quote.acceptedAt = acceptedAt;
      quote.acceptance = acceptance;
      quote.paymentRequired = paymentRequired;
      quote.paymentStatus = paymentRequired ? "pending" : null;
      quote.updatedAt = acceptedAt;
      await writeKvJson(env, privateQuoteKey(quote.id), quote);
      await appendPrivateQuoteEvent(env, request, quote.id, "cliente_aceitou_orcamento", {
        version: acceptance.version,
        code: acceptance.code,
        hash: acceptance.hash,
      }, access.client);

      if (paymentRequired) {
        return json({ ok: true, quote: publicQuote(quote), paymentRequired: true }, 200, { "Cache-Control": "no-store" });
      }

      const pdfBytes = buildQuotePdf(env, quote, access.linkedClient || {}, acceptance);
      let emailResult = { client: null, admin: null, errors: [] };
      try {
        emailResult = await sendQuoteAcceptedEmails(env, quote, access.linkedClient || {}, acceptance, pdfBytes);
      } catch (err) {
        emailResult.errors = [String(err?.message || err || "Erro ao enviar e-mails")];
      }
      quote.acceptanceEmails = {
        sentAt: new Date().toISOString(),
        clientQueued: Boolean(emailResult.client),
        adminQueued: Boolean(emailResult.admin),
        errors: emailResult.errors,
      };
      await writeKvJson(env, privateQuoteKey(quote.id), quote);

      return json({
        ok: true,
        quote: publicQuote(quote),
        emailQueued: Boolean(emailResult.client && emailResult.admin),
        emailErrors: emailResult.errors,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-quote/payment/create" && request.method === "POST") {
      const body = await readJson(request);
      const quote = await readKvJson(env, privateQuoteKey(String(body.quoteId || "").trim()), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const access = await requireClientQuoteAccess(request, env, quote);
      if (access.error) return access.error;
      if (quote.status !== "pending_payment" || !quote.paymentRequired || !quote.acceptance) {
        return errorJson("Este orçamento não aguarda pagamento.", 409);
      }
      const linkedClient = access.linkedClient || await readKvJson(env, privateClientKey(quote.clientId), null);
      if (!linkedClient || (quote.isTest === true) !== (linkedClient.isTest === true)) {
        return errorJson("Tipo de cliente e orçamento incompatíveis.", 409);
      }
      const environment = asaasEnvironmentForClient(linkedClient);
      try { asaasApiConfig(env, environment); }
      catch { return errorJson("Pagamento temporariamente indisponível.", 503); }
      if (![11, 14].includes(String(quote.acceptance.document || "").replace(/\D/g, "").length)) {
        return errorJson("Corrija o CPF ou CNPJ do aceite antes de gerar o pagamento.", 400);
      }
      const choice = body.choice === "reserve" ? "reserve" : "total";
      const totalCents = Number(quote.publishedSnapshot?.totalCents || calculateQuoteTotals(quote).totalCents);
      const reserve = quoteReserve(quote, totalCents);
      if (choice === "reserve" && !reserve) return errorJson("Este orçamento não oferece entrada parcial.", 400);
      const amountCents = choice === "reserve" ? reserve.amountCents : totalCents;
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return errorJson("Valor de pagamento inválido.", 400);
      if (amountCents < 500) return errorJson("O Asaas exige valor mínimo de R$ 5,00 por cobrança.", 400);
      const scope = `quote:${quote.id}`;
      const intent = await readAsaasIntent(env, scope);
      let existing = await readKvJson(env, privateQuotePaymentKey(quote.id), null);
      if (["creating", "pending"].includes(intent?.status)) {
        const inFlight = existing?.id === intent.paymentId ? existing : intent.payment;
        if (!inFlight) return errorJson("Cobrança anterior precisa de conferência. Entre em contato.", 409);
        if (inFlight.environment !== environment) return errorJson("Ambiente da cobrança anterior incompatível.", 409);
        if (intent.status === "creating" || !inFlight.ticketUrl) {
          try {
            existing = await recoverAsaasCharge(env, scope, inFlight,
              access.linkedClient || access.client, quote.acceptance.document, "quote", quote.id) || inFlight;
          } catch (err) {
            console.error("Asaas quote recovery error:", err);
            return errorJson("Não foi possível conferir a cobrança anterior. Tente novamente mais tarde.", 503);
          }
        } else existing = inFlight;
      }
      if (existing && ["pending", "creating", "approved"].includes(existing.status)) {
        if (existing.choice !== choice) return errorJson("Já existe uma cobrança para este orçamento. Conclua-a antes de alterar o valor.", 409);
        if (existing.status === "creating") return errorJson("Cobrança em processamento. Aguarde e tente novamente.", 409);
        return json({ ok: true, payment: publicPayment(existing) }, 200, { "Cache-Control": "no-store" });
      }
      const payment = {
        id: `qpay_${randomToken(12)}`,
        provider: "asaas",
        environment,
        quoteId: quote.id,
        quoteVersion: quote.version,
        acceptanceHash: quote.acceptance.hash,
        choice,
        amountCents,
        status: "creating",
        description: `${choice === "reserve" ? "Reserva" : "Pagamento integral"} · ${quote.number || quote.title || "Orçamento"}`,
        createdAt: new Date().toISOString(),
      };
      if (!await claimAsaasIntent(env, scope, payment)) {
        return errorJson("Já existe uma cobrança para este orçamento. Aguarde a atualização do pagamento.", 409);
      }
      await writeKvJson(env, privateQuotePaymentKey(quote.id), payment);
      try {
        const charge = await createAsaasCharge(env, payment, access.linkedClient || access.client, quote.acceptance.document);
        await rememberClientDocument(env, quote.clientId, quote.acceptance.document);
        const saved = { ...payment, ...charge, status: "pending", updatedAt: new Date().toISOString() };
        await writeKvJson(env, privateQuotePaymentKey(quote.id), saved);
        await writeKvJson(env, asaasPaymentKey(charge.providerPaymentId, environment), { kind: "quote", id: quote.id });
        await setAsaasIntentStatus(env, `quote:${quote.id}`, payment.id, "pending");
        return json({ ok: true, payment: publicPayment(saved) }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        console.error("Asaas quote charge error:", err);
        await rejectFailedAsaasCreation(env, scope, payment, privateQuotePaymentKey(quote.id), err);
        return errorJson(err.message || "Não foi possível gerar o pagamento.", 502);
      }
    }

    if (url.pathname === "/client-quote/payment/status" && request.method === "GET") {
      const quote = await readKvJson(env, privateQuoteKey(String(url.searchParams.get("id") || "").trim()), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const access = await requireClientQuoteAccess(request, env, quote);
      if (access.error) return access.error;
      let payment = await readKvJson(env, privateQuotePaymentKey(quote.id), null);
      if (payment?.providerPaymentId && payment.status === "pending") {
        const reconciled = await reconcileAsaasPayment(env, request, payment.providerPaymentId, payment.environment);
        if (reconciled.payment) payment = reconciled.payment;
      }
      const currentQuote = await readKvJson(env, privateQuoteKey(quote.id), quote);
      return json({ quote: publicQuote(currentQuote), payment: payment ? publicPayment(payment) : null }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-galleries" && request.method === "GET") {
      const session = await getCurrentClient(request, env);
      if (!session) return errorJson("Faça login para acessar suas galerias.", 401);
      if (session.mustChangePassword === true) {
        return errorJson("Crie sua senha definitiva antes de acessar suas galerias.", 403, { passwordChangeRequired: true });
      }

      const galleries = await listPrivateGalleries(env);
      const items = [];
      for (const gallery of galleries) {
        const client = gallery.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
        if (normalizeEmail(client?.email || "") !== normalizeEmail(session.email)) continue;
        const images = await readKvJson(env, privateGalleryImagesKey(gallery.id), []);
        const selection = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
        items.push({
          id: gallery.id,
          slug: gallery.slug,
          title: gallery.title,
          subtitle: gallery.subtitle || "",
          status: gallery.status || "selection",
          coverUrl: galleryHiddenFromClient(gallery) ? null : gallery.coverUrl || images[0]?.url || null,
          totalImages: visibleGalleryImages(gallery, images).length,
          totalSelected: selection.length,
          url: clientGalleryUrl(env, gallery.slug),
          updatedAt: gallery.updatedAt || null,
        });
      }
      for (const gallery of await listVisitedSharedGalleries(env, session.email)) {
        const images = await readKvJson(env, privateGalleryImagesKey(gallery.id), []);
        items.push({
          id: gallery.id,
          slug: gallery.slug,
          title: gallery.title,
          subtitle: gallery.subtitle || "",
          accessMode: "link",
          status: "final",
          coverUrl: gallery.coverUrl || images[0]?.url || null,
          totalImages: images.length,
          totalSelected: 0,
          url: sharedGalleryUrl(env, gallery.shareToken),
          updatedAt: gallery.updatedAt || null,
        });
      }

      return json({ galleries: items }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery" && request.method === "GET") {
      const slug = slugify(url.searchParams.get("slug") || "");
      const cursor = Math.max(0, Number(url.searchParams.get("cursor") || 0));
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 60), 1), 120);
      const gallery = await getPrivateGalleryBySlug(env, slug);

      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;

      const images = sortImagesByFilename(visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), [])));
      const selection = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      const canDownload = gallery.status === "final" || gallery.allowDownload === true;
      const hidden = galleryHiddenFromClient(gallery);
      const page = hidden ? [] : images.slice(cursor, cursor + limit).map((image) => {
        const item = thumbnailImage(image);
        if (canDownload) item.downloadUrl = cloudinaryAttachmentUrl(image.url);
        return item;
      });

      if (cursor === 0 && !access.preview && !url.searchParams.has("summary")) {
        ctx.waitUntil(appendPrivateGalleryEvent(env, request, gallery.id, "cliente_abriu_galeria", { slug }, access.client));
      }

      return json({
        gallery: {
          ...publicPrivateGallery(gallery, images, selection), ...(hidden ? { coverUrl: null } : {}),
          adminPreview: Boolean(access.preview), selectionOwnerId: gallery.clientId || access.client.email,
        },
        images: page,
        paging: {
          cursor,
          limit,
          total: hidden ? 0 : images.length,
          nextCursor: !hidden && cursor + page.length < images.length ? cursor + page.length : null,
        },
      }, 200, { "Cache-Control": "no-store" });
    }

    if (["/client-gallery/favorite", "/client-gallery/favorites"].includes(url.pathname) && request.method === "POST") {
      const body = await readJson(request);
      const slug = slugify(body.slug || "");
      const publicId = sanitizePublicId(body.publicId || body.public_id || "");
      const selected = body.selected !== false;
      const gallery = await getPrivateGalleryBySlug(env, slug);

      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status === "final") return errorJson("A seleção desta galeria já foi encerrada.", 409);
      if (galleryHiddenFromClient(gallery)) return errorJson("As fotos desta galeria estão em edição. Fale com o fotógrafo para alterar a seleção.", 409);
      const changes = url.pathname.endsWith("/favorites") ? body.changes : [{ publicId, selected }];
      if (!Array.isArray(changes) || !changes.length || changes.length > 100) return errorJson("Seleção inválida.", 400);
      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const allowedIds = new Set(images.map(image => image.public_id));
      if (changes.some(change => !change || !allowedIds.has(change.publicId) || typeof change.selected !== "boolean") || new Set(changes.map(change => change.publicId)).size !== changes.length) {
        return errorJson("Foto não pertence a esta galeria ou seleção inválida.", 400, { invalidPublicIds: changes.filter(change => change && !allowedIds.has(change.publicId)).map(change => change.publicId) });
      }

      const limit = Number(gallery.selectionLimit || 0);
      const current = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      const lockedSelection = await ensureCompletedSelectionBaseline(env, gallery, images, current);
      const beforeSelection = uniquePublicIds(current);

      const next = await changeGalleryFavorites(env, gallery.id, changes);
      if (!next) return errorJson("Há um pagamento em andamento. Conclua ou cancele a cobrança antes de alterar as fotos.", 409);
      const diff = selectionDiff(beforeSelection, next);
      const lockedDiff = selectionDiff(lockedSelection, next);
      ctx.waitUntil(appendPrivateGalleryEvent(env, request, gallery.id, selected ? "favoritar_foto" : "remover_favorito", {
        publicId,
        wasSelectionCompleted: Boolean(gallery.selectionCompletedAt),
        wasConfirmedBefore: lockedSelection.includes(publicId),
        beforeSelectedPublicIds: beforeSelection,
        afterSelectedPublicIds: next,
        addedPublicIds: diff.addedPublicIds,
        removedPublicIds: diff.removedPublicIds,
        addedSinceLastConfirmation: lockedDiff.addedPublicIds,
        removedSinceLastConfirmation: lockedDiff.removedPublicIds,
      }, access.client));

      return json({
        ok: true,
        selectedPublicIds: next,
        totalSelected: next.length,
        limit,
        pricing: calculateSelectionPricing(gallery, images, next, lockedSelection),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery/select-all" && request.method === "POST") {
      const body = await readJson(request);
      const slug = slugify(body.slug || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);

      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status === "final") return errorJson("A seleção desta galeria já foi encerrada.", 409);
      if (galleryHiddenFromClient(gallery)) return errorJson("As fotos desta galeria estão em edição. Fale com o fotógrafo para alterar a seleção.", 409);

      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const current = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      const lockedSelection = await ensureCompletedSelectionBaseline(env, gallery, images, current);
      const ids = images.map((image) => image.public_id).filter(Boolean);
      const next = ids.length ? await changeGalleryFavorites(env, gallery.id, ids.map(publicId => ({ publicId, selected: true }))) : [];
      if (!next) return errorJson("Há um pagamento em andamento. Conclua ou cancele a cobrança antes de alterar as fotos.", 409);
      await appendPrivateGalleryEvent(env, request, gallery.id, "selecionar_todas", {
        totalSelected: next.length,
      }, access.client);

      return json({
        ok: true,
        selectedPublicIds: next,
        totalSelected: next.length,
        limit: Number(gallery.selectionLimit || 0),
        pricing: calculateSelectionPricing(gallery, images, next, lockedSelection),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery/complete" && request.method === "POST") {
      const body = await readJson(request);
      const slug = slugify(body.slug || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status === "final") return errorJson("A seleção desta galeria já foi encerrada.", 409);
      if (await galleryPaymentPending(env, gallery.id)) {
        return errorJson("Há um pagamento em andamento. Aguarde a confirmação antes de concluir a seleção.", 409);
      }

      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const selection = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      const lockedSelection = await ensureCompletedSelectionBaseline(env, gallery, images, selection);
      const hasSelectionChanges = lockedSelection.length > 0 && selectionChanged(lockedSelection, selection);
      if (gallery.selectionCompletedAt && !hasSelectionChanges) {
        return json({ ok: true, alreadyCompleted: true, totalSelected: selection.length }, 200, { "Cache-Control": "no-store" });
      }

      const pricing = calculateSelectionPricing(gallery, images, selection, lockedSelection);

      if (pricing.needsMoreIncludedPhotos) {
        return errorJson(`Selecione pelo menos ${pricing.includedPhotos} fotos para concluir.`, 409, { pricing });
      }

      if (pricing.requiresPayment) {
        return errorJson("Pagamento necessário para concluir fotos extras.", 402, { pricing, paymentRequired: true });
      }

      const completed = await completePrivateGallerySelection(env, request, gallery, access.linkedClient || access.client, images, selection, null);

      return json({
        ok: true,
        totalSelected: selection.length,
        gallery: publicPrivateGallery(completed.gallery, images, selection),
        pricing: completed.pricing,
        emailQueued: completed.emailQueued,
        emailError: completed.emailError,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery/payment/create" && request.method === "POST") {
      const body = await readJson(request);
      const slug = slugify(body.slug || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status === "final") return errorJson("A seleção desta galeria já foi encerrada.", 409);
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const selection = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      const lockedSelection = await ensureCompletedSelectionBaseline(env, gallery, images, selection);
      const hasSelectionChanges = lockedSelection.length > 0 && selectionChanged(lockedSelection, selection);
      const pricing = calculateSelectionPricing(gallery, images, selection, lockedSelection);

      if (pricing.needsMoreIncludedPhotos) {
        return errorJson(`Selecione pelo menos ${pricing.includedPhotos} fotos para concluir.`, 409, { pricing });
      }
      if (gallery.selectionCompletedAt && !hasSelectionChanges) {
        return json({ ok: true, alreadyCompleted: true, paymentRequired: false, pricing }, 200, { "Cache-Control": "no-store" });
      }
      if (!pricing.requiresPayment) {
        return json({ ok: true, paymentRequired: false, pricing }, 200, { "Cache-Control": "no-store" });
      }
      if (!access.linkedClient) return errorJson("Cliente da galeria não encontrado.", 409);
      const environment = asaasEnvironmentForClient(access.linkedClient);
      try { asaasApiConfig(env, environment); }
      catch { return errorJson("Pagamento Asaas temporariamente indisponível.", 503); }
      if (!env.GALLERY_DB) return errorJson("Pagamento indisponível: banco transacional não configurado.", 503);
      if (pricing.totalCents < 500) {
        return errorJson("O Asaas exige valor mínimo de R$ 5,00 por cobrança.", 400, { pricing });
      }

      const scope = `gallery:${gallery.id}`;
      const intent = await readAsaasIntent(env, scope);
      const latestId = await readKvJson(env, privateGalleryLatestPaymentKey(gallery.id), null);
      let latest = latestId ? await readKvJson(env, privateGalleryPaymentKey(latestId), null) : null;
      if (["creating", "pending"].includes(intent?.status)) {
        const inFlight = await readKvJson(env, privateGalleryPaymentKey(intent.paymentId), null) || intent.payment;
        if (!inFlight) return errorJson("Cobrança anterior precisa de conferência. Entre em contato.", 409);
        if (inFlight.environment !== environment) return errorJson("Ambiente da cobrança anterior incompatível.", 409);
        if (intent.status === "creating" || !inFlight.ticketUrl) {
          try {
            latest = await recoverAsaasCharge(env, scope, inFlight,
              access.linkedClient || access.client, body.document, "gallery", gallery.id) || inFlight;
          } catch (err) {
            console.error("Asaas gallery recovery error:", err);
            return errorJson("Não foi possível conferir a cobrança anterior. Tente novamente mais tarde.", 503);
          }
        } else latest = inFlight;
      }
      if (latest?.status === "pending" && latest.amountCents === pricing.totalCents
        && JSON.stringify(latest.selectedPublicIds || []) === JSON.stringify([...new Set(selection)])) {
        return json({ ok: true, paymentRequired: true, pricing, payment: await publicPaymentWithPix(env, latest) }, 200, { "Cache-Control": "no-store" });
      }
      if (latest && ["pending", "creating", "approved"].includes(latest.status)) {
        return errorJson("Já existe cobrança para esta galeria. Conclua ou cancele o pagamento antes de mudar a seleção.", 409);
      }

      const now = Date.now();
      const payment = {
        id: `pay_${randomToken(12)}`,
        provider: "asaas",
        environment,
        status: "pending",
        galleryId: gallery.id,
        gallerySlug: gallery.slug,
        clientEmail: normalizeEmail(access.linkedClient?.email || access.client?.email || ""),
        clientName: access.linkedClient?.name || access.client?.name || "Cliente",
        selectedPublicIds: [...new Set(selection)],
        pricing,
        amountCents: pricing.totalCents,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      };

      if (![11, 14].includes(String(body.document || access.linkedClient.document || "").replace(/\D/g, "").length)) {
        return errorJson("Informe o CPF ou CNPJ para pagar pelo Asaas.", 400);
      }
      payment.description = `Fotos extras · ${gallery.title || gallery.slug || "Galeria"}`;
      if (!await claimAsaasIntent(env, scope, payment)) {
        return errorJson("Já existe cobrança para esta galeria. Aguarde a atualização do pagamento.", 409);
      }
      const selectionAfterClaim = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      if (JSON.stringify(uniquePublicIds(selectionAfterClaim)) !== JSON.stringify(payment.selectedPublicIds)) {
        await setAsaasIntentStatus(env, scope, payment.id, "rejected");
        return errorJson("A seleção mudou durante a criação do pagamento. Confira as fotos e tente novamente.", 409);
      }
      await writeKvJson(env, privateGalleryPaymentKey(payment.id), { ...payment, status: "creating" });
      try {
        const charge = await createAsaasCharge(env, payment, access.linkedClient, body.document, "PIX");
        await rememberClientDocument(env, access.linkedClient?.id || gallery.clientId, body.document);
        const saved = { ...payment, ...charge, status: "pending" };
        await writeKvJson(env, privateGalleryPaymentKey(payment.id), saved);
        await writeKvJson(env, asaasPaymentKey(charge.providerPaymentId, environment), { kind: "gallery", id: payment.id });
        await writeKvJson(env, privateGalleryLatestPaymentKey(gallery.id), payment.id);
        await setAsaasIntentStatus(env, scope, payment.id, "pending");
        await appendPrivateGalleryEvent(env, request, gallery.id, "pagamento_criado", {
          paymentId: payment.id, providerPaymentId: charge.providerPaymentId, pricing,
        }, access.client);
        return json({ ok: true, paymentRequired: true, pricing, payment: await publicPaymentWithPix(env, saved) }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        console.error("Asaas gallery charge error:", err);
        await rejectFailedAsaasCreation(env, scope, payment, privateGalleryPaymentKey(payment.id), err);
        return errorJson(err.message || "Não foi possível gerar o pagamento.", 502);
      }
    }

    if (url.pathname === "/client-gallery/payment/current" && request.method === "GET") {
      const slug = slugify(url.searchParams.get("slug") || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (access.preview) return json({ ok: true, payment: null }, 200, { "Cache-Control": "no-store" });

      const payment = await getCurrentGalleryPayment(env, gallery.id);
      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const selection = await readKvJson(env, privateGallerySelectionKey(gallery.id), []);
      const visible = payment && ["creating", "pending", "approved"].includes(payment.status) ? payment : null;
      return json({
        ok: true,
        // Only the open payment window needs the QR Code; page loads skip the Asaas request.
        payment: visible && (url.searchParams.get("qr") === "1" ? await publicPaymentWithPix(env, visible) : publicPayment(visible)),
        pricing: calculateSelectionPricing(gallery, images, selection),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery/payment/method" && request.method === "POST") {
      const body = await readJson(request);
      const gallery = await getPrivateGalleryBySlug(env, slugify(body.slug || ""));
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      const method = String(body.method || "");
      try {
        const payment = await changeGalleryPaymentMethod(env, gallery, String(body.paymentId || "").trim(), method);
        return json({ ok: true, payment: await publicPaymentWithPix(env, payment) }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        if ([400, 409, 503].includes(err.status) && !String(err.message).startsWith("Asaas ")) {
          return errorJson(err.message, err.status);
        }
        console.error("Gallery payment method error:", err);
        return errorJson(method === "pix"
          ? "Pix indisponível no momento. Pague com cartão ou tente novamente mais tarde."
          : "Não foi possível abrir o pagamento com cartão. Tente novamente.", 502);
      }
    }

    if (url.pathname === "/client-gallery/payment/cancel" && request.method === "POST") {
      const body = await readJson(request);
      const gallery = await getPrivateGalleryBySlug(env, slugify(body.slug || ""));
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      const paymentId = String(body.paymentId || "").trim();
      if (!paymentId) return errorJson("Selecione a cobrança que deseja cancelar.", 400);
      try {
        const payment = await cancelGalleryPayment(env, request, gallery, paymentId, access.client);
        return json({ ok: true, payment: publicPayment(payment) }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        if (!err.status || err.status >= 500) console.error("Client gallery cancellation error:", err);
        return errorJson(err.message || "Não foi possível cancelar a cobrança.", err.status || 502);
      }
    }

    if (url.pathname === "/client-gallery/payment/status" && request.method === "GET") {
      const paymentId = String(url.searchParams.get("id") || "").trim();
      if (!paymentId) return errorJson("Pagamento inválido.", 400);
      const payment = await readKvJson(env, privateGalleryPaymentKey(paymentId), null);
      if (!payment) return errorJson("Pagamento não encontrado.", 404);

      const gallery = await readKvJson(env, privateGalleryKey(payment.galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;

      let currentPayment = payment;
      if (payment.providerPaymentId && payment.status === "pending") {
        try {
          const result = payment.provider === "asaas"
            ? await reconcileAsaasPayment(env, request, payment.providerPaymentId, payment.environment)
            : {};
          if (result.payment) currentPayment = result.payment;
        } catch (err) {
          console.error("Payment status check failed:", err);
        }
      }

      return json({
        ok: true,
        payment: publicPayment(currentPayment),
        completed: currentPayment.status === "approved" && Boolean(currentPayment.selectionCompletedAt),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery/download" && request.method === "GET") {
      const slug = slugify(url.searchParams.get("slug") || "");
      const publicId = sanitizePublicId(url.searchParams.get("publicId") || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status !== "final" && gallery.allowDownload !== true) {
        return errorJson("Download ainda não liberado.", 403);
      }

      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const image = images.find((item) => item.public_id === publicId);
      if (!image) return errorJson("Foto não encontrada.", 404);
      ctx.waitUntil(appendPrivateGalleryEvent(env, request, gallery.id, "cliente_baixou_foto", { publicId }, access.client));

      return Response.redirect(cloudinaryAttachmentUrl(image.url), 302);
    }

    if (url.pathname === "/client-gallery/download-all" && request.method === "GET") {
      const slug = slugify(url.searchParams.get("slug") || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status !== "final" && gallery.allowDownload !== true) {
        return errorJson("Download ainda não liberado.", 403);
      }

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const images = visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), []));
      const publicIds = images.map((image) => image.public_id).filter(Boolean);
      if (!publicIds.length) return errorJson("Nenhuma foto liberada para download.", 404);

      const archiveName = sanitizeDownloadName(`${gallery.slug || gallery.title || "galeria"}-fotos`);
      const archiveRes = await generateCloudinaryArchive(cloudName, apiKey, apiSecret, publicIds, archiveName);
      if (!archiveRes.ok) {
        const text = await archiveRes.text();
        return errorJson("Não foi possível gerar o ZIP das fotos.", 502, {
          detail: text,
        });
      }

      ctx.waitUntil(appendPrivateGalleryEvent(env, request, gallery.id, "cliente_baixou_todas", {
        totalImages: publicIds.length,
      }, access.client));

      return new Response(archiveRes.body, {
        status: 200,
        headers: {
          ...corsHeaders(),
          "Content-Type": archiveRes.headers.get("Content-Type") || "application/zip",
          "Content-Disposition": `attachment; filename="${archiveName}.zip"`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/client-gallery/download-list" && request.method === "GET") {
      const slug = slugify(url.searchParams.get("slug") || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status !== "final" && gallery.allowDownload !== true) {
        return errorJson("Download ainda não liberado.", 403);
      }

      const images = sortImagesByFilename(visibleGalleryImages(gallery, await readKvJson(env, privateGalleryImagesKey(gallery.id), [])));
      await appendPrivateGalleryEvent(env, request, gallery.id, "cliente_baixou_todas", {
        totalImages: images.length,
      }, access.client);

      return json({
        images: images.map((image) => ({
          public_id: image.public_id,
          filename: image.filename || image.display_name || image.public_id,
          downloadUrl: cloudinaryAttachmentUrl(image.url),
        })),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/client-gallery/download-event" && request.method === "POST") {
      const body = await readJson(request);
      const slug = slugify(body.slug || "");
      const publicId = sanitizePublicId(body.publicId || body.public_id || "");
      const gallery = await getPrivateGalleryBySlug(env, slug);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const access = await requireClientGalleryAccess(request, env, gallery);
      if (access.error) return access.error;
      if (gallery.status !== "final" && gallery.allowDownload !== true) {
        return errorJson("Download ainda não liberado.", 403);
      }
      await appendPrivateGalleryEvent(env, request, gallery.id, "cliente_baixou_foto", { publicId }, access.client);
      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    // ── AUTH ────────────────────────────────────────────────────

    if (url.pathname === "/auth/login" && request.method === "POST") {
      const body = await readJson(request);
      const email = normalizeEmail(body.email || "");
      const password = String(body.password || "");

      if (!email || !password) return errorJson("E-mail e senha são obrigatórios.", 400);
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const { user, response } = await guardedLogin(env, request, "admin", email, body,
        () => validateAdminLogin(env, email, password),
        () => notifyAdminAccountLocked(env, request, email));
      if (response) return response;

      const device = await verifyAdminLoginDevice(env, request, user, cleanDeviceId(body.deviceId));
      if (device.response) return device.response;

      const session = await createSession(env, user);
      const notified = await recordAdminLogin(env, user, device);
      await appendAuditLog(env, request, user, "login", "auth", {
        email: user.email,
        ...(device.verified ? { novoDispositivo: true, avisoEnviado: notified, location: describeLocation(device.ctx) } : {}),
      });
      return json(session);
    }

    if (url.pathname === "/auth/device/approval" && request.method === "GET") {
      const found = await readAdminDeviceApproval(env, url.searchParams.get("token"));
      if (!found) return errorJson("Link inválido, expirado ou já usado. Tente entrar de novo para receber outro.", 400);
      return json({ approval: publicDeviceApproval(found.approval) }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/auth/device/approve" && request.method === "POST") {
      const body = await readJson(request);
      const found = await readAdminDeviceApproval(env, body.token);
      if (!found) return errorJson("Link inválido, expirado ou já usado. Tente entrar de novo para receber outro.", 400);
      if (await isBlockedByAdmin(env, "admin", found.approval.email)) return errorJson("Conta bloqueada pelo administrador.", 423);
      const action = String(body.action || "approve");
      if (action === "deny") {
        await writeSecurityRecord(env, adminDeviceApprovalKey(found.tokenHash), { ...found.approval, usedAt: new Date().toISOString(), result: "denied" });
        await appendAuditLog(env, request, { email: found.approval.email }, "recusar_dispositivo", "auth", {
          email: found.approval.email, device: describeUserAgent(found.approval.userAgent), location: describeLocation(found.approval),
        });
        return json({ ok: true, denied: true });
      }
      await approveAdminDevice(env, request, found.tokenHash, found.approval);
      const deviceId = cleanDeviceId(body.deviceId);
      const sameDevice = Boolean(deviceId) && await sha256Hex(`admin-device:${deviceId}`) === found.approval.deviceHash;
      return json({ ok: true, sameDevice, approval: publicDeviceApproval(found.approval) });
    }

    if (url.pathname === "/auth/me" && request.method === "GET") {
      const token = getAdminToken(request);
      if (env.ADMIN_KEY && token === env.ADMIN_KEY) {
        return json({ user: { email: adminEmail(env), name: env.ADMIN_NAME || "Marcel Conde", role: "admin" } });
      }

      const session = await getSession(env, token);
      if (!session) return errorJson("Unauthorized", 401);

      return json({ user: publicUser(session) });
    }

    if (url.pathname === "/auth/logout" && request.method === "POST") {
      const token = getAdminToken(request);
      const user = await getCurrentAdmin(request, env);
      if (user) await appendAuditLog(env, request, user, "logout", "auth", { email: user.email });
      if (token && env.LIKES_KV) await env.LIKES_KV.delete(`admin_session:${token}`);
      return json({ ok: true });
    }

    if (url.pathname === "/auth/forgot" && request.method === "POST") {
      const body = await readJson(request);
      const email = normalizeEmail(body.email || "");
      const user = await getAdminUser(env, email);

      // Resposta neutra para não revelar se o e-mail existe.
      if (email && (user || email === adminEmail(env)) && env.LIKES_KV && !await isBlockedByAdmin(env, "admin", email)) {
        const token = randomToken(36);
        await env.LIKES_KV.put(
          `admin_reset:${token}`,
          JSON.stringify({
            email,
            createdAt: new Date().toISOString(),
            expiresAt: Date.now() + 1000 * 60 * 60,
          }),
          { expirationTtl: 60 * 60 }
        );

        try {
          const resend = await sendResetEmail(env, request, email, token);
          await appendAuditLog(env, request, user || { email, name: email, role: "admin" }, "solicitar_reset", "auth", { email });
          return json({ ok: true, emailQueued: true, resendId: resend?.id || null });
        } catch (err) {
          console.error("Reset email error:", err);
          return errorJson("Falha ao enviar e-mail pelo Resend.", 502, {
            detail: String(err?.message || err || "unknown"),
          });
        }
      }

      return json({ ok: true, emailQueued: false });
    }

    if (url.pathname === "/auth/reset" && request.method === "POST") {
      try {
        const body = await readJson(request);
        const token = String(body.token || "").trim();
        const password = String(body.password || "");

        if (!token || password.length < 6) return errorJson("Token ou senha inválidos.", 400);
        if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

        const reset = await env.LIKES_KV.get(`admin_reset:${token}`, "json");
        if (!reset || !reset.email || Number(reset.expiresAt || 0) < Date.now()) {
          return errorJson("Token inválido ou expirado.", 400);
        }
        if (await isBlockedByAdmin(env, "admin", reset.email)) return errorJson("Conta bloqueada pelo administrador.", 423);

        const existing = await getAdminUser(env, reset.email);
        const user = await saveUserPassword(env, reset.email, password, {
          name: existing?.name || (reset.email === adminEmail(env) ? env.ADMIN_NAME || "Marcel Conde" : reset.email),
          role: existing?.role || (reset.email === adminEmail(env) ? "admin" : "editor"),
        });
        await env.LIKES_KV.delete(`admin_reset:${token}`);
        await appendAuditLog(env, request, user, "redefinir_senha", "auth", { email: user.email });
        return json({ ok: true });
      } catch (err) {
        console.error("Reset password error:", err);
        return errorJson("Falha ao redefinir senha.", 500, {
          detail: String(err?.message || err || "unknown"),
        });
      }
    }

    if (url.pathname === "/auth/invite" && request.method === "GET") {
      const token = String(url.searchParams.get("token") || "").trim();
      if (!token || !env.LIKES_KV) return errorJson("Convite inválido.", 400);

      const invite = await env.LIKES_KV.get(`admin_invite:${token}`, "json");
      if (!invite || invite.usedAt || Number(invite.expiresAt || 0) < Date.now()) {
        return errorJson("Convite inválido ou expirado.", 400);
      }

      return json({
        email: invite.email,
        role: normalizeRole(invite.role),
      });
    }

    if (url.pathname === "/auth/invite/accept" && request.method === "POST") {
      const body = await readJson(request);
      const token = String(body.token || "").trim();
      const password = String(body.password || "");
      const name = cleanDisplayName(body.name || "");

      if (!token || password.length < 6) return errorJson("Token ou senha inválidos.", 400);
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const invite = await env.LIKES_KV.get(`admin_invite:${token}`, "json");
      if (!invite || invite.usedAt || Number(invite.expiresAt || 0) < Date.now()) {
        return errorJson("Convite inválido ou expirado.", 400);
      }

      const existing = await getAdminUser(env, invite.email);
      if (existing?.passwordHash) return errorJson("Este e-mail já possui acesso.", 409);

      const user = await saveUserPassword(env, invite.email, password, {
        name: name || invite.email,
        role: normalizeRole(invite.role),
      });

      invite.usedAt = new Date().toISOString();
      await writeKvJson(env, `admin_invite:${token}`, invite);
      await appendAuditLog(env, request, user, "aceitar_convite", "users", { email: user.email });

      return json({ ok: true, user: publicUser(user) }, 201);
    }

    // ── ADMIN ───────────────────────────────────────────────────

    if (url.pathname === "/admin/me" && request.method === "GET") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      return json({
        ok: true,
        service: "marcel-admin",
        user: publicUser(user),
        time: new Date().toISOString(),
      });
    }

    if (url.pathname === "/private/clients" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const clients = await listPrivateClients(env);
      const enrichedClients = await Promise.all(clients.map(async (client) => ({
        ...client,
        access: await getClientAccessSummary(env, client.email),
      })));
      return json({ clients: enrichedClients }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/clients" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      let client;
      try {
        client = await savePrivateClient(env, body);
      } catch (err) {
        return errorJson(err.message || "Erro ao salvar cliente.", err.status || 500);
      }
      const access = await getClientAccessSummary(env, client.email);
      await appendAuditLog(env, request, user, body.id ? "editar_cliente_privado" : "criar_cliente_privado", "private_clients", { clientId: client.id, email: client.email });
      return json({ client, access, temporaryPassword: "" }, body.id ? 200 : 201, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/client/access" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      const clientId = String(body.clientId || body.id || "").trim();
      const action = String(body.action || "").trim();
      const client = await readKvJson(env, privateClientKey(clientId), null);
      if (!client) return errorJson("Cliente não encontrado.", 404);
      if (!client.email) return errorJson("Cadastre o e-mail do cliente antes de gerar o acesso.", 400);

      if (action === "temporary_password") {
        const issued = await issueClientTemporaryPassword(env, client);
        let emailResult = null;
        let emailError = "";
        try {
          emailResult = await sendClientTemporaryPasswordEmail(env, client.email, client, issued.temporaryPassword);
        } catch (err) {
          emailError = String(err?.message || err || "Erro ao enviar e-mail");
          console.error("Client temporary password email error:", err);
        }
        await appendAuditLog(env, request, user, "gerar_senha_temporaria_cliente", "private_clients", {
          clientId: client.id,
          email: client.email,
          emailQueued: Boolean(emailResult),
          emailError,
        });
        return json({
          ok: true,
          access: issued.access,
          temporaryPassword: issued.temporaryPassword,
          emailQueued: Boolean(emailResult),
          emailError,
        }, 200, { "Cache-Control": "no-store" });
      }

      if (action === "password_reset") {
        const storedUser = await getClientUser(env, client.email);
        if (!storedUser?.passwordHash) return errorJson("Este cliente ainda não possui uma senha. Gere um acesso temporário primeiro.", 409);
        const { token } = await createClientPasswordReset(env, client, user.email || "admin");
        let emailResult = null;
        let emailError = "";
        try {
          emailResult = await sendClientPasswordResetEmail(env, client.email, client, token);
        } catch (err) {
          emailError = String(err?.message || err || "Erro ao enviar e-mail");
          console.error("Admin client reset email error:", err);
        }
        await appendAuditLog(env, request, user, "enviar_reset_senha_cliente", "private_clients", {
          clientId: client.id,
          email: client.email,
          emailQueued: Boolean(emailResult),
          emailError,
        });
        return json({
          ok: true,
          emailQueued: Boolean(emailResult),
          emailError,
        }, 200, { "Cache-Control": "no-store" });
      }

      if (action === "block" || action === "unblock") {
        if (action === "block") await setAdminLoginBlock(env, "client", client.email, user);
        else await clearLoginGuard(env, "client", client.email, { force: true });
        await appendAuditLog(env, request, user, action === "block" ? "bloquear_acesso_cliente" : "desbloquear_acesso_cliente", "private_clients", {
          clientId: client.id,
          email: client.email,
        });
        return json({ ok: true, access: await getClientAccessSummary(env, client.email) }, 200, { "Cache-Control": "no-store" });
      }

      return errorJson("Ação de acesso inválida.", 400);
    }

    if (url.pathname === "/private/client/delete" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      try {
        const client = await deletePrivateClient(env, body.id || body.clientId, { confirmName: body.confirmName });
        if (!client) return errorJson("Cliente não encontrado.", 404);

        await appendAuditLog(env, request, user, "excluir_cliente_privado", "private_clients", {
          clientId: client.id,
          email: client.email,
        });

        return json({ ok: true, clientId: client.id }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return errorJson(err.message || "Erro ao apagar cliente.", err.status || 500, {
          linkedGalleries: err.linkedGalleries || undefined,
          linkedQuotes: err.linkedQuotes || undefined,
        });
      }
    }

    if (url.pathname === "/private/quotes" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const [quotes, clients] = await Promise.all([listPrivateQuotes(env), listPrivateClients(env)]);
      return json({
        quotes: quotes.map((quote) => ({ ...publicQuote(quote), internalNotes: quote.internalNotes || "" })),
        clients,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/quotes" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      try {
        const quote = await savePrivateQuote(env, body);
        await appendAuditLog(env, request, user, body.id ? "editar_orcamento" : "criar_orcamento", "private_quotes", {
          quoteId: quote.id,
          number: quote.number,
          clientId: quote.clientId,
        });
        await appendPrivateQuoteEvent(env, request, quote.id, body.id ? "admin_editou_orcamento" : "admin_criou_orcamento", {}, user);
        return json({ quote: { ...publicQuote(quote), internalNotes: quote.internalNotes || "" } }, body.id ? 200 : 201, { "Cache-Control": "no-store" });
      } catch (err) {
        return errorJson(err.message || "Erro ao salvar orçamento.", err.status || 500);
      }
    }

    if (url.pathname === "/private/quote" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const id = String(url.searchParams.get("id") || "").trim();
      const quote = await readKvJson(env, privateQuoteKey(id), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const [client, events] = await Promise.all([
        quote.clientId ? readKvJson(env, privateClientKey(quote.clientId), null) : null,
        readKvJson(env, privateQuoteEventsKey(id), []),
      ]);
      return json({
        quote: { ...publicQuote(quote), internalNotes: quote.internalNotes || "", acceptanceEmails: quote.acceptanceEmails || null },
        client,
        events: events.slice(0, 160),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/quote/delete" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      try {
        const quote = await deletePrivateQuote(env, body.id || body.quoteId);
        if (!quote) return errorJson("Orçamento não encontrado.", 404);
        await appendAuditLog(env, request, user, "excluir_orcamento", "private_quotes", { quoteId: quote.id, number: quote.number });
        return json({ ok: true, quoteId: quote.id }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return errorJson(err.message || "Erro ao apagar orçamento.", err.status || 500);
      }
    }

    if (url.pathname === "/private/quote/publish" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      const id = String(body.id || body.quoteId || "").trim();
      const quote = await readKvJson(env, privateQuoteKey(id), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      if (quote.status === "pending_payment" || (quote.status === "accepted" && !(await isTestQuote(env, quote)))) return errorJson("Este orçamento já foi aceito ou aguarda pagamento e não pode ser republicado.", 409);
      const client = quote.clientId ? await readKvJson(env, privateClientKey(quote.clientId), null) : null;
      if (!client?.email) return errorJson("Vincule um cliente com e-mail antes de publicar.", 400);
      if (!normalizeQuoteItems(quote.items || []).length) return errorJson("Adicione ao menos um item ao orçamento.", 400);
      if (!normalizeQuoteClauses(quote.clauses || []).length) return errorJson("Adicione as cláusulas do contrato.", 400);

      const now = new Date().toISOString();
      quote.version = Number(quote.version || 0) + 1;
      quote.status = "published";
      quote.publishedAt = now;
      quote.viewedAt = null;
      quote.acceptedAt = null;
      quote.acceptance = null;
      quote.publishedSnapshot = quotePublishedSnapshot(env, quote, client);
      quote.publishedHash = await sha256Hex(JSON.stringify(quote.publishedSnapshot));
      quote.updatedAt = now;
      // A new publication restarts the reminder countdown.
      quote.reminderSentAt = null;
      quote.reminderCount = 0;
      quote.reminderAttempts = 0;
      quote.reminderError = null;
      await writeKvJson(env, privateQuoteKey(quote.id), quote);

      // sendEmail:false republishes without the "orçamento pronto" e-mail
      // (e.g. to follow it with a reminder instead of a second announcement).
      const sendEmail = body.sendEmail !== false;
      const existingClientUser = await getClientUser(env, client.email);
      const hasClientPassword = hasPermanentClientAccess(existingClientUser);
      const firstAccess = !hasClientPassword;
      let accessUrl = clientQuoteLoginUrl(env, quote.id);
      let inviteUrl = "";
      let emailResult = null;
      let emailError = "";
      if (sendEmail) try {
        if (firstAccess) {
          const invite = await createClientContentInvite(env, "quote", client.id, quote.id);
          accessUrl = invite.url;
          inviteUrl = invite.url;
        }
        emailResult = await sendQuotePublishedEmail(
          env,
          client.email,
          quote,
          client,
          accessUrl,
          firstAccess,
        );
      } catch (err) {
        emailError = String(err?.message || err || "Erro ao enviar e-mail");
        console.error("Quote publish email error:", err);
      }

      if (sendEmail) {
        quote.lastEmailAt = new Date().toISOString();
        quote.lastEmailQueued = Boolean(emailResult);
        quote.lastEmailError = emailError;
        await writeKvJson(env, privateQuoteKey(quote.id), quote);
      }
      await appendAuditLog(env, request, user, "publicar_orcamento", "private_quotes", {
        quoteId: quote.id,
        number: quote.number,
        version: quote.version,
        email: client.email,
        firstAccess,
        emailQueued: Boolean(emailResult),
        emailError,
      });
      await appendPrivateQuoteEvent(env, request, quote.id, "admin_publicou_orcamento", {
        version: quote.version,
        publishedHash: quote.publishedHash,
        email: client.email,
        firstAccess,
        emailSent: sendEmail,
        emailQueued: Boolean(emailResult),
        emailError,
      }, user);

      return json({
        ok: true,
        quote: { ...publicQuote(quote), internalNotes: quote.internalNotes || "" },
        clientUrl: clientQuoteUrl(env, quote.id),
        inviteUrl,
        firstAccess,
        temporaryAccess: false,
        emailQueued: Boolean(emailResult),
        emailError,
        resendId: emailResult?.id || null,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/quote/reminder" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      try {
        const quote = await sendQuoteReminder(env, request, body.id || body.quoteId, { manual: true, actor: user });
        await appendAuditLog(env, request, user, "lembrete_orcamento", "private_quotes", { quoteId: quote.id, number: quote.number });
        return json({ ok: true, quote: { ...publicQuote(quote), internalNotes: quote.internalNotes || "" } }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        console.error("Quote reminder error:", err);
        return errorJson(err.message || "Não foi possível enviar o lembrete.", err.status || 502);
      }
    }

    if (url.pathname === "/private/settings" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      return json({
        settings: await readSiteSettings(env),
        limits: { quoteReminderMaxDays: QUOTE_REMINDER_MAX_DAYS, deliveryAlertMaxDays: DELIVERY_ALERT_MAX_DAYS },
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/dashboard" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const data = await loadDashboardData(env);
      return json({
        dashboard: buildDashboard({ ...data, cloudName: env.CLOUDINARY_CLOUD_NAME || "", now: Date.now() }),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/settings" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      const current = await readSiteSettings(env);
      const next = { ...current };
      if ("quoteReminderEnabled" in body) next.quoteReminderEnabled = body.quoteReminderEnabled === true;
      if ("quoteReminderDays" in body) {
        const days = Number(body.quoteReminderDays);
        if (!Number.isInteger(days) || days < 1 || days > QUOTE_REMINDER_MAX_DAYS) {
          return errorJson(`Informe um número inteiro de dias entre 1 e ${QUOTE_REMINDER_MAX_DAYS}.`, 400);
        }
        next.quoteReminderDays = days;
      }
      if ("deliveryAlertDays" in body) {
        const days = Number(body.deliveryAlertDays);
        if (!Number.isInteger(days) || days < 1 || days > DELIVERY_ALERT_MAX_DAYS) {
          return errorJson(`Informe um prazo de entrega entre 1 e ${DELIVERY_ALERT_MAX_DAYS} dias.`, 400);
        }
        next.deliveryAlertDays = days;
      }
      await writeKvJson(env, SITE_SETTINGS_KEY, { ...next, updatedAt: new Date().toISOString() });
      await appendAuditLog(env, request, user, "alterar_configuracoes", "site_settings", next);
      return json({ ok: true, settings: next }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/quote/pdf" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const id = String(url.searchParams.get("id") || "").trim();
      const quote = await readKvJson(env, privateQuoteKey(id), null);
      if (!quote) return errorJson("Orçamento não encontrado.", 404);
      const client = quote.clientId ? await readKvJson(env, privateClientKey(quote.clientId), null) : null;
      const bytes = buildQuotePdf(env, quote, client || {}, quote.acceptance || null);
      return new Response(bytes, {
        status: 200,
        headers: {
          ...corsHeaders(),
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${sanitizeDownloadName(quote.number || "orcamento")}.pdf"`,
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (url.pathname === "/private/gallery/preview" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      const gallery = await readKvJson(env, privateGalleryKey(String(body.galleryId || "")), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const token = `preview_${randomToken(36)}`;
      await writeKvJson(env, `gallery_preview:${token}`, {
        galleryId: gallery.id, email: user.email, expiresAt: Date.now() + 3600000,
      }, { expirationTtl: 3600 });
      const base = gallery.accessMode === "link" ? sharedGalleryUrl(env, gallery.shareToken) : clientGalleryUrl(env, gallery.slug);
      return json({ url: `${base}#preview=${encodeURIComponent(token)}` }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/galleries" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const [galleries, clients] = await Promise.all([listPrivateGalleries(env), listPrivateClients(env)]);
      return json({ galleries, clients }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/galleries" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      let gallery;
      try { gallery = await savePrivateGallery(env, body); }
      catch (err) { return errorJson(err.message || "Erro ao salvar galeria.", err.status || 500); }
      await appendAuditLog(env, request, user, body.id ? "editar_galeria_privada" : "criar_galeria_privada", "private_galleries", { galleryId: gallery.id, slug: gallery.slug });
      return json({ gallery }, body.id ? 200 : 201, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      const id = String(url.searchParams.get("id") || "").trim();
      if (!id) return errorJson("Missing id", 400);

      let gallery = await readKvJson(env, privateGalleryKey(id), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const [images, selection, events] = await Promise.all([
        readKvJson(env, privateGalleryImagesKey(id), []),
        readKvJson(env, privateGallerySelectionKey(id), []),
        readKvJson(env, privateGalleryEventsKey(id), []),
      ]);
      gallery = await repairPrivateGalleryProgress(env, gallery, await getPrivateGalleryLatestPayment(env, gallery.id), events);
      const payment = await getCurrentGalleryPayment(env, gallery.id);
      return json({ gallery, images, selection, events: events.slice(0, 120),
        payment: payment && ["creating", "pending"].includes(payment.status) ? publicPayment(payment) : null,
        ...(gallery.accessMode === "link"
          ? { shareUrl: sharedGalleryUrl(env, gallery.shareToken), visitors: await listShareVisitors(env, gallery.id) }
          : {}),
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/payment/cancel" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      const body = await readJson(request);
      const gallery = await readKvJson(env, privateGalleryKey(String(body.galleryId || "").trim()), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      const paymentId = String(body.paymentId || "").trim();
      if (!paymentId) return errorJson("Selecione a cobrança que deseja cancelar.", 400);
      try {
        const payment = await cancelGalleryPayment(env, request, gallery, paymentId, user);
        await appendAuditLog(env, request, user, "cancelar_cobranca_galeria", "private_galleries", {
          galleryId: gallery.id, paymentId: payment.id, providerPaymentId: payment.providerPaymentId,
        });
        return json({ ok: true, payment: publicPayment(payment) }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        if (!err.status || err.status >= 500) console.error("Admin gallery cancellation error:", err);
        return errorJson(err.message || "Não foi possível cancelar a cobrança.", err.status || 502);
      }
    }

    if (url.pathname === "/private/gallery/delete" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      try {
        const result = await deletePrivateGallery(env, body.id || body.galleryId);
        if (!result) return errorJson("Galeria não encontrada.", 404);

        await appendAuditLog(env, request, user, "excluir_galeria_privada", "private_galleries", {
          galleryId: result.gallery.id,
          slug: result.gallery.slug,
          deletedImages: result.deleted,
          failedImages: result.failed.length,
        });

        return json({
          ok: true,
          galleryId: result.gallery.id,
          deletedImages: result.deleted,
          failedImages: result.failed,
        }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return errorJson(err.message || "Erro ao apagar galeria.", err.status || 500);
      }
    }

    if (url.pathname === "/private/gallery/publish" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      if (!galleryId) return errorJson("Galeria inválida.", 400);
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      let gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);

      if (["selection", "editing", "final"].includes(body.status) && body.status !== gallery.status) {
        if (await galleryPaymentPending(env, galleryId)) {
          return errorJson("Há um pagamento em andamento nesta galeria. Aguarde a confirmação antes de alterar a etapa.", 409);
        }
        gallery = await savePrivateGallery(env, {
          id: gallery.id,
          status: body.status,
        });
      }

      if (gallery.accessMode === "link") {
        return errorJson("Galeria aberta por link não envia e-mail: copie o link e compartilhe.", 400);
      }
      const client = gallery.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
      if (!client?.email) {
        return errorJson("Vincule um cliente com e-mail antes de publicar a galeria.", 400);
      }

      const existingClientUser = await getClientUser(env, client.email);
      const hasClientPassword = hasPermanentClientAccess(existingClientUser);
      const firstAccess = !hasClientPassword;
      const finalDelivery = gallery.status === "final" || gallery.allowDownload === true;
      const emailType = finalDelivery ? "final_delivery" : firstAccess ? "first_access" : "login_access";
      let inviteUrl = "";
      let accessUrl = clientGalleryLoginUrl(env, gallery.slug || "");
      let resend = null;
      let emailError = "";

      try {
        let inviteToken = "";
        if (firstAccess) {
          const invite = await createClientContentInvite(env, "gallery", client.id, gallery.id);
          inviteToken = invite.token;
          inviteUrl = invite.url;
          accessUrl = invite.url;
        }
        if (emailType === "final_delivery") {
          resend = await sendClientFinalDeliveryEmail(env, client.email, gallery, client, accessUrl, firstAccess);
        } else if (emailType === "login_access") {
          resend = await sendClientGalleryLoginEmail(env, client.email, gallery, client);
        } else {
          resend = await sendClientGalleryInviteEmail(env, client.email, inviteToken, gallery, client);
        }
      } catch (err) {
        emailError = String(err?.message || err || "unknown");
        console.error("Client gallery email error:", err);
      }

      gallery.publishedAt = gallery.publishedAt || new Date().toISOString();
      if (emailType === "final_delivery") {
        gallery.lastDeliveryEmailAt = new Date().toISOString();
      } else if (emailType === "login_access") {
        gallery.lastAccessEmailAt = new Date().toISOString();
      } else {
        gallery.lastTemporaryAccessAt = new Date().toISOString();
      }
      gallery.updatedAt = new Date().toISOString();
      await writeKvJson(env, privateGalleryKey(gallery.id), gallery);
      // Entrega final enviada: o pedido de avaliação sai no dia seguinte, às 10h.
      if (emailType === "final_delivery" && resend && !emailError) {
        await scheduleReviewRequest(env, gallery, client).catch((err) => console.error("Review request schedule failed:", err));
      }

      await appendAuditLog(env, request, user, "publicar_galeria_cliente", "private_galleries", {
        galleryId: gallery.id,
        slug: gallery.slug,
        email: client.email,
        emailType,
        hasClientPassword,
        firstAccess,
        emailQueued: Boolean(resend),
        emailError,
      });
      await appendPrivateGalleryEvent(env, request, gallery.id, "admin_publicou_galeria", {
        email: client.email,
        emailType,
        hasClientPassword,
        firstAccess,
        emailQueued: Boolean(resend),
        emailError,
      }, user);

      return json({
        ok: true,
        gallery,
        emailType,
        hasClientPassword,
        firstAccess,
        temporaryAccess: false,
        inviteUrl,
        galleryUrl: clientGalleryUrl(env, gallery.slug),
        emailQueued: Boolean(resend),
        emailError,
        resendId: resend?.id || null,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/upload-signature" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      const displayName = cleanDisplayName(body.displayName || "");
      const phase = body.phase === "final" ? "final" : "selection";
      const gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);

      const timestamp = Math.round(Date.now() / 1000);
      const params = {
        asset_folder: `clientes/${gallery.slug || gallery.id}/${phase === "final" ? "finais" : "selecao"}`,
        display_name: displayName || "foto",
        timestamp,
        unique_filename: "true",
        overwrite: "false",
      };
      const signature = await signCloudinaryParams(params, apiSecret);
      ctx.waitUntil(appendAuditLog(env, request, user, "preparar_upload_galeria_privada", "private_galleries", { galleryId, phase, displayName }));

      return json({
        cloudName,
        apiKey,
        uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
        params,
        signature,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/watermark/upload-signature" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const displayName = cleanDisplayName(body.displayName || body.display_name || "marca-dagua");
      const timestamp = Math.round(Date.now() / 1000);
      const params = {
        asset_folder: "site/watermarks",
        display_name: displayName || "marca-dagua",
        timestamp,
        unique_filename: "true",
        overwrite: "false",
      };
      const signature = await signCloudinaryParams(params, apiSecret);
      await appendAuditLog(env, request, user, "preparar_upload_marca_dagua", "private_galleries", { displayName });

      return json({
        cloudName,
        apiKey,
        uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
        params,
        signature,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/register-image" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      const gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);

      const publicId = sanitizePublicId(body.public_id || body.publicId || "");
      const urlValue = String(body.url || body.secure_url || "").trim();
      if (!publicId || !urlValue) return errorJson("Foto inválida.", 400);

      const images = await readKvJson(env, privateGalleryImagesKey(galleryId), []);
      const image = {
        id: publicId,
        public_id: publicId,
        url: urlValue,
        display_name: cleanDisplayName(body.display_name || body.displayName || body.original_filename || "foto"),
        filename: cleanDisplayName(body.original_filename || body.filename || body.display_name || ""),
        width: body.width || null,
        height: body.height || null,
        format: body.format || "",
        phase: body.phase === "final" ? "final" : "selection",
        createdAt: new Date().toISOString(),
      };

      const next = [image, ...images.filter((item) => item.public_id !== publicId)];
      if (env.GALLERY_DB) {
        await env.GALLERY_DB.prepare(`UPDATE gallery_records SET value = (
          SELECT json_group_array(json(value)) FROM (
            SELECT ? AS value UNION ALL
            SELECT value FROM json_each(CASE WHEN gallery_records.value = 'null' THEN '[]' ELSE gallery_records.value END) WHERE json_extract(value, '$.public_id') != ?
          )
        ) WHERE key = ?`).bind(JSON.stringify(image), publicId, privateGalleryImagesKey(galleryId)).run();
      } else await writeKvJson(env, privateGalleryImagesKey(galleryId), next);

      if (body.useAsCover === true || !gallery.coverUrl) {
        gallery.coverUrl = image.url;
        gallery.coverPublicId = image.public_id;
        gallery.updatedAt = new Date().toISOString();
        if (env.GALLERY_DB) {
          await env.GALLERY_DB.prepare("UPDATE gallery_records SET value = json_set(value, '$.coverUrl', ?, '$.coverPublicId', ?, '$.updatedAt', ?) WHERE key = ?")
            .bind(gallery.coverUrl, gallery.coverPublicId, gallery.updatedAt, privateGalleryKey(galleryId)).run();
        } else await writeKvJson(env, privateGalleryKey(galleryId), gallery);
      }

      ctx.waitUntil(appendAuditLog(env, request, user, "registrar_foto_galeria_privada", "private_galleries", { galleryId, publicId }));
      ctx.waitUntil(appendPrivateGalleryEvent(env, request, galleryId, "admin_enviou_foto", { publicId }, user));

      return json({ image, gallery }, 201, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/delete-image" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      const publicId = sanitizePublicId(body.publicId || body.public_id || "");
      if (!galleryId || !publicId) return errorJson("Dados inválidos.", 400);

      const gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      if (await galleryPaymentPending(env, galleryId)) return errorJson("Há um pagamento em andamento nesta galeria. Aguarde antes de apagar fotos.", 409);

      await destroyCloudinaryImage(cloudName, apiKey, apiSecret, publicId);
      const images = await readKvJson(env, privateGalleryImagesKey(galleryId), []);
      await writeKvJson(env, privateGalleryImagesKey(galleryId), images.filter((image) => image.public_id !== publicId));
      const selection = await readKvJson(env, privateGallerySelectionKey(galleryId), []);
      await writeKvJson(env, privateGallerySelectionKey(galleryId), selection.filter((item) => item !== publicId));

      if (gallery.coverPublicId === publicId) {
        const remaining = images.filter((image) => image.public_id !== publicId);
        gallery.coverPublicId = remaining[0]?.public_id || "";
        gallery.coverUrl = remaining[0]?.url || "";
        gallery.updatedAt = new Date().toISOString();
        await writeKvJson(env, privateGalleryKey(galleryId), gallery);
      }

      await appendAuditLog(env, request, user, "excluir_foto_galeria_privada", "private_galleries", { galleryId, publicId });
      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/delete-images" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      const publicIds = [...new Set((Array.isArray(body.publicIds) ? body.publicIds : [])
        .map((publicId) => sanitizePublicId(publicId))
        .filter(Boolean))];

      if (!galleryId || !publicIds.length) return errorJson("Dados inválidos.", 400);

      const gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      if (await galleryPaymentPending(env, galleryId)) return errorJson("Há um pagamento em andamento nesta galeria. Aguarde antes de apagar fotos.", 409);

      const requested = new Set(publicIds);
      const images = await readKvJson(env, privateGalleryImagesKey(galleryId), []);
      const toDelete = images.filter((image) => requested.has(image.public_id));
      if (!toDelete.length) return errorJson("Nenhuma foto encontrada para excluir.", 404);

      const { removed: deletedIds, failed } = await destroyCloudinaryImages(
        cloudName, apiKey, apiSecret, toDelete.map((image) => image.public_id));

      if (deletedIds.size) {
        const kept = images.filter((image) => !deletedIds.has(image.public_id));
        await writeKvJson(env, privateGalleryImagesKey(galleryId), kept);

        const selection = await readKvJson(env, privateGallerySelectionKey(galleryId), []);
        await writeKvJson(env, privateGallerySelectionKey(galleryId), selection.filter((item) => !deletedIds.has(item)));

        if (gallery.coverPublicId && deletedIds.has(gallery.coverPublicId)) {
          gallery.coverPublicId = kept[0]?.public_id || "";
          gallery.coverUrl = kept[0]?.url || "";
          gallery.updatedAt = new Date().toISOString();
          await writeKvJson(env, privateGalleryKey(galleryId), gallery);
        }
      }

      await appendAuditLog(env, request, user, "excluir_fotos_galeria_privada", "private_galleries", {
        galleryId,
        deleted: deletedIds.size,
        failed: failed.length,
      });
      await appendPrivateGalleryEvent(env, request, galleryId, "admin_excluiu_fotos", {
        deleted: deletedIds.size,
        failed: failed.length,
      }, user);

      return json({
        ok: true,
        deleted: deletedIds.size,
        failed,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/prune-unselected" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      if (!galleryId) return errorJson("Galeria inválida.", 400);

      const gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      if (await galleryPaymentPending(env, galleryId)) return errorJson("Há um pagamento em andamento nesta galeria. Aguarde antes de apagar fotos.", 409);

      const images = await readKvJson(env, privateGalleryImagesKey(galleryId), []);
      const selection = await readKvJson(env, privateGallerySelectionKey(galleryId), []);
      const selected = new Set(selection);

      if (!selected.size) {
        return errorJson("Nenhuma foto selecionada pelo cliente.", 400);
      }

      const candidates = images.filter((image) => !selected.has(image.public_id) && image.phase !== "final");
      if (!candidates.length) {
        return json({ ok: true, removed: 0, failed: 0, kept: images.length }, 200, { "Cache-Control": "no-store" });
      }

      const { removed: removedIds, failed } = await destroyCloudinaryImages(
        cloudName, apiKey, apiSecret, candidates.map((image) => image.public_id));
      if (!removedIds.size) {
        return errorJson("O Cloudinary não confirmou a exclusão. Nenhuma foto foi removida.", 502, { failed: failed.length });
      }
      const kept = images.filter((image) => !removedIds.has(image.public_id));

      await writeKvJson(env, privateGalleryImagesKey(galleryId), kept);
      const nextSelection = selection.filter((publicId) => kept.some((image) => image.public_id === publicId));
      await writeKvJson(env, privateGallerySelectionKey(galleryId), nextSelection);

      if (gallery.coverPublicId && !kept.some((image) => image.public_id === gallery.coverPublicId)) {
        gallery.coverPublicId = kept[0]?.public_id || "";
        gallery.coverUrl = kept[0]?.url || "";
      }
      gallery.updatedAt = new Date().toISOString();
      await writeKvJson(env, privateGalleryKey(galleryId), gallery);

      await appendAuditLog(env, request, user, "remover_nao_selecionadas_galeria_privada", "private_galleries", {
        galleryId,
        removed: removedIds.size,
        failed: failed.length,
        kept: kept.length,
      });
      await appendPrivateGalleryEvent(env, request, galleryId, "admin_removeu_nao_selecionadas", {
        removed: removedIds.size,
        failed: failed.length,
        kept: kept.length,
      }, user);

      return json({
        ok: true,
        removed: removedIds.size,
        failed: failed.length,
        kept: kept.length,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/complete-delivery" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      if (!galleryId) return errorJson("Galeria inválida.", 400);

      const gallery = await readKvJson(env, privateGalleryKey(galleryId), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      if (await galleryPaymentPending(env, galleryId)) return errorJson("Há um pagamento em andamento nesta galeria. Aguarde antes de concluir a entrega.", 409);

      const images = await readKvJson(env, privateGalleryImagesKey(galleryId), []);
      const finals = images.filter((image) => image.phase === "final");
      if (!finals.length) return errorJson("Envie as fotos editadas antes de concluir a entrega.", 400);

      // Edited photos replace the whole selection set. Keep the chosen file names,
      // because the CSV and history can no longer read them from deleted assets.
      const originals = images.filter((image) => image.phase !== "final");
      const selected = new Set(await readKvJson(env, privateGallerySelectionKey(galleryId), []));
      const deliveredSelection = originals
        .filter((image) => selected.has(image.public_id))
        .map((image) => ({
          public_id: image.public_id,
          filename: image.filename || image.display_name || image.public_id,
          display_name: image.display_name || "",
        }));

      const { removed, failed } = originals.length
        ? await destroyCloudinaryImages(cloudName, apiKey, apiSecret, originals.map((image) => image.public_id))
        : { removed: new Set(), failed: [] };
      if (originals.length && !removed.size) {
        return errorJson("O Cloudinary não confirmou a exclusão dos originais. A entrega não foi concluída.", 502, { failed: failed.length });
      }
      const kept = images.filter((image) => !removed.has(image.public_id));
      await writeKvJson(env, privateGalleryImagesKey(galleryId), kept);

      const coverKept = kept.some((image) => image.public_id === gallery.coverPublicId);
      let delivered = await savePrivateGallery(env, {
        id: galleryId,
        status: "final",
        ...(coverKept ? {} : { coverUrl: finals[0].url, coverPublicId: finals[0].public_id }),
      });
      delivered = {
        ...delivered,
        deliveredAt: new Date().toISOString(),
        deliveredSelection: deliveredSelection.length ? deliveredSelection : (gallery.deliveredSelection || []),
      };
      await writeKvJson(env, privateGalleryKey(galleryId), delivered);

      await appendAuditLog(env, request, user, "concluir_entrega_galeria_privada", "private_galleries", {
        galleryId,
        finals: finals.length,
        removed: removed.size,
        failed: failed.length,
      });
      await appendPrivateGalleryEvent(env, request, galleryId, "admin_concluiu_entrega", {
        finals: finals.length,
        removed: removed.size,
        failed: failed.length,
        selectedFiles: deliveredSelection.map((item) => item.filename),
      }, user);

      return json({
        ok: true,
        gallery: delivered,
        finals: finals.length,
        removed: removed.size,
        failed: failed.length,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/gallery/export-selected" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;

      const id = String(url.searchParams.get("id") || "").trim();
      const gallery = await readKvJson(env, privateGalleryKey(id), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);

      const images = await readKvJson(env, privateGalleryImagesKey(id), []);
      const selected = new Set(await readKvJson(env, privateGallerySelectionKey(id), []));
      const selectedImages = images.filter((image) => selected.has(image.public_id));
      // After delivery the originals are deleted; their names live on the gallery.
      const source = sortImagesByFilename(selectedImages.length ? selectedImages : (gallery.deliveredSelection || []));
      const rows = source.map((image) => [
        image.filename || image.display_name || image.public_id,
        image.display_name || "",
        image.public_id,
      ]);
      const csv = [
        ["arquivo", "nome_exibido", "public_id"],
        ...rows,
      ].map((row) => row.map(csvEscape).join(";")).join("\n");

      return new Response(csv, {
        status: 200,
        headers: {
          ...corsHeaders(),
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${gallery.slug || id}-selecionadas.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/auth/users" && request.method === "GET") {
      const { error } = await requireSuperAdmin(request, env);
      if (error) return error;

      return json({ users: await listAdminUsers(env) });
    }

    if (url.pathname === "/auth/delete-user" && request.method === "POST") {
      const { error, user } = await requireSuperAdmin(request, env);
      if (error) return error;

      const body = await readJson(request);
      const email = normalizeEmail(body.email || "");
      if (!email) return errorJson("Missing email", 400);
      if (email === normalizeEmail(user.email)) return errorJson("Não é possível excluir sua própria conta.", 400);
      if (email === adminEmail(env)) return errorJson("Não é possível excluir o admin principal.", 400);

      if (env.LIKES_KV) {
        await env.LIKES_KV.delete(`admin_user:${email}`);
        await saveUserEmails(env, (await getUserEmails(env)).filter((item) => item !== email));
      }

      await appendAuditLog(env, request, user, "excluir_usuario", "users", { email });
      return json({ ok: true });
    }

    if (url.pathname === "/auth/user-lock" && request.method === "POST") {
      const { error, user } = await requireSuperAdmin(request, env);
      if (error) return error;

      const body = await readJson(request);
      const email = normalizeEmail(body.email || "");
      if (!email || !await getAdminUser(env, email)) return errorJson("Usuário não encontrado.", 404);
      if (body.locked === true) {
        if (email === normalizeEmail(user.email)) return errorJson("Não é possível bloquear sua própria conta.", 400);
        if (email === adminEmail(env)) return errorJson("Não é possível bloquear o admin principal.", 400);
        await setAdminLoginBlock(env, "admin", email, user);
      } else {
        await clearLoginGuard(env, "admin", email, { force: true });
      }

      await appendAuditLog(env, request, user, body.locked === true ? "bloquear_usuario" : "desbloquear_usuario", "users", { email });
      return json({ ok: true, lock: publicLoginLock(await readLoginGuard(env, "admin", email)) });
    }

    if (url.pathname === "/auth/invite" && request.method === "POST") {
      try {
        const { error, user } = await requireSuperAdmin(request, env);
        if (error) return error;

        const body = await readJson(request);
        const email = normalizeEmail(body.email || "");
        const role = normalizeRole(body.role || "editor");
        if (!email) return errorJson("E-mail obrigatório.", 400);
        if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

        const existing = await getAdminUser(env, email);
        if (existing?.passwordHash) return errorJson("Este e-mail já possui acesso.", 409);

        const token = randomToken(36);
        const invite = {
          token,
          email,
          role,
          invitedBy: user.email,
          createdAt: new Date().toISOString(),
          expiresAt: Date.now() + 1000 * 60 * 60 * 48,
        };

        await writeKvJson(env, `admin_invite:${token}`, invite, { expirationTtl: 60 * 60 * 48 });
        const inviteIndex = await readKvJson(env, inviteIndexKey(), []);
        inviteIndex.unshift(token);
        await writeKvJson(env, inviteIndexKey(), [...new Set(inviteIndex)].slice(0, 100));

        let resend = null;
        let emailQueued = false;
        let emailError = "";

        try {
          resend = await sendInviteEmail(env, email, token, user.name || "Marcel Conde");
          emailQueued = true;
        } catch (err) {
          emailError = String(err?.message || err || "unknown");
          console.error("Invite email error:", err);
        }

        const inviteUrl = adminInviteUrl(env, token);
        await appendAuditLog(env, request, user, "enviar_convite", "invites", {
          email,
          role,
          emailQueued,
          emailError,
        });

        return json({
          ok: true,
          invite: { email, role, expiresAt: invite.expiresAt },
          inviteUrl,
          emailQueued,
          emailError,
          resendId: resend?.id || null,
        }, emailQueued ? 201 : 202);
      } catch (err) {
        console.error("Invite route error:", err);
        return errorJson("Falha ao criar convite.", 500, {
          detail: String(err?.message || err || "unknown"),
        });
      }
    }

    if (url.pathname === "/auth/invites" && request.method === "GET") {
      const { error } = await requireSuperAdmin(request, env);
      if (error) return error;

      const tokens = await readKvJson(env, inviteIndexKey(), []);
      const invites = await Promise.all(tokens.map((token) => env.LIKES_KV?.get(`admin_invite:${token}`, "json")));
      const now = Date.now();
      return json({
        invites: invites
          .filter(Boolean)
          .map((invite) => ({
            token: invite.token,
            email: invite.email,
            role: normalizeRole(invite.role),
            createdAt: invite.createdAt,
            expiresAt: invite.expiresAt,
            usedAt: invite.usedAt || null,
            expired: !invite.usedAt && Number(invite.expiresAt || 0) < now,
          })),
      });
    }

    if (url.pathname === "/auth/audit-logs" && request.method === "GET") {
      const { error } = await requireSuperAdmin(request, env);
      if (error) return error;

      const limit = Math.min(Number(url.searchParams.get("limit") || 100), 200);
      const logs = await readKvJson(env, auditLogKey(), []);
      return json({ logs: logs.slice(0, limit) });
    }

    if (url.pathname === "/auth/audit-logs" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      await appendAuditLog(env, request, user, body.action || "acao", body.entity || "admin", body.details || {});
      return json({ ok: true }, 201);
    }

    if (url.pathname === "/admin/upload-signature" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const folderPath = String(body.folderPath || "").trim();
      const displayName = cleanDisplayName(body.displayName || "");

      if (!folderPath || !isAllowedAssetPath(folderPath)) {
        return errorJson("Invalid folder path", 400);
      }

      const timestamp = Math.round(Date.now() / 1000);
      const params = {
        asset_folder: folderPath,
        display_name: displayName || "foto",
        timestamp,
        unique_filename: "true",
        overwrite: "false",
      };

      const signature = await signCloudinaryParams(params, apiSecret);
      await appendAuditLog(env, request, user, "preparar_upload", "album", { folderPath, displayName });

      return json({
        cloudName,
        apiKey,
        uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
        params,
        signature,
      });
    }

    if (url.pathname === "/admin/delete-image" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const publicId = sanitizePublicId(body.public_id || body.publicId || "");
      const albumPath = String(body.albumPath || "").trim();

      if (!publicId) return errorJson("Missing public_id", 400);
      if (albumPath && !isAllowedAssetPath(albumPath)) return errorJson("Invalid album path", 400);

      const timestamp = Math.round(Date.now() / 1000);
      const params = {
        public_id: publicId,
        invalidate: "true",
        timestamp,
      };
      const signature = await signCloudinaryParams(params, apiSecret);

      const destroyBody = new URLSearchParams({
        public_id: params.public_id,
        invalidate: params.invalidate,
        timestamp: String(params.timestamp),
        api_key: String(apiKey),
        signature: String(signature),
      });

      const res = await fetchWithTimeout(
        `https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: destroyBody,
        },
        15000
      );

      const text = await res.text();
      if (!res.ok) {
        return new Response(text, {
          status: res.status,
          headers: {
            ...corsHeaders(),
            "Content-Type": res.headers.get("Content-Type") || "application/json",
          },
        });
      }

      if (albumPath) {
        const albumSlug = getAlbumSlugFromPath(albumPath);
        if (env.LIKES_KV && albumSlug) {
          await deletePhotoLikes(env, albumSlug, publicId);
          await rememberDeletedAsset(env, albumPath, publicId);

          const storedCover = await getStoredCover(env, albumPath);
          if (storedCover?.public_id === publicId) {
            await env.LIKES_KV.delete(albumCoverKey(albumPath));
          }
        }
        await clearWorkerCache(caches.default, request, albumPath);
      }

      await appendAuditLog(env, request, user, "excluir_foto", "image", { public_id: publicId, albumPath });

      return new Response(text, {
        status: res.status,
        headers: {
          ...corsHeaders(),
          "Content-Type": res.headers.get("Content-Type") || "application/json",
        },
      });
    }

    if (url.pathname === "/admin/update-image" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const publicId = sanitizePublicId(body.public_id || body.publicId || "");
      const displayName = cleanDisplayName(body.displayName || "");
      const albumPath = String(body.albumPath || "").trim();

      if (!publicId) return errorJson("Missing public_id", 400);
      if (!displayName) return errorJson("Missing displayName", 400);
      if (albumPath && !isAllowedAssetPath(albumPath)) return errorJson("Invalid album path", 400);

      const timestamp = Math.round(Date.now() / 1000);
      const params = {
        public_id: publicId,
        type: "upload",
        display_name: displayName,
        timestamp,
      };
      const signature = await signCloudinaryParams(params, apiSecret);

      const explicitBody = new URLSearchParams({
        public_id: params.public_id,
        type: params.type,
        display_name: params.display_name,
        timestamp: String(params.timestamp),
        api_key: String(apiKey),
        signature: String(signature),
      });

      const res = await fetchWithTimeout(
        `https://api.cloudinary.com/v1_1/${cloudName}/image/explicit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: explicitBody,
        },
        15000
      );

      const text = await res.text();
      if (albumPath) await clearWorkerCache(caches.default, request, albumPath);
      await appendAuditLog(env, request, user, "renomear_foto", "image", { public_id: publicId, displayName, albumPath });

      return new Response(text, {
        status: res.status,
        headers: {
          ...corsHeaders(),
          "Content-Type": res.headers.get("Content-Type") || "application/json",
        },
      });
    }

    if (url.pathname === "/admin/album-order" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const body = await readJson(request);
      const albumPath = String(body.albumPath || body.path || "").trim();
      if (!albumPath || !albumPath.startsWith("portfolio/")) return errorJson("Álbum inválido.", 400);
      const order = [...new Set((Array.isArray(body.order) ? body.order : [])
        .map((id) => sanitizePublicId(id)).filter(Boolean))].slice(0, 2000);

      // An empty order goes back to the automatic one (cover first, then by name).
      if (order.length) await env.LIKES_KV.put(albumOrderKey(albumPath), JSON.stringify(order));
      else await env.LIKES_KV.delete(albumOrderKey(albumPath));
      await clearWorkerCache(caches.default, request, albumPath);
      await appendAuditLog(env, request, user, order.length ? "ordenar_album" : "restaurar_ordem_album", "album", { albumPath, photos: order.length });
      return json({ ok: true, path: albumPath, custom_order: order.length > 0 });
    }

    if (url.pathname === "/admin/set-cover" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      const albumPath = String(body.albumPath || body.path || "").trim();
      const publicId = sanitizePublicId(body.public_id || body.publicId || "");

      if (!albumPath || !isAllowedAssetPath(albumPath)) return errorJson("Invalid album path", 400);
      if (!publicId) return errorJson("Missing public_id", 400);

      const cover = await saveStoredCover(env, albumPath, publicId);
      await clearWorkerCache(caches.default, request, albumPath);
      await appendAuditLog(env, request, user, "definir_capa", "album", { albumPath, public_id: publicId });

      return json({
        ok: true,
        path: albumPath,
        cover_public_id: cover.public_id,
      });
    }

    if (url.pathname === "/admin/create-folder" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const cloudName = env.CLOUDINARY_CLOUD_NAME;
      const apiKey    = env.CLOUDINARY_API_KEY;
      const apiSecret = env.CLOUDINARY_API_SECRET;
      if (!cloudName || !apiKey || !apiSecret) return errorJson("Missing Cloudinary env vars", 500);

      const body = await readJson(request);
      const path = String(body.path || "").replace(/\/+/g, "/").trim();
      const parts = path.split("/").filter(Boolean);

      if (
        !path ||
        path === "portfolio" ||
        !path.startsWith("portfolio/") ||
        !isAllowedAssetPath(path) ||
        parts.length < 2 ||
        parts.some((part) => part === "." || part === "..")
      ) {
        return errorJson("Invalid folder path", 400);
      }

      const auth = btoa(`${apiKey}:${apiSecret}`);
      const created = await createCloudinaryFolder(cloudName, auth, path);
      const parentPath = parts.slice(0, -1).join("/") || "portfolio";

      await clearWorkerCache(caches.default, request, path);
      await clearWorkerCache(caches.default, request, parentPath);
      await appendAuditLog(env, request, user, "criar_album", "album", {
        path,
        existed: !!created.existed,
      });

      return json({ ok: true, path, existed: !!created.existed }, created.existed ? 200 : 201);
    }

    if (url.pathname === "/admin/clear-cache" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      const path = String(body.path || "").trim();
      if (path && !isAllowedAssetPath(path)) return errorJson("Invalid path", 400);

      await clearWorkerCache(caches.default, request, path);
      await appendAuditLog(env, request, user, "limpar_cache", "album", { path });
      return json({ ok: true, path });
    }

    if (url.pathname === "/admin/album-visibility" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      return json({ hiddenAlbums: await getHiddenAlbums(env) }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/admin/album-visibility" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const body = await readJson(request);
      const path = String(body.path || "").replace(/\/+/g, "/").trim();
      const parts = path.split("/").filter(Boolean);
      if (!path.startsWith("portfolio/") || parts.length < 2 || parts.some((part) => part === "." || part === "..")) {
        return errorJson("Álbum inválido.", 400);
      }

      const hidden = body.hidden === true;
      const current = await getHiddenAlbums(env);
      const next = hidden ? [...new Set([...current, path])].sort() : current.filter((item) => item !== path);
      await env.LIKES_KV.put(HIDDEN_ALBUMS_KEY, JSON.stringify(next));
      await appendAuditLog(env, request, user, hidden ? "ocultar_album" : "mostrar_album", "album", { path });
      return json({ ok: true, path, hidden, hiddenAlbums: next }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/admin/portfolio-order" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      return json({ order: await getPortfolioOrder(env) }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/admin/portfolio-order" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      if (!env.LIKES_KV) return errorJson("LIKES_KV not configured", 500);

      const body = await readJson(request);
      const parent = String(body.parent || "portfolio").replace(/\/+/g, "/").trim();
      if ((parent !== "portfolio" && !parent.startsWith("portfolio/")) || parent.split("/").some((part) => !part || part === "." || part === "..")) {
        return errorJson("Álbum inválido.", 400);
      }
      // Só álbuns diretamente dentro da pasta escolhida; uma lista vazia volta à ordem alfabética.
      const order = [...new Set((Array.isArray(body.order) ? body.order : []).map((path) => String(path || "").trim()))]
        .filter((path) => {
          const name = path.slice(parent.length + 1);
          return path.startsWith(`${parent}/`) && name && !name.includes("/") && name !== "." && name !== "..";
        })
        .slice(0, 200);

      const current = await getPortfolioOrder(env);
      if (order.length) current[parent] = order;
      else delete current[parent];
      await env.LIKES_KV.put(PORTFOLIO_ORDER_KEY, JSON.stringify(current));
      await appendAuditLog(env, request, user, order.length ? "ordenar_albuns" : "restaurar_ordem_albuns", "album", { parent, albums: order.length });
      return json({ ok: true, parent, order: current }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/admin/delete-album" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;

      const body = await readJson(request);
      const path = String(body.path || "").trim();
      if (!path || path === "portfolio" || !path.startsWith("portfolio/")) {
        return errorJson("Álbum inválido para exclusão.", 400);
      }

      const stats = await deleteAlbumRecursive(env, request, path);
      const hiddenAlbums = await getHiddenAlbums(env);
      if (isAlbumHidden(hiddenAlbums, path) && env.LIKES_KV) {
        await env.LIKES_KV.put(HIDDEN_ALBUMS_KEY,
          JSON.stringify(hiddenAlbums.filter((item) => item !== path && !item.startsWith(`${path}/`))));
      }
      const parentPath = path.split("/").slice(0, -1).join("/") || "portfolio";
      await clearWorkerCache(caches.default, request, parentPath);
      await appendAuditLog(env, request, user, "excluir_album", "album", { path, ...stats });

      return json({ ok: true, path, ...stats });
    }

    // ── AVALIAÇÕES ─────────────────────────────────────────────

    if (url.pathname === "/review" && ["GET", "POST"].includes(request.method)) {
      if (!env.GALLERY_DB) return errorJson("Avaliações indisponíveis no momento.", 503);
      const body = request.method === "POST" ? await readJson(request) : {};
      const token = String(url.searchParams.get("t") || body.t || "").trim();
      const pedido = token.length >= 16 ? await findReviewRequestByToken(env, token) : null;
      const gallery = pedido ? await readKvJson(env, privateGalleryKey(pedido.galleryId), null) : null;
      if (!pedido || !gallery) return errorJson("Link de avaliação inválido. Peça um novo link ao fotógrafo.", 404);

      const photos = (await readKvJson(env, privateGalleryImagesKey(gallery.id), []))
        .filter((image) => image?.phase === "final" && image.url)
        .slice(0, 24)
        .map((image) => ({ public_id: image.public_id, url: image.url }));
      const existing = await readKvJson(env, reviewKey(gallery.id), null);
      const googleReviewUrl = env.GOOGLE_REVIEW_URL || "";

      if (request.method === "GET") {
        return json({
          ok: true,
          name: firstName(pedido.name),
          galleryTitle: pedido.galleryTitle,
          photos,
          googleReviewUrl,
          review: existing ? {
            rating: existing.rating, text: existing.text, name: existing.name,
            publish: existing.publish, photoPublicId: existing.photo?.public_id || "",
          } : null,
        }, 200, { "Cache-Control": "no-store" });
      }

      const rating = Number(body.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return errorJson("Escolha uma nota de 1 a 5 estrelas.", 400);
      const text = String(body.text || "").trim().slice(0, REVIEW_MAX_TEXT);
      if (text.length < 3) return errorJson("Escreva um comentário curto sobre a experiência.", 400);
      const publish = body.publish === true;
      const photo = publish && body.photoPublicId ? photos.find((item) => item.public_id === body.photoPublicId) || null : null;
      if (publish && body.photoPublicId && !photo) return errorJson("Escolha uma das fotos da sua galeria.", 400);

      const now = new Date().toISOString();
      const review = {
        galleryId: gallery.id,
        clientId: pedido.clientId,
        email: pedido.email,
        galleryTitle: pedido.galleryTitle,
        name: cleanReviewName(body.name) || firstName(pedido.name) || "Cliente",
        rating,
        text,
        publish,
        photo,
        // uma avaliação editada volta para conferência; uma oculta pelo admin continua oculta
        status: existing?.status === "hidden" ? "hidden" : "pending",
        isTest: pedido.isTest === true,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      await writeKvJson(env, reviewKey(gallery.id), review);
      ctx.waitUntil(appendPrivateGalleryEvent(env, request, gallery.id, existing ? "cliente_editou_avaliacao" : "cliente_avaliou",
        { rating, publish }, { email: pedido.email, name: review.name }).catch(() => {}));
      return json({ ok: true, googleReviewUrl }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/reviews" && request.method === "GET") {
      // Google is the only place clients review; the site shows those reviews.
      const google = await getGoogleReviews(env, ctx);
      if (google?.reviews?.length) {
        return json(google, 200, { "Cache-Control": "public, max-age=300" });
      }
      const reviews = env.GALLERY_DB ? await listReviewRecords(env, "review:") : [];
      return json({
        ...(google ? { rating: google.rating, total: google.total, googleUrl: google.googleUrl } : {}),
        reviews: reviews.filter((review) => review.status === "published" && review.publish && !review.isTest).slice(0, 30).map(publicReview),
      }, 200, { "Cache-Control": "public, max-age=300" });
    }

    if (url.pathname === "/private/reviews" && request.method === "GET") {
      const { error } = await requireAdminUser(request, env);
      if (error) return error;
      if (!env.GALLERY_DB) return errorJson("Banco de dados indisponível.", 503);
      const reviews = await listReviewRecords(env, "review:");
      const requests = await listReviewRecords(env, "review_request:");
      const known = new Set([...reviews, ...requests].map((item) => item.galleryId));
      // galerias já entregues que ainda não receberam pedido: para pedir a clientes antigos
      const ids = (await readKvJson(env, privateGalleriesIndexKey(), [])).slice(0, 300);
      const delivered = [];
      for (const id of ids) {
        if (known.has(id)) continue;
        const gallery = await readKvJson(env, privateGalleryKey(id), null);
        if (gallery?.status !== "final") continue;
        const client = gallery.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
        if (!client?.email) continue;
        delivered.push({ galleryId: id, galleryTitle: gallery.title || gallery.slug || id, name: client.name || client.email, isTest: client.isTest === true, deliveredAt: gallery.lastDeliveryEmailAt || gallery.updatedAt || null });
      }
      return json({
        reviews: reviews.map((review) => ({ ...review, email: undefined })),
        requests: requests.map(({ token, email, ...rest }) => rest),
        delivered,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/private/review/status" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      if (!env.GALLERY_DB) return errorJson("Banco de dados indisponível.", 503);
      const body = await readJson(request);
      const galleryId = String(body.galleryId || "").trim();
      const status = String(body.status || "");
      if (!["published", "hidden", "pending"].includes(status)) return errorJson("Situação inválida.", 400);
      const review = galleryId ? await readKvJson(env, reviewKey(galleryId), null) : null;
      if (!review) return errorJson("Avaliação não encontrada.", 404);
      if (status === "published" && !review.publish) return errorJson("O cliente não autorizou publicar esta avaliação.", 409);
      const next = { ...review, status, updatedAt: new Date().toISOString() };
      await writeKvJson(env, reviewKey(galleryId), next);
      await appendAuditLog(env, request, user, status === "published" ? "publicar_avaliacao" : "ocultar_avaliacao", "review", { galleryId, status });
      return json({ ok: true, review: { ...next, email: undefined } });
    }

    if (url.pathname === "/private/review/request" && request.method === "POST") {
      const { error, user } = await requireAdminUser(request, env);
      if (error) return error;
      if (!env.GALLERY_DB) return errorJson("Banco de dados indisponível.", 503);
      const body = await readJson(request);
      const gallery = await readKvJson(env, privateGalleryKey(String(body.galleryId || "").trim()), null);
      if (!gallery) return errorJson("Galeria não encontrada.", 404);
      if (gallery.status !== "final") return errorJson("Peça a avaliação depois da entrega final.", 409);
      const client = gallery.clientId ? await readKvJson(env, privateClientKey(gallery.clientId), null) : null;
      if (!client?.email) return errorJson("Cliente da galeria sem e-mail.", 409);
      if (await readKvJson(env, reviewKey(gallery.id), null)) return errorJson("Este cliente já avaliou.", 409);
      const pedido = await scheduleReviewRequest(env, gallery, client, { sendAt: new Date().toISOString(), resend: true });
      try {
        const sent = await deliverReviewRequest(env, pedido);
        await appendAuditLog(env, request, user, "pedir_avaliacao", "review", { galleryId: gallery.id });
        const { token, email, ...rest } = sent;
        return json({ ok: true, request: rest });
      } catch (err) {
        return errorJson("Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.", 502);
      }
    }

    // ── CURTIDAS ─────────────────────────────────────────────────

    if (url.pathname === "/likes" && request.method === "GET") {
      const album = url.searchParams.get("album") || "";
      // Counts are only for the admin; visitors never see them.
      if (!await checkAdmin(request, env)) return json({ _authorized: false });
      if (!env.GALLERY_DB) return json({ _authorized: true, _byAsset: {} });
      return json({ _authorized: true, _byAsset: await readPhotoLikes(env, album) }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/like" && request.method === "POST") {
      const body = await readJson(request);
      const album = String(body.album || "").trim().slice(0, 160);
      const albumName = cleanDisplayName(body.albumName || album || "álbum").slice(0, 160);
      const publicId = sanitizePublicId(body.publicId || "").slice(0, 300);
      if (!album || !publicId) return errorJson("Foto inválida.", 400);
      if (!env.GALLERY_DB) return errorJson("Curtidas indisponíveis no momento.", 503);

      const result = await recordPhotoLike(env, request, { album, albumName, publicId });
      if (result.limited) return errorJson("Muitas curtidas em pouco tempo. Tente mais tarde.", 429);
      // Only the admin gets the count back, to show it on the page.
      const isAdmin = await checkAdmin(request, env);
      return json({ ok: true, isAdmin, ...(isAdmin ? { likes: result.likes } : {}) }, 200, { "Cache-Control": "no-store" });
    }

    // ─────────────────────────────────────────────────────────────

    if (request.method !== "GET") {
      return errorJson("Method not allowed", 405);
    }

    if (url.pathname === "/health") {
      return json({ ok: true, service: "cloudinary-worker", time: new Date().toISOString() });
    }

    const cloudName = env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = env.CLOUDINARY_API_KEY;
    const apiSecret = env.CLOUDINARY_API_SECRET;

    if (!cloudName || !apiKey || !apiSecret) {
      return errorJson("Missing env vars", 500, {
        expected: ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"],
      });
    }

    const cache        = caches.default;
    // Só o admin força a atualização: ela consulta o Cloudinary, que tem limite de consultas por hora.
    const forceRefresh = url.searchParams.get("refresh") === "1" && await checkAdmin(request, env);
    const cacheKey     = makeCacheKey(request.url);

    // Álbuns ocultos no admin somem do site público; quem está logado no admin continua vendo todos.
    // O cache guarda a lista completa e o filtro vale a cada pedido.
    const assetPath = url.pathname === "/albums" ? (url.searchParams.get("path") || "portfolio")
      : url.pathname === "/album" ? (url.searchParams.get("path") || "")
        : ["/portfolio", "/sitemap-portfolio.xml"].includes(url.pathname) ? "portfolio" : "";
    // A ordem dos álbuns também vale a cada pedido, para o site mudar assim que o admin salva.
    const [hiddenAlbums, portfolioOrder] = await Promise.all([
      assetPath.startsWith("portfolio") ? getHiddenAlbums(env) : [],
      ["/albums", "/portfolio", "/sitemap-portfolio.xml"].includes(url.pathname) ? getPortfolioOrder(env) : {},
    ]);
    const showHidden = hiddenAlbums.length > 0 && await checkAdmin(request, env);
    if (hiddenAlbums.length && !showHidden && isAlbumHidden(hiddenAlbums, assetPath)) {
      return url.pathname === "/albums"
        ? json([], 200, { "Cache-Control": "no-store" })
        : errorJson("Álbum não encontrado.", 404);
    }
    const visible = async (response) => {
      const groupOrder = url.pathname === "/albums" ? portfolioOrder[assetPath] : null;
      if (!hiddenAlbums.length && !groupOrder?.length) return response;
      const headers = new Headers(response.headers);
      if (hiddenAlbums.length) headers.append("Vary", "Authorization, X-Admin-Token");
      let body = response.body;
      if (url.pathname === "/albums" && response.ok) {
        const albums = await response.clone().json().catch(() => null);
        if (Array.isArray(albums)) {
          body = JSON.stringify(sortAlbums(showHidden ? albums : albums.filter((album) => !isAlbumHidden(hiddenAlbums, album.path)), groupOrder));
          headers.delete("Content-Length");
        }
      }
      return new Response(body, { status: response.status, headers });
    };

    if (url.pathname === "/portfolio" || url.pathname === "/sitemap-portfolio.xml") {
      const portfolioKey = makeCacheKey(`${url.origin}/portfolio`);
      const auth = btoa(`${apiKey}:${apiSecret}`);
      const stored = forceRefresh ? null : await cache.match(portfolioKey);
      let portfolio = stored ? await stored.json().catch(() => null) : null;
      const rebuild = async () => {
        const fresh = await buildPortfolio(env, cloudName, auth);
        await cache.put(portfolioKey, new Response(JSON.stringify(fresh), {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=604800" },
        }));
        return fresh;
      };
      if (!portfolio) {
        try {
          portfolio = await rebuild();
        } catch (err) {
          console.error("Portfolio build failed:", err);
          return errorJson("Portfólio indisponível no momento.", 503);
        }
      } else if (Date.now() - Date.parse(portfolio.generatedAt || 0) > PORTFOLIO_MAX_AGE_MS) {
        ctx.waitUntil(rebuild().catch((err) => console.error("Portfolio refresh failed:", err)));
      }
      const view = visiblePortfolio(portfolio, showHidden ? [] : hiddenAlbums, portfolioOrder);
      if (url.pathname === "/sitemap-portfolio.xml") {
        return new Response(portfolioSitemap(view), {
          headers: { ...corsHeaders(), "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
        });
      }
      return json(view, 200, { ...cacheHeaders(60), ...(hiddenAlbums.length ? { Vary: "Authorization, X-Admin-Token" } : {}) });
    }

    if (!forceRefresh) {
      const cached = await cache.match(cacheKey);
      if (cached) return visible(withCacheStatus(cached, "HIT"));
    }

    const auth = btoa(`${apiKey}:${apiSecret}`);

    try {
      let response;

      if (url.pathname === "/albums") {
        const basePath = url.searchParams.get("path") || "portfolio";
        if (!basePath.startsWith("portfolio")) return errorJson("Invalid path", 400);

        const res = await fetchWithTimeout(
          `https://api.cloudinary.com/v1_1/${cloudName}/folders/${basePath}`,
          { headers: { Authorization: `Basic ${auth}` } },
          12000
        );
        const text = await res.text();
        if (!res.ok) {
          return new Response(text, {
            status: res.status,
            headers: { ...corsHeaders(), "Content-Type": res.headers.get("Content-Type") || "text/plain", "X-Worker-Cache": "BYPASS_ERROR" },
          });
        }
        const data   = JSON.parse(text);
        const albums = (data.folders || []).map((f) => ({ slug: f.name, path: f.path }));
        response = json(albums, 200, { ...cacheHeaders(60), "X-Worker-Cache": forceRefresh ? "REFRESH" : "MISS" });
      }

      else if (url.pathname === "/album") {
        const path = url.searchParams.get("path");
        if (!path) return errorJson("Missing ?path=", 400);
        if (!path.startsWith("portfolio/") && !path.startsWith("site/")) return errorJson("Invalid path.", 400);

        const album = await loadAlbumData(env, cloudName, auth, path);
        if (!album.ok) {
          return new Response(album.text, {
            status: album.status,
            headers: { ...corsHeaders(), "Content-Type": album.contentType, "X-Worker-Cache": "BYPASS_ERROR" },
          });
        }
        response = json(album.data, 200, { ...cacheHeaders(60), "X-Worker-Cache": forceRefresh ? "REFRESH" : "MISS" });
      }

      else {
        return new Response("Not found", { status: 404, headers: corsHeaders() });
      }

      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return visible(response);
    } catch (err) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        headers.set("X-Worker-Cache", "STALE_ON_ERROR");
        headers.set("X-Worker-Error", String(err?.message || err || "unknown"));
        return visible(new Response(cached.body, { status: cached.status, headers }));
      }
      return errorJson("Cloudinary worker timeout or fetch error", 504, {
        detail: String(err?.message || err || "unknown"),
      });
    }
  },
};
