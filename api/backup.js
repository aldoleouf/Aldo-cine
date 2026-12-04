import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";

// Sauvegardes de la bibliothèque Aldo Ciné dans Upstash Redis (même système qu'Aldo Impro).
// Les sauvegardes sont gardées dans une liste (la plus récente en premier), compressées en gzip.
// Variables nécessaires : KV_REST_API_URL et KV_REST_API_TOKEN (Vercel → Storage → relier la base Redis au projet).
// Optionnel : BACKUP_TOKEN, un code demandé par l'application avant de lire ou d'écrire une sauvegarde.
const BACKUPS = "aldo-cine:backups";
const KEEP = 20;
const MAX_BYTES = 900 * 1024; // taille compressée maximale d'une sauvegarde

async function redis(...command) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw Object.assign(new Error("Redis is not configured"), { code: "NO_REDIS" });
  const response = await fetch(url, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(command) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new Error("Redis error: " + (data.error || response.status));
  return data.result;
}

function authorized(req) {
  const token = process.env.BACKUP_TOKEN;
  return !token || req.headers["x-backup-token"] === token;
}

function isValidBackup(data) {
  return !!data && data.app === "aldo-cine" && data.version === 1 && Array.isArray(data.entries) &&
    data.entries.every(e => e && typeof e === "object" && !Array.isArray(e) && typeof e.title === "string");
}

function counts(entries) {
  const seen = entries.filter(e => e.status !== "todo");
  return { total: entries.length, movies: seen.filter(e => e.type !== "tv").length, series: seen.filter(e => e.type === "tv").length, todo: entries.length - seen.length };
}

// Chaque élément de la liste : { savedAt, reason, hash, counts, gz } où gz est le JSON de la bibliothèque compressé en base64.
async function list() {
  const raw = (await redis("LRANGE", BACKUPS, 0, KEEP - 1)) || [];
  return raw.map(item => { try { return JSON.parse(item); } catch { return null; } });
}
const summary = (entry, index) => ({ index, savedAt: entry.savedAt, reason: entry.reason, ...entry.counts });

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!authorized(req)) return res.status(401).json({ error: "Code de sauvegarde requis" });
  try {
    if (req.method === "GET") {
      const entries = await list();
      if (req.query.index !== undefined) {
        const entry = entries[Number(req.query.index)];
        if (!entry) return res.status(404).json({ error: "Sauvegarde introuvable" });
        const data = JSON.parse(gunzipSync(Buffer.from(entry.gz, "base64")).toString("utf8"));
        return res.status(200).json({ ok: true, savedAt: entry.savedAt, data });
      }
      return res.status(200).json({ ok: true, backups: entries.map((e, i) => e && summary(e, i)).filter(Boolean) });
    }
    if (req.method === "POST") {
      const data = req.body?.data;
      const reason = req.body?.reason === "auto" ? "auto" : "manuelle";
      if (!isValidBackup(data)) return res.status(400).json({ error: "Sauvegarde invalide" });
      const gz = gzipSync(Buffer.from(JSON.stringify(data))).toString("base64");
      if (Buffer.byteLength(gz) > MAX_BYTES) return res.status(413).json({ error: "Sauvegarde trop volumineuse" });
      const hash = createHash("sha256").update(JSON.stringify(data.entries)).digest("hex");
      const [latest] = await list();
      const savedAt = new Date().toISOString();
      if (latest && latest.hash === hash) {
        // Rien n'a changé depuis la dernière sauvegarde : on met juste la date à jour, sans écraser l'historique.
        const refreshed = { ...latest, savedAt };
        await redis("LSET", BACKUPS, 0, JSON.stringify(refreshed));
        return res.status(200).json({ ok: true, unchanged: true, ...summary(refreshed, 0) });
      }
      const entry = { savedAt, reason, hash, counts: counts(data.entries), gz };
      await redis("LPUSH", BACKUPS, JSON.stringify(entry));
      await redis("LTRIM", BACKUPS, 0, KEEP - 1);
      return res.status(200).json({ ok: true, unchanged: false, ...summary(entry, 0) });
    }
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (error) {
    console.error("backup failed", error);
    if (error.code === "NO_REDIS") return res.status(503).json({ error: "La base de sauvegarde n’est pas encore reliée au projet Vercel (Storage → Redis)." });
    return res.status(500).json({ error: "Le serveur de sauvegarde est indisponible" });
  }
}
