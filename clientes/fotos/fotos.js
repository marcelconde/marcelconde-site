// Galeria aberta por link (/clientes/fotos/?g=<token>): quem tem o link cria uma
// conta (o e-mail é confirmado por código) ou entra, e vê e baixa as fotos.
const CONFIG = {
  workerUrl: "https://api.marcelconde.com.br",
  tokenKey: "mc_client_token",
};

const $ = (id) => document.getElementById(id);
const linkToken = new URLSearchParams(location.search).get("g") || "";

// "Ver a página" no admin abre com uma credencial temporária, só de leitura.
const previewKey = `mc_shared_preview:${linkToken}`;
const previewFromHash = new URLSearchParams(location.hash.slice(1)).get("preview") || "";
if (previewFromHash) {
  try { sessionStorage.setItem(previewKey, previewFromHash); } catch {}
  history.replaceState(null, "", `${location.pathname}${location.search}`);
}
let previewToken = previewFromHash;
try { previewToken = previewToken || sessionStorage.getItem(previewKey) || ""; } catch {}

const state = { gallery: null, images: [], index: 0, pendingEmail: "" };

function sessionToken() {
  if (previewToken) return previewToken;
  try { return localStorage.getItem(CONFIG.tokenKey) || ""; } catch { return ""; }
}

function saveSession(token) {
  try { localStorage.setItem(CONFIG.tokenKey, token); } catch {}
}

function clearSession() {
  previewToken = "";
  try {
    sessionStorage.removeItem(previewKey);
    localStorage.removeItem(CONFIG.tokenKey);
  } catch {}
}

function cloudUrl(src, transform) {
  if (!src || !src.includes("/upload/")) return src || "";
  return src.replace(/\/upload\/(?:[a-z]+_[^,/]+(?:,[a-z]+_[^,/]+)*\/)?/, `/upload/${transform}/`);
}

async function api(path, { body, auth = true } = {}) {
  const headers = new Headers();
  if (auth && sessionToken()) headers.set("Authorization", `Bearer ${sessionToken()}`);
  if (body) headers.set("Content-Type", "application/json");
  const res = await fetch(CONFIG.workerUrl + path, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Erro ${res.status}`), { status: res.status, data });
  return data;
}

const errorMessage = (err) => (err instanceof TypeError ? "Sem conexão. Confira a internet e tente de novo." : err.message);

function setStatus(message, type = "") {
  $("statusText").textContent = message;
  $("statusText").className = `status ${type}`;
}

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 3600);
}

function renderGallery(gallery) {
  state.gallery = gallery;
  document.title = `${gallery.title} | Marcel Conde Fotografia`;
  $("title").textContent = gallery.title;
  $("countLabel").textContent = gallery.totalImages === 1 ? "1 foto" : `${gallery.totalImages} fotos`;
  $("subtitle").textContent = gallery.subtitle;
  $("subtitle").hidden = !gallery.subtitle;
  $("message").textContent = gallery.message;
  $("message").hidden = !gallery.message;
  if (gallery.coverUrl) {
    $("cover").style.backgroundImage = `url("${cloudUrl(gallery.coverUrl, "c_fill,g_auto,w_1600,h_700,q_auto,f_auto").replace(/"/g, "%22")}")`;
    $("cover").hidden = false;
  }
  $("quoteLink").href = `https://wa.me/5581984094212?text=${encodeURIComponent(`Olá Marcel! Vi as fotos de "${gallery.title}" e gostaria de um orçamento.`)}`;
  $("promo").hidden = false;
}

function showGate(mode = "register") {
  $("photos").hidden = true;
  $("logoutBtn").hidden = true;
  $("gate").hidden = false;
  selectTab(mode);
}

function selectTab(mode) {
  const register = mode === "register";
  $("tabRegister").setAttribute("aria-selected", String(register));
  $("tabLogin").setAttribute("aria-selected", String(!register));
  $("registerForm").hidden = !register;
  $("loginForm").hidden = register;
  $("codeForm").hidden = true;
  setStatus("");
  window.loginCaptcha?.hide();
  if (register) window.loginCaptcha?.show($("registerCaptcha")).catch((err) => setStatus(err.message, "error"));
}

