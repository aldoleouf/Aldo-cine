// Récupère les films et séries d'un membre BetaSeries (profil public) pour les remettre dans Aldo Ciné.
// GET /api/betaseries-import?login=PSEUDO[&todo=1]
// Nécessite BETASERIES_API_KEY. Le profil BetaSeries doit être public.
const API = "https://api.betaseries.com/";
const PAGE = 100;
const MAX_PAGES = 40;

async function bs(path, params, apiKey) {
  const url = new URL(path, API);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const response = await fetch(url, { headers: { Accept: "application/json", "X-BetaSeries-Version": "3.0", "X-BetaSeries-Key": apiKey } });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    const message = payload?.errors?.[0]?.text || "BetaSeries a répondu " + response.status;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return payload;
}

// Parcourt une liste paginée. On envoie start ET offset (selon la méthode, BetaSeries lit l'un ou l'autre)
// et on s'arrête dès qu'une page n'apporte plus rien de nouveau.
async function paged(path, params, key, apiKey) {
  const seen = new Map();
  for (let page = 0; page < MAX_PAGES; page++) {
    const payload = await bs(path, { ...params, limit: PAGE, start: page * PAGE, offset: page * PAGE }, apiKey);
    const items = Array.isArray(payload[key]) ? payload[key] : [];
    let fresh = 0;
    for (const item of items) { const id = String(item.id ?? item.title); if (!seen.has(id)) { seen.set(id, item); fresh++; } }
    if (items.length < PAGE || !fresh) break;
  }
  return [...seen.values()];
}

const DATE_KEYS = ["date", "watched_date", "seen_date", "seen_at", "watched_at", "last_seen", "date_seen", "updated_at", "added"];
function dateFrom(user) {
  if (!user || typeof user !== "object") return "";
  for (const k of DATE_KEYS) {
    const v = user[k];
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) && !v.startsWith("0000")) return v.slice(0, 10);
    if (typeof v === "number" && v > 946684800) return new Date(v * 1000).toISOString().slice(0, 10);
  }
  return "";
}
const genresOf = g => (Array.isArray(g) ? g : g && typeof g === "object" ? Object.values(g) : []).map(x => String(typeof x === "object" ? x?.name || "" : x)).filter(Boolean);
const year = v => (/^\d{4}/.test(String(v || "")) ? String(v).slice(0, 4) : "");
const httpUrl = v => (typeof v === "string" && /^https:\/\//.test(v) ? v : "");

function movieEntry(m) {
  const status = Number(m.user?.status);
  return {
    betaseriesId: String(m.id ?? ""), type: "movie",
    title: String(m.title || m.original_title || "").trim(),
    year: year(m.production_year || m.release_date),
    tmdbId: /^\d+$/.test(String(m.tmdb_id || "")) && Number(m.tmdb_id) > 0 ? String(m.tmdb_id) : "",
    poster: httpUrl(m.poster), overview: String(m.synopsis || ""), genres: genresOf(m.genres),
    releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(String(m.release_date || "")) ? m.release_date : "",
    status: status === 1 ? "watched" : "todo", watchedAt: status === 1 ? dateFrom(m.user) : ""
  };
}

function showEntry(s) {
  const progress = Number(s.user?.status) || 0;
  const started = progress > 0 || !!s.user?.archived || !!s.user?.last;
  const tmdb = s.themoviedb_id ?? s.tmdb_id;
  return {
    betaseriesId: String(s.id ?? ""), type: "tv",
    title: String(s.title || s.original_title || "").trim(),
    year: year(s.creation),
    tmdbId: /^\d+$/.test(String(tmdb || "")) && Number(tmdb) > 0 ? String(tmdb) : "",
    poster: httpUrl(s.images?.poster) || httpUrl(s.images?.show), overview: String(s.description || ""), genres: genresOf(s.genres),
    status: started ? "watched" : "todo", watchedAt: started ? dateFrom(s.user) : "",
    progress: Math.round(progress)
  };
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return res.status(405).json({ error: "Méthode non autorisée." }); }

  const login = String(req.query?.login || "").trim().slice(0, 60);
  const withTodo = String(req.query?.todo || "") === "1";
  if (!login) return res.status(400).json({ error: "Indique ton pseudo BetaSeries." });
  const apiKey = process.env.BETASERIES_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "La clé BetaSeries n'est pas configurée." });

  try {
    let memberId = /^\d+$/.test(login) ? login : "";
    if (!memberId) {
      const found = await bs("members/search", { login, limit: 20 }, apiKey);
      const users = Array.isArray(found.users) ? found.users : [];
      const match = users.find(u => String(u.login || "").toLowerCase() === login.toLowerCase()) || (users.length === 1 ? users[0] : null);
      if (!match) return res.status(404).json({ error: "Aucun membre BetaSeries « " + login + " » trouvé." });
      memberId = String(match.id);
    }

    const warnings = [];
    let movies = [];
    try {
      movies = await paged("movies/member", { id: memberId, state: 1 }, "movies", apiKey);
      if (withTodo) movies = movies.concat(await paged("movies/member", { id: memberId, state: 0 }, "movies", apiKey));
    } catch (e) { warnings.push("Films : " + e.message); }

    let shows = [];
    try { shows = await paged("shows/member", { id: memberId }, "shows", apiKey); }
    catch (e) { warnings.push("Séries (shows/member) : " + e.message); }
    if (!shows.length) {
      try { const info = await bs("members/infos", { id: memberId, only: "shows" }, apiKey); shows = info.member?.shows || []; }
      catch (e) { warnings.push("Séries (members/infos) : " + e.message); }
    }

    const entries = [...movies.map(movieEntry), ...shows.map(showEntry)]
      .filter(e => e.title && (withTodo || e.status !== "todo"));
    if (!entries.length && warnings.length) return res.status(502).json({ error: "BetaSeries n’a rien renvoyé. " + warnings.join(" · "), warnings });

    return res.status(200).json({
      ok: true, memberId, entries, warnings,
      // Aide au diagnostic : les champs « user » renvoyés par BetaSeries (pour savoir où trouver les dates).
      sample: { movieUser: movies[0]?.user || null, showUser: shows[0]?.user || null }
    });
  } catch (e) {
    return res.status(e.status === 400 || e.status === 404 ? 404 : 502).json({ error: "Impossible de lire BetaSeries : " + e.message });
  }
}
