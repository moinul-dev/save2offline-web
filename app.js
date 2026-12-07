const API_BASE = "https://save2offline-api.onrender.com";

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

// YouTube Helper Functions (ইউজারের ব্রাউজার থেকে সরাসরি YouTube হ্যান্ডেল করবে)
function isYouTubeUrl(url) {
  return /(?:youtube\.com|youtu\.be)/i.test(url);
}

function extractYouTubeId(url) {
  const m = url.match(/(?:v=|\/shorts\/|youtu\.be\/|\/embed\/|\/live\/)([0-9A-Za-z_-]{11})/);
  return m ? m[1] : null;
}

async function analyzeYouTubeClientSide(url) {
  const videoId = extractYouTubeId(url);
  if (!videoId) throw new Error("সঠিক YouTube ভিডিও লিংক দিন।");

  let title = "YouTube Video";
  let uploader = "YouTube";
  let thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  try {
    const oeRes = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`);
    if (oeRes.ok) {
      const oe = await oeRes.json();
      title = oe.title || title;
      uploader = oe.author_name || uploader;
      thumbnail = oe.thumbnail_url || thumbnail;
    }
  } catch (_) {}

  return {
    status: "success",
    title,
    uploader,
    platform: "YouTube",
    duration: 0,
    thumbnail,
    resolutions: [1080, 720, 480, 360],
    is_carousel: false,
    carousel: [],
    direct_url: "",
    isYouTubeDirect: true,
    videoId
  };
}

async function downloadYouTubeClientSide(videoId, mode, quality) {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // লেয়ার ১: ব্রাউজার থেকে সরাসরি Cobalt / Invidious পাবলিক এপিআই
  const cobaltEndpoints = [
    "https://api.cobalt.tools/",
    "https://cobalt-api.kwiatekmiki.com/",
    "https://cobalt.canine.tools/"
  ];

  for (const endpoint of cobaltEndpoints) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          url: watchUrl,
          videoQuality: String(quality || 1080),
          downloadMode: mode === "audio" ? "audio" : "auto",
          audioFormat: "mp3",
          filenameStyle: "basic"
        })
      });
      if (!res.ok) continue;
      const data = await res.json();
      const streamUrl = data.url || (data.picker && data.picker[0]?.url);
      if (streamUrl && streamUrl.startsWith("http")) {
        return streamUrl;
      }
    } catch (_) {}
  }

  // লেয়ার ২: ইউজারের নিজস্ব আইপি থেকে রেসিডেনশিয়াল প্রক্সি এক্সট্রাকশন (Oceansaver)
  const fmt = mode === "audio" ? "mp3" : String(quality || 720);
  const initRes = await fetch(
    `https://p.oceansaver.in/ajax/download.php?copyright=0&format=${fmt}&url=${encodeURIComponent(watchUrl)}`
  );
  const initData = await initRes.json();
  if (!initData?.success || !initData?.id) {
    throw new Error("YouTube ভিডিও স্ট্রিম তৈরি করা যায়নি, একটু পর আবার চেষ্টা করুন।");
  }

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const progRes = await fetch(`https://p.oceansaver.in/ajax/progress.php?id=${initData.id}`);
    const progData = await progRes.json();
    if (progData?.download_url && progData.download_url.startsWith("http")) {
      return progData.download_url;
    }
  }

  throw new Error("ভিডিও প্রসেস হতে বেশি সময় লাগছে, আবার চেষ্টা করুন।");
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
    // YouTube হলে সরাসরি ব্রাউজার থেকে অ্যানালাইজ (Render-এ যাবে না)
    if (isYouTubeUrl(url)) {
      const ytData = await analyzeYouTubeClientSide(url);
      currentMedia = { ...ytData, originalUrl: url };
      renderPreview(ytData);
      return;
    }

    // বাকি সব প্ল্যাটফর্ম (Facebook, Instagram, TikTok, X) আগের মতোই Render দিয়ে চলবে
    const res = await fetch(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: cookies || null })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "লিংক প্রসেস করা যায়নি");

    currentMedia = { ...data, originalUrl: url };
    renderPreview(data);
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
  const resOptions = data.resolutions.map(r => `<option value="${r}">${r}p HD</option>`).join("");

  let carouselHtml = "";
  if (data.is_carousel) {
    carouselHtml = `<div style="margin-top:14px; display:flex; gap:8px; overflow-x:auto;">
      ${data.carousel.map(c => `<a href="${c.url}" target="_blank" class="btn-secondary">Slide ${c.index} (${c.type})</a>`).join("")}
    </div>`;
  }

  const trimFields = data.isYouTubeDirect
    ? ""
    : `<input type="text" id="startTime" placeholder="Trim Start (00:00:05)" />
       <input type="text" id="endTime" placeholder="Trim End (00:00:20)" />`;

  const modeOptions = data.isYouTubeDirect
    ? `<option value="video">MP4 Video (With Audio)</option>
       <option value="audio">MP3 Audio (320kbps)</option>`
    : `<option value="video">MP4 Video (With Audio)</option>
       <option value="audio">MP3 Audio (320kbps)</option>
       <option value="gif">Animated GIF</option>`;

  box.innerHTML = `
    <div class="preview-grid">
      <img class="thumb" src="${data.thumbnail}" alt="Thumbnail" />
      <div>
        <span class="badge">${data.platform}</span>
        <h3 style="margin: 8px 0; font-size: 1.05rem;">${data.title}</h3>
        <p style="color: var(--muted); font-size: 0.82rem;">Creator: ${data.uploader}</p>
      </div>
    </div>

    <div class="controls-row">
      <select id="modeSelect">${modeOptions}</select>
      <select id="qualitySelect">${resOptions}</select>
      ${trimFields}
    </div>

    <div class="action-bar">
      <button class="btn-primary" id="saveVaultBtn" onclick="downloadMedia(true)">⚡ Save to Offline Vault</button>
      <button class="btn-secondary" id="directDlBtn" onclick="downloadMedia(false)">⬇ Direct Device Download</button>
    </div>
    ${carouselHtml}
  `;
  box.style.display = "block";
}

