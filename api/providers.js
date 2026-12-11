// Où regarder une œuvre en France : plateformes TMDB (données JustWatch), région FR.
// GET /api/providers?type=movie|tv&id=<tmdbId>   (ou &title=…&year=… si l'identifiant TMDB est inconnu)
const LOGO = "https://image.tmdb.org/t/p/w92";

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "s-maxage=21600, stale-while-revalidate=86400");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Méthode non autorisée." });
  }

  const type = String(req.query?.type || "");
  const id = String(req.query?.id || "");
  const title = String(req.query?.title || "").trim().slice(0, 120);
  const year = String(req.query?.year || "").trim();
  if (!["movie", "tv"].includes(type) || (!/^\d+$/.test(id) && !title)) {
    return res.status(400).json({ error: "Un identifiant TMDB ou un titre est nécessaire." });
  }

  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "La clé TMDB n'est pas configurée pour cet environnement." });

  try {
    let tmdbId = id;
    if (!/^\d+$/.test(tmdbId)) {
      const search = new URL(`https://api.themoviedb.org/3/search/${type}`);
      search.searchParams.set("api_key", apiKey);
      search.searchParams.set("language", "fr-FR");
      search.searchParams.set("query", title);
      if (/^\d{4}$/.test(year)) search.searchParams.set(type === "movie" ? "year" : "first_air_date_year", year);
      const r = await fetch(search);
      if (!r.ok) return res.status(502).json({ error: "Recherche TMDB impossible." });
      const results = (await r.json()).results || [];
      const normalize = v => String(v || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const candidate = results.find(item => normalize(item.title || item.name) === normalize(title)) || results[0];
      if (!candidate || !candidate.id) return res.status(200).json({ matched: false, available: false, groups: [] });
      tmdbId = String(candidate.id);
    }

    const url = new URL(`https://api.themoviedb.org/3/${type}/${tmdbId}/watch/providers`);
    url.searchParams.set("api_key", apiKey);
    const response = await fetch(url);
    if (!response.ok) return res.status(response.status === 404 ? 404 : 502).json({ error: "TMDB ne répond pas." });
    const fr = (await response.json()).results?.FR || {};

    const toList = key => (Array.isArray(fr[key]) ? fr[key] : [])
      .sort((a, b) => (a.display_priority ?? 99) - (b.display_priority ?? 99))
      .map(p => ({ name: String(p.provider_name || ""), logo: p.logo_path ? LOGO + p.logo_path : "" }))
      .filter(p => p.name);
    const groups = [
      { key: "flatrate", label: "Abonnement", providers: toList("flatrate") },
      { key: "free", label: "Gratuit", providers: [...toList("free"), ...toList("ads")] },
      { key: "rent", label: "Location", providers: toList("rent") },
      { key: "buy", label: "Achat", providers: toList("buy") }
    ].filter(g => g.providers.length);

    return res.status(200).json({
      matched: true,
      resolvedId: tmdbId,
      // « Disponible en France » = sur une plateforme en abonnement ou gratuite.
      available: groups.some(g => g.key === "flatrate" || g.key === "free"),
      link: String(fr.link || ""),
      groups
    });
  } catch {
    return res.status(502).json({ error: "Impossible de contacter TMDB pour le moment." });
  }
}
