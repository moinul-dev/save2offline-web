const API_BASE = "https://save2offline-api-production.up.railway.app";
const YT_RELAY_BASE = "https://save2offline-yt-relay.moinulislammohabbat723.workers.dev";

// Timeouts (ms) — Render /api/analyze took 8.6s even for invalid input and
// relay /extract took 9.8s, so every network call gets a hard timeout + retry.
const TIMEOUT_OEMBED = 15000;
const TIMEOUT_RELAY = 20000;
const TIMEOUT_BACKEND = 20000;
const TIMEOUT_EXTRACT = 30000;
const TIMEOUT_DOWNLOAD = 300000; // downloads need longer than analyze — slow Instagram/CDN fetches from the backend can take 2-3 min

let currentMedia = null;
let db = null;
let vaultObjectUrls = []; // tracked so we can revoke on re-render / delete
let reelsObjectUrls = [];
let reelsObserver = null;
let reelsSoundOn = true; // Reels play WITH sound by default; user can mute
let reelsSoundBlocked = false; // true when the browser blocked autoplay with sound

const request = indexedDB.open("Save2OfflineDB", 1);
request.onupgradeneeded = (e) => {
  db = e.target.result;
  if (!db.objectStoreNames.contains("media")) {
    db.createObjectStore("media", { keyPath: "id", autoIncrement: true });
  }
};
request.onsuccess = (e) => {
  db = e.target.result;
  renderVault();
  // FIX: if the user already opened the Reels tab while DB was still opening,
  // render the feed now instead of leaving it blank.
  if (document.getElementById("tab-reels").classList.contains("active")) renderReels();
};
request.onerror = () => {
  showStatus("Could not open the Offline Vault — browser storage may be blocked.", "error");
};

document.getElementById("cookieInput").value = localStorage.getItem("s2o_cookies") || "";
document.getElementById("cookieInput").addEventListener("input", (e) => {
  localStorage.setItem("s2o_cookies", e.target.value);
});
const clearCookiesBtn = document.getElementById("clearCookiesBtn");
if (clearCookiesBtn) clearCookiesBtn.addEventListener("click", () => {
  document.getElementById("cookieInput").value = "";
  localStorage.removeItem("s2o_cookies");
  showStatus("Saved cookies cleared from this browser.", "success");
});

// FIX (v26): Enter is handled by the <form> around the URL box in
// index.html (onsubmit -> analyzeLink). The old keydown listener is gone:
// with a form it would have fired analyzeLink twice on every Enter.

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- Inline status + toast (replace alert() as the only feedback) ---------- */

function showStatus(msg, kind = "info") {
  const box = document.getElementById("statusBox");
  if (!box) return;
  box.textContent = msg;
  box.className = kind; // "info" | "error" | "success"
}

function clearStatus() {
  const box = document.getElementById("statusBox");
  if (box) { box.textContent = ""; box.className = ""; }
}

// alert() is kept ONLY as a last-resort fallback inside toast() if the toast
// container is missing from the page — never as the primary feedback.
function toast(msg, opts = {}) {
  const container = document.getElementById("toastContainer");
  if (!container) { alert(msg); return; }
  const el = document.createElement("div");
  el.className = "toast" + (opts.kind ? " " + opts.kind : "");
  const span = document.createElement("span");
  span.textContent = msg;
  el.appendChild(span);
  if (opts.actionLabel && typeof opts.action === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = opts.actionLabel;
    btn.onclick = () => { opts.action(); el.remove(); };
    el.appendChild(btn);
  }
  container.appendChild(el);
  setTimeout(() => el.remove(), opts.ms || 6000);
}

/* ---------- fetch with timeout + one retry ---------- */

async function fetchWithTimeout(url, options = {}, timeoutMs = TIMEOUT_BACKEND, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      // Retry once on timeout / network error; a real HTTP response is returned above.
      const isTimeout = err && err.name === "AbortError";
      const isNetwork = err instanceof TypeError;
      if (attempt < retries && (isTimeout || isNetwork)) continue;
      throw lastErr;
    }
  }
  throw lastErr;
}

// FIX: res.blob() has no timeout of its own — a stalled stream left the UI
// stuck on "Downloading…" forever with both buttons disabled. Race it.
function blobWithTimeout(res, ms) {
  return Promise.race([
    res.blob(),
    new Promise((_, reject) => setTimeout(
      () => reject(Object.assign(new Error("Download timed out"), { name: "AbortError" })), ms))
  ]);
}

/* ---------- URL helpers / validation ---------- */

function isYouTubeUrl(url) { return /(?:youtube\.com|youtu\.be)/i.test(url); }
function isTikTokUrl(url) { return /tiktok\.com/i.test(url); }
function isFacebookUrl(url) { return /(?:facebook\.com|fb\.watch|fb\.com)/i.test(url); }
function isInstagramUrl(url) { return /instagram\.com/i.test(url); }
function isXUrl(url) { return /(?:x\.com|twitter\.com)/i.test(url); }

