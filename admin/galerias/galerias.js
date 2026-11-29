const CONFIG = {
  workerUrl: "https://api.marcelconde.com.br",
  tokenKey: "mc_admin_token",
  // Free plan limits: 10 MB (10,485,760 bytes) and 25 megapixels per image.
  cloudinaryUploadLimit: 10 * 1024 * 1024,
  cloudinaryUploadTarget: 10 * 1024 * 1024 - 128 * 1024,
  cloudinaryMaxPixels: 25000000,
};

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const detailGalleryId = params.get("id") || "";
const galleryListUrl = "/admin/galerias/";

const state = {
  clients: [],
  galleries: [],
  selectedGallery: null,
  images: [],
  selection: [],
  events: [],
  payment: null,
  selectedForDeletion: new Set(),
  photoFilter: "all",
  loadingGallery: false,
  uploads: [],
  uploading: false,
  userEmail: "",
};

const currentUserLabel = $("#currentUserLabel");
const statGalleries = $("#statGalleries");
const statPhotos = $("#statPhotos");
const statSelected = $("#statSelected");
const galleryList = $("#galleryList");
const refreshBtn = $("#refreshBtn");
const quickTitle = $("#quickTitle");
const quickCreateBtn = $("#quickCreateBtn");
const galleryTitle = $("#galleryTitle");
const galleryMeta = $("#galleryMeta");
const gallerySlugLabel = $("#gallerySlugLabel");
const galleryForm = $("#galleryForm");
const galleryClient = $("#galleryClient");
const galleryStatus = $("#galleryStatus");
const galleryName = $("#galleryName");
const gallerySlug = $("#gallerySlug");
const gallerySubtitle = $("#gallerySubtitle");
const selectionLimitField = $("#selectionLimitField");
const selectionLimit = $("#selectionLimit");
const extraPhotoPriceField = $("#extraPhotoPriceField");
const extraPhotoPrice = $("#extraPhotoPrice");
const allPhotosDiscountField = $("#allPhotosDiscountField");
const allPhotosDiscount = $("#allPhotosDiscount");
const quantityDiscountField = $("#quantityDiscountField");
const quantityDiscountEnabled = $("#quantityDiscountEnabled");
const quantityDiscountMinPhotos = $("#quantityDiscountMinPhotos");
const quantityDiscountPercent = $("#quantityDiscountPercent");
const galleryMessage = $("#galleryMessage");
const watermarkLogo = $("#watermarkLogo");
const watermarkFile = $("#watermarkFile");
const watermarkUploadBtn = $("#watermarkUploadBtn");
const watermarkPreview = $("#watermarkPreview");
const watermarkPreviewText = $("#watermarkPreviewText");
const watermarkStatus = $("#watermarkStatus");
const watermarkPosition = $("#watermarkPosition");
const watermarkPositionGrid = $("#watermarkPositionGrid");
const watermarkOpacity = $("#watermarkOpacity");
const watermarkOpacityValue = $("#watermarkOpacityValue");
const watermarkSize = $("#watermarkSize");
const watermarkSizeValue = $("#watermarkSizeValue");
const watermarkEnabled = $("#watermarkEnabled");
const saveGalleryBtn = $("#saveGalleryBtn");
const publishGalleryBtn = $("#publishGalleryBtn");
const openGalleryBtn = $("#openGalleryBtn");
const exportCsvBtn = $("#exportCsvBtn");
const reviewRequestBtn = $("#reviewRequestBtn");
const pruneUnselectedBtn = $("#pruneUnselectedBtn");
const deleteGalleryBtn = $("#deleteGalleryBtn");
const selectionLogPanel = $("#selectionLogPanel");
const selectionLogSummary = $("#selectionLogSummary");
const selectionLogList = $("#selectionLogList");
const galleryPaymentPanel = $("#galleryPaymentPanel");
const galleryPaymentSummary = $("#galleryPaymentSummary");
const galleryPaymentHelp = $("#galleryPaymentHelp");
const cancelGalleryPaymentBtn = $("#cancelGalleryPaymentBtn");
const shareLink = $("#shareLink");
const photoFilters = $("#photoFilters");
const showAllPhotosBtn = $("#showAllPhotosBtn");
const showClientSelectedPhotosBtn = $("#showClientSelectedPhotosBtn");
const photoFilterSummary = $("#photoFilterSummary");
const photoBulkActions = $("#photoBulkActions");
const bulkCount = $("#bulkCount");
const selectAllPhotosBtn = $("#selectAllPhotosBtn");
const clearSelectedPhotosBtn = $("#clearSelectedPhotosBtn");
const deleteSelectedPhotosBtn = $("#deleteSelectedPhotosBtn");
const dropzone = $("#dropzone");
const fileInput = $("#fileInput");
const firstAsCover = $("#firstAsCover");
const uploadBtn = $("#uploadBtn");
const uploadQueue = $("#uploadQueue");
const finalDropzone = $("#finalDropzone");
const finalFileInput = $("#finalFileInput");
const finalUploadBtn = $("#finalUploadBtn");
const finalUploadQueue = $("#finalUploadQueue");
const finalMatchSummary = $("#finalMatchSummary");
const finalMatchList = $("#finalMatchList");
const completeDeliveryBtn = $("#completeDeliveryBtn");
const photoGrid = $("#photoGrid");
const eventList = $("#eventList");
const galleryAccess = $("#galleryAccess");
const galleryClientField = $("#galleryClientField");
const galleryStatusField = $("#galleryStatusField");
const sharePanel = $("#sharePanel");
const shareUrlInput = $("#shareUrlInput");
const copyShareBtn = $("#copyShareBtn");
const whatsappShareBtn = $("#whatsappShareBtn");
const resetShareBtn = $("#resetShareBtn");
const visitorsNav = $("#visitorsNav");
const visitorList = $("#visitorList");
const visitorsSummary = $("#visitorsSummary");
const copyVisitorsBtn = $("#copyVisitorsBtn");
const toastEl = $("#toast");
const detailNavButtons = document.querySelectorAll("[data-detail-section]");
const detailSections = document.querySelectorAll(".detail-section");

function getToken() {
  return sessionStorage.getItem(CONFIG.tokenKey) || "";
}

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function slugify(value = "") {
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function fileBaseName(fileName) {
  return String(fileName || "foto")
    .replace(/\.[^.]+$/, "")
    .replace(/\//g, "-")
    .trim() || "foto";
}

function jpgFileName(fileName) {
  return `${fileBaseName(fileName)}.jpg`;
}

// Matches an edited export to its original: "IMG_9232-Editar.jpg" and
// "IMG_9232-2.jpg" (Lightroom copy) both map to "img_9232".
function photoKey(fileName) {
  let key = fileBaseName(fileName).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const suffix = /[-_ ]+(editar|editada|editado|edit|edited|final|copy|copia|aprimorado|aprimorada|enhanced|nr|sr|hdr|pano|\d{1,2})$/;
  while (suffix.test(key)) key = key.replace(suffix, "");
  return key;
}

function formatFileSize(bytes = 0) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function cloudUrl(src, transform) {
  if (!src || !src.includes("/upload/")) return src;
  return src.replace(/\/upload\/(?:[a-z]+_[^,/]+(?:,[a-z]+_[^,/]+)*\/)?/, `/upload/${transform}/`);
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Não foi possível ler esta imagem para otimizar o upload."));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("Não foi possível gerar uma versão otimizada da imagem."));
        return;
      }
      resolve(blob);
    }, "image/jpeg", quality);
  });
}

// Reads width/height from the JPEG or PNG header without decoding the photo.
async function readImageSize(file) {
  const view = new DataView(await file.slice(0, 512 * 1024).arrayBuffer());
  if (view.byteLength >= 24 && view.getUint32(0) === 0x89504e47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset + 9 < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) return null;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xff) { offset += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
    }
    offset += 2 + view.getUint16(offset + 2);
  }
  return null;
}

function drawScaled(img, scale) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
  canvas.height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Keeps the original resolution (up to 25 MP) and searches for the highest JPEG
// quality that still fits the upload limit, so photos stay as close to 10 MB as possible.
async function preparePhotoForCloudinary(file, onStatus = () => {}) {
  const target = CONFIG.cloudinaryUploadTarget;
  const size = await readImageSize(file).catch(() => null);
  const pixels = size ? size.width * size.height : 0;
  if (size && file.size <= target && pixels <= CONFIG.cloudinaryMaxPixels) return file;
  if (!file.type.startsWith("image/")) {
    if (file.size <= target) return file;
    throw new Error(`${file.name} tem ${formatFileSize(file.size)} e passa do limite de 10 MB do Cloudinary.`);
  }

  const img = await loadImageFile(file);
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (file.size <= target && width * height <= CONFIG.cloudinaryMaxPixels) return file;

  onStatus(`Arquivo com ${formatFileSize(file.size)}. Ajustando ao limite do Cloudinary com a menor perda possível...`);
  let scale = Math.min(1, Math.sqrt((CONFIG.cloudinaryMaxPixels * 0.995) / (width * height)));
  for (let attempt = 0; attempt < 6; attempt += 1, scale *= 0.9) {
    const canvas = drawScaled(img, scale);
    let best = await canvasToBlob(canvas, 0.98);
    if (best.size > target) {
      const floor = await canvasToBlob(canvas, 0.8);
      if (floor.size > target) continue;
      best = floor;
      let low = 0.8;
      let high = 0.98;
      for (let step = 0; step < 5; step += 1) {
        const quality = (low + high) / 2;
        const blob = await canvasToBlob(canvas, quality);
        if (blob.size <= target) { best = blob; low = quality; } else high = quality;
      }
    }
    const megapixels = (canvas.width * canvas.height / 1e6).toFixed(1).replace(".", ",");
    onStatus(`Ajustada para ${formatFileSize(best.size)} · ${megapixels} MP.`);
    return new File([best], jpgFileName(file.name), { type: "image/jpeg", lastModified: file.lastModified });
  }

  throw new Error(`${file.name} continua acima de 10 MB mesmo reduzida. Exporte em JPG menor.`);
}