async function loadPhotos() {
  try {
    const data = await api(`/shared-gallery/photos?t=${encodeURIComponent(linkToken)}`);
    state.images = data.images || [];
    $("gate").hidden = true;
    $("photos").hidden = false;
    $("logoutBtn").hidden = data.adminPreview === true;
    const first = String(data.user?.name || "").trim().split(/\s+/)[0];
    $("hello").textContent = data.adminPreview ? "Prévia do administrador" : first && !first.includes("@") ? `Olá, ${first}` : "";
    $("downloadAllBtn").hidden = !state.images.length;
    renderGrid();
  } catch (err) {
    if (err.status === 401) {
      clearSession();
      showGate();
      return;
    }
    showGate("login");
    setStatus(errorMessage(err), "error");
  }
}

function renderGrid() {
  const grid = $("grid");
  grid.textContent = "";
  if (!state.images.length) {
    grid.textContent = "As fotos ainda estão chegando. Volte daqui a pouco.";
    return;
  }
  state.images.forEach((image, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "shared-thumb";
    button.setAttribute("aria-label", `Abrir foto ${index + 1} de ${state.images.length}`);
    const img = document.createElement("img");
    img.src = cloudUrl(image.url, "c_fill,g_auto,w_480,h_480,q_auto,f_auto");
    img.alt = "";
    img.loading = index < 12 ? "eager" : "lazy";
    img.decoding = "async";
    button.appendChild(img);
    button.addEventListener("click", () => openViewer(index));
    grid.appendChild(button);
  });
}

function openViewer(index) {
  const track = $("viewerTrack");
  track.textContent = "";
  state.images.forEach((image) => {
    const slide = document.createElement("div");
    slide.className = "viewer-slide";
    const img = document.createElement("img");
    img.dataset.src = cloudUrl(image.url, "c_limit,w_1600,h_1600,q_auto,f_auto");
    img.alt = "";
    slide.appendChild(img);
    track.appendChild(slide);
  });
  $("viewer").hidden = false;
  document.body.style.overflow = "hidden";
  track.scrollLeft = index * track.clientWidth;
  showSlide(index);
}

// Só a foto atual e as vizinhas são baixadas.
function showSlide(index) {
  state.index = Math.max(0, Math.min(state.images.length - 1, index));
  [state.index - 1, state.index, state.index + 1].forEach((i) => {
    const img = $("viewerTrack").children[i]?.querySelector("img");
    if (img && !img.src) img.src = img.dataset.src;
  });
  const image = state.images[state.index];
  $("viewerCounter").textContent = `${state.index + 1} / ${state.images.length}`;
  $("viewerDownload").href = image.downloadUrl;
}

function goTo(index) {
  const track = $("viewerTrack");
  const target = Math.max(0, Math.min(state.images.length - 1, index));
  track.scrollTo({ left: target * track.clientWidth, behavior: "smooth" });
  showSlide(target);
}

function closeViewer() {
  $("viewer").hidden = true;
  document.body.style.overflow = "";
  $("viewerTrack").textContent = "";
}

let scrollTimer = null;
$("viewerTrack").addEventListener("scroll", () => {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    const track = $("viewerTrack");
    if (track.clientWidth) showSlide(Math.round(track.scrollLeft / track.clientWidth));
  }, 80);
}, { passive: true });
$("viewerClose").addEventListener("click", closeViewer);
$("viewerPrev").addEventListener("click", () => goTo(state.index - 1));
$("viewerNext").addEventListener("click", () => goTo(state.index + 1));
$("viewerDownload").addEventListener("click", () => {
  if (previewToken) return;
  api("/shared-gallery/download-event", { body: { t: linkToken, publicId: state.images[state.index]?.public_id } }).catch(() => {});
});
window.addEventListener("keydown", (event) => {
  if ($("viewer").hidden) return;
  if (event.key === "Escape") closeViewer();
  if (event.key === "ArrowLeft") goTo(state.index - 1);
  if (event.key === "ArrowRight") goTo(state.index + 1);
});

