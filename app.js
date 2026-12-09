const API_BASE = "https://save2offline-api.onrender.com";
const YT_RELAY_BASE = "https://save2offline-yt-relay.moinulislammohabbat723.workers.dev";

let currentMedia = null;
let db = null;

// ১. IndexedDB ইনিশিয়ালাইজ (অফলাইন ভল্টের জন্য)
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
};

// সেভ করা কুকি রিস্টোর
document.getElementById("cookieInput").value = localStorage.getItem("s2o_cookies") || "";
document.getElementById("cookieInput").addEventListener("input", (e) => {
  localStorage.setItem("s2o_cookies", e.target.value);
});

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Platform Detectors
function isYouTubeUrl(url) { return /(?:youtube\.com|youtu\.be)/i.test(url); }
function isTikTokUrl(url) { return /(?:tiktok\.com|vm\.tiktok|vt\.tiktok)/i.test(url); }
function isFacebookUrl(url) { return /(?:facebook\.com|fb\.watch|fb\.com)/i.test(url); }

function extractYouTubeId(url) {
  const m = url.match(/(?:v=|\/shorts\/|youtu\.be\/|\/embed\/|\/live\/)([0-9A-Za-z_-]{11})/);
  return m ? m[1] : null;
}

// ২. ট্যাব সুইচিং
function switchTab(tab, btn) {
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
  btn.classList.add("active");

  const reelsEl = document.getElementById("reelsContainer");
  document.querySelectorAll(".tab-view").forEach(v => v.classList.remove("active"));

  if (tab === "reels") {
    reelsEl.classList.add("active");
    renderReels();
  } else {
    reelsEl.classList.remove("active");
    document.querySelectorAll(".reel-slide video").forEach(v => v.pause());
    document.getElementById(`tab-${tab}`).classList.add("active");
    if (tab === "vault") renderVault();
  }
}

// ৩. লিংক অ্যানালাইজ
async function analyzeLink() {
  const url = document.getElementById("urlInput").value.trim();
  const cookies = document.getElementById("cookieInput").value.trim();
  if (!url) return alert("দয়া করে একটি লিংক পেস্ট করুন।");

  const btn = document.getElementById("analyzeBtn");
  const skeleton = document.getElementById("skeletonBox");
  const resultBox = document.getElementById("resultBox");

  btn.disabled = true;
  skeleton.style.display = "block";
  resultBox.style.display = "none";

  try {
    // A. YouTube
    if (isYouTubeUrl(url)) {
      const videoId = extractYouTubeId(url);
      if (!videoId) throw new Error("সঠিক YouTube লিংক দিন।");
      let title = "YouTube Video", uploader = "YouTube", thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      try {
        const oeRes = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`);
        if (oeRes.ok) {
          const oe = await oeRes.json();
          title = oe.title || title;
          uploader = oe.author_name || uploader;
          thumbnail = oe.thumbnail_url || thumbnail;
        }
      } catch (_) {}

      const ytData = { title, uploader, platform: "YouTube", thumbnail, resolutions: [1080, 720, 480, 360], engineType: "youtube", videoId, originalUrl: url };
      currentMedia = ytData;
      renderPreview(ytData);
      return;
    }

    // B. TikTok (Render yt-dlp-এ না পাঠিয়ে সরাসরি Worker TikTok ইঞ্জিন ব্যবহার করবে)
    if (isTikTokUrl(url)) {
      const tkRes = await fetch(`${YT_RELAY_BASE}/tiktok`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUrl: url })
      });
      const tk = await tkRes.json();
      if (!tk.ok) throw new Error(tk.error || "TikTok ভিডিওটি পাওয়া যায়নি।");

      const tkData = { title: tk.title, uploader: tk.uploader, platform: "TikTok", thumbnail: tk.thumbnail, resolutions: [1080, 720], engineType: "tiktok", directVideo: tk.videoUrl, directAudio: tk.audioUrl, originalUrl: url };
      currentMedia = tkData;
      renderPreview(tkData);
      return;
    }

    // C. Facebook
    if (isFacebookUrl(url) && !cookies) {
      const fbRes = await fetch(`${YT_RELAY_BASE}/facebook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUrl: url })
      });
      const fb = await fbRes.json();
      if (fb.ok) {
        const fbData = { title: fb.title, uploader: fb.uploader, platform: "Facebook", thumbnail: fb.thumbnail, resolutions: [1080, 720], engineType: "facebook", hdUrl: fb.hdUrl, sdUrl: fb.sdUrl, originalUrl: url };
        currentMedia = fbData;
        renderPreview(fbData);
        return;
      }
    }

    // D. Instagram Reels & Universal
    const res = await fetch(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: cookies || null })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "লিংক প্রসেস করা যায়নি");

    currentMedia = { ...data, engineType: "backend", originalUrl: url };
    renderPreview(currentMedia);
  } catch (err) {
    alert("Error: " + err.message);
  } finally {
    btn.disabled = false;
    skeleton.style.display = "none";
  }
}