function formatPercent(value) {
  return `${Math.round(Number(value || 0) * 100)}%`;
}

function centsToCurrencyInput(cents = 0) {
  const value = Number(cents || 0) / 100;
  return value ? value.toFixed(2).replace(".", ",") : "";
}

function currencyInputToCents(value = "") {
  const normalized = String(value || "")
    .replace(/[^\d,.-]/g, "")
    .replace(/\./g, "")
    .replace(",", ".");
  const parsed = Number(normalized);
  return Math.max(0, Math.round((Number.isFinite(parsed) ? parsed : 0) * 100));
}

function normalizeDiscount(value = 0) {
  const parsed = Number(value || 0);
  return Math.max(0, Math.min(Number.isFinite(parsed) ? parsed : 0, 95));
}

function updateWatermarkValues() {
  watermarkOpacityValue.textContent = formatPercent(watermarkOpacity.value || 0.28);
  watermarkSizeValue.textContent = `${Number(watermarkSize.value || 180)}px`;
}

function updateWatermarkPosition(value = "center") {
  watermarkPosition.value = value;
  watermarkPositionGrid.querySelectorAll("[data-watermark-position]").forEach((button) => {
    button.classList.toggle("active", button.dataset.watermarkPosition === value);
  });
}

function watermarkPreviewPhotoUrl() {
  const gallery = state.selectedGallery || {};
  const coverPublicId = gallery.coverPublicId || gallery.cover_public_id || gallery.cover?.public_id || "";
  const coverImage = coverPublicId
    ? state.images.find((image) => image.public_id === coverPublicId)
    : null;
  const selectedImage = state.selection
    .map((publicId) => state.images.find((image) => image.public_id === publicId))
    .find((image) => image?.url || image?.secure_url);
  const fallbackImage = state.images.find((image) => image?.url || image?.secure_url);
  const imageUrl = coverImage?.url || coverImage?.secure_url || selectedImage?.url || selectedImage?.secure_url || fallbackImage?.url || fallbackImage?.secure_url || "";
  return imageUrl ? cloudUrl(imageUrl, "w_1200,q_auto,f_auto") : "";
}

function renderWatermarkPreview() {
  const logoUrl = watermarkLogo.value.trim();
  const previewPhotoUrl = watermarkPreviewPhotoUrl();
  const previewSize = Math.min(
    Math.max(Number(watermarkSize.value || 180), Number(watermarkSize.min || 80)),
    Number(watermarkSize.max || 520)
  );
  watermarkUploadBtn.classList.toggle("has-image", Boolean(logoUrl));
  watermarkUploadBtn.classList.toggle("has-preview-photo", Boolean(previewPhotoUrl));
  watermarkUploadBtn.style.backgroundImage = previewPhotoUrl
    ? `linear-gradient(to top, rgba(0,0,0,0.78), rgba(0,0,0,0.18) 58%, rgba(0,0,0,0.26)), url(${JSON.stringify(previewPhotoUrl)})`
    : "";
  watermarkPreview.style.backgroundImage = logoUrl ? `url("${logoUrl}")` : "";
  watermarkPreview.style.opacity = Number(watermarkOpacity.value || 0.28);
  watermarkPreview.style.backgroundSize = `${previewSize}px auto`;
  watermarkPreview.className = `watermark-preview-img ${watermarkPosition.value || "center"}`;
  watermarkPreviewText.textContent = logoUrl ? "Trocar marca d'água" : "Subir marca d'água";
  if (!watermarkStatus.dataset.uploading) {
    watermarkStatus.textContent = logoUrl
      ? (previewPhotoUrl
        ? "Prévia usando uma foto desta galeria. Ajuste posição, opacidade e tamanho ao lado."
        : "Envie fotos para ver a marca aplicada em uma imagem real.")
      : "PNG ou JPG, de preferência com fundo transparente.";
  }
}

function formatDate(value) {
  if (!value) return "sem data";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "sem data";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function imageLabel(publicId = "") {
  const image = state.images.find((item) => item.public_id === publicId);
  return image?.filename || image?.display_name || String(publicId || "").split("/").pop() || "foto";
}

function imageByPublicId(publicId = "") {
  return state.images.find((image) => image.public_id === publicId) || null;
}

function eventIcon(action = "") {
  if (action === "favoritar_foto") return "♥";
  if (action === "remover_favorito") return "−";
  if (action === "selecionar_todas") return "✓";
  if (action === "concluir_selecao") return "✓";
  if (action === "pix_criado" || action === "pix_aprovado") return "R$";
  if (action === "admin_enviou_foto") return "↑";
  if (action.includes("excluir")) return "×";
  if (action.includes("abriu")) return "◉";
  return "•";
}

function eventTitle(event = {}) {
  if (isSelectionChangeEvent(event)) return selectionEventTitle(event);
  const labels = {
    cliente_abriu_galeria: "Cliente abriu a galeria",
    admin_enviou_foto: "Foto adicionada à galeria",
    admin_editou_galeria: "Configurações da galeria atualizadas",
    admin_publicou_galeria: "Galeria publicada",
    admin_entregou_galeria: "Entrega final publicada",
    admin_concluiu_entrega: "Entrega concluída: originais da seleção apagados",
    visitante_abriu_galeria: "Pessoa entrou pelo link",
  };
  return labels[event.action] || String(event.action || "Atividade").replace(/_/g, " ");
}

function eventPhotoIds(event = {}) {
  const details = event.details || {};
  return [...new Set([
    ...selectionEventPhotoIds(event),
    ...(details.publicIds || []),
    details.publicId,
  ].filter(Boolean))].slice(0, 6);
}

function renderEventPhotos(publicIds = []) {
  const photos = publicIds.map(imageByPublicId).filter(Boolean);
  if (!photos.length) return "";
  return `<div class="activity-photo-strip" aria-label="Fotos relacionadas">${photos.map((image) => `
    <figure title="${escapeHtml(imageLabel(image.public_id))}">
      <img src="${escapeHtml(cloudUrl(image.url, "w_160,h_160,c_fill,q_auto,f_auto"))}" alt="${escapeHtml(imageLabel(image.public_id))}" loading="lazy" decoding="async">
    </figure>
  `).join("")}</div>`;
}

function isSelectionChangeEvent(event = {}) {
  return [
    "favoritar_foto",
    "remover_favorito",
    "selecionar_todas",
    "concluir_selecao",
    "pix_criado",
    "pix_aprovado",
  ].includes(event.action);
}

function selectionEventTitle(event = {}) {
  const details = event.details || {};
  if (event.action === "favoritar_foto") return details.wasSelectionCompleted ? "Foto adicionada após confirmação" : "Foto marcada";
  if (event.action === "remover_favorito") return details.wasSelectionCompleted ? "Foto removida após confirmação" : "Foto removida";
  if (event.action === "selecionar_todas") return "Cliente selecionou todas";
  if (event.action === "concluir_selecao") return "Seleção concluída";
  if (event.action === "pix_criado") return "Pix gerado para fotos extras";
  if (event.action === "pix_aprovado") return "Pix aprovado";
  return event.action || "Evento";
}

function selectionEventPhotoIds(event = {}) {
  const details = event.details || {};
  return [
    ...(details.addedPublicIds || []),
    ...(details.removedPublicIds || []),
    ...(details.addedSinceLastConfirmation || []),
    ...(details.removedSinceLastConfirmation || []),
    details.publicId,
  ].filter(Boolean);
}

function selectionEventDetail(event = {}) {
  const details = event.details || {};
  const added = [...new Set([...(details.addedPublicIds || []), ...(details.addedSinceLastConfirmation || [])])];
  const removed = [...new Set([...(details.removedPublicIds || []), ...(details.removedSinceLastConfirmation || [])])];

  if (event.action === "concluir_selecao") {
    return `${Number(details.totalSelected || 0)} foto(s) confirmada(s).`;
  }
  if (event.action === "selecionar_todas") {
    return `${Number(details.totalSelected || 0)} foto(s) selecionada(s).`;
  }
  if (event.action === "pix_criado" || event.action === "pix_aprovado") {
    const amount = Number(details.amountCents || details.pricing?.totalCents || 0) / 100;
    return amount ? `Valor: R$ ${amount.toFixed(2).replace(".", ",")}.` : "Pagamento relacionado à seleção.";
  }
  if (added.length || removed.length) {
    const parts = [];
    if (added.length) parts.push(`Adicionou: ${added.map(imageLabel).join(", ")}`);
    if (removed.length) parts.push(`Removeu: ${removed.map(imageLabel).join(", ")}`);
    return parts.join(" · ");
  }
  if (details.publicId) return imageLabel(details.publicId);
  return "Alteração registrada.";
}

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toastEl.classList.remove("show"), 3200);
}

function activateDetailSection(sectionId) {
  if (!detailSections.length) return;
  detailSections.forEach((section) => {
    section.hidden = section.id !== sectionId;
  });
  detailNavButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.detailSection === sectionId);
  });
}

function clearGalleryMediaState() {
  state.images = [];
  state.selection = [];
  state.events = [];
  state.payment = null;
  state.visitors = [];
  state.selectedForDeletion.clear();
}

