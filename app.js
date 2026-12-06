const API_BASE = "https://save2offline-api.onrender.com";

let currentMedia = null;
let db = null;

// ১. IndexedDB ইনিশিয়ালাইজ (অফলাইন ভল্টের জন্য)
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
  if (!url) return alert("দয়া করে একটি লিংক পেস্ট করুন।");

  const btn = document.getElementById("analyzeBtn");
  const skeleton = document.getElementById("skeletonBox");
  const resultBox = document.getElementById("resultBox");

  btn.disabled = true;
  skeleton.style.display = "block";
  resultBox.style.display = "none";

  try {
    const res = await fetch(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: cookies || null })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "লিংক প্রসেস করা যায়নি");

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
    ${carouselHtml}
  `;
  box.style.display = "block";
}

// ৫. মিডিয়া ডাউনলোড এবং অফলাইন ভল্টে সেভ
async function downloadMedia(saveOffline) {
  const mode = document.getElementById("modeSelect").value;
  const quality = parseInt(document.getElementById("qualitySelect").value);
  const start_time = document.getElementById("startTime").value.trim() || null;
  const end_time = document.getElementById("endTime").value.trim() || null;
  const cookies = document.getElementById("cookieInput").value.trim() || null;

  const btn = saveOffline ? document.getElementById("saveVaultBtn") : document.getElementById("directDlBtn");
  const oldText = btn.innerText;
  btn.innerText = "Processing via FFmpeg...";
  btn.disabled = true;

  try {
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
      throw new Error(err.detail || "ডাউনলোড ব্যর্থ হয়েছে");
    }

    const blob = await res.blob();
    const ext = mode === "audio" ? "mp3" : mode === "gif" ? "gif" : "mp4";
    const filename = `${currentMedia.title.slice(0, 40)}.${ext}`;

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
        alert("সফলভাবে Offline Vault-এ সেভ হয়েছে! এখন ইন্টারনেট ছাড়াই দেখতে পারবেন।");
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

// ৭. TikTok/Reels সোয়াইপ প্লেয়ার ইঞ্জিন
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
