const API_BASE = "https://save2offline-api.onrender.com";
const YT_RELAY_BASE = "https://save2offline-yt-relay.moinulislammohabbat723.workers.dev";

// Timeouts (ms) — Render /api/analyze took 8.6s even for invalid input and
// relay /extract took 9.8s, so every network call gets a hard timeout + retry.
const TIMEOUT_OEMBED = 15000;
const TIMEOUT_RELAY = 20000;
const TIMEOUT_BACKEND = 20000;
const TIMEOUT_EXTRACT = 30000;

let currentMedia = null;
let db = null;
let vaultObjectUrls = []; // tracked so we can revoke on re-render / delete
let reelsObjectUrls = [];
let reelsObserver = null;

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
  showStatus("Offline Vault (IndexedDB) khola jayni — browser storage block thakte pare.", "error");
};

document.getElementById("cookieInput").value = localStorage.getItem("s2o_cookies") || "";
document.getElementById("cookieInput").addEventListener("input", (e) => {
  localStorage.setItem("s2o_cookies", e.target.value);
});

// FIX: pressing Enter in the URL box triggers Analyze (was: nothing happened).
document.getElementById("urlInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); analyzeLink(); }
});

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
  if (!/^https?:\/\//i.test(url)) return "Sothik video link din — link http:// ba https:// diye shuru hote hobe.";
  if (!(isYouTubeUrl(url) || isTikTokUrl(url) || isFacebookUrl(url) || isInstagramUrl(url) || isXUrl(url))) {
    return "Sothik video link din — sudhu YouTube, TikTok, Facebook, Instagram ba X link support kore.";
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
  showStatus("Analyzing… server waking up hole ektu wait korun (~10s lagte pare).", "info");

  try {
    if (isYouTubeUrl(url)) {
      const videoId = extractYouTubeId(url);
      if (!videoId) throw new Error("Sothik YouTube link din.");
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
      return;
    }

    if (isTikTokUrl(url)) {
      // FIX: relay ok:false now shows its error immediately and does NOT
      // fall through to the slow Render backend. Only a relay network
      // failure (fetch threw) falls through to the backend.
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
          return;
        }
        throw new Error(tk.error || tk.message || "TikTok link theke video pawa jayni.");
      } catch (err) {
        if (err instanceof TypeError || err.name === "AbortError") {
          relayFailed = true; // relay unreachable/timed out -> try backend below
          showStatus("TikTok relay reach kora jayni, backend diye try korchi…", "info");
        } else {
          throw err; // relay answered ok:false -> show its error, stop here
        }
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
          return;
        }
        throw new Error(fb.error || fb.message || "Facebook link theke video pawa jayni.");
      } catch (err) {
        if (err instanceof TypeError || err.name === "AbortError") {
          relayFailed = true;
          showStatus("Facebook relay reach kora jayni, backend diye try korchi…", "info");
        } else {
          throw err; // relay answered ok:false -> show its error, stop here
        }
      }
      if (!relayFailed) return;
    }

    showStatus("Server waking up, please wait… first use-e ~10s lagte pare (Render cold start).", "info");
    const res = await fetchWithTimeout(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: cookies || null })
    }, TIMEOUT_BACKEND, 1);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || "Link process kora jayni.");

    currentMedia = { ...data, engineType: "backend", originalUrl: url };
    renderPreview(currentMedia);
    clearStatus();
  } catch (err) {
    const msg = err && err.name === "AbortError"
      ? "Server respond korte deri korche (timeout). Server waking up hote pare — abar try korun."
      : "Error: " + (err.message || "Link process kora jayni.");
    showStatus(msg, "error");
    if (hint) hint.style.display = "block";
  } finally {
    btn.disabled = false;
    skeleton.style.display = "none";
  }
}

/* ---------- Preview ---------- */

function renderPreview(data) {
  const box = document.getElementById("resultBox");
  const hint = document.getElementById("resultHint");
  if (hint) hint.style.display = "none";
  const resOptions = (data.resolutions || [1080, 720, 480]).map(r => `<option value="${r}" ${r === 720 ? "selected" : ""}>${r}p</option>`).join("");

  box.innerHTML = `
    <div class="preview-grid">
      <img class="thumb" src="${esc(data.thumbnail)}" alt="Thumbnail" onerror="this.style.display='none'" />
      <div>
        <span class="badge">${esc(data.platform)}</span>
        <h3 style="margin: 8px 0; font-size: 1.05rem;">${esc(data.title)}</h3>
        <p style="color: var(--muted); font-size: 0.82rem;">Creator: ${esc(data.uploader)}</p>
      </div>
    </div>

    <div class="controls-row">
      <select id="modeSelect" aria-label="Format">
        <option value="video">MP4 Video</option>
        <option value="audio">MP3 Audio</option>
        <option value="gif">GIF</option>
      </select>
      <select id="qualitySelect" aria-label="Quality">${resOptions}</select>
      <input type="text" id="startTime" placeholder="Trim Start (00:00:05)" />
      <input type="text" id="endTime" placeholder="Trim End (00:00:20)" />
    </div>

    <div class="action-bar">
      <button class="btn-primary" id="saveVaultBtn" onclick="downloadMedia(true)">⚡ Save to Offline Vault</button>
      <button class="btn-secondary" id="directDlBtn" onclick="downloadMedia(false)">⬇ Direct Device Download</button>
    </div>
  `;
  box.style.display = "block";
}