// ৪. প্রিভিউ এবং স্টুডিও কন্ট্রোল রেন্ডার
function renderPreview(data) {
  const box = document.getElementById("resultBox");
  const resOptions = (data.resolutions || [1080, 720, 480]).map(r => `<option value="${r}" ${r === 720 ? "selected" : ""}>${r}p HD</option>`).join("");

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
      <select id="modeSelect">
        <option value="video">MP4 Video (With Audio)</option>
        <option value="audio">MP3 Audio (320kbps)</option>
        <option value="gif">Animated GIF</option>
      </select>
      <select id="qualitySelect">${resOptions}</select>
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

async function fetchStreamBlob(rawUrl, name) {
  const proxyUrl = `${YT_RELAY_BASE}/proxy?url=${encodeURIComponent(rawUrl)}&name=${encodeURIComponent(name)}`;
  let res = await fetch(proxyUrl).catch(() => null);
  if (!res || !res.ok) res = await fetch(rawUrl);
  if (!res || !res.ok) throw new Error("স্ট্রিম ফাইলটি ডাউনলোড করা যায়নি।");
  return await res.blob();
}

async function saveOrDownloadFromProxy(rawUrl, filename, saveOffline, platformName, mode) {
  const proxyUrl = `${YT_RELAY_BASE}/proxy?url=${encodeURIComponent(rawUrl)}&name=${encodeURIComponent(filename)}`;
  if (saveOffline) {
    const blob = await fetchStreamBlob(rawUrl, filename);
    const tx = db.transaction("media", "readwrite");
    tx.objectStore("media").add({
      title: currentMedia.title,
      platform: platformName,
      type: mode,
      blob: blob,
      createdAt: Date.now()
    });
    tx.oncomplete = () => {
      if (navigator.vibrate) navigator.vibrate(15);
      alert("সফলভাবে Offline Vault-এ সেভ হয়েছে! এখন ইন্টারনেট ছাড়াই দেখতে পারবেন।");
    };
  } else {
    const a = document.createElement("a");
    a.href = proxyUrl;
    a.download = filename;
    a.target = "_blank";
    a.rel = "noopener";
    a.click();
  }
}

// ৫. মিডিয়া ডাউনলোড এবং অফলাইন ভল্টে সেভ
async function downloadMedia(saveOffline) {
  const mode = document.getElementById("modeSelect").value;
  const quality = parseInt(document.getElementById("qualitySelect").value) || 720;
  const start_time = document.getElementById("startTime").value.trim() || null;
  const end_time = document.getElementById("endTime").value.trim() || null;
  const cookies = document.getElementById("cookieInput").value.trim() || null;

  const btn = saveOffline ? document.getElementById("saveVaultBtn") : document.getElementById("directDlBtn");
  const oldText = btn.innerText;
  const needsTrimOrGif = Boolean(start_time || end_time || mode === "gif");

  btn.innerText = "Processing...";
  btn.disabled = true;

  try {
    const ext = mode === "audio" ? "mp3" : mode === "gif" ? "gif" : "mp4";
    const asciiSafe = currentMedia.title.replace(/[^\x20-\x7E]/g, "").replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 40) || "Save2Offline_Media";
    const filename = `${asciiSafe}${needsTrimOrGif ? "_trimmed" : ""}.${ext}`;

    // ১. YouTube
    if (currentMedia.engineType === "youtube") {
      btn.innerText = "Preparing HD Stream...";
      const res = await fetch(`${YT_RELAY_BASE}/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoId: currentMedia.videoId, mode: mode === "gif" ? "video" : mode, quality })
      });
      const data = await res.json();
      if (!data.ok || !data.url) throw new Error(data.error || "YouTube স্ট্রিম পাওয়া যায়নি।");

      const needsAudioMerge = Boolean(data.audioUrl && mode === "video");

      if (!needsTrimOrGif && !needsAudioMerge) {
        await saveOrDownloadFromProxy(data.url, filename, saveOffline, "YouTube", mode);
        return;
      }

      btn.innerText = needsAudioMerge ? "Merging Video + Audio..." : "Fetching Video for Trim...";
      const rawVideoBlob = await fetchStreamBlob(data.url, "source.mp4");

      const form = new FormData();
      form.append("file", rawVideoBlob, "source.mp4");
      form.append("mode", mode);
      if (start_time) form.append("start_time", start_time);
      if (end_time) form.append("end_time", end_time);

      if (needsAudioMerge) {
        const rawAudioBlob = await fetchStreamBlob(data.audioUrl, "audio.m4a");
        form.append("audio_file", rawAudioBlob, "audio.m4a");
      }

      btn.innerText = "Processing via FFmpeg...";
      const trimRes = await fetch(`${API_BASE}/api/process-upload`, {
        method: "POST",
        body: form
      });

      if (!trimRes.ok) {
        const err = await trimRes.json();
        throw new Error(err.detail || "প্রসেসিং ব্যর্থ হয়েছে");
      }

      const finalBlob = await trimRes.blob();
      if (saveOffline) {
        const tx = db.transaction("media", "readwrite");
        tx.objectStore("media").add({
          title: currentMedia.title + (needsTrimOrGif ? " (Trimmed)" : ""),
          platform: "YouTube",
          type: mode,
          blob: finalBlob,
          createdAt: Date.now()
        });
        tx.oncomplete = () => {
          if (navigator.vibrate) navigator.vibrate(15);
          alert("সফলভাবে Offline Vault-এ সেভ হয়েছে!");
        };
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(finalBlob);
        a.download = filename;
        a.click();
      }
      return;
    }

    // ২. TikTok (Direct & Trim উভয় ক্ষেত্রেই Worker TikTok স্ট্রিম ব্যবহার করবে, তাই ১০২৩১ এরর আসবে না)
    if (currentMedia.engineType === "tiktok") {
      const targetStream = mode === "audio" ? currentMedia.directAudio : currentMedia.directVideo;
      if (!targetStream) throw new Error("TikTok স্ট্রিম পাওয়া যায়নি।");

      if (!needsTrimOrGif) {
        await saveOrDownloadFromProxy(targetStream, filename, saveOffline, "TikTok", mode);
        return;
      }

      btn.innerText = "Fetching TikTok for Trim...";
      const rawTkBlob = await fetchStreamBlob(targetStream, "tiktok_src.mp4");
      const form = new FormData();
      form.append("file", rawTkBlob, "source.mp4");
      form.append("mode", mode);
      if (start_time) form.append("start_time", start_time);
      if (end_time) form.append("end_time", end_time);

      btn.innerText = "Trimming via FFmpeg...";
      const trimRes = await fetch(`${API_BASE}/api/process-upload`, {
        method: "POST",
        body: form
      });
      if (!trimRes.ok) {
        const err = await trimRes.json();
        throw new Error(err.detail || "ট্রিম ব্যর্থ হয়েছে");
      }

      const finalBlob = await trimRes.blob();
      if (saveOffline) {
        const tx = db.transaction("media", "readwrite");
        tx.objectStore("media").add({
          title: currentMedia.title + " (Trimmed)",
          platform: "TikTok",
          type: mode,
          blob: finalBlob,
          createdAt: Date.now()
        });
        tx.oncomplete = () => alert("ট্রিম করা TikTok ভিডিও Offline Vault-এ সেভ হয়েছে!");
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(finalBlob);
        a.download = filename;
        a.click();
      }
      return;
    }

    // ৩. Facebook
    if (currentMedia.engineType === "facebook" && !needsTrimOrGif && mode === "video") {
      const targetStream = quality >= 720 ? currentMedia.hdUrl : currentMedia.sdUrl;
      if (targetStream) {
        await saveOrDownloadFromProxy(targetStream, filename, saveOffline, "Facebook", mode);
        return;
      }
    }

    // ৪. Instagram Reels & Other Platforms
    btn.innerText = "Merging Audio & Video...";
    const res = await fetch(`${API_BASE}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: currentMedia.originalUrl,
        mode, quality, start_time, end_time, cookies
      })
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || "ডাউনলোড ব্যর্থ হয়েছে");
    }

    const blob = await res.blob();

    if (saveOffline) {
      const tx = db.transaction("media", "readwrite");
      tx.objectStore("media").add({
        title: currentMedia.title,
        platform: currentMedia.platform,
        type: mode,
        blob: blob,
        createdAt: Date.now()
      });
      tx.oncomplete = () => {
        if (navigator.vibrate) navigator.vibrate(15);
        alert("সফলভাবে Offline Vault-এ সেভ হয়েছে! এখন ইন্টারনেট ছাড়াই দেখতে পারবেন।");
      };
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
    }
  } catch (err) {
    alert("Error: " + err.message);
  } finally {
    btn.innerText = oldText;
    btn.disabled = false;
  }
}