function visiblePhotos() {
  if (state.photoFilter === "all") return state.images;
  const selected = new Set(state.selection);
  return state.images.filter((image) => selected.has(image.public_id));
}

function syncDeletionSelection() {
  const validIds = new Set(visiblePhotos().map((image) => image.public_id).filter(Boolean));
  state.selectedForDeletion.forEach((publicId) => {
    if (!validIds.has(publicId)) state.selectedForDeletion.delete(publicId);
  });
}

function renderPhotoBulkActions() {
  if (!photoBulkActions) return;

  const total = visiblePhotos().length;
  const count = state.selectedForDeletion.size;
  photoBulkActions.hidden = !state.selectedGallery || !total;
  if (photoBulkActions.hidden) return;

  bulkCount.textContent = count
    ? `${count} foto${count > 1 ? "s" : ""} selecionada${count > 1 ? "s" : ""} para excluir.`
    : "Selecione fotos para excluir em lote.";

  selectAllPhotosBtn.textContent = count === total ? "Desmarcar exibidas" : "Selecionar exibidas";
  selectAllPhotosBtn.disabled = !total;
  clearSelectedPhotosBtn.disabled = !count;
  deleteSelectedPhotosBtn.disabled = !count;
}

function syncDeletionSelectionToDom() {
  photoGrid.querySelectorAll("[data-select-image]").forEach((input) => {
    const checked = state.selectedForDeletion.has(input.dataset.selectImage);
    input.checked = checked;
    input.closest(".gallery-photo-card")?.classList.toggle("marked", checked);
  });
  renderPhotoBulkActions();
}

async function workerFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = getToken();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("X-Admin-Token", token);
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(CONFIG.workerUrl + path, { ...options, headers });
  if (res.status === 401) window.location.href = "/admin/";
  return res;
}

async function getJson(path, options = {}) {
  const res = await workerFetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${path} -> ${res.status}`);
  return data;
}

function sharedUrl(gallery = state.selectedGallery) {
  return gallery?.shareToken ? `${location.origin}/clientes/fotos/?g=${encodeURIComponent(gallery.shareToken)}` : "";
}

// "Qualquer pessoa com o link": sem cliente, seleção, preços ou entrega; o que não se aplica some.
function updateAccessUi() {
  const linkMode = galleryAccess?.value === "link";
  // Classe na página, porque renderPhotos volta a mostrar o filtro por conta própria.
  document.querySelector(".gallery-detail-shell")?.classList.toggle("is-link-gallery", linkMode);
  [galleryClientField, galleryStatusField, selectionLimitField].forEach((field) => {
    if (field && linkMode) field.hidden = true;
    else if (field && field !== selectionLimitField) field.hidden = false;
  });
  ["section-pricing", "section-watermark", "section-final", "section-selection"].forEach((sectionId) => {
    const button = document.querySelector(`[data-detail-section="${sectionId}"]`);
    if (button) button.hidden = linkMode;
  });
  const saved = state.selectedGallery?.accessMode === "link";
  if (sharePanel) {
    sharePanel.hidden = !saved;
    shareLink.hidden = saved;
    if (saved) {
      const url = sharedUrl();
      shareUrlInput.value = url;
      whatsappShareBtn.href = `https://wa.me/?text=${encodeURIComponent(`As fotos de "${state.selectedGallery.title || "nosso encontro"}" estão aqui: ${url}`)}`;
    }
  }
  if (visitorsNav) visitorsNav.hidden = !saved;
  openGalleryBtn.textContent = linkMode ? "Ver a página" : "Ver como cliente";
  exportCsvBtn.hidden = linkMode;
  pruneUnselectedBtn.hidden = linkMode;
  if (linkMode) {
    reviewRequestBtn.classList.add("hidden");
    publishGalleryBtn.textContent = saved ? "Compartilhar link" : "Salvar e gerar link";
  }
}

function renderVisitors() {
  if (!visitorList) return;
  const visitors = state.visitors || [];
  const downloads = visitors.reduce((sum, item) => sum + Number(item.downloads || 0), 0);
  visitorsSummary.textContent = visitors.length
    ? `${visitors.length} ${visitors.length === 1 ? "pessoa entrou" : "pessoas entraram"} · ${downloads} ${downloads === 1 ? "foto baixada" : "fotos baixadas"}`
    : "Ninguém entrou ainda.";
  copyVisitorsBtn.hidden = !visitors.length;
  visitorList.innerHTML = visitors.map((item) => `
    <div class="visitor-row">
      <span><strong>${escapeHtml(item.name || item.email)}</strong><small>${escapeHtml(item.email)}</small></span>
      <span><small>${escapeHtml(formatDate(item.lastAt))}</small><br><small>${Number(item.downloads || 0)} baixadas</small></span>
    </div>`).join("");
}