function extractYouTubeId(url) {
  const m = url.match(/(?:v=|\/shorts\/|youtu\.be\/|\/embed\/|\/live\/)([0-9A-Za-z_-]{11})/);
  return m ? m[1] : null;
}

// FIX: upfront validation — never call the backend with a bad link.
function validateUrl(url) {
  if (!/^https?:\/\//i.test(url)) return "Please enter a valid video link — it must start with http:// or https://.";
  if (!(isYouTubeUrl(url) || isTikTokUrl(url) || isFacebookUrl(url) || isInstagramUrl(url) || isXUrl(url))) {
    return "Please enter a valid link — only YouTube, TikTok, Facebook, Instagram or X links are supported.";
  }
  return null;
}

/* ---------- Tabs ---------- */

function switchTab(tab, btn) {
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
  if (btn) btn.classList.add("active");

  document.querySelectorAll(".tab-view").forEach(v => v.classList.remove("active"));
  document.querySelectorAll(".reel-slide video").forEach(v => v.pause());

  // FIX (was the critical Reels bug): 'active' was added to #reelsContainer
  // instead of the tab section #tab-reels, so the section stayed display:none
  // and the Reels Feed was always blank.
  const target = document.getElementById(`tab-${tab}`);
  if (target) target.classList.add("active");

  if (tab === "reels") renderReels();
  if (tab === "vault") renderVault();
}

/* ---------- Analyze ---------- */

async function analyzeLink() {
  const url = document.getElementById("urlInput").value.trim();
  const cookies = document.getElementById("cookieInput").value.trim();

  const bad = validateUrl(url);
  if (bad) {
    // FIX: error shows ONLY in the inline statusBox. The old code also
    // fired a toast with the same text, so the error appeared twice.
    showStatus(bad, "error");
    return;
  }
  clearStatus();

  const btn = document.getElementById("analyzeBtn");
  const skeleton = document.getElementById("skeletonBox");
  const resultBox = document.getElementById("resultBox");
  const hint = document.getElementById("resultHint");

  btn.disabled = true;
  skeleton.style.display = "block";
  resultBox.style.display = "none";
  if (hint) hint.style.display = "none";
  showStatus("Analyzing… if the server is waking up this can take ~10 seconds.", "info");

  try {
    if (isYouTubeUrl(url)) {
      const videoId = extractYouTubeId(url);
      if (!videoId) throw new Error("Please enter a valid YouTube link.");
      let title = "YouTube Video", uploader = "YouTube", thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      try {
        const oeRes = await fetchWithTimeout(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
          {}, TIMEOUT_OEMBED, 1
        );
        if (oeRes.ok) {
          const oe = await oeRes.json();
          title = oe.title || title;
          uploader = oe.author_name || uploader;
          thumbnail = oe.thumbnail_url || thumbnail;
        }
      } catch (_) { /* oEmbed is best-effort; defaults above are used instead */ }

      const ytData = { title, uploader, platform: "YouTube", thumbnail, resolutions: [1080, 720, 480, 360], engineType: "youtube", videoId, originalUrl: url };
      currentMedia = ytData;
      renderPreview(ytData);
      clearStatus();
      fillDurationInBackground(url);
      return;
    }

    if (isTikTokUrl(url)) {
      // FIX: call tikwm directly from the browser first. It allows CORS,
      // and the user's own connection gets the video where the relay's
      // datacenter IP gets "video not found" and yt-dlp gets status 10231.
      try {
        const twRes = await fetchWithTimeout(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`, {}, TIMEOUT_RELAY, 0);
        const tw = await twRes.json().catch(() => ({}));
        if (tw && tw.code === 0 && tw.data) {
          const d = tw.data;
          const tkData = { title: d.title || "TikTok Video", uploader: (d.author && d.author.nickname) || "TikTok Creator", platform: "TikTok", thumbnail: d.cover || d.origin_cover || "", duration: d.duration || 0, resolutions: [1080, 720], engineType: "tiktok", directVideo: d.hdplay || d.play, directAudio: d.music, originalUrl: url };
          currentMedia = tkData;
          renderPreview(tkData);
          clearStatus();
          return;
        }
      } catch (_) { /* fall through to relay, then backend */ }
      let relayFailed = false;
      try {
        const tkRes = await fetchWithTimeout(`${YT_RELAY_BASE}/tiktok`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetUrl: url })
        }, TIMEOUT_RELAY, 1);
        const tk = await tkRes.json();
        if (tk.ok) {
          const tkData = { title: tk.title, uploader: tk.uploader, platform: "TikTok", thumbnail: tk.thumbnail, resolutions: [1080, 720], engineType: "tiktok", directVideo: tk.videoUrl, directAudio: tk.audioUrl, originalUrl: url };
          currentMedia = tkData;
          renderPreview(tkData);
          clearStatus();
          fillDurationInBackground(url);
          return;
        }
        // Relay ok:false also falls through to the backend now — the
        // backend (yt-dlp) can often handle what the relay cannot, e.g.
        // photo posts. Only the backend's own error is shown to the user.
        relayFailed = true;
        showStatus("TikTok relay could not get this video, trying the backend…", "info");
      } catch (err) {
        relayFailed = true; // relay unreachable/timed out -> try backend below
        showStatus("TikTok relay is unreachable, trying the backend…", "info");
      }
      if (!relayFailed) return;
    }

    if (isFacebookUrl(url) && !cookies) {
      let relayFailed = false;
      try {
        const fbRes = await fetchWithTimeout(`${YT_RELAY_BASE}/facebook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetUrl: url })
        }, TIMEOUT_RELAY, 1);
        const fb = await fbRes.json();
        if (fb.ok) {
          const fbData = { title: fb.title, uploader: fb.uploader, platform: "Facebook", thumbnail: fb.thumbnail, resolutions: [1080, 720], engineType: "facebook", hdUrl: fb.hdUrl, sdUrl: fb.sdUrl, originalUrl: url };
          currentMedia = fbData;
          renderPreview(fbData);
          clearStatus();
          fillDurationInBackground(url);
          return;
        }
        // Same as TikTok — fall through to the backend (needed for
        // photo posts, which the relay cannot extract).
        relayFailed = true;
        showStatus("Facebook relay could not get this video, trying the backend…", "info");
      } catch (err) {
        relayFailed = true;
        showStatus("Facebook relay is unreachable, trying the backend…", "info");
      }
      if (!relayFailed) return;
    }

    showStatus("Server is waking up, please wait… first use can take ~10 seconds (Render cold start).", "info");
    const res = await fetchWithTimeout(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: cookies || null })
    }, TIMEOUT_BACKEND, 1);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || "Could not process this link.");

    currentMedia = { ...data, engineType: "backend", originalUrl: url };
    renderPreview(currentMedia);
    clearStatus();
  } catch (err) {
    // FIX: a network failure used to show the cryptic "Error: Failed to
    // fetch" — say plainly the server is not responding right now.
    const msg = err && err.name === "AbortError"
      ? "The server is taking too long to respond (timeout). It may be waking up — please try again."
      : err instanceof TypeError
        ? "The server is not responding right now — please try again in a moment."
        : "Error: " + (err.message || "Could not process this link.");
    showStatus(msg, "error");
    if (hint) hint.style.display = "block";
  } finally {
    btn.disabled = false;
    skeleton.style.display = "none";
  }
}

