// public/app.js
const $ = (id) => document.getElementById(id);
const form = $("form");
const truckEl = $("truck");
const trailerEl = $("trailer");
const pickupEl = $("pickup");
const videoEl = $("video");
const statusEl = $("status");
const submitBtn = $("submitBtn");
const thumb = $("thumb");
const thumbImg = $("thumbImg");

function setStatus(s){ statusEl.textContent = s; }

function validate(){
  let ok = true;
  if (!truckEl.checkValidity()) { truckEl.classList.add("error"); ok=false; }
  if (!trailerEl.checkValidity()) { trailerEl.classList.add("error"); ok=false; }
  if (!pickupEl.value.trim()) { pickupEl.classList.add("error"); ok=false; }
  if (!videoEl.files[0]) { ok=false; }
  setTimeout(()=>[truckEl,trailerEl,pickupEl].forEach(e=>e.classList.remove("error")), 250);
  return ok;
}

async function extractPoster(file){
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.src = url; v.muted = true; v.playsInline = true;
    v.addEventListener("loadeddata", ()=>{
      v.currentTime = Math.min(1, (v.duration||1)*0.1);
    });
    v.addEventListener("seeked", ()=>{
      const c = document.createElement("canvas");
      const w = 640, h = Math.round((v.videoHeight/v.videoWidth)*w)||360;
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      ctx.drawImage(v, 0, 0, w, h);
      c.toBlob((blob)=>{
        URL.revokeObjectURL(url);
        resolve(blob);
      }, "image/jpeg", 0.75);
    });
  });
}

async function startDriveSession(meta){
  const r = await fetch("/api/drive/start", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify(meta)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error||"init_failed");
  return j.token;
}

async function uploadChunks(token, file){
  const chunkSize = 8 * 1024 * 1024; // 8MB
  let start = 0;
  while (start < file.size){
    const end = Math.min(start + chunkSize, file.size) - 1;
    const chunk = file.slice(start, end+1);
    const range = `bytes ${start}-${end}/${file.size}`;
    setStatus(`Загрузка / Uploading ${Math.floor((end+1)/file.size*100)}%`);
    const res = await fetch(`/api/drive/chunk?token=${encodeURIComponent(token)}`, {
      method: "PUT",
      headers: { "Content-Range": range },
      body: chunk
    });
    if (res.status === 308){
      // Incomplete, continue. Server returns Range header of received bytes.
      const rng = res.headers.get("Range");
      if (rng){
        const m = rng.match(/bytes=0-(\d+)/);
        if (m) start = parseInt(m[1],10)+1;
        else start = end+1;
      } else {
        start = end+1;
      }
    } else if (res.ok){
      // Completed, response body has Drive file resource
      const j = await res.json();
      return j.id;
    } else {
      const t = await res.text();
      throw new Error("upload_failed: " + t);
    }
  }
}

async function sendPreviewToTelegram(caption, blob){
  const fd = new FormData();
  fd.set("caption", caption);
  fd.set("file", new File([blob], "preview.jpg", {type:"image/jpeg"}));
  await fetch("/api/telegram/photo", { method:"POST", body: fd });
}

async function notifyTelegram(meta, fileId){
  await fetch("/api/telegram/notify", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ ...meta, driveFileId: fileId })
  });
}

form.addEventListener("submit", async (e)=>{
  e.preventDefault();
  if (!validate()) { setStatus("Заполните все поля / Fill in all fields"); return; }
  submitBtn.disabled = true;

  const file = videoEl.files[0];
  const meta = {
    filename: file.name || "trailer-video.mp4",
    size: file.size,
    mime: file.type || "video/mp4",
    truck: truckEl.value.trim(),
    trailer: trailerEl.value.trim(),
    pickup: pickupEl.value.trim(),
  };

  try{
    // Preview frame
    setStatus("Подготовка превью / Preparing preview");
    const poster = await extractPoster(file);
    thumb.classList.remove("hidden");
    thumbImg.src = URL.createObjectURL(poster);

    // Send preview to Telegram
    const captionRU = `TRUCK: ${meta.truck}\nTRAILER: ${meta.trailer}\nPICKUP_AT: ${meta.pickup}\nVIDEO: uploading…\nORDER: Front → Right → Rear → Left\nSOURCE: XtraLease form`;
    const captionEN = `TRUCK: ${meta.truck}\nTRAILER: ${meta.trailer}\nPICKUP_AT: ${meta.pickup}\nVIDEO: uploading…\nORDER: Front → Right → Rear → Left\nSOURCE: XtraLease form`;
    await sendPreviewToTelegram(captionRU + "\n\n" + captionEN, poster);

    // Start session and upload
    const token = await startDriveSession(meta);
    const fileId = await uploadChunks(token, file);

    setStatus("Финализация / Finalizing");
    await notifyTelegram({truck: meta.truck, trailer: meta.trailer, pickup: meta.pickup}, fileId);
    setStatus("Отправлено / Sent");
  }catch(err){
    console.error(err);
    setStatus("Ошибка / Error: " + err.message);
  }finally{
    submitBtn.disabled = false;
  }
});