async function shareGalleryLink() {
  const url = sharedUrl();
  if (!url) return;
  if (navigator.share && window.matchMedia("(pointer: coarse)").matches) {
    try {
      await navigator.share({ title: state.selectedGallery.title || "Fotos", url });
      return;
    } catch (err) {
      if (err.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast("Link copiado. Agora é só colar no grupo.");
  } catch {
    shareUrlInput.select();
    showToast("Selecione e copie o link.");
  }
}

function galleryUrl(gallery = state.selectedGallery) {
  if (gallery?.accessMode === "link") return sharedUrl(gallery) || "#";
  if (!gallery?.slug) return "#";
  return `${location.origin}/clientes/galeria/?slug=${encodeURIComponent(gallery.slug)}`;
}

function renderClientOptions() {
  galleryClient.innerHTML = [
    `<option value="">Sem cliente vinculado</option>`,
    ...state.clients.map((client) => `
      <option value="${escapeHtml(client.id)}">${escapeHtml(client.name || client.email || "Cliente")}</option>
    `),
  ].join("");
}

function renderStats() {
  statGalleries.textContent = state.galleries.length;
  statPhotos.textContent = state.images.length;
  statSelected.textContent = state.selection.length;
}

function updateGalleryStatusUi() {
  const isSelection = galleryStatus.value === "selection";
  if (selectionLimitField) selectionLimitField.hidden = !isSelection;
  [extraPhotoPriceField, allPhotosDiscountField, quantityDiscountField].forEach((field) => {
    if (field) field.hidden = false;
  });
  publishGalleryBtn.textContent = galleryStatus.value === "final"
    ? "Enviar entrega final"
    : "Publicar e enviar";
  updateAccessUi();
}

function renderGalleries() {
  renderStats();
  if (!galleryList) return;
  if (!state.galleries.length) {
    galleryList.innerHTML = `<div class="empty-state"><span>Nenhuma galeria privada criada.</span></div>`;
    return;
  }

  galleryList.innerHTML = state.galleries.map((gallery) => {
    const client = state.clients.find((item) => item.id === gallery.clientId);
    const active = state.selectedGallery?.id === gallery.id ? " active" : "";
    return `
      <button class="private-list-item${active}" type="button" data-gallery-id="${escapeHtml(gallery.id)}">
        <strong>${escapeHtml(gallery.title || "Galeria")}</strong>
        <small>${escapeHtml(client?.name || "sem cliente")} · ${escapeHtml(gallery.status || "selection")}</small>
        <small>/clientes/galeria/?slug=${escapeHtml(gallery.slug || "")}</small>
      </button>
    `;
  }).join("");

  galleryList.querySelectorAll("[data-gallery-id]").forEach((button) => {
    button.addEventListener("click", () => {
      location.href = `/admin/galerias/detalhe/?id=${encodeURIComponent(button.dataset.galleryId)}`;
    });
  });
}

function renderGalleryMeta(gallery) {
  const people = (state.visitors || []).length;
  const client = state.clients.find((item) => item.id === gallery.clientId);
  galleryMeta.textContent = gallery.accessMode === "link"
    ? `Aberta por link · ${state.images.length} fotos · ${people} ${people === 1 ? "pessoa acessou" : "pessoas acessaram"}`
    : `${client?.name || "Sem cliente"} · ${state.images.length} fotos · ${state.selection.length} selecionadas · ${gallery.selectionLimit || 0} inclusas`;
}

function renderSelectedGallery() {
  const draft = readDraft();
  const gallery = state.selectedGallery ? { ...state.selectedGallery, ...draft } : null;
  saveGalleryBtn.textContent = Object.keys(draft).length ? "Salvar alterações" : "Salvar galeria";
  document.getElementById("galleryDraftStatus").textContent = Object.keys(draft).length ? "Rascunho guardado nesta aba. Salve para aplicar ao cliente." : "";
  renderStats();
  renderQueue();

  if (!gallery) {
    galleryTitle.textContent = "Selecione uma galeria";
    galleryMeta.textContent = "Crie ou escolha uma galeria privada para enviar fotos e acompanhar a seleção.";
    [
      selectionLimitField,
      extraPhotoPriceField,
      allPhotosDiscountField,
      quantityDiscountField,
    ].forEach((field) => {
      if (field) field.hidden = false;
    });
    openGalleryBtn.classList.add("disabled");
    publishGalleryBtn.classList.add("disabled");
    publishGalleryBtn.disabled = true;
    exportCsvBtn.classList.add("disabled");
    reviewRequestBtn.classList.add("hidden");
    pruneUnselectedBtn.classList.add("disabled");
    pruneUnselectedBtn.disabled = true;
    deleteGalleryBtn.classList.add("disabled");
    deleteGalleryBtn.disabled = true;
    selectionLogPanel.hidden = true;
    selectionLogSummary.textContent = "";
    selectionLogList.innerHTML = "";
    if (galleryPaymentPanel) galleryPaymentPanel.hidden = true;
    shareLink.textContent = "Crie ou selecione uma galeria para gerar o link do cliente.";
    photoGrid.innerHTML = "";
    eventList.innerHTML = "";
    renderPhotoBulkActions();
    return;
  }

  galleryTitle.textContent = gallery.title || "Galeria privada";
  renderGalleryMeta(gallery);
  galleryAccess.value = gallery.accessMode === "link" ? "link" : "client";
  gallerySlugLabel.textContent = `clientes/${gallery.slug}`;

  galleryClient.value = gallery.clientId || "";
  galleryStatus.value = gallery.status || "selection";
  galleryName.value = gallery.title || "";
  gallerySlug.value = gallery.slug || "";
  gallerySubtitle.value = gallery.subtitle || "";
  selectionLimit.value = gallery.selectionLimit ?? 0;
  extraPhotoPrice.value = centsToCurrencyInput(gallery.extraPhotoPriceCents ?? 0);
  allPhotosDiscount.value = gallery.allPhotosDiscountPercent || 0;
  quantityDiscountEnabled.checked = gallery.quantityDiscountEnabled === true;
  quantityDiscountMinPhotos.value = gallery.quantityDiscountMinPhotos || 0;
  quantityDiscountPercent.value = gallery.quantityDiscountPercent || 0;
  galleryMessage.value = gallery.message || "";
  updateGalleryStatusUi();
  watermarkLogo.value = gallery.watermark?.logoUrl || "";
  watermarkOpacity.value = gallery.watermark?.opacity ?? 0.28;
  watermarkSize.value = gallery.watermark?.size ?? 180;
  watermarkEnabled.checked = gallery.watermark?.enabled !== false;
  updateWatermarkPosition(gallery.watermark?.position || "center");
  updateWatermarkValues();
  renderWatermarkPreview();

  const url = galleryUrl(gallery);
  openGalleryBtn.href = "#";
  openGalleryBtn.classList.remove("disabled");
  publishGalleryBtn.classList.remove("disabled");
  publishGalleryBtn.disabled = false;
  exportCsvBtn.href = "#";
  // After the delivery the selection is replaced by the edited photos; the Worker
  // still exports the chosen names it kept, so the CSV stays available.
  exportCsvBtn.classList.toggle("disabled", !canExportSelection(gallery));
  reviewRequestBtn.classList.toggle("hidden", gallery.status !== "final");
  const removableCount = state.images.filter((image) => !state.selection.includes(image.public_id) && image.phase !== "final").length;
  pruneUnselectedBtn.classList.toggle("disabled", !state.selection.length || !removableCount);
  pruneUnselectedBtn.disabled = !state.selection.length || !removableCount;
  pruneUnselectedBtn.textContent = removableCount ? `Remover ${removableCount} não selecionadas` : "Remover não selecionadas";
  deleteGalleryBtn.classList.remove("disabled");
  deleteGalleryBtn.disabled = false;
  shareLink.textContent = url;

  renderGalleries();
  renderSelectionLog();
  renderGalleryPayment();
  renderPhotos();
  renderEvents();
  renderFinalDelivery();
  renderVisitors();
  updateAccessUi();
}

function renderFinalDelivery() {
  const finals = state.images.filter((image) => image.phase === "final");
  const originals = state.images.filter((image) => image.phase !== "final");
  const selected = new Set(state.selection);
  const chosen = originals.filter((image) => selected.has(image.public_id));
  const editedKeys = new Set(finals.map((image) => photoKey(image.filename || image.display_name)));
  const missing = chosen.filter((image) => !editedKeys.has(photoKey(image.filename || image.display_name)));
  const paymentPending = ["creating", "pending"].includes(state.payment?.status);

  if (!finals.length) {
    finalMatchSummary.textContent = "Nenhuma foto editada enviada.";
  } else if (!originals.length) {
    finalMatchSummary.textContent = `Entrega concluída · ${finals.length} foto${finals.length === 1 ? "" : "s"} editada${finals.length === 1 ? "" : "s"}`;
  } else {
    finalMatchSummary.textContent = `${finals.length} editada${finals.length === 1 ? "" : "s"} · ${chosen.length - missing.length} de ${chosen.length} escolhidas com versão editada`;
  }
  finalMatchList.innerHTML = finals.length && missing.length
    ? `Sem versão editada: ${missing.slice(0, 40).map((image) => `<em>${escapeHtml(image.filename || image.display_name || "foto")}</em>`).join("")}${missing.length > 40 ? ` e mais ${missing.length - 40}` : ""}`
    : "";

  completeDeliveryBtn.disabled = !state.selectedGallery || !finals.length || !originals.length || state.uploading || paymentPending;
  completeDeliveryBtn.textContent = originals.length
    ? `Concluir entrega e apagar ${originals.length} originais`
    : "Concluir entrega";
}

function renderPhotos() {
  const selected = new Set(state.selection);
  const selectedCount = state.images.filter((image) => selected.has(image.public_id)).length;
  photoFilters.hidden = !state.selectedGallery || state.loadingGallery;
  showAllPhotosBtn.textContent = `Todas (${state.images.length})`;
  showClientSelectedPhotosBtn.textContent = `Selecionadas pelo cliente (${selectedCount})`;
  showAllPhotosBtn.setAttribute("aria-pressed", String(state.photoFilter === "all"));
  showClientSelectedPhotosBtn.setAttribute("aria-pressed", String(state.photoFilter === "selected"));
  photoFilterSummary.textContent = state.photoFilter === "selected"
    ? `${selectedCount} de ${state.images.length} fotos exibidas`
    : `${state.images.length} fotos exibidas`;
  if (state.loadingGallery) {
    state.selectedForDeletion.clear();
    photoGrid.innerHTML = `<div class="empty-state"><span>Carregando fotos desta galeria...</span></div>`;
    renderPhotoBulkActions();
    return;
  }

  if (!state.images.length) {
    state.selectedForDeletion.clear();
    photoGrid.innerHTML = `<div class="empty-state"><span>Nenhuma foto enviada para esta galeria.</span></div>`;
    renderPhotoBulkActions();
    return;
  }

  syncDeletionSelection();
  const deleting = state.selectedForDeletion;
  const displayed = visiblePhotos();
  if (!displayed.length) {
    photoGrid.innerHTML = `<div class="empty-state"><span>Nenhuma foto selecionada pelo cliente até agora.</span></div>`;
    renderPhotoBulkActions();
    return;
  }
  photoGrid.innerHTML = displayed.map((image) => `
    <article class="gallery-photo-card${deleting.has(image.public_id) ? " marked" : ""}" data-public-id="${escapeHtml(image.public_id || "")}">
      <label class="photo-select" title="Selecionar foto">
        <input type="checkbox" data-select-image="${escapeHtml(image.public_id)}" aria-label="Selecionar foto" ${deleting.has(image.public_id) ? "checked" : ""}>
        <span>Selecionar</span>
      </label>
      <img src="${escapeHtml(cloudUrl(image.url, "w_400,q_auto,f_auto"))}" alt="${escapeHtml(image.display_name || image.filename || "")}" loading="lazy" decoding="async">
      <div class="gallery-photo-body">
        <strong>${selected.has(image.public_id) ? "♥ " : ""}${image.phase === "final" ? "Editada · " : ""}${escapeHtml(image.filename || image.display_name || "foto")}</strong>
        <small>${escapeHtml(image.public_id || "")}</small>
        <button class="btn btn-danger btn-small" type="button" data-delete-image="${escapeHtml(image.public_id)}">Excluir</button>
      </div>
    </article>
  `).join("");

  renderPhotoBulkActions();
}

function renderEvents() {
  if (!state.events.length) {
    eventList.innerHTML = `<div class="empty-state"><span>Nenhuma atividade registrada.</span></div>`;
    return;
  }
  eventList.innerHTML = `
    <div class="event-list-inner activity-timeline">
      ${state.events.slice(0, 40).map((event) => `
        <article class="event-row activity-row">
          <span class="activity-icon" aria-hidden="true">${escapeHtml(eventIcon(event.action || ""))}</span>
          <div class="activity-content">
            <strong>${escapeHtml(eventTitle(event))}</strong>
            <span>${escapeHtml(isSelectionChangeEvent(event) ? selectionEventDetail(event) : "Atividade registrada na galeria.")}</span>
            ${renderEventPhotos(eventPhotoIds(event))}
          </div>
          <time>${escapeHtml(formatDate(event.createdAt))}<br>${escapeHtml(event.actorEmail || event.actorName || "Administrador")}</time>
        </article>
      `).join("")}
    </div>
  `;
}

function renderSelectionLog() {
  const entries = state.events.filter(isSelectionChangeEvent);
  selectionLogPanel.hidden = !state.selectedGallery;

  if (!state.selectedGallery) {
    selectionLogSummary.textContent = "";
    selectionLogList.innerHTML = "";
    return;
  }

  const changedAfterConfirmation = entries.some((event) => {
    const details = event.details || {};
    // Before the first confirmation every marked photo counts as "added since the
    // last confirmation"; that is not a change after confirming. Older events lack the flag.
    const confirmedBefore = details.wasConfirmedBefore !== false;
    return Boolean(details.wasSelectionCompleted) || (confirmedBefore && (
      (details.addedSinceLastConfirmation || []).length > 0 ||
      (details.removedSinceLastConfirmation || []).length > 0));
  });
  selectionLogSummary.textContent = entries.length
    ? `${entries.length} registro(s)${changedAfterConfirmation ? " · houve alteração após confirmação" : ""}`
    : "Sem alterações registradas";

  if (!entries.length) {
    selectionLogList.innerHTML = `
      <div class="selection-log-empty">
        Nenhuma alteração de seleção registrada para esta galeria.
      </div>
    `;
    return;
  }

  selectionLogList.innerHTML = entries.slice(0, 16).map((event) => {
    const details = event.details || {};
    const isRevision = Boolean(details.wasSelectionCompleted) ||
      (details.addedSinceLastConfirmation || []).length > 0 ||
      (details.removedSinceLastConfirmation || []).length > 0;
    const photoIds = [...new Set(selectionEventPhotoIds(event))].slice(0, 8);
    return `
      <article class="selection-log-row activity-row${isRevision ? " is-revision" : ""}">
        <span class="activity-icon" aria-hidden="true">${escapeHtml(eventIcon(event.action || ""))}</span>
        <div class="activity-content">
          <strong>${escapeHtml(selectionEventTitle(event))}</strong>
          <span>${escapeHtml(selectionEventDetail(event))}</span>
          ${renderEventPhotos(photoIds)}
          ${photoIds.length ? `<div class="selection-log-files">${photoIds.map((publicId) => `<em>${escapeHtml(imageLabel(publicId))}</em>`).join("")}</div>` : ""}
        </div>
        <time>${escapeHtml(formatDate(event.createdAt))}<br>${escapeHtml(event.actorEmail || event.actorName || "cliente")}</time>
      </article>
    `;
  }).join("");
}

function renderGalleryPayment() {
  if (!galleryPaymentPanel) return;
  const payment = state.payment;
  galleryPaymentPanel.hidden = !payment || !["creating", "pending"].includes(payment.status);
  if (galleryPaymentPanel.hidden) return;
  const amount = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" })
    .format(Number(payment.amountCents || 0) / 100);
  galleryPaymentSummary.textContent = `${amount} · ID ${payment.id}`;
  const creating = payment.status === "creating" || !payment.providerPaymentId;
  galleryPaymentHelp.textContent = creating
    ? "A cobrança ainda está sendo criada. Atualize esta seção em instantes."
    : "Cancele a cobrança para liberar alterações na seleção e gerar outro valor.";
  cancelGalleryPaymentBtn.disabled = creating;
}

async function selectGallery(id) {
  if (state.selectedGallery?.id !== id) {
    state.selectedGallery = state.galleries.find((gallery) => gallery.id === id) || null;
    clearGalleryMediaState();
    state.loadingGallery = true;
    eventList.innerHTML = "";
    renderSelectedGallery();
  }

  try {
    const data = await getJson(`/private/gallery?id=${encodeURIComponent(id)}`);
    state.selectedGallery = data.gallery;
    state.images = data.images || [];
    state.selection = data.selection || [];
    state.events = data.events || [];
    state.payment = data.payment || null;
    state.visitors = data.visitors || [];
    state.selectedForDeletion.clear();
  } finally {
    state.loadingGallery = false;
    renderSelectedGallery();
  }
}

async function loadData() {
  const me = await getJson("/auth/me");
  state.userEmail = me.user?.email || "";
  currentUserLabel.textContent = state.userEmail;
  const data = await getJson("/private/galleries");
  state.clients = data.clients || [];
  state.galleries = data.galleries || [];
  renderClientOptions();
  renderGalleries();

  if (detailGalleryId) {
    const exists = state.galleries.some((gallery) => gallery.id === detailGalleryId);
    if (!exists) {
      state.selectedGallery = null;
      clearGalleryMediaState();
      renderSelectedGallery();
      galleryTitle.textContent = "Galeria não encontrada";
      galleryMeta.textContent = "Volte para a lista de galerias e selecione uma galeria válida.";
      showToast("Galeria não encontrada.");
      return;
    }
    await selectGallery(detailGalleryId);
  } else if (state.selectedGallery) {
    await selectGallery(state.selectedGallery.id);
  } else {
    location.href = galleryListUrl;
  }
}

async function saveGallery(payload) {
  const savedDraftKey = draftKey();
  let savedDraft = null;
  try { savedDraft = sessionStorage.getItem(savedDraftKey); } catch {}
  const opening = payload.accessMode === "link" && payload.id && state.selectedGallery?.accessMode !== "link";
  if (opening && !window.confirm("Qualquer pessoa com o link poderá criar uma conta e baixar todas as fotos desta galeria, sem marca d'água. A galeria deixa de ficar ligada a um cliente. Continuar?")) {
    throw new Error("Nada foi salvo.");
  }
  const data = await getJson("/private/galleries", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const existingIndex = state.galleries.findIndex((gallery) => gallery.id === data.gallery.id);
  if (existingIndex >= 0) state.galleries[existingIndex] = data.gallery;
  else state.galleries.unshift(data.gallery);

  if (existingIndex < 0) {
    state.selectedGallery = null;
    clearGalleryMediaState();
  }

  try {
    if (sessionStorage.getItem(savedDraftKey) === savedDraft) sessionStorage.removeItem(savedDraftKey);
  } catch {}
  state.selectedGallery = data.gallery;
  // Use the acknowledged save directly; a second fetch is both slower and can be stale.
  renderSelectedGallery();
  return data.gallery;
}

function currentGalleryPayload() {
  return {
    id: state.selectedGallery?.id,
    accessMode: galleryAccess.value,
    clientId: galleryClient.value,
    status: galleryStatus.value,
    title: galleryName.value.trim(),
    slug: gallerySlug.value.trim(),
    subtitle: gallerySubtitle.value.trim(),
    message: galleryMessage.value.trim(),
    selectionLimit: Number(selectionLimit.value || 0),
    extraPhotoPriceCents: currencyInputToCents(extraPhotoPrice.value),
    allPhotosDiscountPercent: normalizeDiscount(allPhotosDiscount.value),
    quantityDiscountEnabled: quantityDiscountEnabled.checked,
    quantityDiscountMinPhotos: Number(quantityDiscountMinPhotos.value || 0),
    quantityDiscountPercent: normalizeDiscount(quantityDiscountPercent.value),
    watermark: {
      enabled: watermarkEnabled.checked,
      logoUrl: watermarkLogo.value.trim(),
      position: watermarkPosition.value,
      opacity: Number(watermarkOpacity.value || 0.28),
      size: Number(watermarkSize.value || 180),
    },
  };
}

function draftKey() {
  return `mc_gallery_draft:${state.userEmail}:${state.selectedGallery?.id || detailGalleryId}`;
}

function readDraft() {
  try { return JSON.parse(sessionStorage.getItem(draftKey()) || "null") || {}; }
  catch { return {}; }
}

function rememberDraft() {
  if (!state.selectedGallery) return;
  try { sessionStorage.setItem(draftKey(), JSON.stringify(currentGalleryPayload())); }
  catch { showToast("Não foi possível guardar rascunho neste navegador. Salve antes de sair."); }
  saveGalleryBtn.textContent = "Salvar alterações";
  document.getElementById("galleryDraftStatus").textContent = "Rascunho guardado nesta aba. Salve para aplicar ao cliente.";
}

// Choosing files to upload or marking photos in the grid is not an unsaved gallery setting.
function rememberDraftFromForm(event) {
  const target = event.target;
  if (target?.type === "file" || target === firstAsCover || photoGrid.contains(target)) return;
  rememberDraft();
}
galleryForm.addEventListener("input", rememberDraftFromForm);
galleryForm.addEventListener("change", rememberDraftFromForm);
window.addEventListener("beforeunload", (event) => {
  if (state.uploading || state.uploads.some(item => item.status === "pending")) {
    event.preventDefault();
    event.returnValue = "";
  }
});

openGalleryBtn.addEventListener("click", async (event) => {
  event.preventDefault();
  if (!state.selectedGallery) return;
  // Open during the gesture so the browser does not block the preview as a popup.
  const preview = window.open("about:blank", "_blank");
  if (preview) preview.opener = null;
  try {
    const data = await getJson("/private/gallery/preview", {
      method: "POST", body: JSON.stringify({ galleryId: state.selectedGallery.id }),
    });
    if (preview) preview.location.replace(data.url);
    else location.href = data.url;
  } catch (err) {
    preview?.close();
    showToast(err.message || "Não foi possível abrir a prévia.");
  }
});

quickCreateBtn?.addEventListener("click", async () => {
  const title = quickTitle.value.trim();
  if (!title) return showToast("Digite um título para a galeria.");
  quickCreateBtn.disabled = true;
  try {
    await saveGallery({
      title,
      slug: slugify(title),
      message: `Olá,\n\nFoi um prazer registrar este momento especial.\n\nSelecione suas fotos favoritas usando o coração exibido sobre cada imagem.`,
      selectionLimit: 0,
      extraPhotoPriceCents: 0,
      allPhotosDiscountPercent: 0,
      quantityDiscountEnabled: false,
      quantityDiscountMinPhotos: 0,
      quantityDiscountPercent: 0,
      watermark: { enabled: true, opacity: 0.28, size: 180, position: "center" },
    });
    quickTitle.value = "";
    showToast("Galeria criada.");
  } catch (err) {
    showToast(err.message || "Erro ao criar galeria.");
  } finally {
    quickCreateBtn.disabled = false;
  }
});

watermarkUploadBtn.addEventListener("click", () => watermarkFile.click());

watermarkFile.addEventListener("change", async () => {
  const file = watermarkFile.files?.[0];
  if (!file) return;

  watermarkUploadBtn.disabled = true;
  watermarkStatus.dataset.uploading = "1";
  watermarkStatus.textContent = "Enviando marca d'água...";

  try {
    const signature = await getJson("/private/watermark/upload-signature", {
      method: "POST",
      body: JSON.stringify({ displayName: fileBaseName(file.name) }),
    });
    const uploaded = await uploadToCloudinary(signature, file, (percent) => {
      watermarkStatus.textContent = `Enviando marca d'água... ${Math.round(percent)}%`;
    });

    watermarkLogo.value = uploaded.secure_url || uploaded.url || "";
    watermarkEnabled.checked = true;
    rememberDraft();
    showToast("Marca d'água enviada. Salve a galeria para aplicar.");
  } catch (err) {
    showToast(err.message || "Erro ao enviar marca d'água.");
  } finally {
    watermarkUploadBtn.disabled = false;
    watermarkFile.value = "";
    delete watermarkStatus.dataset.uploading;
    updateWatermarkValues();
    renderWatermarkPreview();
  }
});

watermarkPositionGrid.querySelectorAll("[data-watermark-position]").forEach((button) => {
  button.addEventListener("click", () => {
    updateWatermarkPosition(button.dataset.watermarkPosition);
    rememberDraft();
    renderWatermarkPreview();
  });
});

watermarkOpacity.addEventListener("input", () => {
  updateWatermarkValues();
  renderWatermarkPreview();
});

watermarkSize.addEventListener("input", () => {
  updateWatermarkValues();
  renderWatermarkPreview();
});

galleryName.addEventListener("input", () => {
  if (!state.selectedGallery?.id || !gallerySlug.value.trim()) gallerySlug.value = slugify(galleryName.value);
});

galleryAccess.addEventListener("change", () => {
  updateGalleryStatusUi();
  if (galleryAccess.value === "link") activateDetailSection("section-info");
});

copyShareBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(sharedUrl());
    showToast("Link copiado.");
  } catch {
    shareUrlInput.select();
    showToast("Selecione e copie o link.");
  }
});