// FIX: relay paths (YouTube/TikTok/Facebook) return no duration, so ask the
// backend once in the background and fill it into the card when it answers.
// Best-effort and silent — the card simply stays without a duration on failure.
async function fillDurationInBackground(url) {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: null })
    }, TIMEOUT_BACKEND, 0);
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    if (!data || !data.duration) return;
    if (!currentMedia || currentMedia.originalUrl !== url) return;
    currentMedia.duration = data.duration;
    const el = document.getElementById("resDuration");
    if (el) el.textContent = "Duration: " + formatDuration(data.duration);
  } catch (_) { /* silent */ }
}

function formatDuration(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/* ---------- Preview ---------- */

// FIX: the Format dropdown now adapts the other controls — MP3 shows audio
// bitrates, GIF hides Quality and notes the 10-second cap, MP4 shows resolutions.
function updateModeControls() {
  const sel = document.getElementById("modeSelect");
  const q = document.getElementById("qualitySelect");
  const hint = document.getElementById("gifHint");
  if (!sel || !q) return;
  const mode = sel.value;
  if (mode === "audio") {
    q.innerHTML = `<option value="320" selected>320 kbps</option><option value="192">192 kbps</option><option value="128">128 kbps</option>`;
    q.style.display = "";
    if (hint) hint.style.display = "none";
  } else if (mode === "gif") {
    q.style.display = "none";
    if (hint) hint.style.display = "block";
  } else {
    const res = (currentMedia && currentMedia.resolutions) || [1080, 720, 480, 360];
    q.innerHTML = res.map(r => `<option value="${r}" ${r === 720 ? "selected" : ""}>${r}p</option>`).join("");
    q.style.display = "";
    if (hint) hint.style.display = "none";
  }
}

function renderPreview(data) {
  const box = document.getElementById("resultBox");
  const hint = document.getElementById("resultHint");
  if (hint) hint.style.display = "none";
  // FIX: photo posts (Instagram/Facebook) get a photo card instead of video
  // controls — a photo has no format, quality or trim.
  if (data.mediaType === "image") {
    box.innerHTML = `
      <div class="preview-grid">
        <img class="thumb" src="${esc(data.thumbnail)}" alt="Photo" onerror="this.style.display='none'" />
        <div>
          <span class="badge">${esc(data.platform)} • PHOTO</span>
          <h3 style="margin: 8px 0; font-size: 1.05rem;">${esc(data.title)}</h3>
          <p style="color: var(--muted); font-size: 0.82rem;">Creator: ${esc(data.uploader)}</p>
        </div>
      </div>
      <div class="action-bar">
        <button class="btn-primary" id="saveVaultBtn" onclick="downloadMedia(true)">⚡ Save Photo to Vault</button>
        <button class="btn-secondary" id="directDlBtn" onclick="downloadMedia(false)">⬇ Download Photo</button>
      </div>
    `;
    box.style.display = "block";
    return;
  }
  const resOptions = (data.resolutions || [1080, 720, 480]).map(r => `<option value="${r}" ${r === 720 ? "selected" : ""}>${r}p</option>`).join("");

  box.innerHTML = `
    <div class="preview-grid">
      <img class="thumb" src="${esc(data.thumbnail)}" alt="Thumbnail" onerror="this.style.display='none'" />
      <div>
        <span class="badge">${esc(data.platform)}</span>
        <h3 style="margin: 8px 0; font-size: 1.05rem;">${esc(data.title)}</h3>
        <p style="color: var(--muted); font-size: 0.82rem;">Creator: ${esc(data.uploader)}</p>
        <p style="color: var(--muted); font-size: 0.82rem;" id="resDuration">${data.duration ? "Duration: " + formatDuration(data.duration) : ""}</p>
      </div>
    </div>

    <div class="controls-row">
      <select id="modeSelect" aria-label="Format" onchange="updateModeControls()">
        <option value="video">MP4 Video</option>
        <option value="audio">MP3 Audio</option>
        <option value="gif">GIF</option>
      </select>
      <select id="qualitySelect" aria-label="Quality">${resOptions}</select>
      <input type="text" id="startTime" placeholder="Trim Start (00:00:05)" />
      <input type="text" id="endTime" placeholder="Trim End (00:00:20)" />
    </div>
    <p id="gifHint" style="display:none; color: var(--muted); font-size: 0.82rem; margin: 2px 0 8px;">GIF is limited to the first 10 seconds (or your trim).</p>

    <div class="action-bar">
      <button class="btn-primary" id="saveVaultBtn" onclick="downloadMedia(true)">⚡ Save to Offline Vault</button>
      <button class="btn-secondary" id="directDlBtn" onclick="downloadMedia(false)">⬇ Direct Device Download</button>
    </div>
  `;
  box.style.display = "block";
  updateModeControls();
  // FIX: scroll the result into view so the Save/Download buttons are not
  // left half-hidden behind the fixed bottom nav after Analyze.
  box.scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ---------- Vault helpers ---------- */

function getAllVaultItems() {
  return new Promise((resolve, reject) => {
    if (!db) { reject(new Error("The Vault is not ready yet.")); return; }
    const req = db.transaction("media", "readonly").objectStore("media").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(new Error("Could not read the Vault."));
  });
}

// FIX (2026-12-11): the old title fallback matched on ANY shared title,
// and Facebook videos analysed through the relay all get the same generic
// title ("Facebook Video" when the page has no <title>, or the page name),
// so after saving ONE Facebook video every later Facebook download was
// wrongly blocked as "Already in Vault" even though it was not in the Vault.
// The title fallback now only fires for a real, specific title AND only
// for legacy items saved without a URL — when the stored item HAS a URL
// that differs, it is a different video and the title must not match.
const GENERIC_TITLES = new Set([
  "", "facebook", "facebook video", "video", "untitled media",
  "tiktok video", "save2offline", "save2offline_media",
  "photo", "instagram photo", "x video"
]);
async function findDuplicate(mode, quality) {
  const items = await getAllVaultItems();
  const url = currentMedia.originalUrl;
  const title = (currentMedia.title || "").trim();
  const specificTitle = Boolean(title) && !GENERIC_TITLES.has(title.toLowerCase());
  return items.find(i => {
    // Same source URL = same video (the reliable check).
    if (url && i.originalUrl && i.originalUrl === url) return true;
    // Title fallback: legacy items without a stored URL only, specific title only.
    if (specificTitle && !i.originalUrl &&
        i.title === currentMedia.title && i.type === mode && i.quality === quality) return true;
    return false;
  }) || null;
}

function addVaultItem(item) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("media", "readwrite");
    const req = tx.objectStore("media").add(item);
    // FIX: tx.onerror — quota/full er clear error message.
    tx.onerror = () => reject(new Error("Vault is full / storage quota reached — delete old videos and try again."));
    tx.oncomplete = () => resolve(req.result);
  });
}