/* ---------- Vault helpers ---------- */

function getAllVaultItems() {
  return new Promise((resolve, reject) => {
    if (!db) { reject(new Error("Vault ekhono ready hoyni.")); return; }
    const req = db.transaction("media", "readonly").objectStore("media").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(new Error("Vault pora jayni."));
  });
}

// FIX: duplicate check before saving — same originalUrl + title + mode + quality.
async function findDuplicate(mode, quality) {
  const items = await getAllVaultItems();
  return items.find(i =>
    (i.originalUrl && currentMedia.originalUrl && i.originalUrl === currentMedia.originalUrl) ||
    (i.title === currentMedia.title && i.type === mode && i.quality === quality)
  ) || null;
}

function addVaultItem(item) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("media", "readwrite");
    const req = tx.objectStore("media").add(item);
    // FIX: tx.onerror — quota/full er clear error message.
    tx.onerror = () => reject(new Error("Vault full / storage quota sesh — purono video delete kore abar try korun."));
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

async function saveOrDownloadFromProxy(rawUrl, filename, saveOffline, platformName, mode, quality) {
  const proxyUrl = `${YT_RELAY_BASE}/proxy?url=${encodeURIComponent(rawUrl)}&name=${encodeURIComponent(filename)}`;
  if (saveOffline) {
    showStatus("Saving to Vault…", "info");
    const fileRes = await fetchWithTimeout(proxyUrl, {}, TIMEOUT_EXTRACT, 1);
    if (!fileRes.ok) throw new Error("Offline Vault-e save kora jayni.");
    const blob = await fileRes.blob();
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
    toast(`✅ Vault-e save hoyeche! (${count} items)`, {
      kind: "success",
      actionLabel: "View in Vault",
      action: () => switchTab("vault", document.querySelectorAll(".nav-btn")[1])
    });
    showStatus("✅ Vault-e save hoyeche — internet charai dekhte parben.", "success");
  } else {
    // FIX: prefer fetching the proxy as a blob and clicking an object URL,
    // so a real file download happens. Old anchor method kept as fallback.
    showStatus("Downloading…", "info");
    try {
      const fileRes = await fetchWithTimeout(proxyUrl, {}, TIMEOUT_EXTRACT, 1);
      if (!fileRes.ok) throw new Error("Download kora jayni.");
      const blob = await fileRes.blob();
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
    toast("⬇ Download shuru hoyeche.", { kind: "success" });
    showStatus("⬇ Download shuru hoyeche.", "success");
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

async function downloadMedia(saveOffline) {
  if (!currentMedia) { toast("Age ekta link Analyze korun.", { kind: "error" }); return; }
  const mode = document.getElementById("modeSelect").value;
  const quality = parseInt(document.getElementById("qualitySelect").value) || 720;
  const start_time = document.getElementById("startTime").value.trim() || null;
  const end_time = document.getElementById("endTime").value.trim() || null;
  const cookies = document.getElementById("cookieInput").value.trim() || null;

  const needsTrimOrGif = Boolean(start_time || end_time || mode === "gif");

  // FIX: disable BOTH buttons while busy (was: only the clicked one).
  setBusy(true, saveOffline ? "Saving to Vault…" : "Preparing download…");

  try {
    const ext = mode === "audio" ? "mp3" : mode === "gif" ? "gif" : "mp4";
    const asciiSafe = currentMedia.title.replace(/[^\x20-\x7E]/g, "").replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 40) || "Save2Offline_Media";
    const filename = `${asciiSafe}${needsTrimOrGif ? "_trimmed" : ""}.${ext}`;

    // FIX: duplicate check before any download/save work.
    if (saveOffline) {
      const dup = await findDuplicate(mode, quality);
      if (dup) {
        toast("Already in Vault — ei video agei save kora ache.", {
          kind: "info",
          actionLabel: "View in Vault",
          action: () => switchTab("vault", document.querySelectorAll(".nav-btn")[1])
        });
        showStatus("Already in Vault — ei video agei save kora ache.", "info");
        return;
      }
    }

    if (currentMedia.engineType === "youtube" && !needsTrimOrGif) {
      showStatus("Preparing HD Stream… (eta ~10s)", "info");
      const res = await fetchWithTimeout(`${YT_RELAY_BASE}/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoId: currentMedia.videoId, mode, quality })
      }, TIMEOUT_EXTRACT, 1);
      const data = await res.json().catch(() => ({}));
      if (!data.ok || !data.url) throw new Error(data.error || "YouTube stream pawa jayni.");
      await saveOrDownloadFromProxy(data.url, filename, saveOffline, "YouTube", mode, quality);
      return;
    }

    if (currentMedia.engineType === "tiktok" && !needsTrimOrGif) {
      const targetStream = mode === "audio" ? currentMedia.directAudio : currentMedia.directVideo;
      if (targetStream) {
        await saveOrDownloadFromProxy(targetStream, filename, saveOffline, "TikTok", mode, quality);
        return;
      }
    }

    if (currentMedia.engineType === "facebook" && !needsTrimOrGif && mode === "video") {
      const targetStream = quality >= 720 ? currentMedia.hdUrl : currentMedia.sdUrl;
      if (targetStream) {
        await saveOrDownloadFromProxy(targetStream, filename, saveOffline, "Facebook", mode, quality);
        return;
      }
    }

    showStatus("Merging Audio & Video… (eta ~10s)", "info");
    const res = await fetchWithTimeout(`${API_BASE}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: currentMedia.originalUrl,
        mode, quality, start_time, end_time, cookies
      })
    }, TIMEOUT_EXTRACT, 1);

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || "Download byartho hoyeche.");
    }

    const blob = await res.blob();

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
      toast(`✅ Vault-e save hoyeche! (${count} items)`, {
        kind: "success",
        actionLabel: "View in Vault",
        action: () => switchTab("vault", document.querySelectorAll(".nav-btn")[1])
      });
      showStatus("✅ Vault-e save hoyeche — internet charai dekhte parben.", "success");
    } else {
      showStatus("Downloading…", "info");
      triggerBlobDownload(blob, filename);
      toast("⬇ Download shuru hoyeche.", { kind: "success" });
      showStatus("⬇ Download shuru hoyeche.", "success");
    }
  } catch (err) {
    const msg = err && err.name === "AbortError"
      ? "Download timeout hoyeche — server waking up hote pare, abar try korun."
      : "Error: " + (err.message || "Download byartho hoyeche.");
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
      grid.innerHTML = `<p style="color:var(--muted);">Vault ekhono khali. Extract tab theke jekono video save korun.</p>`;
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
      const preview = item.type === "gif"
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
    if (grid) grid.innerHTML = `<p style="color:var(--muted);">Vault load kora jayni. Page refresh kore abar try korun.</p>`;
  };
}