resetShareBtn.addEventListener("click", async () => {
  if (!state.selectedGallery || !window.confirm("O link atual deixa de funcionar e um novo é criado. Quem já tinha entrado também perde o acesso, até abrir o link novo. Continuar?")) return;
  resetShareBtn.disabled = true;
  try {
    await saveGallery({ id: state.selectedGallery.id, accessMode: "link", resetShareToken: true });
    showToast("Novo link criado.");
  } catch (err) {
    showToast(err.message || "Não foi possível gerar outro link.");
  } finally {
    resetShareBtn.disabled = false;
  }
});

copyVisitorsBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText((state.visitors || []).map((item) => item.email).join(", "));
    showToast("E-mails copiados.");
  } catch {
    showToast("Não foi possível copiar.");
  }
});

galleryStatus.addEventListener("change", () => {
  updateGalleryStatusUi();
  renderQueue();
});

extraPhotoPrice.addEventListener("blur", () => {
  extraPhotoPrice.value = centsToCurrencyInput(currencyInputToCents(extraPhotoPrice.value));
});

galleryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  saveGalleryBtn.disabled = true;
  saveGalleryBtn.textContent = "Salvando...";
  try {
    await saveGallery(currentGalleryPayload());
    showToast("Galeria salva.");
  } catch (err) {
    showToast(err.message || "Erro ao salvar galeria.");
  } finally {
    saveGalleryBtn.disabled = false;
    saveGalleryBtn.textContent = Object.keys(readDraft()).length ? "Salvar alterações" : "Salvar galeria";
  }
});