$("downloadAllBtn").addEventListener("click", async () => {
  const button = $("downloadAllBtn");
  button.disabled = true;
  button.textContent = "Preparando…";
  try {
    const res = await fetch(`${CONFIG.workerUrl}/shared-gallery/download-all?t=${encodeURIComponent(linkToken)}`, {
      headers: { Authorization: `Bearer ${sessionToken()}` },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Erro ${res.status}`);
    }
    button.textContent = "Baixando…";
    const objectUrl = URL.createObjectURL(await res.blob());
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = "fotos-marcel-conde.zip";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    showToast("Download iniciado: um arquivo .zip com todas as fotos.");
  } catch (err) {
    showToast(errorMessage(err));
  } finally {
    button.disabled = false;
    button.textContent = "Baixar todas";
  }
});

$("tabRegister").addEventListener("click", () => selectTab("register"));
$("tabLogin").addEventListener("click", () => selectTab("login"));
$("changeEmailBtn").addEventListener("click", () => selectTab("register"));
$("forgotLink").href = `/clientes/login/?next=${encodeURIComponent(`/clientes/fotos/?g=${linkToken}`)}`;

$("registerForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (window.loginCaptcha?.pending()) return setStatus("Confirme que você não é um robô para continuar.", "error");
  const button = $("registerBtn");
  button.disabled = true;
  setStatus("Enviando o código…");
  const email = $("regEmail").value.trim();
  try {
    await api("/client-auth/register", {
      auth: false,
      body: { t: linkToken, name: $("regName").value.trim(), email, turnstileToken: window.loginCaptcha?.token() || "" },
    });
    state.pendingEmail = email;
    $("registerForm").hidden = true;
    $("codeForm").hidden = false;
    $("codeHint").textContent = `Enviamos um e-mail para ${email}. Digite o código abaixo (confira também o spam). Se o e-mail disser que você já tem conta, use “Já tenho conta”.`;
    $("regCode").value = "";
    $("regCode").focus();
    setStatus("");
  } catch (err) {
    setStatus(errorMessage(err), "error");
    window.loginCaptcha?.show($("registerCaptcha")).catch(() => {});
  } finally {
    button.disabled = false;
  }
});

$("codeForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("codeBtn");
  button.disabled = true;
  setStatus("Conferindo…");
  try {
    const data = await api("/client-auth/register/confirm", {
      auth: false,
      body: {
        t: linkToken,
        name: $("regName").value.trim(),
        email: state.pendingEmail,
        password: $("regPassword").value,
        code: $("regCode").value,
      },
    });
    saveSession(data.token);
    setStatus("");
    await loadPhotos();
  } catch (err) {
    if (err.data?.restart) selectTab("register");
    setStatus(errorMessage(err), "error");
  } finally {
    button.disabled = false;
  }
});

$("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (window.loginCaptcha?.pending()) return setStatus("Confirme que você não é um robô para continuar.", "error");
  const button = $("loginBtn");
  button.disabled = true;
  setStatus("Entrando…");
  try {
    const data = await api("/client-auth/login", {
      auth: false,
      body: { email: $("loginEmail").value.trim(), password: $("loginPassword").value, turnstileToken: window.loginCaptcha?.token() || "" },
    });
    saveSession(data.token);
    if (data.user?.mustChangePassword) {
      location.href = "/clientes/login/";
      return;
    }
    setStatus("");
    await loadPhotos();
  } catch (err) {
    setStatus(errorMessage(err), "error");
    if (err.data?.locked) window.loginCaptcha?.hide();
    if (err.data?.captchaRequired) await window.loginCaptcha?.show($("loginCaptcha")).catch(() => {});
  } finally {
    button.disabled = false;
  }
});

$("logoutBtn").addEventListener("click", async () => {
  await api("/client-auth/logout", { body: {} }).catch(() => {});
  clearSession();
  showGate("login");
});

async function init() {
  try {
    const data = await api(`/shared-gallery?t=${encodeURIComponent(linkToken)}`, { auth: false });
    renderGallery(data.gallery);
  } catch (err) {
    $("title").textContent = err.status === 404 ? "Link indisponível" : "Não foi possível abrir";
    $("message").textContent = err.status === 404
      ? "Este link não está mais ativo. Peça o link atualizado a quem compartilhou."
      : errorMessage(err);
    $("message").hidden = false;
    return;
  }
  if (sessionToken()) await loadPhotos();
  else showGate();
}

init();