// FIX: confirm before delete + revoke object URLs on delete.
function deleteVaultItem(id) {
  if (!confirm("Ei video ta Vault theke delete korben?")) return;
  if (!db) return;
  const tx = db.transaction("media", "readwrite");
  tx.objectStore("media").delete(id);
  tx.oncomplete = () => { revokeUrls(vaultObjectUrls); renderVault(); toast("🗑 Vault theke delete kora hoyeche.", { kind: "info" }); };
  tx.onerror = () => toast("Delete kora jayni.", { kind: "error" });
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
      container.innerHTML = `<div class="reel-slide"><p style="color:var(--muted);">Reels feeder jonno age ontoto 1 ti video Offline Vault-e save korun.</p></div>`;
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
      // FIX: proper overlay structure — title row + mute pill row.
      return `
        <div class="reel-slide">
          <video src="${url}" loop playsinline muted onclick="this.paused ? this.play() : this.pause()"></video>
          <div class="reel-overlay">
            <div class="reel-info">
              <span class="badge">${esc(v.platform)} • OFFLINE</span>
              <h4>${esc(v.title)}</h4>
            </div>
            <button class="mute-pill" type="button" onclick="toggleMute(this)">🔇 Muted</button>
          </div>
        </div>
      `;
    }).join("");

    reelsObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const vid = entry.target.querySelector("video");
        if (!vid) return;
        if (entry.isIntersecting) vid.play().catch(() => {});
        else vid.pause();
      });
    }, { threshold: 0.7 });

    document.querySelectorAll(".reel-slide").forEach(slide => reelsObserver.observe(slide));
  };
}

function toggleMute(btn) {
  const slide = btn.closest(".reel-slide");
  const vid = slide ? slide.querySelector("video") : null;
  if (!vid) return;
  vid.muted = !vid.muted;
  btn.textContent = vid.muted ? "🔇 Muted" : "🔊 Sound On";
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js");
}