// Each dropzone keeps its own queue: the Upload section may still send final
// photos when the gallery status is "Entrega final".
function bindDropzone(zone, input, queue, phase) {
  ["dragenter", "dragover"].forEach((eventName) => {
    zone.addEventListener(eventName, (event) => {
      event.preventDefault();
      zone.classList.add("dragover");
    });
  });
  ["dragleave", "drop"].forEach((eventName) => {
    zone.addEventListener(eventName, (event) => {
      event.preventDefault();
      zone.classList.remove("dragover");
    });
  });
  zone.addEventListener("drop", (event) => addFiles(event.dataTransfer.files, queue, phase()));
  input.addEventListener("change", () => {
    addFiles(input.files, queue, phase());
    input.value = "";
  });
}

bindDropzone(dropzone, fileInput, "main", () => galleryStatus.value === "final" ? "final" : "selection");
bindDropzone(finalDropzone, finalFileInput, "final", () => "final");

function addFiles(files, queue = "main", phase = galleryStatus.value === "final" ? "final" : "selection") {
  if (!state.selectedGallery) return;
  for (const file of files) {
    const duplicate = state.uploads.some(item => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified);
    if (duplicate) continue;
    state.uploads.push({
      id: crypto.randomUUID(), file, status: "pending", progress: 0,
      galleryId: state.selectedGallery.id,
      queue,
      phase,
      useAsCover: phase === "selection" && firstAsCover.checked && !state.uploads.some(item => item.phase === "selection"),
      note: formatFileSize(file.size),
    });
  }
  renderQueue();
}

function renderQueue() {
  const queueRows = (queue) => state.uploads.filter(item => item.queue === queue).map(item => `
    <div class="queue-row" data-file="${item.id}">
      <div><span>${escapeHtml(item.file.name)}</span><small>${item.phase === "final" ? "Entrega final" : "Seleção"} · ${escapeHtml(item.note)}</small></div>
      <div class="queue-bar"><span style="width:${item.progress}%"></span></div>
    </div>
  `).join("");
  const waiting = (queue) => state.uploads.some(item => item.queue === queue && ["pending", "error"].includes(item.status));
  uploadBtn.disabled = !state.selectedGallery || state.uploading || !waiting("main");
  finalUploadBtn.disabled = !state.selectedGallery || state.uploading || !waiting("final");
  uploadQueue.innerHTML = queueRows("main");
  finalUploadQueue.innerHTML = queueRows("final");
}

function queueRow(id) {
  return uploadQueue.querySelector(`[data-file="${id}"]`) || finalUploadQueue.querySelector(`[data-file="${id}"]`);
}

function setQueueProgress(id, percent) {
  const item = state.uploads.find(item => item.id === id);
  if (item) item.progress = percent;
  const row = queueRow(id);
  if (row) row.querySelector(".queue-bar span").style.width = `${percent}%`;
}

function setQueueNote(id, message) {
  const item = state.uploads.find(item => item.id === id);
  if (item) item.note = message;
  const note = queueRow(id)?.querySelector("small");
  if (note) note.textContent = message;
}

function uploadToCloudinary(signature, file, onProgress) {
  const form = new FormData();
  form.append("file", file);
  form.append("api_key", signature.apiKey);
  form.append("signature", signature.signature);
  Object.entries(signature.params).forEach(([key, value]) => form.append(key, value));

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", signature.uploadUrl, true);
    xhr.timeout = 180000;
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      onProgress(Math.min(92, 35 + Math.round((event.loaded / event.total) * 57)));
    };
    xhr.onload = () => {
      let data;
      try { data = JSON.parse(xhr.responseText || "{}"); }
      catch { reject(new Error("Cloudinary retornou uma resposta inválida.")); return; }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(data?.error?.message || `Cloudinary ${xhr.status}`));
        return;
      }
      resolve(data);
    };
    xhr.onerror = () => reject(new Error("Falha de conexão ao enviar para o Cloudinary."));
    xhr.ontimeout = () => reject(new Error("Upload demorou demais e foi interrompido."));
    xhr.send(form);
  });
}

async function uploadGalleryPhoto({ file, id, galleryId, phase }) {
  for (let attempt = 0; ; attempt += 1) {
    const uploadFile = await preparePhotoForCloudinary(file, message => setQueueNote(id, message));
    const signature = await getJson("/private/gallery/upload-signature", {
      method: "POST", body: JSON.stringify({ galleryId, displayName: fileBaseName(file.name), phase }),
    });
    try {
      return await uploadToCloudinary(signature, uploadFile, percent => setQueueProgress(id, percent));
    } catch (err) {
      // If the account limit is lower than assumed, Cloudinary reports it; adjust once and retry.
      const limit = Number((String(err.message).match(/Maximum is (\d+)/) || [])[1]);
      if (attempt || !limit || limit - 128 * 1024 >= CONFIG.cloudinaryUploadTarget) throw err;
      CONFIG.cloudinaryUploadTarget = limit - 128 * 1024;
    }
  }
}

async function startUploads(queue, button) {
  if (!state.selectedGallery || state.uploading) return;
  state.uploading = true;
  state.uploads.filter(item => item.queue === queue && item.status === "error").forEach(item => { item.status = "pending"; });
  const idleLabel = button.textContent;
  button.textContent = "Enviando...";
  renderQueue();
  renderFinalDelivery();
  // Three transfers overlap; registration stays ordered to preserve gallery metadata.
  let registration = Promise.resolve();
  const consume = async () => {
    let item;
    while ((item = state.uploads.find(entry => entry.queue === queue && entry.status === "pending"))) {
      item.status = "uploading";
      const { file, id, galleryId, phase } = item;
      try {
        if (!item.uploaded) {
          setQueueProgress(id, 12);
          item.uploaded = await uploadGalleryPhoto(item);
        }
        const uploaded = item.uploaded;
        const register = registration.then(() => getJson("/private/gallery/register-image", {
          method: "POST",
          body: JSON.stringify({
            galleryId, public_id: uploaded.public_id, url: uploaded.secure_url,
            display_name: uploaded.display_name || fileBaseName(file.name), original_filename: file.name,
            width: uploaded.width, height: uploaded.height, format: uploaded.format,
            phase, useAsCover: item.useAsCover,
          }),
        }));
        registration = register.catch(() => {});
        const data = await register;
        state.images = [data.image, ...state.images.filter(image => image.public_id !== data.image.public_id)];
        item.status = "done";
        setQueueProgress(id, 100);
        setQueueNote(id, "Enviada");
        renderPhotos();
        renderStats();
        renderFinalDelivery();
      } catch (err) {
        item.status = "error";
        setQueueNote(id, err.message || "Falha. Clique em enviar para tentar novamente.");
      }
    }
  };
  try {
    await Promise.all([consume(), consume(), consume()]);
    const failed = state.uploads.filter(item => item.queue === queue && item.status === "error").length;
    showToast(failed ? `${failed} foto(s) falharam. Envie novamente para tentar só as pendentes.` : "Upload concluído.");
  } finally {
    state.uploading = false;
    button.textContent = idleLabel;
    renderQueue();
    renderFinalDelivery();
  }
}