async function vaultCount() {
  try { return (await getAllVaultItems()).length; } catch (_) { return 0; }
}

function formatBytes(n) {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + " " + units[i];
}

/* ---------- Save / Download ---------- */

function setBusy(busy, label) {
  ["saveVaultBtn", "directDlBtn"].forEach(id => {
    const b = document.getElementById(id);
    if (b) b.disabled = busy;
  });
  if (label) showStatus(label, "info");
}

async function saveOrDownloadFromProxy(rawUrl, filename, saveOffline, platformName, mode, quality, timeoutMs = TIMEOUT_DOWNLOAD, retries = 1) {
  const proxyUrl = `${YT_RELAY_BASE}/proxy?url=${encodeURIComponent(rawUrl)}&name=${encodeURIComponent(filename)}`;
  if (saveOffline) {
    showStatus("Saving to Vault…", "info");
    const fileRes = await fetchWithTimeout(proxyUrl, {}, timeoutMs, retries);
    if (!fileRes.ok) throw new Error("Could not save to the Offline Vault.");
    const blob = await blobWithTimeout(fileRes, timeoutMs);
    await addVaultItem({
      title: currentMedia.title,
      platform: platformName,
      type: mode,
      quality: quality,
      originalUrl: currentMedia.originalUrl, // FIX: stored so duplicates can be detected
      blob: blob,
      createdAt: Date.now()
    });
    if (navigator.vibrate) navigator.vibrate(15);
    const count = await vaultCount();
    toast(`✅ Saved to Vault! (${count} items)`, {
      kind: "success",
      actionLabel: "View in Vault",
      action: () => switchTab("vault", document.querySelectorAll(".nav-btn")[1])
    });
    showStatus("✅ Saved to Vault — you can watch it offline.", "success");
  } else {
    // FIX: prefer fetching the proxy as a blob and clicking an object URL,
    // so a real file download happens. Old anchor method kept as fallback.
    showStatus("Downloading…", "info");
    try {
      const fileRes = await fetchWithTimeout(proxyUrl, {}, timeoutMs, retries);
      if (!fileRes.ok) throw new Error("Download failed.");
      const blob = await blobWithTimeout(fileRes, timeoutMs);
      triggerBlobDownload(blob, filename);
    } catch (_) {
      const a = document.createElement("a");
      a.href = proxyUrl;
      a.download = filename;
      a.target = "_blank";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    toast("⬇ Download started.", { kind: "success" });
    showStatus("⬇ Download started.", "success");
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

// FIX (v31): background downloads — Render's free tier kills connections
// after ~270s, so long/slow downloads (Facebook long videos, slow
// Instagram fetches) can never finish on the synchronous endpoint. The
// backend runs them as a job (one at a time) and we poll until it is ready.
async function downloadViaJob(url, mode, quality, start_time, end_time, cookies) {
  showStatus("Preparing in the background… this can take a few minutes for long videos. Keep this tab open — it will download by itself when ready.", "info");
  const createRes = await fetchWithTimeout(`${API_BASE}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, mode, quality, start_time, end_time, cookies })
  }, TIMEOUT_BACKEND, 0);
  const created = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !created.job_id) throw new Error(created.detail || "Could not start the background download.");
  const jobId = created.job_id;
  const started = Date.now();
  while (Date.now() - started < 30 * 60 * 1000) {
    await new Promise(r => setTimeout(r, 10000));
    const stRes = await fetchWithTimeout(`${API_BASE}/api/jobs/${jobId}`, {}, TIMEOUT_BACKEND, 0);
    const st = await stRes.json().catch(() => ({}));
    if (!stRes.ok) throw new Error(st.detail || "Background download status check failed.");
    if (st.status === "done") {
      showStatus("Your download is ready — starting…", "success");
      const fileRes = await fetchWithTimeout(`${API_BASE}/api/jobs/${jobId}/download`, {}, TIMEOUT_DOWNLOAD, 0);
      if (!fileRes.ok) throw new Error("Download is ready but the file could not be fetched.");
      return await blobWithTimeout(fileRes, TIMEOUT_DOWNLOAD);
    }
    if (st.status === "failed") throw new Error(st.error || "Background download failed.");
    const pct = typeof st.progress === "number" && st.progress > 0 ? ` (${st.progress}%)` : "";
    const waiting = st.status === "queued" ? "Waiting for the previous download to finish… " : "";
    showStatus(`Preparing in the background…${pct} ${waiting}Keep this tab open — it will download by itself when ready.`, "info");
  }
  throw new Error("Background download is taking too long — please try again later.");
}

async function downloadMedia(saveOffline) {
  if (!currentMedia) { toast("Analyze a link first.", { kind: "error" }); return; }
  // FIX: photo cards have no mode/quality/trim controls — guard every read.
  const modeEl = document.getElementById("modeSelect");
  const mode = modeEl ? modeEl.value : (currentMedia.mediaType === "image" ? "photo" : "video");
  const qualityEl = document.getElementById("qualitySelect");
  const quality = qualityEl ? (parseInt(qualityEl.value) || 720) : 720;
  const startEl = document.getElementById("startTime"), endEl = document.getElementById("endTime");
  const start_time = (startEl ? startEl.value.trim() : "") || null;
  const end_time = (endEl ? endEl.value.trim() : "") || null;
  const cookies = document.getElementById("cookieInput").value.trim() || null;
  if (currentMedia.duration && currentMedia.duration > 600) {
    showStatus("Long video — download may take a couple of minutes, please wait…", "info");
  }

  const needsTrimOrGif = Boolean(start_time || end_time || mode === "gif");

  // FIX: disable BOTH buttons while busy (was: only the clicked one).
  setBusy(true, saveOffline ? "Saving to Vault…" : "Preparing download…");

  try {
    const ext = mode === "audio" ? "mp3" : mode === "gif" ? "gif" : mode === "photo" ? "jpg" : "mp4";
    const asciiSafe = currentMedia.title.replace(/[^\x20-\x7E]/g, "").replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 40) || "Save2Offline_Media";
    const filename = `${asciiSafe}${needsTrimOrGif ? "_trimmed" : ""}.${ext}`;

    // FIX: duplicate check before any download/save work.
    if (saveOffline) {
      const dup = await findDuplicate(mode, quality);
      if (dup) {
        toast("Already in Vault — this video is already saved.", {
          kind: "info",
          actionLabel: "View in Vault",
          action: () => switchTab("vault", document.querySelectorAll(".nav-btn")[1])
        });
        showStatus("Already in Vault — this video is already saved.", "info");
        return;
      }
    }

    // FIX: YouTube audio goes straight to the backend — the relay proxy
    // streams googlevideo audio at ~3 KB/s (YouTube throttles datacenter
    // IPs), so MP3 downloads hung for minutes.
    // FIX (v33): the relay's muxed stream tops out at 360p (itag 18), so
    // relay-first silently delivered 360p even when 720/1080 was selected.
    // The backend now delivers true quality fast (H.264+AAC stream-copy),
    // so the relay is only the fast path for 360p selections; higher
    // qualities go to the backend (job for long videos, below).
    if (currentMedia.engineType === "youtube" && !needsTrimOrGif && mode !== "audio" && quality <= 360) {
      try {
        showStatus("Preparing stream… (about 10s)", "info");
        const res = await fetchWithTimeout(`${YT_RELAY_BASE}/extract`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId: currentMedia.videoId, mode, quality })
        }, TIMEOUT_DOWNLOAD, 1);
        const data = await res.json().catch(() => ({}));
        if (!data.ok || !data.url) throw new Error(data.error || "Could not get the YouTube stream.");
        await saveOrDownloadFromProxy(data.url, filename, saveOffline, "YouTube", mode, quality, 45000, 0);
        return;
      } catch (relayErr) {
        showStatus("Direct stream failed, trying the backend…", "info");
      }
    }

    if (currentMedia.engineType === "tiktok" && !needsTrimOrGif) {
      const targetStream = mode === "audio" ? currentMedia.directAudio : currentMedia.directVideo;
      if (targetStream) {
        try {
          await saveOrDownloadFromProxy(targetStream, filename, saveOffline, "TikTok", mode, quality, 45000, 0);
          return;
        } catch (relayErr) {
          showStatus("Direct stream failed, trying the backend…", "info");
        }
      }
    }

    if (currentMedia.engineType === "facebook" && !needsTrimOrGif && mode === "video") {
      const targetStream = quality >= 720 ? currentMedia.hdUrl : currentMedia.sdUrl;
      if (targetStream) {
        try {
          await saveOrDownloadFromProxy(targetStream, filename, saveOffline, "Facebook", mode, quality, 45000, 0);
          return;
        } catch (relayErr) {
          showStatus("Direct stream failed, trying the backend…", "info");
        }
      }
    }

    // FIX (v31): Facebook videos and long videos go straight to a background
    // job — the synchronous download dies at Render's ~270s cutoff. Any
    // other sync download that dies on a network error falls back to a job.
    const needsBackground = (currentMedia.platform || "").toLowerCase() === "facebook"
      || (currentMedia.duration && currentMedia.duration > 180);
    let blob;
    if (needsBackground) {
      blob = await downloadViaJob(currentMedia.originalUrl, mode, quality, start_time, end_time, cookies);
    } else {
      try {
        showStatus(mode === "audio" ? "Preparing audio… (about 10s)" : mode === "gif" ? "Making your GIF… (about 10s)" : mode === "photo" ? "Downloading photo…" : "Merging audio & video… (can take a couple of minutes on slow connections)", "info");
        const res = await fetchWithTimeout(`${API_BASE}/api/download`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: currentMedia.originalUrl,
            mode, quality, start_time, end_time, cookies
          })
        }, TIMEOUT_DOWNLOAD, 1);

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.detail || "Download failed.");
        }

        blob = await blobWithTimeout(res, TIMEOUT_DOWNLOAD);
      } catch (syncErr) {
        const isNetwork = syncErr instanceof TypeError || syncErr.name === "AbortError"
          || /failed to fetch|timed out|timeout|network/i.test(syncErr.message || "");
        if (!isNetwork) throw syncErr;
        showStatus("Direct download timed out — switching to background download…", "info");
        blob = await downloadViaJob(currentMedia.originalUrl, mode, quality, start_time, end_time, cookies);
      }
    }
    // FIX: photo downloads take their real extension from the file type.
    let finalFilename = filename;
    if (mode === "photo" && blob.type) {
      const photoExt = blob.type.includes("png") ? "png" : blob.type.includes("webp") ? "webp" : "jpg";
      finalFilename = filename.replace(/\.[a-z0-9]+$/i, "." + photoExt);
    }

    if (saveOffline) {
      showStatus("Saving to Vault…", "info");
      await addVaultItem({
        title: currentMedia.title,
        platform: currentMedia.platform,
        type: mode,
        quality: quality,
        originalUrl: currentMedia.originalUrl,
        blob: blob,
        createdAt: Date.now()
      });
      if (navigator.vibrate) navigator.vibrate(15);
      const count = await vaultCount();
      toast(`✅ Saved to Vault! (${count} items)`, {
        kind: "success",
        actionLabel: "View in Vault",
        action: () => switchTab("vault", document.querySelectorAll(".nav-btn")[1])
      });
      showStatus("✅ Saved to Vault — you can watch it offline.", "success");
    } else {
      showStatus("Downloading…", "info");
      triggerBlobDownload(blob, finalFilename);
      toast("⬇ Download started.", { kind: "success" });
      showStatus("⬇ Download started.", "success");
    }
  } catch (err) {
    const msg = err && err.name === "AbortError"
      ? "Download timed out — the server may be waking up, please try again."
      : err instanceof TypeError
        ? "The server is not responding right now — please try again in a moment."
        : "Error: " + (err.message || "Download failed.");
    showStatus(msg, "error");
  } finally {
    setBusy(false);
  }
}

/* ---------- Vault rendering ---------- */

function revokeUrls(list) {
  list.forEach(u => { try { URL.revokeObjectURL(u); } catch (_) {} });
  list.length = 0;
}

function renderVault() {
  if (!db) return;
  const grid = document.getElementById("vaultGrid");
  const stats = document.getElementById("vaultStats");
  const tx = db.transaction("media", "readonly");
  const req = tx.objectStore("media").getAll();

  req.onsuccess = () => {
    const items = req.result.reverse();
    // FIX: revoke old object URLs before re-rendering (was: leaked on every render).
    revokeUrls(vaultObjectUrls);
    const totalSize = items.reduce((sum, i) => sum + (i.blob && i.blob.size ? i.blob.size : 0), 0);
    if (stats) stats.innerText = totalSize > 0
      ? `${items.length} Items • ${formatBytes(totalSize)}`
      : `${items.length} Items`;
    if (!items.length) {
      grid.innerHTML = `<p style="color:var(--muted);">Your Vault is empty. Save any video from the Extract tab.</p>`;
      return;
    }
    grid.innerHTML = items.map(item => {
      // FIX: a broken/corrupt blob must render as a "Broken file" card with
      // only a Delete button — never break the whole grid.
      let url = null;
      try {
        if (!item.blob || typeof item.blob.size !== "number") throw new Error("no blob");
        url = URL.createObjectURL(item.blob);
        vaultObjectUrls.push(url);
      } catch (_) {
        return `
          <div class="vault-item">
            <div class="broken-card">⚠ Broken file</div>
            <div class="vault-meta">
              <div class="vault-title">${esc(item.title)}</div>
              <div style="display:flex; justify-content:flex-end;">
                <button class="btn-secondary" style="padding:4px 10px;" onclick="deleteVaultItem(${item.id})">Delete</button>
              </div>
            </div>
          </div>
        `;
      }
      const preview = (item.type === "gif" || item.type === "photo")
        ? `<img src="${url}" />`
        : `<video src="${url}" controls preload="metadata"></video>`;
      return `
        <div class="vault-item">
          ${preview}
          <div class="vault-meta">
            <div class="vault-title">${esc(item.title)}</div>
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span class="badge">${esc((item.type || "").toUpperCase())}</span>
              <button class="btn-secondary" style="padding:4px 10px;" onclick="deleteVaultItem(${item.id})">Delete</button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  };
  req.onerror = () => {
    if (grid) grid.innerHTML = `<p style="color:var(--muted);">Could not load the Vault. Refresh the page and try again.</p>`;
  };
}

// FIX: confirm before delete + revoke object URLs on delete.
function deleteVaultItem(id) {
  if (!confirm("Delete this video from the Vault?")) return;
  if (!db) return;
  const tx = db.transaction("media", "readwrite");
  tx.objectStore("media").delete(id);
  tx.oncomplete = () => { revokeUrls(vaultObjectUrls); renderVault(); toast("🗑 Deleted from the Vault.", { kind: "info" }); };
  tx.onerror = () => toast("Could not delete.", { kind: "error" });
}

/* ---------- Reels feed ---------- */

function renderReels() {
  // FIX: guard like renderVault() — DB ready na hole kichu koro na.
  // DB open howar pore request.onsuccess theke abar call kora hoy.
  if (!db) return;
  const container = document.getElementById("reelsContainer");
  if (!container) return;
  const tx = db.transaction("media", "readonly");
  const req = tx.objectStore("media").getAll();

  req.onsuccess = () => {
    const videos = req.result.filter(i => i.type === "video").reverse();
    if (reelsObserver) { reelsObserver.disconnect(); reelsObserver = null; }
    revokeUrls(reelsObjectUrls);
    if (!videos.length) {
      container.innerHTML = `<div class="reel-slide"><p style="color:var(--muted);">Save at least 1 video to the Offline Vault to see it in the Reels Feed.</p></div>`;
      return;
    }

    container.innerHTML = videos.map(v => {
      let url = null;
      try {
        if (!v.blob) throw new Error("no blob");
        url = URL.createObjectURL(v.blob);
        reelsObjectUrls.push(url);
      } catch (_) {
        // Broken blob in Reels: show a card, never break the feed.
        return `
          <div class="reel-slide">
            <div class="reel-overlay">
              <div class="reel-info">
                <span class="badge">BROKEN FILE</span>
                <h4>${esc(v.title)}</h4>
              </div>
            </div>
          </div>
        `;
      }
      // FIX: reels play WITH sound by default. Browsers only allow sound
      // after a user gesture, so if autoplay-with-sound is blocked we fall
      // back to muted + a "Tap for sound" hint, and the next tap unmutes.
      return `
        <div class="reel-slide">
          <video src="${url}" loop playsinline ${reelsSoundOn ? "" : "muted"} preload="metadata" onclick="this.paused ? this.play() : this.pause()"></video>
          <div class="sound-hint" style="display:none; position:absolute; top:14px; left:50%; transform:translateX(-50%); background:rgba(15,23,42,0.85); padding:8px 14px; border-radius:999px; font-size:0.82rem; white-space:nowrap;">🔊 Tap for sound</div>
          <div class="reel-overlay">
            <div class="reel-info">
              <span class="badge">${esc(v.platform)} • OFFLINE</span>
              <h4>${esc(v.title)}</h4>
            </div>
            <div style="display:flex; gap:8px; flex-shrink:0;">
              <button class="mute-pill" type="button" onclick="toggleMute(this)">${reelsSoundOn ? "🔊 Sound On" : "🔇 Muted"}</button>
              <button class="mute-pill" type="button" onclick="downloadReel(this)">⬇ Download</button>
            </div>
          </div>
        </div>
      `;
    }).join("");

    reelsObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const vid = entry.target.querySelector("video");
        if (!vid) return;
        if (entry.isIntersecting) {
          vid.muted = !reelsSoundOn;
          const p = vid.play();
          if (p) p.catch(() => {
            // Browser blocked autoplay with sound: play muted instead and
            // show the "Tap for sound" hint. The next tap unmutes.
            reelsSoundBlocked = true;
            vid.muted = true;
            vid.play().catch(() => {});
            const h = entry.target.querySelector(".sound-hint");
            if (h) h.style.display = "block";
          });
        } else vid.pause();
      });
    }, { threshold: 0.7 });

    document.querySelectorAll(".reel-slide").forEach(slide => reelsObserver.observe(slide));

    // First tap anywhere in the feed unmutes (after a gesture, browsers
    // allow sound). Only needed when autoplay-with-sound was blocked.
    container.onpointerdown = () => {
      if (!reelsSoundBlocked) return;
      reelsSoundBlocked = false;
      reelsSoundOn = true;
      document.querySelectorAll(".reel-slide video").forEach(v => { v.muted = false; });
      document.querySelectorAll(".sound-hint").forEach(h => { h.style.display = "none"; });
      document.querySelectorAll(".reel-slide .mute-pill").forEach(b => {
        if (b.textContent.includes("Muted")) b.textContent = "🔊 Sound On";
      });
      const current = document.querySelector(".reel-slide video:not([paused])");
      if (current && current.paused) current.play().catch(() => {});
    };
  };
}