// ৬. অফলাইন ভল্ট রেন্ডার
function renderVault() {
  if (!db) return;
  const grid = document.getElementById("vaultGrid");
  const stats = document.getElementById("vaultStats");
  const tx = db.transaction("media", "readonly");
  const req = tx.objectStore("media").getAll();

  req.onsuccess = () => {
    const items = req.result.reverse();
    if (stats) stats.innerText = `${items.length} Items`;
    if (!items.length) {
      grid.innerHTML = `<p style="color:var(--muted);">ভল্ট এখনো খালি। Extract ট্যাব থেকে যেকোনো ভিডিও সেভ করুন।</p>`;
      return;
    }
    grid.innerHTML = items.map(item => {
      const url = URL.createObjectURL(item.blob);
      const preview = item.type === "gif"
        ? `<img src="${url}" />`
        : `<video src="${url}" controls preload="metadata"></video>`;
      return `
        <div class="vault-item">
          ${preview}
          <div class="vault-meta">
            <div class="vault-title">${esc(item.title)}</div>
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span class="badge">${item.type.toUpperCase()}</span>
              <button class="btn-secondary" style="padding:4px 10px;" onclick="deleteVaultItem(${item.id})">Delete</button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  };
}

function deleteVaultItem(id) {
  const tx = db.transaction("media", "readwrite");
  tx.objectStore("media").delete(id);
  tx.oncomplete = () => renderVault();
}

// ৭. TikTok/Reels সোয়াইপ প্লেয়ার ইঞ্জিন
function renderReels() {
  const container = document.getElementById("reelsContainer");
  const tx = db.transaction("media", "readonly");
  const req = tx.objectStore("media").getAll();

  req.onsuccess = () => {
    const videos = req.result.filter(i => i.type === "video").reverse();
    if (!videos.length) {
      container.innerHTML = `<div class="reel-slide"><p style="color:var(--muted);">Reels ফিডের জন্য আগে অন্তত ১টি ভিডিও Offline Vault-এ সেভ করুন।</p></div>`;
      return;
    }

    container.innerHTML = videos.map(v => {
      const url = URL.createObjectURL(v.blob);
      return `
        <div class="reel-slide">
          <video src="${url}" loop playsinline onclick="this.paused ? this.play() : this.pause()"></video>
          <div class="reel-overlay">
            <span class="badge">${esc(v.platform)} • OFFLINE</span>
            <h4 style="margin-top:6px;">${esc(v.title)}</h4>
          </div>
        </div>
      `;
    }).join("");

    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const vid = entry.target.querySelector("video");
        if (!vid) return;
        if (entry.isIntersecting) vid.play().catch(() => {});
        else vid.pause();
      });
    }, { threshold: 0.7 });

    document.querySelectorAll(".reel-slide").forEach(slide => observer.observe(slide));
  };
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js");
}