uploadBtn.addEventListener("click", () => startUploads("main", uploadBtn));
finalUploadBtn.addEventListener("click", () => startUploads("final", finalUploadBtn));

completeDeliveryBtn.addEventListener("click", async () => {
  const gallery = state.selectedGallery;
  if (!gallery || state.uploading) return;
  const finals = state.images.filter((image) => image.phase === "final");
  const originals = state.images.filter((image) => image.phase !== "final");
  const selected = new Set(state.selection);
  const chosen = originals.filter((image) => selected.has(image.public_id)).length;
  const editedKeys = new Set(finals.map((image) => photoKey(image.filename || image.display_name)));
  const missing = originals.filter((image) => selected.has(image.public_id)
    && !editedKeys.has(photoKey(image.filename || image.display_name))).length;
  const confirmed = confirm(
    `Concluir a entrega de "${gallery.title || "galeria"}"?\n\n` +
    `Serão apagados do Cloudinary os ${originals.length} originais da seleção (${chosen} escolhidos pelo cliente e ${originals.length - chosen} não escolhidos). ` +
    `O cliente passará a ver apenas as ${finals.length} fotos editadas.` +
    (missing ? `\n\nAtenção: ${missing} foto${missing === 1 ? "" : "s"} escolhida${missing === 1 ? "" : "s"} ainda sem versão editada.` : "") +
    "\n\nEsta ação não pode ser desfeita."
  );
  if (!confirmed) return;

  completeDeliveryBtn.disabled = true;
  completeDeliveryBtn.textContent = "Concluindo...";
  try {
    const data = await getJson("/private/gallery/complete-delivery", {
      method: "POST",
      body: JSON.stringify({ galleryId: gallery.id }),
    });
    await selectGallery(gallery.id);
    showToast(data.failed
      ? `Entrega concluída; ${data.failed} original${data.failed === 1 ? "" : "is"} não ${data.failed === 1 ? "pôde" : "puderam"} ser apagado${data.failed === 1 ? "" : "s"}.`
      : `Entrega concluída. ${data.removed} originais apagados.`);
    const client = state.clients.find((item) => item.id === state.selectedGallery?.clientId);
    if (client?.email && confirm(`Enviar e-mail para ${client.email} avisando que as fotos editadas estão prontas?`)) {
      const sent = await getJson("/private/gallery/publish", {
        method: "POST",
        body: JSON.stringify({ galleryId: gallery.id, status: "final" }),
      });
      await selectGallery(gallery.id);
      showToast(sent.emailQueued
        ? `Entrega final enviada para ${client.email}.`
        : `Entrega concluída, mas o e-mail não foi enviado: ${sent.emailError || "verifique o Resend"}`);
    }
  } catch (err) {
    showToast(err.message || "Não foi possível concluir a entrega.");
  } finally {
    renderFinalDelivery();
  }
});

async function deleteImage(publicId) {
  if (!state.selectedGallery || !publicId) return;
  if (!confirm("Excluir esta foto da galeria privada e do Cloudinary?")) return;
  try {
    await getJson("/private/gallery/delete-image", {
      method: "POST",
      body: JSON.stringify({ galleryId: state.selectedGallery.id, publicId }),
    });
    await selectGallery(state.selectedGallery.id);
    showToast("Foto excluída.");
  } catch (err) {
    showToast(err.message || "Erro ao excluir foto.");
  }
}

async function deleteSelectedImages() {
  if (!state.selectedGallery || !state.selectedForDeletion.size) return;
  const publicIds = Array.from(state.selectedForDeletion);
  const confirmed = confirm(
    `Excluir ${publicIds.length} foto${publicIds.length > 1 ? "s" : ""} selecionada${publicIds.length > 1 ? "s" : ""} da galeria privada e do Cloudinary?\n\n` +
    "Esta ação não pode ser desfeita."
  );
  if (!confirmed) return;

  deleteSelectedPhotosBtn.disabled = true;
  deleteSelectedPhotosBtn.textContent = "Excluindo...";

  try {
    const data = await getJson("/private/gallery/delete-images", {
      method: "POST",
      body: JSON.stringify({ galleryId: state.selectedGallery.id, publicIds }),
    });
    state.selectedForDeletion.clear();
    await selectGallery(state.selectedGallery.id);
    const deleted = data.deleted ?? publicIds.length;
    const failed = Array.isArray(data.failed) ? data.failed.length : 0;
    showToast(failed
      ? `${deleted} excluída${deleted === 1 ? "" : "s"}; ${failed} ${failed === 1 ? "falhou" : "falharam"}.`
      : `${deleted} foto${deleted === 1 ? "" : "s"} excluída${deleted === 1 ? "" : "s"}.`);
  } catch (err) {
    showToast(err.message || "Erro ao excluir fotos selecionadas.");
  } finally {
    deleteSelectedPhotosBtn.textContent = "Excluir selecionadas";
    renderPhotoBulkActions();
  }
}

selectAllPhotosBtn.addEventListener("click", () => {
  const displayed = visiblePhotos();
  if (!displayed.length) return;
  if (state.selectedForDeletion.size === displayed.length) {
    state.selectedForDeletion.clear();
  } else {
    displayed.forEach((image) => {
      if (image.public_id) state.selectedForDeletion.add(image.public_id);
    });
  }
  syncDeletionSelectionToDom();
});

function setPhotoFilter(filter) {
  if (state.photoFilter === filter) return;
  state.photoFilter = filter;
  state.selectedForDeletion.clear();
  renderPhotos();
}

showAllPhotosBtn.addEventListener("click", () => setPhotoFilter("all"));
showClientSelectedPhotosBtn.addEventListener("click", () => setPhotoFilter("selected"));

clearSelectedPhotosBtn.addEventListener("click", () => {
  state.selectedForDeletion.clear();
  syncDeletionSelectionToDom();
});

deleteSelectedPhotosBtn.addEventListener("click", deleteSelectedImages);

photoGrid.addEventListener("click", (event) => {
  const deleteButton = event.target.closest("[data-delete-image]");
  if (!deleteButton) return;
  deleteImage(deleteButton.dataset.deleteImage);
});

photoGrid.addEventListener("change", (event) => {
  const input = event.target.closest("[data-select-image]");
  if (!input) return;
  const publicId = input.dataset.selectImage;
  if (input.checked) state.selectedForDeletion.add(publicId);
  else state.selectedForDeletion.delete(publicId);
  input.closest(".gallery-photo-card")?.classList.toggle("marked", input.checked);
  renderPhotoBulkActions();
});

deleteGalleryBtn.addEventListener("click", async () => {
  if (!state.selectedGallery) return;
  const title = state.selectedGallery.title || "galeria";
  const confirmed = confirm(
    `Apagar definitivamente a galeria "${title}"?\n\n` +
    "As fotos vinculadas também serão removidas do Cloudinary. Esta ação não pode ser desfeita."
  );
  if (!confirmed) return;

  deleteGalleryBtn.disabled = true;
  deleteGalleryBtn.textContent = "Apagando...";

  try {
    const deletedId = state.selectedGallery.id;
    const data = await getJson("/private/gallery/delete", {
      method: "POST",
      body: JSON.stringify({ galleryId: deletedId }),
    });

    state.galleries = state.galleries.filter((gallery) => gallery.id !== deletedId);
    state.selectedGallery = null;
    clearGalleryMediaState();
    location.href = galleryListUrl;

    const failed = Array.isArray(data.failedImages) ? data.failedImages.length : 0;
    showToast(failed
      ? `Galeria apagada. ${failed} foto${failed === 1 ? "" : "s"} não foi removida${failed === 1 ? "" : "s"} do Cloudinary.`
      : "Galeria apagada.");
  } catch (err) {
    showToast(err.message || "Erro ao apagar galeria.");
  } finally {
    deleteGalleryBtn.textContent = "Apagar galeria";
    if (state.selectedGallery) renderSelectedGallery();
  }
});

refreshBtn?.addEventListener("click", loadData);

function canExportSelection(gallery = state.selectedGallery) {
  return Boolean(state.selection.length || gallery?.status === "final" || gallery?.deliveredSelection?.length);
}

exportCsvBtn.addEventListener("click", async (event) => {
  event.preventDefault();
  if (!state.selectedGallery || !canExportSelection()) return;
  try {
    const res = await workerFetch(`/private/gallery/export-selected?id=${encodeURIComponent(state.selectedGallery.id)}`);
    if (!res.ok) throw new Error("Erro ao exportar CSV.");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${state.selectedGallery.slug || "galeria"}-selecionadas.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    showToast(err.message || "Erro ao exportar CSV.");
  }
});