// ৫. মিডিয়া ডাউনলোড এবং অফলাইন ভল্টে সেভ
async function downloadMedia(saveOffline) {
  const mode = document.getElementById("modeSelect").value;
  const quality = parseInt(document.getElementById("qualitySelect").value);
  const startEl = document.getElementById("startTime");
  const endEl = document.getElementById("endTime");
  const start_time = startEl ? (startEl.value.trim() || null) : null;
  const end_time = endEl ? (endEl.value.trim() || null) : null;
  const cookies = document.getElementById("cookieInput").value.trim() || null;

  const btn = saveOffline ? document.getElementById("saveVaultBtn") : document.getElementById("directDlBtn");
  const oldText = btn.innerText;
  btn.innerText = currentMedia.isYouTubeDirect ? "Extracting YouTube Stream..." : "Processing via FFmpeg...";
  btn.disabled = true;

  try {
    const ext = mode === "audio" ? "mp3" : mode === "gif" ? "gif" : "mp4";
    const filename = `${currentMedia.title.replace(/[\\/:*?"<>|]/g, "").slice(0, 40)}.${ext}`;

    // YouTube হলে সরাসরি ব্রাউজার থেকে ডাউনলোড/ভল্ট সেভ
    if (currentMedia.isYouTubeDirect) {
      const directStreamUrl = await downloadYouTubeClientSide(currentMedia.videoId, mode, quality);

      if (saveOffline) {
        const fileRes = await fetch(directStreamUrl);
        if (!fileRes.ok) throw new Error("ভিডিও ফাইল অফলাইনে সেভ করা যায়নি, Direct Download ব্যবহার করুন।");
        const blob = await fileRes.blob();
        const tx = db.transaction("media", "readwrite");
        tx.objectStore("media").add({
          title: currentMedia.title,
          platform: "YouTube",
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
        a.href = directStreamUrl;
        a.download = filename;
        a.target = "_blank";
        a.rel = "noopener";
        a.click();
      }
      return;
    }

    // বাকি সব প্ল্যাটফর্ম আগের মতোই Render দিয়ে চলবে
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
  const tx = db.transaction("media", "readonly");
  const req = tx.objectStore("media").getAll();

  req.onsuccess = () => {
    const items = req.result.reverse();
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
            <div class="vault-title">${item.title}</div>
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
            <span class="badge">${v.platform} • OFFLINE</span>
            <h4 style="margin-top:6px;">${v.title}</h4>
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
