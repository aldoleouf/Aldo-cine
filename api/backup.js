import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import SftpClient from "ssh2-sftp-client";

// Sauvegardes de la bibliothèque Aldo Ciné sur la seedbox, en SFTP (comme l'appli 1 seconde).
//   <dossier>/sauvegardes/<date>-<auto|manuelle>.json.gz   une sauvegarde (JSON de la bibliothèque, gzip)
//   <dossier>/index.json                                    la liste des sauvegardes (plus récente en premier) avec leurs compteurs
// Chaque fichier passe par un .part dont la taille est vérifiée avant qu'il prenne son vrai nom.
// L'identifiant et le mot de passe sont saisis dans l'application (gardés dans le navigateur) et envoyés à chaque
// requête dans les en-têtes x-seedbox-user / x-seedbox-password ; ils ne sont stockés nulle part sur le serveur.
// Variables Vercel : SEEDBOX_HOST, SEEDBOX_PORT (l'adresse est fixée ici : l'API ne peut joindre que cette seedbox),
//   SEEDBOX_ROOT (dossier, par défaut « /data/Aldo Ciné »),
//   SEEDBOX_HOSTKEY (optionnel : empreinte SHA-256 du serveur, en hexadécimal ; vérifiée à chaque connexion),
//   SEEDBOX_USER / SEEDBOX_PASSWORD (optionnels : utilisés si l'application n'envoie pas d'identifiants),
//   BACKUP_TOKEN (optionnel : code demandé par l'application avant de lire ou d'écrire une sauvegarde).
const LIST = 50;                    // sauvegardes proposées à la restauration
const MAX_BYTES = 4 * 1024 * 1024;  // taille compressée maximale d'une sauvegarde

const header = (req, name) => { try { return decodeURIComponent(req.headers[name] || ""); } catch { return ""; } };

function config(req) {
  const env = process.env;
  const user = header(req, "x-seedbox-user"), password = header(req, "x-seedbox-password");
  const c = {
    host: env.SEEDBOX_HOST || "",
    port: Number(env.SEEDBOX_PORT) || 9916,
    username: user || env.SEEDBOX_USER || "",
    password: user ? password : env.SEEDBOX_PASSWORD || "",
    root: (env.SEEDBOX_ROOT || "/data/Aldo Ciné").replace(/\/+$/, ""),
    hostKey: (env.SEEDBOX_HOSTKEY || "").replace(/[^0-9a-f]/gi, "").toLowerCase()
  };
  if (!c.host || !c.root.startsWith("/")) throw Object.assign(new Error("Seedbox not configured"), { code: "NO_SEEDBOX" });
  if (!c.username || !c.password) throw Object.assign(new Error("Seedbox credentials missing"), { code: "NO_LOGIN" });
  return c;
}

async function connect(req) {
  const c = config(req);
  const sftp = new SftpClient("aldo-cine");
  let seen = "";
  await sftp.connect({
    host: c.host, port: c.port, username: c.username, password: c.password,
    readyTimeout: 15000, retries: 1,
    hostHash: "sha256",
    hostVerifier: hash => { seen = String(hash).toLowerCase(); return !c.hostKey || seen === c.hostKey; }
  }).catch(error => {
    if (c.hostKey && seen && seen !== c.hostKey) throw Object.assign(new Error("Host key mismatch: " + seen), { code: "HOSTKEY" });
    if (/authentication/i.test(error.message)) throw Object.assign(new Error("Seedbox login refused"), { code: "BAD_LOGIN" });
    throw error;
  });
  if (!c.hostKey) console.log("Empreinte de la seedbox (à mettre dans SEEDBOX_HOSTKEY) : " + seen);
  return { sftp, root: c.root };
}

async function exists(sftp, path) { return !!(await sftp.exists(path)); }

/** Écrit via un .part, vérifie la taille, puis remplace l'ancien fichier. */
async function writeFile(sftp, path, buffer) {
  const part = path + ".part";
  await sftp.put(buffer, part);
  const { size } = await sftp.stat(part);
  if (size !== buffer.length) { await sftp.delete(part, true); throw new Error("Taille incorrecte après l'envoi de " + path); }
  if (await exists(sftp, path)) await sftp.delete(path);
  await sftp.rename(part, path);
}