reviewRequestBtn.addEventListener("click", async () => {
  if (!state.selectedGallery) return;
  if (!confirm("Enviar agora ao cliente o e-mail pedindo a avaliação desta entrega?")) return;
  reviewRequestBtn.disabled = true;
  reviewRequestBtn.textContent = "Enviando...";
  try {
    await getJson("/private/review/request", {
      method: "POST",
      body: JSON.stringify({ galleryId: state.selectedGallery.id }),
    });
    showToast("Pedido de avaliação enviado ao cliente.");
  } catch (err) {
    showToast(err.message || "Não foi possível enviar o pedido.");
  } finally {
    reviewRequestBtn.disabled = false;
    reviewRequestBtn.textContent = "Pedir avaliação";
  }
});

publishGalleryBtn.addEventListener("click", async () => {
  if (!state.selectedGallery) return;
  if (galleryAccess.value === "link") {
    // Já salva e sem rascunho: compartilha direto, ainda dentro do toque.
    if (state.selectedGallery.accessMode === "link" && !Object.keys(readDraft()).length) return shareGalleryLink();
    publishGalleryBtn.disabled = true;
    try {
      await saveGallery(currentGalleryPayload());
      showToast("Galeria salva. Use o link no topo de Fotos.");
      activateDetailSection("section-photos");
    } catch (err) {
      showToast(err.message || "Erro ao salvar galeria.");
    } finally {
      publishGalleryBtn.disabled = false;
      updateGalleryStatusUi();
    }
    return;
  }
  let client = state.clients.find((item) => item.id === galleryClient.value);
  if (!client?.email) {
    showToast("Vincule um cliente com e-mail antes de publicar.");
    return;
  }

  publishGalleryBtn.disabled = true;
  publishGalleryBtn.textContent = "Salvando...";

  try {
    const savedGallery = await saveGallery(currentGalleryPayload());
    client = state.clients.find((item) => item.id === savedGallery.clientId) || client;
    publishGalleryBtn.disabled = true;
    publishGalleryBtn.textContent = "Enviando...";

    const data = await getJson("/private/gallery/publish", {
      method: "POST",
      body: JSON.stringify({
        galleryId: savedGallery.id,
        status: savedGallery.status || galleryStatus.value,
      }),
    });

    if (data.gallery) state.selectedGallery = data.gallery;
    await selectGallery(state.selectedGallery.id);

    if (data.emailQueued) {
      showToast(data.emailType === "final_delivery"
        ? `Entrega final enviada para ${client.email}.`
        : `Galeria publicada. E-mail enviado para ${client.email}.`);
    } else if (data.emailType === "final_delivery") {
      showToast(`Entrega final salva, mas o e-mail não foi enviado: ${data.emailError || "verifique o Resend"}`);
    } else if (data.emailType === "login_access") {
      showToast(`Galeria publicada, mas o e-mail de login não foi enviado: ${data.emailError || "verifique o Resend"}`);
    } else {
      showToast(`Convite criado, mas o e-mail não foi enviado: ${data.emailError || "verifique o Resend"}`);
    }
  } catch (err) {
    showToast(err.message || "Erro ao publicar galeria.");
  } finally {
    publishGalleryBtn.disabled = false;
    updateGalleryStatusUi();
  }
});

pruneUnselectedBtn.addEventListener("click", async () => {
  if (!state.selectedGallery) return;
  const removableCount = state.images.filter((image) => !state.selection.includes(image.public_id) && image.phase !== "final").length;
  if (!state.selection.length) {
    showToast("Nenhuma foto foi selecionada pelo cliente.");
    return;
  }
  if (!removableCount) {
    showToast("Não há fotos não selecionadas para remover.");
    return;
  }

  const confirmed = confirm(
    `Apagar ${removableCount} fotos não selecionadas desta galeria e do Cloudinary?\n\n` +
    `As ${state.selection.length} fotos selecionadas serão mantidas. Esta ação não pode ser desfeita.`
  );
  if (!confirmed) return;

  pruneUnselectedBtn.disabled = true;
  pruneUnselectedBtn.textContent = "Removendo...";

  try {
    const data = await getJson("/private/gallery/prune-unselected", {
      method: "POST",
      body: JSON.stringify({ galleryId: state.selectedGallery.id }),
    });
    await selectGallery(state.selectedGallery.id);
    const removed = data.removed ?? 0;
    showToast(data.failed
      ? `${removed} removida${removed === 1 ? "" : "s"}; ${data.failed} não ${data.failed === 1 ? "pôde" : "puderam"} ser apagada${data.failed === 1 ? "" : "s"}. Tente novamente.`
      : `${removed} fotos não selecionadas foram removidas.`);
  } catch (err) {
    showToast(err.message || "Erro ao remover fotos não selecionadas.");
  } finally {
    pruneUnselectedBtn.disabled = false;
    renderSelectedGallery();
  }
});

cancelGalleryPaymentBtn?.addEventListener("click", async () => {
  const gallery = state.selectedGallery;
  const payment = state.payment;
  if (!gallery?.id || !payment?.id || payment.status !== "pending") return;
  if (!confirm(`Cancelar a cobrança ${payment.id}? O cliente poderá alterar as fotos e gerar uma nova cobrança.`)) return;
  cancelGalleryPaymentBtn.disabled = true;
  cancelGalleryPaymentBtn.textContent = "Cancelando...";
  try {
    await getJson("/private/gallery/payment/cancel", {
      method: "POST",
      body: JSON.stringify({ galleryId: gallery.id, paymentId: payment.id }),
    });
    await selectGallery(gallery.id);
    showToast("Cobrança cancelada. A seleção pode ser alterada novamente.");
  } catch (err) {
    showToast(err.message || "Não foi possível cancelar a cobrança.");
  } finally {
    cancelGalleryPaymentBtn.textContent = "Cancelar cobrança";
    renderGalleryPayment();
  }
});

detailNavButtons.forEach((button) => {
  button.addEventListener("click", () => activateDetailSection(button.dataset.detailSection));
});

// ─── Atualização ao vivo ─────────────────────────────────────
// Com a aba à vista, busca a galeria a cada 10 s e redesenha só o que mudou.
// Os campos do formulário só são redesenhados se não houver rascunho.
const LIVE_INTERVAL_MS = 10000;
const liveStatus = $("#liveStatus");
let liveBusy = false;

function liveSnapshot({ gallery, images, selection, events, payment, visitors }) {
  return JSON.stringify([
    gallery?.status, gallery?.updatedAt, gallery?.accessMode, gallery?.shareToken,
    images.map((image) => image.public_id), selection, events.length, events[0]?.id,
    payment?.id, payment?.status, visitors.map((item) => [item.email, item.lastAt, item.downloads]),
  ]);
}

function showLiveStatus(message) {
  if (!liveStatus) return;
  liveStatus.textContent = message;
  liveStatus.hidden = false;
}

async function refreshLive() {
  const gallery = state.selectedGallery;
  const images = state.images;
  if (liveBusy || !detailGalleryId || !gallery || state.loadingGallery || state.uploading || document.visibilityState !== "visible") return;
  liveBusy = true;
  try {
    const data = await getJson(`/private/gallery?id=${encodeURIComponent(gallery.id)}`);
    // Se a tela mudou enquanto a resposta vinha (salvar, enviar, excluir), descarta.
    if (state.selectedGallery !== gallery || state.images !== images || state.uploading || state.loadingGallery) return;
    showLiveStatus(`● Ao vivo · atualizado às ${new Date().toLocaleTimeString("pt-BR")}`);
    const current = { gallery, images, selection: state.selection, events: state.events, payment: state.payment, visitors: state.visitors || [] };
    const next = {
      gallery: data.gallery, images: data.images || [], selection: data.selection || [],
      events: data.events || [], payment: data.payment || null, visitors: data.visitors || [],
    };
    if (liveSnapshot(next) === liveSnapshot(current)) return;

    const known = new Set(current.visitors.map((item) => item.email));
    const arrived = next.visitors.filter((item) => !known.has(item.email));
    const galleryChanged = next.gallery.status !== gallery.status || next.gallery.updatedAt !== gallery.updatedAt;
    const photosChanged = JSON.stringify([next.images.map((image) => image.public_id), next.selection])
      !== JSON.stringify([images.map((image) => image.public_id), current.selection]);

    state.selectedGallery = next.gallery;
    state.images = next.images;
    state.selection = next.selection;
    state.events = next.events;
    state.payment = next.payment;
    state.visitors = next.visitors;

    if (galleryChanged && !Object.keys(readDraft()).length) renderSelectedGallery();
    else {
      renderStats();
      renderGalleryMeta(state.selectedGallery);
      renderEvents();
      renderSelectionLog();
      renderGalleryPayment();
      renderVisitors();
      renderFinalDelivery();
      exportCsvBtn.classList.toggle("disabled", !canExportSelection(state.selectedGallery));
      if (photosChanged) renderPhotos();
    }
    if (arrived.length) {
      showToast(arrived.length === 1
        ? `${arrived[0].name || arrived[0].email} entrou na galeria.`
        : `${arrived.length} pessoas entraram na galeria.`);
    }
  } catch {
    showLiveStatus("Sem atualização no momento. Tentando de novo…");
  } finally {
    liveBusy = false;
  }
}

setInterval(refreshLive, LIVE_INTERVAL_MS);
document.addEventListener("visibilitychange", refreshLive);

loadData().catch((err) => {
  showToast(err.message || "Erro ao carregar galerias.");
});