function toggleMute(btn) {
  reelsSoundOn = !reelsSoundOn;
  reelsSoundBlocked = false;
  document.querySelectorAll(".reel-slide video").forEach(v => { v.muted = !reelsSoundOn; });
  document.querySelectorAll(".reel-slide .mute-pill").forEach(b => {
    if (b.textContent.includes("Muted") || b.textContent.includes("Sound On")) {
      b.textContent = reelsSoundOn ? "🔊 Sound On" : "🔇 Muted";
    }
  });
  const slide = btn.closest(".reel-slide");
  const vid = slide ? slide.querySelector("video") : null;
  if (vid && reelsSoundOn && vid.paused) vid.play().catch(() => {});
}

// FIX: download the reel's video file straight from the Vault blob.
function downloadReel(btn) {
  const slide = btn.closest(".reel-slide");
  const vid = slide ? slide.querySelector("video") : null;
  const title = slide ? (slide.querySelector("h4") ? slide.querySelector("h4").textContent : "Save2Offline_Reel") : "Save2Offline_Reel";
  if (!vid || !vid.src) { toast("Video is not ready yet.", { kind: "error" }); return; }
  const safe = title.replace(/[^\x20-\x7E]/g, "").replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 40) || "Save2Offline_Reel";
  const a = document.createElement("a");
  a.href = vid.src;
  a.download = safe + ".mp4";
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast("⬇ Download started.", { kind: "success" });
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js");
}