async function readIndex(sftp, root) {
  const path = root + "/index.json";
  if (!(await exists(sftp, path))) return [];
  try {
    const list = JSON.parse((await sftp.get(path)).toString("utf8"));
    return Array.isArray(list) ? list.filter(e => e && typeof e.file === "string") : [];
  } catch { return []; }
}
const writeIndex = (sftp, root, list) => writeFile(sftp, root + "/index.json", Buffer.from(JSON.stringify(list, null, 1)));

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

const summary = (entry, index) => ({ index, id: entry.file, savedAt: entry.savedAt, reason: entry.reason, ...entry.counts });
const safeName = name => /^[0-9A-Za-z_-]+\.json\.gz$/.test(name);

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!authorized(req)) return res.status(401).json({ error: "Code de sauvegarde requis" });
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  let conn;
  try {
    conn = await connect(req);
    const { sftp, root } = conn;
    const index = await readIndex(sftp, root);

    if (req.method === "GET") {
      if (req.query.id !== undefined || req.query.index !== undefined) {
        const entry = req.query.id !== undefined ? index.find(e => e.file === req.query.id) : index[Number(req.query.index)];
        if (!entry || !safeName(entry.file)) return res.status(404).json({ error: "Sauvegarde introuvable" });
        const path = root + "/sauvegardes/" + entry.file;
        if (!(await exists(sftp, path))) return res.status(404).json({ error: "Fichier de sauvegarde absent de la seedbox" });
        const data = JSON.parse(gunzipSync(await sftp.get(path)).toString("utf8"));
        return res.status(200).json({ ok: true, savedAt: entry.savedAt, data });
      }
      return res.status(200).json({ ok: true, backups: index.slice(0, LIST).map(summary) });
    }

    const data = req.body?.data;
    const reason = req.body?.reason === "auto" ? "auto" : "manuelle";
    if (!isValidBackup(data)) return res.status(400).json({ error: "Sauvegarde invalide" });
    const hash = createHash("sha256").update(JSON.stringify(data.entries)).digest("hex");
    const savedAt = new Date().toISOString();
    const [latest] = index;
    if (latest && latest.hash === hash) {
      // Rien n'a changé depuis la dernière sauvegarde : on met juste la date à jour, sans créer de nouveau fichier.
      index[0] = { ...latest, savedAt };
      await writeIndex(sftp, root, index);
      return res.status(200).json({ ok: true, unchanged: true, ...summary(index[0], 0) });
    }
    const gz = gzipSync(Buffer.from(JSON.stringify(data)));
    if (gz.length > MAX_BYTES) return res.status(413).json({ error: "Sauvegarde trop volumineuse" });
    const file = savedAt.replace(/[:.]/g, "-") + "-" + reason + ".json.gz";
    await sftp.mkdir(root + "/sauvegardes", true);
    await writeFile(sftp, root + "/sauvegardes/" + file, gz);
    const entry = { file, savedAt, reason, hash, counts: counts(data.entries) };
    await writeIndex(sftp, root, [entry, ...index]);
    return res.status(200).json({ ok: true, unchanged: false, ...summary(entry, 0) });
  } catch (error) {
    console.error("backup failed", error);
    if (error.code === "NO_SEEDBOX") return res.status(503).json({ error: "L’adresse de la seedbox n’est pas configurée dans Vercel (SEEDBOX_HOST)." });
    if (error.code === "NO_LOGIN") return res.status(403).json({ error: "Renseigne l’identifiant et le mot de passe de ta seedbox.", code: "NO_LOGIN" });
    if (error.code === "BAD_LOGIN") return res.status(403).json({ error: "La seedbox a refusé l’identifiant ou le mot de passe.", code: "BAD_LOGIN" });
    if (error.code === "HOSTKEY") return res.status(502).json({ error: "L’empreinte de la seedbox a changé. Par sécurité, rien n’est envoyé." });
    return res.status(502).json({ error: "La seedbox ne répond pas ou refuse la connexion." });
  } finally {
    if (conn) await conn.sftp.end().catch(() => {});
  }
}
