// main.ts
// Deno Deploy server: serves UI, proxies resumable uploads to Google Drive, and sends Telegram notifications.
// Env required:
// TELEGRAM_BOT_TOKEN
// ADMIN_CHAT_ID
// DRIVE_FOLDER_ID (optional, can be empty for My Drive root)
// GOOGLE_SERVICE_ACCOUNT (JSON of service account credentials)
// HMAC_SECRET (random string for signing temporary tokens)

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const ADMIN_CHAT_ID = Deno.env.get("ADMIN_CHAT_ID") ?? "";
const DRIVE_FOLDER_ID = Deno.env.get("DRIVE_FOLDER_ID") ?? "";
const SVC_JSON = Deno.env.get("GOOGLE_SERVICE_ACCOUNT") ?? "";
const HMAC_SECRET = Deno.env.get("HMAC_SECRET") ?? crypto.randomUUID();

if (!BOT_TOKEN || !ADMIN_CHAT_ID || !SVC_JSON) {
  console.warn("Missing env. Required: TELEGRAM_BOT_TOKEN, ADMIN_CHAT_ID, GOOGLE_SERVICE_ACCOUNT. Optional: DRIVE_FOLDER_ID, HMAC_SECRET");
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// -------- Utilities
function b64url(data: Uint8Array): string {
  const s = btoa(String.fromCharCode(...data));
  return s.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function b64urlFromString(s: string): string {
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function fromB64PEM(pem: string): Uint8Array {
  const b64 = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function importRSAPrivateKeyFromPEM(pem: string) {
  const keyData = fromB64PEM(pem);
  return await crypto.subtle.importKey(
    "pkcs8",
    keyData.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function getGoogleAccessToken(): Promise<string> {
  const creds = JSON.parse(SVC_JSON);
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: creds.client_email,
    scope: "https://www.googleapis.com/auth/drive.file",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };

  const encHeader = b64urlFromString(JSON.stringify(header));
  const encClaim = b64urlFromString(JSON.stringify(claimSet));
  const toSign = encoder.encode(`${encHeader}.${encClaim}`);

  const privateKey = await importRSAPrivateKeyFromPEM(creds.private_key);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, toSign));
  const jwt = `${encHeader}.${encClaim}.${b64url(sig)}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error("token_error: " + t);
  }
  const j = await res.json();
  return j.access_token as string;
}

// Ephemeral token to carry Drive session URL without storing state server-side.
async function signToken(payload: object, ttlSec = 3600): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const body = { ...payload, exp };
  const json = JSON.stringify(body);
  const data = encoder.encode(json);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  return b64urlFromString(json) + "." + b64url(sig);
}
async function verifyToken(token: string): Promise<any> {
  const [b64, sigB64] = token.split(".");
  const json = atob(b64.replaceAll("-", "+").replaceAll("_", "/"));
  const data = encoder.encode(json);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const sig = Uint8Array.from(atob(sigB64.replaceAll("-", "+").replaceAll("_", "/")), c=>c.charCodeAt(0));
  const ok = await crypto.subtle.verify("HMAC", key, sig, data);
  if (!ok) throw new Error("bad_signature");
  const obj = JSON.parse(json);
  if (obj.exp && obj.exp < Math.floor(Date.now()/1000)) throw new Error("expired");
  return obj;
}

// -------- Drive resumable session
async function createResumableSession(filename: string, size: number, mime: string, truck: string, trailer: string, pickup: string) {
  const token = await getGoogleAccessToken();

  // Create metadata
  const metadata: any = {
    name: filename,
    description: `TRUCK: ${truck} | TRAILER: ${trailer} | PICKUP_AT: ${pickup}`,
  };
  if (DRIVE_FOLDER_ID) metadata.parents = [DRIVE_FOLDER_ID];

  const init = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mime,
      "X-Upload-Content-Length": String(size),
    },
    body: JSON.stringify(metadata),
  });
  if (!init.ok) {
    const t = await init.text();
    throw new Error("drive_init_error: " + t);
  }
  const sessionUrl = init.headers.get("Location");
  if (!sessionUrl) throw new Error("no_session_location");

  // Wrap into ephemeral token
  const eph = await signToken({ sessionUrl, mime, size });
  return { eph, token };
}

async function proxyChunk(sessionUrl: string, rangeHeader: string, body: ReadableStream) {
  const res = await fetch(sessionUrl, {
    method: "PUT",
    headers: { "Content-Range": rangeHeader },
    body,
  });
  return res;
}

async function makePublic(fileId: string, accessToken: string) {
  // create "anyone with link" permission
  const p = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  });
  if (!p.ok) {
    console.warn("perm_set_failed", await p.text());
  }
}

// -------- Telegram helpers
async function sendTelegramText(text: string) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) return;
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: ADMIN_CHAT_ID, text }),
  });
}

async function sendTelegramPhoto(caption: string, file: Blob) {
  const form = new FormData();
  form.set("chat_id", ADMIN_CHAT_ID);
  form.set("caption", caption);
  form.set("photo", new File([file], "preview.jpg", { type: "image/jpeg" }));
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, { method: "POST", body: form });
}

// -------- Static server
async function serveStatic(req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname === "/") {
    const file = await Deno.readFile("./public/index.html");
    return new Response(file, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (url.pathname.startsWith("/public/")) {
    const path = "." + url.pathname;
    try {
      const f = await Deno.readFile(path);
      const ext = path.split(".").pop() ?? "";
      const ct = ext==="css" ? "text/css" : ext==="js" ? "text/javascript" : "application/octet-stream";
      return new Response(f, { headers: { "Content-Type": ct } });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  }
  return null;
}

// -------- API
async function handleApi(req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname === "/api/drive/start" && req.method === "POST") {
    const data = await req.json();
    const { filename, size, mime, truck, trailer, pickup } = data;
    try {
      const { eph, token } = await createResumableSession(filename, size, mime, truck, trailer, pickup);
      return Response.json({ ok: true, token: eph });
    } catch (e) {
      console.error(e);
      return Response.json({ ok: false, error: String(e) }, { status: 500 });
    }
  }

  if (url.pathname === "/api/drive/chunk" && req.method === "PUT") {
    const eph = url.searchParams.get("token") ?? "";
    if (!eph) return new Response("Missing token", { status: 400 });
    const range = req.headers.get("Content-Range");
    if (!range) return new Response("Missing Content-Range", { status: 400 });
    try {
      const payload = await verifyToken(eph);
      const sessionUrl = payload.sessionUrl as string;
      const upstream = await proxyChunk(sessionUrl, range, req.body!);
      const headers = new Headers();
      for (const [k, v] of upstream.headers.entries()) headers.set(k, v);
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (e) {
      console.error("chunk_error", e);
      return new Response(String(e), { status: 400 });
    }
  }

  if (url.pathname === "/api/telegram/photo" && req.method === "POST") {
    const form = await req.formData();
    const caption = String(form.get("caption") ?? "");
    const file = form.get("file");
    if (!(file instanceof File)) return new Response("file missing", { status: 400 });
    try {
      await sendTelegramPhoto(caption, file);
      return Response.json({ ok: true });
    } catch (e) {
      console.error(e);
      return Response.json({ ok: false, error: String(e) }, { status: 500 });
    }
  }

  if (url.pathname === "/api/telegram/notify" && req.method === "POST") {
    const data = await req.json();
    const { truck, trailer, pickup, driveFileId } = data;
    try {
      const accessToken = await getGoogleAccessToken();
      if (driveFileId) await makePublic(driveFileId, accessToken);
      const link = driveFileId
        ? `https://drive.google.com/file/d/${driveFileId}/view`
        : "(no link)";
      const ru = [
        `TRUCK: ${truck}`,
        `TRAILER: ${trailer}`,
        `PICKUP_AT: ${pickup}`,
        `VIDEO: ${link}`,
        `ORDER: Front → Right → Rear → Left`,
        `SOURCE: XtraLease form`
      ].join("\n");
      const en = [
        `TRUCK: ${truck}`,
        `TRAILER: ${trailer}`,
        `PICKUP_AT: ${pickup}`,
        `VIDEO: ${link}`,
        `ORDER: Front → Right → Rear → Left`,
        `SOURCE: XtraLease form`
      ].join("\n");
      await sendTelegramText(ru + "\n\n" + en);
      return Response.json({ ok: true });
    } catch (e) {
      console.error(e);
      return Response.json({ ok: false, error: String(e) }, { status: 500 });
    }
  }

  return null;
}

serve(async (req) => {
  const api = await handleApi(req);
  if (api) return api;
  const stat = await serveStatic(req);
  if (stat) return stat;
  return new Response("Not Found", { status: 404 });
});
