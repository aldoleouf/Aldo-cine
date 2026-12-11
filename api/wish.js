// Ajoute une œuvre aux envies de la Vidéothèque, au nom d'« Aldo Ciné ».
// POST { type: 'movie'|'tv', title, year, tmdbId, poster } → { ok, merged }
// Relais côté serveur : la Vidéothèque n'a pas besoin d'accepter les appels d'un autre site.
// Variable Vercel optionnelle : VIDEOTHEQUE_URL (par défaut https://videotheque-aldo.vercel.app).
const BASE = (process.env.VIDEOTHEQUE_URL || "https://videotheque-aldo.vercel.app").replace(/\/+$/, "");
const WISHER = "Aldo Ciné";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Méthode non autorisée." });
  }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== "object") return res.status(400).json({ error: "Requête invalide." });

  const title = String(body.title || "").trim().slice(0, 200);
  if (!title) return res.status(400).json({ error: "Titre manquant." });
  const tmdbId = /^\d+$/.test(String(body.tmdbId || "")) ? Number(body.tmdbId) : null;
  const poster = /^\/[\w.-]+$/.test(String(body.poster || "")) ? body.poster : "";

  try {
    const upstream = await fetch(BASE + "/api/wishes", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        action: "add", by: WISHER,
        type: body.type === "tv" ? "tv" : "movie",
        title, tmdbId, poster_path: poster,
        year: /^\d{4}$/.test(String(body.year || "")) ? String(body.year) : ""
      }),
      signal: AbortSignal.timeout(12000)
    });
    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) return res.status(502).json({ error: data.error || "La Vidéothèque a refusé l’envie." });
    // merged : l'envie existait déjà ; alreadyMine : Aldo Ciné l'avait déjà demandée
    const people = Array.isArray(data.wish?.people) ? data.wish.people : [];
    const mine = people.filter(p => String(p.name || "").toLocaleLowerCase("fr") === WISHER.toLocaleLowerCase("fr"));
    return res.status(200).json({ ok: true, merged: !!data.merged, alreadyMine: !!data.merged && mine.length > 0 && mine[0].at !== data.wish?.updatedAt });
  } catch {
    return res.status(502).json({ error: "Impossible de joindre la Vidéothèque." });
  }
}
