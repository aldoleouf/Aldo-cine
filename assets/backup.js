/* Aldo Ciné — sauvegarde automatique sur le serveur (Upstash Redis via /api/backup) et import BetaSeries.
   - après chaque modification, la bibliothèque est envoyée au serveur (20 secondes plus tard, une seule fois) ;
   - au démarrage, si la bibliothèque de cet appareil est vide, on propose de restaurer la dernière sauvegarde ;
   - garde-fou : une sauvegarde automatique n'est jamais envoyée si la bibliothèque est vide ou a fondu de plus de moitié. */
"use strict";
(() => {
  const app = window.AldoCine;
  if (!app) return;
  const $ = id => document.getElementById(id);
  const LAST_KEY = "aldoCineLastServerBackup", COUNT_KEY = "aldoCineLastServerBackupCount", TOKEN_KEY = "aldoCineBackupToken", SIG_KEY = "aldoCineLastServerBackupSig";
  const BS_LOGIN_KEY = "aldoCineBetaSeriesLogin";
  const get = k => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* sans importance */ } };
  const fmt = iso => new Date(iso).toLocaleString("fr-FR", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const signature = list => { const s = JSON.stringify(list); let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return s.length + ":" + (h >>> 0); };

  async function backupFetch(url, options = {}, retry = true) {
    const response = await fetch(url, { ...options, cache: "no-store", headers: { ...(options.headers || {}), "x-backup-token": get(TOKEN_KEY) } });
    if (response.status === 401 && retry) {
      const code = prompt("Code de sauvegarde (variable BACKUP_TOKEN dans Vercel) :");
      if (!code) throw new Error("Code de sauvegarde requis.");
      put(TOKEN_KEY, code);
      return backupFetch(url, options, false);
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) throw new Error(result.error || "Le serveur de sauvegarde ne répond pas.");
    return result;
  }

  function renderInfo() {
    const last = get(LAST_KEY);
    $("backupInfo").textContent = last
      ? "Dernière sauvegarde sur le serveur : " + fmt(last) + ". Elle se fait automatiquement après chaque modification."
      : "Ta bibliothèque sera sauvegardée automatiquement sur le serveur après chaque modification.";
  }

  let sending = false;
  async function backup(reason) {
    const entries = app.entries;
    if (reason === "auto") {
      if (!entries.length || !navigator.onLine || sending) return;
      const before = Number(get(COUNT_KEY)) || 0;
      if (before >= 10 && entries.length < before / 2) { console.warn("Sauvegarde automatique suspendue : la bibliothèque a fortement diminué."); return; }
      if (get(SIG_KEY) === signature(entries) && Date.now() - new Date(get(LAST_KEY) || 0).getTime() < 864e5) return;
    }
    sending = true;
    try {
      const data = { app: "aldo-cine", version: 1, exportedAt: new Date().toISOString(), entries };
      const result = await backupFetch("/api/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data, reason }) }, reason !== "auto");
      put(LAST_KEY, result.savedAt); put(COUNT_KEY, String(entries.length)); put(SIG_KEY, signature(entries));
      renderInfo();
      if (reason !== "auto") app.notify("Sauvegardé sur le serveur ✓ (" + app.plural(result.total, "titre", "titres") + ")");
    } catch (error) {
      if (reason !== "auto") app.notify(error.message); else console.warn("Sauvegarde automatique impossible", error);
    } finally { sending = false; }
  }

  let timer;
  window.addEventListener("aldocine:saved", () => { clearTimeout(timer); timer = setTimeout(() => backup("auto"), 20000); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") { clearTimeout(timer); backup("auto"); } });

  async function listBackups() {
    const box = $("backupList");
    box.innerHTML = '<p class="muted">Chargement…</p>';
    try {
      const { backups } = await backupFetch("/api/backup");
      box.innerHTML = backups.length ? backups.map(b => '<button type="button" class="backup-item" data-restore="' + b.index + '"><span><b>' + app.esc(fmt(b.savedAt)) + "</b><small>"
        + b.movies + " films vus · " + b.series + " séries vues · " + b.todo + " à voir · " + (b.reason === "auto" ? "automatique" : "manuelle") + '</small></span><span aria-hidden="true">↺</span></button>').join("")
        : '<p class="muted">Aucune sauvegarde sur le serveur pour l’instant.</p>';
      box.querySelectorAll("[data-restore]").forEach(b => b.onclick = () => restore(Number(b.dataset.restore)));
    } catch (error) { box.innerHTML = '<p class="muted">' + app.esc(error.message) + "</p>"; }
  }

  async function restore(index) {
    try {
      const { data, savedAt } = await backupFetch("/api/backup?index=" + index);
      const ok = await app.ask({
        title: "Restaurer la sauvegarde du " + fmt(savedAt) + " ?",
        message: app.plural(data.entries.length, "titre sera restauré", "titres seront restaurés") + ". La bibliothèque actuelle de cet appareil (" + app.plural(app.entries.length, "titre", "titres") + ") sera remplacée.",
        ok: "Restaurer", danger: true
      });
      if (!ok) return;
      put(LAST_KEY, savedAt); put(COUNT_KEY, String(data.entries.length)); put(SIG_KEY, signature(data.entries));
      app.replaceEntries(data.entries);
      app.closeModal($("backupDialog"));
      app.notify("Restauration terminée : " + app.plural(data.entries.length, "titre", "titres"));
    } catch (error) { app.notify(error.message || "Restauration impossible"); }
  }

  /* ---------- Import BetaSeries ---------- */
  async function importBetaSeries() {
    const login = $("bsLogin").value.trim(), out = $("bsResult"), btn = $("bsImport");
    if (!login) { app.notify("Indique ton pseudo BetaSeries"); return; }
    put(BS_LOGIN_KEY, login);
    btn.disabled = true; out.textContent = "Lecture de ton profil BetaSeries…";
    try {
      const response = await fetch("/api/betaseries-import?login=" + encodeURIComponent(login) + ($("bsTodo").checked ? "&todo=1" : ""), { cache: "no-store" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) throw new Error(result.error || "BetaSeries ne répond pas.");
      const items = result.entries.map(({ progress, ...e }) => e);
      if (!items.length) { out.textContent = "Aucun titre vu trouvé sur ce profil (est-il bien public ?)."; return; }
      const movies = items.filter(e => e.type === "movie" && e.status !== "todo").length, series = items.filter(e => e.type === "tv" && e.status !== "todo").length;
      const undated = items.filter(e => e.status !== "todo" && !e.watchedAt).length;
      const ok = await app.ask({
        title: "Importer " + app.plural(items.length, "titre", "titres") + " ?",
        message: movies + " films et " + series + " séries vus sur BetaSeries. Les titres déjà présents gardent leurs informations (date, cinéma, avec qui) ; seuls les manques sont complétés."
          + (undated ? "\n" + app.plural(undated, "titre n’a", "titres n’ont") + " pas de date de visionnage sur BetaSeries : tu pourras l’ajouter depuis la fiche." : ""),
        ok: "Importer"
      });
      if (!ok) { out.textContent = ""; return; }
      // Ne pas abîmer ce qui est déjà saisi : on ne touche ni au statut ni à la date d'un titre déjà vu.
      const safe = items.map(e => {
        const twin = app.findDuplicate(e);
        if (twin && twin.status !== "todo") { const { status, watchedAt, ...rest } = e; return rest; }
        return e;
      });
      const { added, updated, skipped } = app.mergeItems(safe);
      out.textContent = added + " ajouté(s), " + updated + " complété(s), " + skipped + " déjà à jour." + (result.warnings && result.warnings.length ? " ⚠️ " + result.warnings.join(" · ") : "");
      app.notify("Import BetaSeries terminé ✓");
      backup("auto");
    } catch (error) { out.textContent = error.message; }
    finally { btn.disabled = false; }
  }

  $("backupOpen").onclick = () => { renderInfo(); $("bsLogin").value = get(BS_LOGIN_KEY); $("bsResult").textContent = ""; app.openModal($("backupDialog")); listBackups(); };
  $("backupNow").onclick = async () => { await backup("manuelle"); listBackups(); };
  $("bsImport").onclick = importBetaSeries;

  /* ---------- Démarrage ---------- */
  async function start() {
    if (!navigator.onLine) return;
    if (!app.entries.length) {
      // Appareil neuf ou navigateur vidé : on propose de récupérer la dernière sauvegarde au lieu d'écraser l'historique.
      try {
        const { backups } = await backupFetch("/api/backup", {}, false);
        if (backups.length && await app.ask({
          title: "Récupérer ta bibliothèque ?",
          message: "Une sauvegarde du " + fmt(backups[0].savedAt) + " existe sur le serveur : " + backups[0].movies + " films vus, " + backups[0].series + " séries vues, " + backups[0].todo + " à voir.",
          ok: "Restaurer", cancel: "Plus tard"
        })) {
          const { data, savedAt } = await backupFetch("/api/backup?index=0", {}, false);
          put(LAST_KEY, savedAt); put(COUNT_KEY, String(data.entries.length)); put(SIG_KEY, signature(data.entries));
          app.replaceEntries(data.entries);
          app.notify("Bibliothèque restaurée : " + app.plural(data.entries.length, "titre", "titres"));
        }
      } catch { /* serveur pas encore configuré */ }
      return;
    }
    backup("auto");
  }
  setTimeout(start, 1200);
})();
