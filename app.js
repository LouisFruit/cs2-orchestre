(function () {
  "use strict";
  const cfg = window.CS2_CONFIG;
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });

  const $ = (id) => document.getElementById(id);
  const TITRES = { collecte: "Collecte", direct: "En direct", matchs: "Matchs", analyse: "Analyse", paris: "Paris", reglages: "Réglages", alertes: "Alertes", notif: "Réglage des alertes", agent: "Agent v0", fantome: "Agents", reel: "Réel" };
  let pageCourante = "collecte";
  let minuteur = null;
  let matchsCache = [];
  let derniereMaj = 0;
  let directCache = null;
  let ficheDirectId = null;

  /* ---------- petits utilitaires (pas d'innerHTML : tout passe par textContent) ---------- */
  function el(tag, classe, texte) {
    const n = document.createElement(tag);
    if (classe) n.className = classe;
    if (texte !== undefined && texte !== null) n.textContent = texte;
    return n;
  }
  function vider(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function heurePar(dateIso) {
    if (!dateIso) return "—";
    return new Date(dateIso).toLocaleString("fr-FR", {
      timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
    });
  }
  function heureSeule(dateIso) {
    if (!dateIso) return "—";
    return new Date(dateIso).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });
  }
  function dureeLisible(min) {
    if (min === null || min === undefined) return "jamais";
    min = Math.round(Number(min));
    if (min < 1) return "à l'instant";
    if (min < 60) return min + " min";
    const h = Math.floor(min / 60), m = min % 60;
    if (h < 48) return h + " h" + (m ? " " + String(m).padStart(2, "0") : "");
    return Math.floor(h / 24) + " j";
  }

  /* ---------- connexion ---------- */
  function montrerConnexion() {
    $("vue-app").classList.add("cache");
    $("vue-connexion").classList.remove("cache");
    arreterMinuteur();
  }
  function montrerApp() {
    if (location.hash === "#alertes") pageCourante = "alertes";
    const mr = /^#reel-(\d+)$/.exec(location.hash || "");
    if (mr) { pageCourante = "reel"; reelId = Number(mr[1]); }
    $("vue-connexion").classList.add("cache");
    $("vue-app").classList.remove("cache");
    aller(pageCourante);
    demarrerMinuteur();
  }

  $("form-connexion").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("msg-connexion").textContent = "";
    const { error } = await sb.auth.signInWithPassword({
      email: $("champ-email").value.trim(),
      password: $("champ-mdp").value
    });
    if (error) { $("msg-connexion").textContent = "Connexion refusée : vérifie l'e-mail et le mot de passe."; return; }
    $("champ-mdp").value = "";
    montrerApp();
  });

  $("btn-deconnexion").addEventListener("click", async () => {
    await sb.auth.signOut();
    montrerConnexion();
  });

  /* ---------- navigation ---------- */
  document.querySelectorAll(".onglets button").forEach((b) =>
    b.addEventListener("click", () => aller(b.dataset.page)));

  function aller(page) {
    pageCourante = page;
    document.querySelectorAll(".page").forEach((p) => p.classList.add("cache"));
    $("page-" + page).classList.remove("cache");
    document.querySelectorAll(".onglets button").forEach((b) =>
      b.classList.toggle("actif", b.dataset.page === page || ((page === "agent" || page === "reel") && b.dataset.page === "fantome")));
    $("titre-page").textContent = TITRES[page];
    if (page !== "reel") arreterReelMin();
    rafraichir();
  }

  /* ---------- rafraîchissement ---------- */
  function demarrerMinuteur() {
    arreterMinuteur();
    minuteur = setInterval(() => {
      if (document.hidden) return;
      if ((pageCourante === "matchs" && aDuDirect()) || Date.now() - derniereMaj >= cfg.RAFRAICHIR_SECONDES * 1000 - 500) rafraichir();
    }, 10000);
  }
  function arreterMinuteur() { if (minuteur) { clearInterval(minuteur); minuteur = null; } }
  $("btn-rafraichir").addEventListener("click", rafraichir);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("vue-app").classList.contains("cache")) rafraichir(); });

  async function rafraichir() {
    try {
      derniereMaj = Date.now();
      majPastille();
      verifierRemplissageBase();
      if (pageCourante === "collecte") await chargerCollecte();
      else if (pageCourante === "matchs") await chargerMatchs();
      else if (pageCourante === "analyse") await chargerAnalyse();
      else if (pageCourante === "paris") await chargerParis();
      else if (pageCourante === "agent") await chargerAgent();
      else if (pageCourante === "fantome") { majBoutonReel(); await chargerFantome(); }
      else if (pageCourante === "reel") await chargerReel();
      else if (pageCourante === "reglages") await chargerReglages();
      else if (pageCourante === "alertes") await chargerAlertes();
      else if (pageCourante === "notif") await chargerReglageNotif();
      $("maj").textContent = "maj " + heureSeule(new Date().toISOString());
    } catch (err) {
      $("maj").textContent = "erreur de lecture";
      console.error(err);
    }
  }

  /* ---------- écran Collecte ---------- */
  // Noms affichés des trois sources (la base garde ses noms internes)
  const NOMS_SOURCES = { "HLTV (direct)": "HLTV", "bo3.gg": "BO3GG", "OddsPapi": "ODDSPAPI" };
  const ROLES_SOURCES = {
    "HLTV (direct)": "Le déroulé du match en direct : rounds, kills, bombe.",
    "bo3.gg": "Les matchs en différé : résultats, cartes, rounds, stats des joueurs.",
    "OddsPapi": "Les cotes en différé : historique des prix, récupéré après le match."
  };
  function nomSource(n) { return NOMS_SOURCES[n] || n; }
  const LIBELLES_STATUT = { ok: "OK", en_retard: "En retard", silencieux: "Silencieux", en_veille: "En veille" };


  /* ---------- sections de la page Collecte : titre en évidence, pastille d'état, repli (v2.20) ---------- */
  const sectionsFermees = {};
  function section(cle, titre, statut, nb, opts) {
    opts = opts || {};
    const racine = el("section", "section-bloc");
    const tete = el("button", "section-tete " + statut);
    tete.type = "button";
    tete.appendChild(el("span", "section-titre", titre));
    if (nb !== undefined && nb !== null) tete.appendChild(el("span", "section-nb", String(nb)));
    if (!opts.sansPastille) tete.appendChild(el("span", "voyant " + statut));
    const peutPlier = opts.pliable !== undefined ? opts.pliable : (statut === "ok" || statut === "en_veille");
    if (opts.ferme && sectionsFermees[cle] === undefined) sectionsFermees[cle] = true;
    const chevron = el("span", "section-chevron", "");
    tete.appendChild(chevron);
    const corps = el("div", "section-corps");
    const maj = () => {
      const ferme = peutPlier && sectionsFermees[cle];
      corps.classList.toggle("cache", !!ferme);
      chevron.textContent = peutPlier ? (ferme ? "▸" : "▾") : "";
    };
    tete.addEventListener("click", () => { if (!peutPlier) return; sectionsFermees[cle] = !sectionsFermees[cle]; maj(); });
    maj();
    racine.appendChild(tete);
    racine.appendChild(corps);
    return { racine: racine, corps: corps };
  }

  async function chargerCollecte() {
    const { data, error } = await sb.from("app_etat_collecte").select("*");
    if (error) throw error;
    const liste = $("liste-collecte");
    vider(liste);
    const listeEx = $("liste-exports");
    vider(listeEx);

    if (!data || data.length === 0) {
      $("bandeau-global").className = "bandeau rouge";
      $("bandeau-global").textContent = "Aucune donnée : ce compte n'est pas reconnu comme propriétaire.";
      return;
    }

    const ordre = ["HLTV (direct)", "bo3.gg", "OddsPapi"];
    const estExport = (s) => /^Export /.test(s.source);
    const estCopie = (s) => /^Prévisions de l'analyse/.test(s.source);
    const exportsLignes = data.filter(estExport);
    const copiesLignes = data.filter(estCopie);
    const sources = data.filter((s) => !estExport(s) && !estCopie(s));
    sources.sort((a, b) => ordre.indexOf(a.source) - ordre.indexOf(b.source));

    let nbRouge = 0, nbRetard = 0;
    data.forEach((s) => {
      if (s.statut === "silencieux") nbRouge++;
      if (s.statut === "en_retard") nbRetard++;
    });
    const secSources = section("sources", "Sources de données", pireStatut(sources));
    liste.appendChild(secSources.racine);
    sources.forEach((s) => {
      const ligne = el("div", "source cliquable");
      ligne.setAttribute("role", "button");
      ligne.tabIndex = 0;
      ligne.addEventListener("click", () => ouvrirSource(s));
      ligne.appendChild(el("span", "voyant " + s.statut));
      const bloc = el("div");
      bloc.appendChild(el("div", "nom", nomSource(s.source)));
      if (ROLES_SOURCES[s.source]) bloc.appendChild(el("div", "role-source", ROLES_SOURCES[s.source]));
      bloc.appendChild(el("div", "detail",
        "Dernière donnée : " + (s.derniere ? heurePar(s.derniere) + " (il y a " + dureeLisible(s.retard_min) + ")" : "aucune")));
      if (s.seuil_min !== null && s.seuil_min !== undefined)
        bloc.appendChild(el("div", "detail", "Seuil : " + dureeLisible(s.seuil_min) + (s.seuil_nuit_min ? " (" + dureeLisible(s.seuil_nuit_min) + " la nuit)" : "")));
      ligne.appendChild(bloc);
      ligne.appendChild(el("span", "statut " + s.statut, LIBELLES_STATUT[s.statut] || s.statut));
      ligne.appendChild(el("span", "fleche", "›"));
      secSources.corps.appendChild(ligne);
    });
    secSources.corps.appendChild(el("p", "discret petit", "Touche une source pour voir tout ce qu'elle collecte."));

    // Envois vers l'analyse (exports écrits sur le PC) et copies reçues de l'analyse : deux groupes à part
    const groupe = (titre, intro, lignes, copie) => {
      if (!lignes.length) return;
      const secEx = section(copie ? "recu" : "envois", titre, pireStatut(lignes));
      const carteEx = secEx.corps;
      carteEx.classList.add("exports");
      carteEx.appendChild(el("p", "discret petit", intro));
      lignes.forEach((s) => {
        const l = el("div", "niveau");
        l.setAttribute("role", "button");
        l.tabIndex = 0;
        l.addEventListener("click", () => ouvrirExport(s, copie));
        l.appendChild(el("span", "voyant " + s.statut));
        const corps = el("div", "corps");
        corps.appendChild(el("div", "nom", copie ? s.source : nomExport(s.source)));
        corps.appendChild(el("div", "detail discret petit",
          (copie ? "Dernière copie réussie : " : "Dernier envoi réussi : ") + (s.derniere ? heurePar(s.derniere) + " (il y a " + dureeLisible(s.retard_min) + ")" : "aucune")));
        if (s.echec) corps.appendChild(el("div", "detail petit", "Le dernier passage a échoué."));
        if (s.seuil_min !== null && s.seuil_min !== undefined)
          corps.appendChild(el("div", "detail discret petit", "Seuil : " + dureeLisible(s.seuil_min) + (s.seuil_nuit_min ? " (" + dureeLisible(s.seuil_nuit_min) + " la nuit)" : "")));
        l.appendChild(corps);
        l.appendChild(el("span", "statut " + s.statut, LIBELLES_STATUT[s.statut] || s.statut));
        l.appendChild(el("span", "fleche", "›"));
        carteEx.appendChild(l);
      });
      listeEx.appendChild(secEx.racine);
    };
    groupe("Envois vers l'analyse", "Les fichiers que la collecte prépare sur ton PC pour l'analyse.", exportsLignes, false);
    groupe("Reçu de l'analyse", "Les prévisions et résultats de l'analyse, copiés dans l'appli par la collecte.", copiesLignes, true);

    dessinerModules(sources, exportsLignes, copiesLignes);
    chargerTiers();
    chargerStockage();
    const b = $("bandeau-global");
    if (nbRouge > 0) { b.className = "bandeau rouge"; b.textContent = nbRouge + " source(s) ou envoi(s) silencieux"; }
    else if (nbRetard > 0) { b.className = "bandeau alerte"; b.textContent = nbRetard + " source(s) ou envoi(s) en retard"; }
    else { b.className = "bandeau ok"; b.textContent = "Toutes les sources et tous les envois sont à jour"; }
    await chargerLiaison();
  }


  /* ---------- jauge de remplissage de la base (v2.27) ---------- */
  function octetsLisibles(o) {
    // v2.35 : Mo décimaux (1 Mo = 1 000 000 o), comme le tableau de bord Supabase (limite 500 Mo = 500 000 000 o)
    if (o >= 1e9) return (o / 1e9).toFixed(2).replace(".", ",") + " Go";
    return Math.round(o / 1e6) + " Mo";
  }
  // v2.32 : alerte visible sur toutes les pages quand la base atteint 90 % de la limite
  const SEUIL_ALERTE_BASE = 0.9;
  async function verifierRemplissageBase() {
    const b = $("bandeau-base");
    if (!b) return;
    try {
      const r = await sb.rpc("app_taille_base");
      if (r.error || !r.data || !r.data.octets) { b.classList.add("cache"); return; }
      const part = r.data.octets / r.data.limite_octets;
      if (part >= SEUIL_ALERTE_BASE) {
        b.textContent = "⚠ Base remplie à " + Math.round(part * 100) + " % (" + octetsLisibles(r.data.octets) + " sur " + octetsLisibles(r.data.limite_octets) + "). À 100 %, les écritures sont refusées et la collecte s'arrête : une purge est à décider maintenant.";
        b.classList.remove("cache");
      } else {
        b.classList.add("cache");
      }
    } catch (e) { b.classList.add("cache"); }
  }
  async function chargerStockage() {
    const zone = $("carte-stockage");
    if (!zone) return;
    let r;
    try { r = await sb.rpc("app_taille_base"); } catch (e) { r = { error: e }; }
    vider(zone);
    if (r.error || !r.data || !r.data.octets) return;
    const d = r.data;
    const part = d.octets / d.limite_octets;
    const pct = Math.round(part * 100);
    const statut = part >= SEUIL_ALERTE_BASE ? "silencieux" : (part >= 0.7 ? "en_retard" : "ok");
    const sec = section("stockage", "Remplissage de la base", statut, pct + " %", { ferme: true });
    const c = sec.corps;
    c.classList.add("stockage");
    const piste = el("div", "stockage-piste");
    piste.setAttribute("role", "img");
    piste.setAttribute("aria-label", pct + " % de la base utilisée");
    const rempli = el("div", "stockage-rempli " + statut);
    rempli.style.width = Math.min(100, pct) + "%";
    piste.appendChild(rempli);
    c.appendChild(piste);
    c.appendChild(el("div", "detail", octetsLisibles(d.octets) + " utilisés sur " + octetsLisibles(d.limite_octets) + " (limite du plan gratuit)"));
    // v2.35 : les deux pourcentages (décimal = mesure de Supabase ; binaire = à titre d'information)
    if (d.limite_binaire_octets) {
      const pctBin = Math.round(d.octets / d.limite_binaire_octets * 100);
      c.appendChild(el("div", "detail discret petit", pct + " % en Mo décimaux (comme le tableau de bord Supabase) · " + pctBin + " % si l'on comptait 500 Mo binaires (" + octetsLisibles(d.limite_binaire_octets) + ")."));
    }
    c.appendChild(el("div", "detail discret petit", "Orange à partir de 70 %, rouge et alerte sur toutes les pages à partir de 90 %. Au-delà de 100 %, les écritures sont refusées et la collecte s'arrête."));
    if (d.grosses && d.grosses.length) {
      c.appendChild(el("div", "detail petit stockage-titre", "Les 5 plus grosses tables"));
      d.grosses.forEach((t) => {
        const l = el("div", "stockage-ligne");
        l.appendChild(el("span", "nom", t.table));
        l.appendChild(el("span", "discret", octetsLisibles(t.octets)));
        c.appendChild(l);
      });
    }
    zone.appendChild(sec.racine);
  }

  /* ---------- tournois sans tier : choisir S / A / B depuis le téléphone (v2.19) ---------- */
  function grouperTournois(liste) {
    // les variantes avec la phase collée au nom (« …Cup 9Semifinal ») sont regroupées sous le nom le plus court
    const tri = liste.slice().sort((x, y) => x.tournoi.length - y.tournoi.length || x.tournoi.localeCompare(y.tournoi));
    const groupes = [];
    tri.forEach((t) => {
      const g = groupes.find((x) => t.tournoi.startsWith(x.nom));
      if (g) { g.noms.push(t.tournoi); g.nb += t.nb_matchs; g.lignes.push(t); }
      else groupes.push({ nom: t.tournoi, noms: [t.tournoi], nb: t.nb_matchs, lignes: [t] });
    });
    groupes.forEach((g) => {
      g.lignes.sort((x, y) => String(x.premier_debut_utc).localeCompare(String(y.premier_debut_utc)));
      g.premier = g.lignes[0].premier_debut_utc;
      g.matchs = [].concat.apply([], g.lignes.map((l) => l.matchs || [])).filter((m) => m.equipe1 || m.equipe2).slice(0, 3);
      const p = g.lignes.find((l) => l.tier_propose);
      g.propose = p ? p.tier_propose : null;
      g.raison = p ? p.raison : null;
    });
    groupes.sort((x, y) => String(x.premier).localeCompare(String(y.premier)));
    return groupes;
  }

  async function chargerTiers() {
    const zone = $("carte-tiers");
    if (!zone) return;
    let r;
    try { r = await sb.rpc("app_liste_tournois_sans_tier"); } catch (e) { r = { error: e }; }
    vider(zone);
    if (r.error || !r.data || r.data.length === 0) return;
    const secT = section("tiers", "À faire : tournois sans tier", "en_retard", grouperTournois(r.data).length);
    const carte = secT.corps;
    carte.classList.add("tiers");
    carte.appendChild(el("p", "discret petit", "Ces matchs sont écartés de l'analyse tant que le tournoi n'a pas de tier. Choisis S, A ou B d'après les équipes."));
    grouperTournois(r.data).forEach((g) => {
      const bloc = el("div", "tier-bloc");
      bloc.appendChild(el("div", "nom", g.nom));
      bloc.appendChild(el("div", "detail discret petit",
        g.nb + " match(s) à venir · premier : " + (g.premier ? heurePar(g.premier) : "—") + (g.noms.length > 1 ? " · " + (g.noms.length - 1) + " variante(s) de nom" : "")));
      g.matchs.forEach((m) => {
        const rg = (x) => (x === null || x === undefined ? "rang ?" : "#" + x);
        bloc.appendChild(el("div", "detail petit", (m.equipe1 || "?") + " (" + rg(m.rang1) + ") – " + (m.equipe2 || "?") + " (" + rg(m.rang2) + ")"));
      });
      if (g.propose) bloc.appendChild(el("div", "tier-propose", "Claude propose : " + g.propose.toUpperCase() + (g.raison ? " (" + g.raison + ")" : "")));
      const zoneBtn = el("div", "tier-boutons");
      const montrerChoix = () => {
        vider(zoneBtn);
        ["s", "a", "b"].forEach((t) => {
          const b = el("button", "bouton-mini" + (g.propose === t ? " propose" : ""), t.toUpperCase());
          b.type = "button";
          b.addEventListener("click", () => confirmer(t));
          zoneBtn.appendChild(b);
        });
      };
      const confirmer = (t) => {
        vider(zoneBtn);
        zoneBtn.appendChild(el("span", "petit", "Mettre « " + g.nom + " » en tier " + t.toUpperCase() + " ?"));
        const oui = el("button", "bouton-mini", "Oui");
        oui.type = "button";
        const non = el("button", "bouton-mini", "Annuler");
        non.type = "button";
        non.addEventListener("click", montrerChoix);
        oui.addEventListener("click", async () => {
          oui.disabled = true; non.disabled = true;
          const w = await sb.rpc("app_choisir_tier", { p_evenements: g.noms, p_tier: t });
          if (w.error) { vider(zoneBtn); zoneBtn.appendChild(el("span", "petit", "Échec : " + w.error.message)); const re = el("button", "bouton-mini", "Réessayer"); re.type = "button"; re.addEventListener("click", montrerChoix); zoneBtn.appendChild(re); return; }
          vider(zoneBtn);
          zoneBtn.appendChild(el("span", "petit", "✓ Tier " + t.toUpperCase() + " enregistré. Pris en compte au prochain export (moins d'une heure)."));
        });
        zoneBtn.appendChild(oui);
        zoneBtn.appendChild(non);
      };
      montrerChoix();
      bloc.appendChild(zoneBtn);
      carte.appendChild(bloc);
    });
    zone.appendChild(secT.racine);
  }

  /* ---------- vue d'ensemble des modules (v2.18) ---------- */
  function pireStatut(lignes) {
    if (lignes.some((s) => s.statut === "silencieux")) return "silencieux";
    if (lignes.some((s) => s.statut === "en_retard")) return "en_retard";
    return lignes.length ? "ok" : "en_veille";
  }
  function dessinerModules(sources, exportsL, copiesL) {
    const zone = $("carte-modules");
    vider(zone);
    const tout = sources.concat(exportsL);
    const sc = pireStatut(tout);
    const sa = copiesL.length ? pireStatut(copiesL) : "en_veille";
    const secM = section("modules", "Les modules", pireStatut([{ statut: sc }, { statut: sa }]));
    const carte = secM.corps;
    carte.classList.add("modules");
    carte.appendChild(el("p", "discret petit", "Où en est chaque partie du projet, en un coup d'œil."));
    const ligne = (nom, statut, libelle, detail) => {
      const l = el("div", "niveau sans-clic");
      l.appendChild(el("span", "voyant " + statut));
      const corps = el("div", "corps");
      corps.appendChild(el("div", "nom", nom));
      corps.appendChild(el("div", "detail discret petit", detail));
      l.appendChild(corps);
      l.appendChild(el("span", "statut " + statut, libelle));
      carte.appendChild(l);
    };
    const nbOk = tout.filter((s) => s.statut === "ok").length;
    ligne("Collecte", sc, LIBELLES_STATUT[sc] || sc, nbOk + " source(s) ou envoi(s) à jour sur " + tout.length + ".");
    if (copiesL.length) {
      const s = copiesL[0];
      ligne("Analyse", sa, LIBELLES_STATUT[sa] || sa, "Dernière copie reçue : " + (s.derniere ? heurePar(s.derniere) + " (il y a " + dureeLisible(s.retard_min) + ")" : "aucune") + ".");
    } else {
      ligne("Analyse", "en_veille", "En attente", "Aucune prévision encore copiée dans l'appli (premier import à venir).");
    }
    ligne("Robot", "en_veille", "Pas démarré", "Prévu début novembre, en paris fictifs seulement.");
    zone.appendChild(secM.racine);
  }

  /* ---------- liaison des matchs entre les trois sources ---------- */
  function pourcent(a, b) { return b > 0 ? Math.round((100 * a) / b) : null; }
  function classePct(p) { return p === null ? "en_veille" : p >= 90 ? "ok" : p >= 60 ? "en_retard" : "silencieux"; }

  async function chargerLiaison() {
    const zone = $("carte-liaison");
    try {
      const [n, e] = await Promise.all([
        sb.from("app_liaison_niveaux").select("*").order("ordre", { ascending: true }),
        sb.from("app_liaison_etat").select("*")
      ]);
      if (n.error) throw n.error;
      if (e.error) throw e.error;
      vider(zone);
      const etat = (e.data || [])[0] || null;
      const panne = etat && etat.statut === "panne";
      const secL = section("liaison", "Liaison des matchs", panne ? "silencieux" : "ok");
      const carte = secL.corps;
      carte.classList.add("liaison");
      carte.appendChild(el("p", "discret petit",
        "Un même match retrouvé dans BO3GG, ODDSPAPI et HLTV. Dernière mise à jour des liaisons : " +
        (etat && etat.derniere_maj ? heurePar(etat.derniere_maj) + " (il y a " + dureeLisible(etat.retard_min) + ")" : "jamais") + "."));
      if (panne) carte.appendChild(el("p", "petit", "La liaison automatique a échoué récemment (voir les alertes) : les nouveaux matchs ne sont plus reliés tant que ce n'est pas corrigé."));

      (n.data || []).forEach((r) => {
        const p = pourcent(r.relies_bo3_op, r.total);
        const classe = classePct(p);
        const ligne = el("div", "niveau");
        ligne.setAttribute("role", "button");
        ligne.tabIndex = 0;
        ligne.addEventListener("click", () => ouvrirLiaison(r));
        const corps = el("div", "corps");
        corps.appendChild(el("div", "nom", r.niveau));
        corps.appendChild(el("div", "detail discret petit", nombre(r.total) + " matchs · BO3GG ↔ ODDSPAPI"));
        let sources = "BO3GG " + (pourcent(r.avec_bo3, r.total) ?? "—") + " % · ODDSPAPI " + (pourcent(r.avec_op, r.total) ?? "—") + " %";
        if (r.hltv_attendus > 0) sources += " · HLTV " + r.relies_hltv + "/" + r.hltv_attendus;
        corps.appendChild(el("div", "detail discret petit", sources));
        const barre = el("div", "barre");
        const rempli = el("span", classe);
        rempli.style.width = (p === null ? 0 : p) + "%";
        barre.appendChild(rempli);
        corps.appendChild(barre);
        ligne.appendChild(corps);
        ligne.appendChild(el("span", "pct " + classe, p === null ? "—" : p + " %"));
        ligne.appendChild(el("span", "fleche", "›"));
        carte.appendChild(ligne);
      });
      // Doublons : un même match en deux lignes (facultatif : rien ne s'affiche si la vue ne répond pas)
      let dbl = null;
      try {
        const d = await sb.from("app_liaison_doublons").select("*");
        if (!d.error && d.data && d.data[0]) dbl = d.data[0];
      } catch (e2) { dbl = null; }
      if (dbl) {
        const nb = Number(dbl.nb_doublons) || 0;
        const ligne = el("div", "niveau");
        ligne.setAttribute("role", "button");
        ligne.tabIndex = 0;
        const corps = el("div", "corps");
        corps.appendChild(el("div", "nom", "Doublons"));
        corps.appendChild(el("div", "detail discret petit",
          (nb === 0 ? "Aucun match en double" : nb + (nb > 1 ? " matchs existent en double" : " match existe en double")) +
          (dbl.maj_le ? " · vérifié à " + heureSeule(dbl.maj_le) : "")));
        ligne.appendChild(corps);
        ligne.appendChild(el("span", "pct " + (nb === 0 ? "ok" : "en_retard"), String(nb)));
        if (nb > 0) {
          ligne.appendChild(el("span", "fleche", "›"));
          ligne.addEventListener("click", ouvrirDoublons);
        } else ligne.style.cursor = "default";
        carte.appendChild(ligne);
      }
      carte.appendChild(el("p", "discret petit", "Matchs des 30 derniers jours, commencés il y a plus de 6 h. Touche un niveau pour voir les matchs non reliés."));
      zone.appendChild(secL.racine);
    } catch (err) {
      vider(zone);
      zone.appendChild(el("p", "discret petit", "Liaison des matchs : lecture impossible (" + (err.message || err) + ")."));
    }
  }

  async function ouvrirDoublons() {
    ficheDirectId = null;
    $("fiche-titre").textContent = "Matchs en double";
    $("fiche-sous").textContent = "Même paire d'équipes, deux lignes qui n'ont aucune source en commun.";
    vider($("fiche-badges"));
    const zone = $("fiche-detail");
    vider(zone);
    zone.appendChild(el("p", "discret petit", "Chargement…"));
    $("fiche").classList.remove("cache");
    try {
      const l = await sb.from("app_liaison_doublons_liste").select("*").order("rang", { ascending: true });
      if (l.error) throw l.error;
      vider(zone);
      const lignes = l.data || [];
      if (!lignes.length) { zone.appendChild(el("p", "discret", "Aucun doublon.")); return; }
      lignes.forEach((x) => {
        const c = el("div", "carte");
        c.appendChild(el("strong", null, (x.equipe1_nom || "?") + " – " + (x.equipe2_nom || "?")));
        c.appendChild(el("p", "petit", "Ligne " + x.id_a + " : " + heurePar(x.debut_a) + " · sources : " + (x.sources_a || "—")));
        c.appendChild(el("p", "petit", "Ligne " + x.id_b + " : " + heurePar(x.debut_b) + " · sources : " + (x.sources_b || "—")));
        c.appendChild(el("p", "discret petit", "Écart d'heure : " + (x.ecart_min === null || x.ecart_min === undefined ? "—" : dureeLisible(x.ecart_min))));
        zone.appendChild(c);
      });
      if (lignes.length >= 60) zone.appendChild(el("p", "discret petit", "Les 60 premiers sont affichés."));
    } catch (err) {
      vider(zone);
      zone.appendChild(el("p", "erreur", "Lecture impossible : " + (err.message || err)));
    }
  }

  async function ouvrirLiaison(r) {
    ficheDirectId = null;
    $("fiche-titre").textContent = r.niveau + " : matchs non reliés";
    $("fiche-sous").textContent = "Il manque au moins une source pour ces matchs (les plus récents d'abord).";
    vider($("fiche-badges"));
    const zone = $("fiche-detail");
    vider(zone);
    zone.appendChild(el("p", "discret petit", "Chargement…"));
    $("fiche").classList.remove("cache");
    try {
      const l = await sb.from("app_liaison_non_relies").select("*").eq("niveau", r.niveau).order("debut", { ascending: false });
      if (l.error) throw l.error;
      vider(zone);
      const lignes = l.data || [];
      if (!lignes.length) { zone.appendChild(el("p", "discret", "Aucun match non relié.")); return; }
      lignes.forEach((x) => {
        const c = el("div", "carte");
        c.appendChild(el("strong", null, (x.equipe1_nom || "?") + " – " + (x.equipe2_nom || "?")));
        c.appendChild(el("p", "discret petit", (x.tournoi ? x.tournoi + " · " : "") + heurePar(x.debut)));
        c.appendChild(el("p", "petit", "Manque : " + (x.manque || "—")));
        zone.appendChild(c);
      });
      if (lignes.length >= 60) zone.appendChild(el("p", "discret petit", "Les 60 plus récents sont affichés."));
    } catch (err) {
      vider(zone);
      zone.appendChild(el("p", "erreur", "Lecture impossible : " + (err.message || err)));
    }
  }

  /* ---------- détail d'un envoi vers l'analyse ---------- */
  function ouvrirExport(s, copie) {
    ficheDirectId = null;
    $("fiche-titre").textContent = copie ? s.source : nomExport(s.source);
    $("fiche-sous").textContent = copie ? "Copie reçue de l'analyse dans l'appli (ajout seulement)" : "Envoi vers l'analyse : fichier préparé sur ton PC";
    vider($("fiche-badges"));
    const zone = $("fiche-detail");
    vider(zone);
    const c = el("div", "carte");
    c.appendChild(el("span", "statut " + s.statut, LIBELLES_STATUT[s.statut] || s.statut));
    c.appendChild(el("p", "petit", (copie ? "Dernière copie réussie : " : "Dernier envoi réussi : ") + (s.derniere ? heurePar(s.derniere) + " (il y a " + dureeLisible(s.retard_min) + ")" : "aucune")));
    if (s.derniere_tentative) c.appendChild(el("p", "petit", "Dernière tentative : " + heurePar(s.derniere_tentative) + (s.echec ? " (échec)" : " (réussie)")));
    if (s.lignes !== null && s.lignes !== undefined) c.appendChild(el("p", "petit", (copie ? "Lignes copiées : " : "Lignes exportées : ") + nombre(s.lignes)));
    if (s.message) c.appendChild(el("p", "discret petit", s.message));
    if (s.seuil_min !== null && s.seuil_min !== undefined)
      c.appendChild(el("p", "discret petit", "Seuil : " + dureeLisible(s.seuil_min) + (s.seuil_nuit_min ? " (" + dureeLisible(s.seuil_nuit_min) + " la nuit)" : "") + (copie ? ". Un échec du dernier passage met la copie « en retard » tout de suite." : ". Un échec du dernier passage met l'envoi « en retard » tout de suite.")));
    zone.appendChild(c);
    $("fiche").classList.remove("cache");
  }

  /* ---------- détail d'une source : tout ce qu'elle collecte ---------- */
  function nomExport(src) {
    const n = src.replace(/^Export /, "");
    const noms = { hltv_debuts: "Débuts réels des matchs (HLTV)", matchs_a_venir: "Liste des matchs à venir" };
    if (noms[n.toLowerCase()]) return noms[n.toLowerCase()];
    return n.charAt(0).toUpperCase() + n.slice(1);
  }
  function nombre(n) { return n === null || n === undefined ? "—" : Number(n).toLocaleString("fr-FR"); }

  async function ouvrirSource(src) {
    ficheDirectId = null;
    $("fiche-titre").textContent = nomSource(src.source);
    $("fiche-sous").textContent = ROLES_SOURCES[src.source] || "Ce que cette source collecte";
    vider($("fiche-badges"));
    const zone = $("fiche-detail");
    vider(zone);
    zone.appendChild(el("p", "discret petit", "Chargement…"));
    $("fiche").classList.remove("cache");
    try {
      const [d, l] = await Promise.all([
        sb.from("app_source_detail").select("*").eq("source", src.source).order("ordre", { ascending: true }),
        sb.from("app_source_derniers").select("*").eq("source", src.source).order("t", { ascending: false })
      ]);
      if (d.error) throw d.error;
      if (l.error) throw l.error;
      vider(zone);
      const etat = el("div", "carte");
      etat.appendChild(el("span", "statut " + src.statut, LIBELLES_STATUT[src.statut] || src.statut));
      etat.appendChild(el("p", "discret petit", "Dernière donnée : " + (src.derniere ? heurePar(src.derniere) + " (il y a " + dureeLisible(src.retard_min) + ")" : "aucune")));
      zone.appendChild(etat);
      (d.data || []).forEach((f) => {
        const c = el("div", "carte");
        c.appendChild(el("strong", null, f.famille));
        c.appendChild(el("p", "discret petit", f.description));
        let t = "Total collecté : " + nombre(f.total); // v2.35
        if (f.dernieres_24h !== null && f.dernieres_24h !== undefined) t += " · 24 h : " + nombre(f.dernieres_24h);
        c.appendChild(el("p", "petit", t));
        if (f.derniere) c.appendChild(el("p", "discret petit", "Dernier ajout : " + heurePar(f.derniere)));
        zone.appendChild(c);
      });
      // v2.35 : précision sur les totaux (copies du PC)
      if ((d.data || []).length) zone.appendChild(el("p", "discret petit", "« Total collecté » = tout ce qui a été collecté, copies du PC comprises : pour certaines familles (rounds, économie par round, stats des joueurs de bo3.gg ; cotes ; événements HLTV), ce total est plus grand que ce qui reste dans la base."));
      const liste = el("div", "carte");
      liste.appendChild(el("strong", null, "Derniers éléments reçus"));
      if (!(l.data || []).length) liste.appendChild(el("p", "discret petit", "Rien pour le moment."));
      (l.data || []).forEach((x) => {
        liste.appendChild(el("p", "petit", x.libelle));
        liste.appendChild(el("p", "discret petit", (x.detail ? x.detail + " · " : "") + heurePar(x.t)));
      });
      zone.appendChild(liste);
    } catch (err) {
      vider(zone);
      zone.appendChild(el("p", "erreur", "Lecture impossible : " + (err.message || err)));
    }
  }

  /* ---------- v2.6 : équipes, couleurs, noms ---------- */
  function norm(s) { return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, ""); }
  function memeEquipe(a, b) {
    const x = norm(a), y = norm(b);
    if (!x || !y) return false;
    return x === y || (x.length >= 4 && y.length >= 4 && (x.indexOf(y) !== -1 || y.indexOf(x) !== -1));
  }
  // "a" = équipe 1 du match (vert), "b" = équipe 2 (violet), "" = inconnue
  function rangEquipe(nom, t1, t2) {
    if (memeEquipe(nom, t1)) return "a";
    if (memeEquipe(nom, t2)) return "b";
    return "";
  }
  function nomCarte(c) {
    if (!c) return "carte ?";
    const s = String(c).replace(/^de_/i, "");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  // Scores (équipe 1, équipe 2) à partir d'un score donné par camp
  function orienter(t1, t2, ctNom, sc, tNom, st) {
    const rc = rangEquipe(ctNom, t1, t2), rt = rangEquipe(tNom, t1, t2);
    if (rc === "a" || rt === "b") return { s1: sc, s2: st, camp1: "CT", camp2: "T" };
    if (rc === "b" || rt === "a") return { s1: st, s2: sc, camp1: "T", camp2: "CT" };
    return null;
  }

  /* ---------- écran Paris (v2.9) : paris FICTIFS, lecture seule ---------- */
  // Le règlement est fait par la collecte, le robot pose les paris : l'appli ne fait qu'afficher.
  const MARCHES = {
    vainqueur_carte: "Vainqueur de la carte", vainqueur_match: "Vainqueur du match", handicap_cartes: "Handicap de cartes",
    total_cartes: "Total de cartes", handicap_rounds: "Handicap de rounds", total_rounds: "Total de rounds",
    vainqueur_mi_temps: "Vainqueur de la mi-temps", vainqueur_round: "Vainqueur d'un round"
  };
  const FAMILLES = { pre_match: "Avant le match", live_tenu: "En direct", trading: "Trading" };
  const MOMENTS = { avant_match: "avant le match", avant_carte: "avant la carte", en_direct: "en direct" };
  const STATUTS_PARI = { en_cours: ["En cours", "avenir"], gagne: ["Gagné", "juste"], perdu: ["Perdu", "rate"], rembourse: ["Remboursé", "nonev"], annule: ["Annulé", "nonev"], sorti: ["Sorti", "nonev"] };
  let parisDonnees = { paris: [], regles: [], roi: [], courbe: [] };
  let parisGroupe = "regle";

  function euros(x) { return aVal(x) ? fmtNb(x, 2) + " € fictifs" : "—"; }
  function nomRegle(reglesParId, id) {
    const r = reglesParId[id];
    return r ? r.nom + " v" + r.version : "Sans règle";
  }
  function libSelection(p) {
    let sel = p.selection;
    if (sel === "equipe1") sel = p.equipe1 || "équipe 1";
    else if (sel === "equipe2") sel = p.equipe2 || "équipe 2";
    else if (sel === "plus") sel = "Plus de";
    else if (sel === "moins") sel = "Moins de";
    else if (sel === "nul") sel = "Nul";
    if (aVal(p.ligne)) sel += (p.selection === "plus" || p.selection === "moins" ? " " : " (") + fmtNb(p.ligne, 1) + (p.selection === "plus" || p.selection === "moins" ? "" : ")");
    return sel;
  }

  async function chargerParis() {
    const zone = $("paris-contenu");
    const [pa, re, ro, co] = await Promise.all([
      sb.from("app_paris").select("*").in("mode", ["fictif", "ombre"]).order("cree_le", { ascending: false }).limit(200),
      sb.from("app_regles").select("*"),
      sb.from("app_roi").select("*").eq("mode", "fictif"),
      sb.from("app_bankroll_courbe").select("*").eq("mode", "fictif").order("t", { ascending: true })
    ]);
    if (pa.error) throw pa.error;
    parisDonnees = { paris: pa.data || [], regles: re.error ? [] : (re.data || []), roi: ro.error ? [] : (ro.data || []), courbe: co.error ? [] : (co.data || []) };
    dessinerParis();
  }

  function courbeSvg(points) {
    const NS = "http://www.w3.org/2000/svg";
    const W = 320, H = 110, m = 6;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("class", "courbe");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Courbe de la bankroll fictive");
    const v = points.map((p) => Number(p.solde));
    const mn = Math.min.apply(null, v), mx = Math.max.apply(null, v);
    const span = mx - mn || 1;
    const pts = points.map((p, i) => {
      const x = points.length === 1 ? W / 2 : m + (i * (W - 2 * m)) / (points.length - 1);
      const y = H - m - ((Number(p.solde) - mn) / span) * (H - 2 * m);
      return x.toFixed(1) + "," + y.toFixed(1);
    });
    if (points.length > 1) {
      const l = document.createElementNS(NS, "polyline");
      l.setAttribute("points", pts.join(" "));
      l.setAttribute("fill", "none"); l.setAttribute("stroke", "currentColor"); l.setAttribute("stroke-width", "2");
      svg.appendChild(l);
    }
    const c = document.createElementNS(NS, "circle");
    const dern = pts[pts.length - 1].split(",");
    c.setAttribute("cx", dern[0]); c.setAttribute("cy", dern[1]); c.setAttribute("r", "3.5"); c.setAttribute("fill", "currentColor");
    svg.appendChild(c);
    return svg;
  }

  function dessinerParis() {
    const zone = $("paris-contenu");
    vider(zone);
    const d = parisDonnees;
    const reglesParId = {};
    d.regles.forEach((r) => { reglesParId[r.id] = r; });

    zone.appendChild(el("div", "bandeau fantome", "👻 FANTÔME : tous ces paris sont fictifs. Aucun argent réel n'est engagé."));

    // Bankroll fictive
    const dernier = d.courbe.length ? d.courbe[d.courbe.length - 1] : null;
    const enCours = d.paris.filter((p) => p.statut === "en_cours");
    const regles = d.paris.filter((p) => p.statut !== "en_cours");
    const c1 = el("div", "carte");
    c1.appendChild(el("strong", null, "Bankroll fictive"));
    c1.appendChild(el("p", "gros-nombre", dernier ? euros(dernier.solde) : "—"));
    if (dernier && Number(dernier.ecart_au_sommet) < 0) c1.appendChild(el("p", "discret petit", "Sous le sommet de " + euros(Math.abs(Number(dernier.ecart_au_sommet)))));
    if (d.courbe.length) c1.appendChild(courbeSvg(d.courbe));
    else c1.appendChild(el("p", "discret petit", "Pas encore de mouvement fictif."));
    c1.appendChild(el("p", "discret petit", enCours.length + " pari(s) en cours · " + regles.length + " réglé(s). Le règlement est automatique, à la fin de la carte ou du match."));
    zone.appendChild(c1);

    // ROI
    const c2 = el("div", "carte");
    c2.appendChild(el("strong", null, "ROI des paris fictifs"));
    const seg = el("div", "segment");
    [["regle", "Règle"], ["marche", "Marché"], ["famille", "Moment"], ["profil", "Profil"]].forEach(([k, t]) => {
      const b = el("button", (parisGroupe === k ? "actif" : "") + (k === "profil" ? " grise" : ""), t);
      b.addEventListener("click", () => { parisGroupe = k; dessinerParis(); });
      seg.appendChild(b);
    });
    c2.appendChild(seg);
    if (parisGroupe === "profil") {
      c2.appendChild(el("p", "discret petit", "Profils safe, modéré et risky : à venir, dès que les règles de l'analyse (v1 du 24/11) les définissent."));
    } else if (!d.roi.length) {
      c2.appendChild(el("p", "discret petit", "Aucun pari réglé pour l'instant : pas de ROI à afficher."));
    } else {
      const g = {};
      d.roi.forEach((r) => {
        const cle = parisGroupe === "regle" ? nomRegle(reglesParId, r.regle_id) : parisGroupe === "marche" ? (MARCHES[r.marche] || r.marche) : (FAMILLES[r.famille] || r.famille);
        const x = g[cle] || (g[cle] = { n: 0, gagnes: 0, mises: 0, gains: 0 });
        x.n += Number(r.n); x.gagnes += Number(r.gagnes); x.mises += Number(r.mises); x.gains += Number(r.gains);
      });
      Object.keys(g).forEach((cle) => {
        const x = g[cle];
        const roi = x.mises ? (x.gains / x.mises) * 100 : null;
        const l = el("div", "ligne-kv" + (x.n < 30 ? " grise" : ""));
        l.appendChild(el("span", null, cle + " · " + x.n + " pari(s), " + x.gagnes + " gagné(s)"));
        l.appendChild(el("span", null, (roi === null ? "—" : (roi >= 0 ? "+" : "−") + fmtNb(Math.abs(roi), 1) + " %") + (x.n < 30 ? " (échantillon faible)" : "")));
        c2.appendChild(l);
      });
      c2.appendChild(el("p", "discret petit", "Gains divisés par mises. Sous 30 paris, un ROI ne prouve rien. Les intervalles de confiance par match viendront de l'analyse."));
    }
    zone.appendChild(c2);

    // Listes
    const liste = (titre, paris, vide) => {
      zone.appendChild(el("h3", "titre-jour", titre));
      if (!paris.length) { zone.appendChild(el("p", "discret petit", vide)); return; }
      paris.forEach((p) => zone.appendChild(cartePari(p, reglesParId)));
    };
    liste("En cours", enCours, "Aucun pari en cours.");
    liste("Réglés", regles, "Aucun pari réglé pour l'instant. Les premiers paris fictifs sont attendus début novembre.");
  }

  function cartePari(p, reglesParId) {
    const c = el("div", "carte carte-prev");
    const [txt, cl] = STATUTS_PARI[p.statut] || [p.statut, "nonev"];
    const tete = el("div", "prev-tete");
    tete.appendChild(el("strong", null, (p.equipe1 || "?") + " – " + (p.equipe2 || "?")));
    tete.appendChild(el("span", "puce " + cl, txt));
    c.appendChild(tete);
    c.appendChild(el("p", "discret petit", (MARCHES[p.marche] || p.marche) + (Number(p.carte) > 0 ? " · carte " + p.carte : "")));
    c.appendChild(el("p", null, libSelection(p) + " · cote " + fmtNb(p.cote_prise, 2) + " · mise " + euros(p.mise)));
    if (p.statut !== "en_cours" && aVal(p.gain)) c.appendChild(el("p", "petit", "Résultat : " + (Number(p.gain) >= 0 ? "+" : "−") + euros(Math.abs(Number(p.gain)))));
    const pied = el("div", "prev-pied");
    pied.appendChild(el("span", "puce fantome-puce", p.mode === "ombre" ? "FANTÔME · ombre" : "FANTÔME"));
    pied.appendChild(el("span", "discret petit", nomRegle(reglesParId, p.regle_id) + (p.moment ? " · " + MOMENTS[p.moment] : "") + " · " + heurePar(p.cree_le)));
    c.appendChild(pied);
    return c;
  }

  /* ---------- écran Analyse (v2.8) : test à blanc ---------- */
  // L'appli n'affiche que ce que l'analyse exporte : aucune statistique n'est calculée ici.
  let anaVetos = {};
  let anaPrev = [], anaEssais = [], anaSyn = null, anaFiltre = "carte", anaLarge = true;
  const LIB_FORCE = { equilibre: "équilibré", leger_favori: "léger favori", favori_net: "favori net" };
  const TIERS = { s: "Tier S", a: "Tier A", b: "Tier B", sa_estime: "S/A (estimé)" };

  function fmtNb(x, d) { return x === null || x === undefined || x === "" ? "—" : Number(x).toLocaleString("fr-FR", { maximumFractionDigits: d === undefined ? 1 : d }); }
  function fmtPct(x) { return x === null || x === undefined || x === "" ? "—" : fmtNb(Number(x) * 100, 1) + " %"; }
  function aVal(x) { return x !== null && x !== undefined && x !== ""; }
  function libTier(t) { return !aVal(t) ? "—" : (TIERS[String(t).toLowerCase()] || String(t)); }
  function listeJson(x) {
    if (Array.isArray(x)) return x;
    if (typeof x === "string") { try { const v = JSON.parse(x); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
    return [];
  }
  function libJour(iso) {
    if (!iso) return "Date inconnue";
    const e = ecartJours(iso);
    if (e === 0) return "Aujourd'hui";
    if (e === -1) return "Hier";
    if (e === 1) return "Demain";
    const j = new Date(iso).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", weekday: "long", day: "numeric", month: "long" });
    return j.charAt(0).toUpperCase() + j.slice(1);
  }
  function pointDe(p) { // vue "favori" : équipe 1 si p >= 0,5, sinon équipe 2
    const un = Number(p.p_equipe1) >= 0.5;
    const f = (x) => (!aVal(x) ? null : (un ? Number(x) : 1 - Number(x)));
    return {
      nom: un ? p.equipe1_nom : p.equipe2_nom,
      p: f(p.p_equipe1),
      bas: un ? (aVal(p.p_ic_bas) ? Number(p.p_ic_bas) : null) : (aVal(p.p_ic_haut) ? 1 - Number(p.p_ic_haut) : null),
      haut: un ? (aVal(p.p_ic_haut) ? Number(p.p_ic_haut) : null) : (aVal(p.p_ic_bas) ? 1 - Number(p.p_ic_bas) : null),
      base: f(p.p_base)
    };
  }
  function etatPrevision(p) {
    if (p.comptage === "refusee") return { cl: "refusee", txt: "Refusée" };
    if (p.res_statut === "non_evaluee") return { cl: "nonev", txt: "Non évaluée" };
    if (p.res_statut === "evalue") return p.res_juste ? { cl: "juste", txt: "Juste" } : { cl: "rate", txt: "Raté" };
    return { cl: "avenir", txt: "À venir" };
  }
  function jauge(f) {
    const g = el("div", "jauge");
    if (aVal(f.bas) && aVal(f.haut)) {
      const b = el("div", "jauge-ic");
      b.style.left = (Math.max(0, f.bas) * 100) + "%";
      b.style.width = (Math.max(0, f.haut - f.bas) * 100) + "%";
      g.appendChild(b);
    }
    if (aVal(f.base)) { const t = el("div", "jauge-base"); t.style.left = (f.base * 100) + "%"; g.appendChild(t); }
    if (aVal(f.p)) { const t = el("div", "jauge-p"); t.style.left = (f.p * 100) + "%"; g.appendChild(t); }
    g.appendChild(el("div", "jauge-mi"));
    return g;
  }
  function ligneEcart(f) {
    if (!aVal(f.base) || !aVal(f.p)) return null;
    const pts = (f.p - f.base) * 100;
    let txt = (pts >= 0 ? "+" : "−") + fmtNb(Math.abs(pts), 1) + " points par rapport à la base (" + fmtPct(f.base) + ")";
    if (aVal(f.bas) && aVal(f.haut)) {
      if (f.base < f.bas) txt += " : au-dessus de la base";
      else if (f.base > f.haut) txt += " : en dessous de la base";
      else txt += " : dans la marge";
    }
    return txt;
  }
  function titrePrevision(p) {
    const carte = Number(p.carte_no) > 0 ? "carte " + p.carte_no : "avant le match";
    return (p.equipe1_nom || "?") + " – " + (p.equipe2_nom || "?") + " · " + carte;
  }
  function sousTitrePrevision(p) {
    const morceaux = [];
    if (aVal(p.tournoi)) morceaux.push(p.tournoi);
    if (p.debut_aff) morceaux.push(heureSeule(p.debut_aff));
    if (aVal(p.format_bo)) morceaux.push("BO" + p.format_bo);
    if (aVal(p.tier)) morceaux.push(libTier(p.tier));
    return morceaux.join(" · ");
  }

  // Identifiant HLTV d'une prévision : la colonne si elle existe, sinon le nombre après « hltv_ » dans id_saisie
  function idHltvPrevision(p) {
    if (p.hltv_match_id !== null && p.hltv_match_id !== undefined && String(p.hltv_match_id) !== "") return String(p.hltv_match_id);
    const r = /^(?:essai_)?hltv_(\d+)/.exec(String(p.id_saisie || ""));
    return r ? r[1] : null;
  }

  // Prévision d'essai (v2.28) : colonne « mode » = essai, ou identifiant préfixé « essai_ ». Mode vide = officielle.
  function estEssai(p) {
    return String(p.mode || "").toLowerCase() === "essai" || /^essai_/.test(String(p.id_saisie || ""));
  }

  // v2.36 : toutes les lignes de la vue, page après page (aucun plafond qui cache des lignes)
  async function chargerToutesPrevisions() {
    const PAGE = 200, out = [];
    for (let de = 0; de < 20000; de += PAGE) {
      const r = await sb.from("app_analyse_previsions").select("*")
        .order("debut_saisie_utc", { ascending: false }).order("id_saisie").order("type_prevision").order("carte_no")
        .range(de, de + PAGE - 1);
      if (r.error) return { data: out, error: out.length ? null : r.error, partielle: out.length > 0 };
      const d = r.data || [];
      out.push(...d);
      if (d.length < PAGE) break;
    }
    return { data: out, error: null, partielle: false };
  }

  async function chargerAnalyse() {
    const zone = $("analyse-contenu");
    const [pr, sy] = await Promise.all([
      chargerToutesPrevisions(), // v2.36 : lecture par pages de 200 lignes, sans plafond (v2.34 : tri sur le début programmé, toujours rempli)
      sb.from("app_analyse_synthese").select("*").order("calcule_le", { ascending: false }).limit(1)
    ]);
    // v2.37 : rechargement automatique sans effet si les données n'ont pas changé (la page garde sa position et ses cartes ouvertes)
    const sig = pr.error ? "erreur" : JSON.stringify([(pr.data || []).map((p) => [p.id_saisie, p.type_prevision, p.carte_no, p.res_statut, p.res_juste, p.cree_le, p.tier, p.p_equipe1]), sy.error ? null : (sy.data && sy.data[0] ? sy.data[0].calcule_le : null)]);
    if (sig === anaSignature && zone.firstChild) return;
    anaSignature = sig;
    const yAvant = window.scrollY;
    vider(zone);
    if (pr.error) {
      const c = el("div", "carte");
      c.appendChild(el("strong", null, "En attente des données"));
      c.appendChild(el("p", "discret petit", "Les prévisions de l'analyse ne sont pas encore copiées dans l'appli. Cette page se remplira toute seule dès que ce sera le cas."));
      zone.appendChild(c);
      return;
    }
    anaPrev = (pr.data || []).slice();
    prevLignesLues = anaPrev.length; prevPartielle = !!pr.partielle;
    anaPrev.forEach((p) => { p.hltv_id = idHltvPrevision(p); p.debut_aff = p.debut_retenu_utc || p.debut_saisie_utc || null; });
    // Début manquant : on prend l'heure de début du match dans la liste des matchs
    const sansDebut = anaPrev.filter((p) => !p.debut_aff && p.hltv_id);
    if (sansDebut.length) {
      try {
        const ids = Array.from(new Set(sansDebut.map((p) => p.hltv_id)));
        const mm = await sb.from("app_matchs").select("hltv_match_id,start_time").in("hltv_match_id", ids);
        if (!mm.error) {
          const heures = {};
          (mm.data || []).forEach((x) => { heures[String(x.hltv_match_id)] = x.start_time; });
          sansDebut.forEach((p) => { if (heures[p.hltv_id]) p.debut_aff = heures[p.hltv_id]; });
        }
      } catch (e) { /* facultatif */ }
    }
    anaPrev.sort((a, b) => (b.debut_aff || "").localeCompare(a.debut_aff || ""));
    // v2.33 : veto connu (match en direct ou terminé) pour afficher le nom des cartes
    anaVetos = {};
    try {
      const idsV = Array.from(new Set(anaPrev.map((p) => p.hltv_id).filter(Boolean)));
      if (idsV.length) {
        const rv = await Promise.all([
          sb.from("app_replay_veto").select("hltv_match_id,veto").in("hltv_match_id", idsV),
          sb.from("app_direct_veto").select("hltv_match_id,veto").in("hltv_match_id", idsV)
        ]);
        rv.forEach((r) => { if (!r.error) (r.data || []).forEach((x) => { if (Array.isArray(x.veto)) anaVetos[String(x.hltv_match_id)] = x.veto; }); });
      }
    } catch (e) { /* facultatif : sans veto, on garde « Carte n » */ }
    // v2.28 : les essais sont mis à part, ils ne comptent dans aucun résumé ni alerte des prévisions officielles
    anaEssais = anaPrev.filter(estEssai);
    anaPrev = anaPrev.filter((p) => !estEssai(p));
    anaSyn =!sy.error && sy.data && sy.data.length ? sy.data[0] : null;
    dessinerAnalyse();
    if (yAvant > 0) window.scrollTo(0, yAvant);
  }

  // Carte « bons pronostics par marché » : une ligne par marché, alimentée par le champ « marches » de la synthèse
  function carteMarches(s) {
    const SEUIL = 30;
    const marches = listeJson(s.marches);
    const trouve = (cle) => marches.find((m) => m.marche === cle) || null;
    const lignes = [
      { cle: "vainqueur_match", libelle: "Vainqueur du match", etudie: true },
      { cle: "vainqueur_carte", libelle: "Vainqueur d'une carte (n'importe laquelle)", etudie: false },
      { cle: "vainqueur_carte_1", libelle: "Vainqueur de la carte 1", etudie: false, detail: true },
      { cle: "vainqueur_carte_2", libelle: "Vainqueur de la carte 2", etudie: false, detail: true },
      { cle: "vainqueur_carte_3", libelle: "Vainqueur de la carte 3 (jouée seulement à 1-1)", etudie: false, detail: true },
      { cle: "au_moins_une_carte", libelle: "Gagne au moins une carte", etudie: false }
    ];
    const c = el("div", "carte marches");
    c.appendChild(el("strong", null, "Bons pronostics par marché"));
    lignes.forEach((l) => {
      const m = trouve(l.cle);
      const bloc = el("div", "marche-ligne" + (l.etudie ? "" : " grise"));
      const tete = el("div", "marche-tete");
      tete.appendChild(el("span", "marche-nom", l.libelle));
      bloc.appendChild(tete);
      if (!l.etudie) {
        tete.appendChild(el("span", "marche-later", "Marché étudié plus tard"));
        // v2.31 : par carte, on montre seulement le nombre de cas déjà évalués, sans conclusion
        if (l.detail && m) {
          const nn = aVal(m.n_evalues) ? Number(m.n_evalues) : 0;
          let t = nn + " évaluée" + (nn > 1 ? "s" : "") + " · aucune conclusion";
          if (aVal(m.p_existe_moyenne)) t += " · chance moyenne d'être jouée : " + fmtPct(m.p_existe_moyenne);
          if (aVal(m.taux_existe_observe)) t += " · jouée dans " + fmtPct(m.taux_existe_observe) + " des cas";
          bloc.appendChild(el("p", "discret petit", t));
        }
        c.appendChild(bloc);
        return;
      }
      if (!m) {
        bloc.appendChild(el("p", "discret petit", "En attente des chiffres de l'analyse (pas encore dans sa synthèse)."));
        c.appendChild(bloc);
        return;
      }
      const n = aVal(m.n_evalues) ? Number(m.n_evalues) : 0;
      if (n < SEUIL) tete.appendChild(el("span", "marche-alerte", "Échantillon trop petit pour conclure"));
      const justes = aVal(m.n_justes) ? m.n_justes + " justes sur " + n : n + " évaluées";
      let r = fmtPct(m.reussite);
      if (aVal(m.ic_bas) && aVal(m.ic_haut)) r += " [" + fmtNb(Number(m.ic_bas) * 100, 0) + " – " + fmtNb(Number(m.ic_haut) * 100, 0) + " %]";
      bloc.appendChild(el("div", "marche-grand", r));
      bloc.appendChild(el("div", "discret petit", justes + " · attendu par le modèle : " + fmtPct(m.attendu)));
      bloc.appendChild(el("div", "discret petit", "Brier " + fmtNb(m.brier, 3) + " · hasard " + fmtNb(m.brier_ref || 0.25, 2) + " (plus bas = mieux)"));
      c.appendChild(bloc);
    });
    c.appendChild(el("p", "discret petit", "Moins de " + SEUIL + " prévisions évaluées : aucune conclusion. Ces chiffres ne servent pas de règle de pari avant les règles v1 du 24/11. Les chiffres par carte sont dans le Résumé plus bas."));
    return c;
  }


  /* ---------- écran « Prévisions » (v2.36) : lecture seule, une ligne par match ---------- */
  // Affichage seulement : aucune cote, aucun conseil de pari. Le palier est celui de chaque ligne, jamais fusionné.
  // v2.37 : liste continue (plus de « 15 de plus ») ; l'écran garde ses cartes ouvertes et sa position au rechargement automatique
  let prevPalier = "tous", prevLignesLues = 0, prevPartielle = false;
  const prevOuverts = new Set();
  let prevPassesOuvert = true, prevEssaisOuvert = false, anaSignature = null;

  function pMatchGroupe(g) {
    if (g.match && aVal(g.match.p_equipe1)) return Number(g.match.p_equipe1);
    if (aVal(g.base.p_match_equipe1)) return Number(g.base.p_match_equipe1);
    const q = g.quelconque;
    if (q && aVal(q.p_equipe1)) return Number(q.p_equipe1);
    return null;
  }
  function paliersGroupe(g) {
    const t = [];
    g.rows.forEach((p) => { const v = aVal(p.tier) ? String(p.tier).toLowerCase() : "—"; if (!t.includes(v)) t.push(v); });
    return t;
  }
  function libFiabilite(n) { return n < 10 ? "illisible (moins de 10)" : n < 30 ? "indicatif (10 à 29)" : "exploitable (30 ou plus)"; }

  function barreDeux(p1) {
    const b = el("div", "prev2");
    const a = el("span", "prev2-a"), c = el("span", "prev2-b");
    const w = Math.max(0, Math.min(1, p1)) * 100;
    a.style.width = w + "%"; c.style.width = (100 - w) + "%";
    b.appendChild(a); b.appendChild(c);
    return b;
  }

  function ligneProbaPrev(p1, nom1, nom2) {
    const l = el("div", "prev-probas");
    if (p1 === null) { l.appendChild(el("span", "discret petit", "Prévision : —")); return l; }
    const f1 = p1 >= 0.5;
    l.appendChild(el("span", f1 ? "gagne" : "", (nom1 || "?") + " " + fmtPct(p1)));
    l.appendChild(el("span", f1 ? "" : "gagne", fmtPct(1 - p1) + " " + (nom2 || "?")));
    return l;
  }

  function carteMatchPrevision(g, essai) {
    const b = g.base;
    const det = el("details", "carte prev-match" + (essai ? " prev-essai" : ""));
    const cle = (essai ? "e:" : "o:") + g.id;
    if (prevOuverts.has(cle)) det.open = true;
    det.addEventListener("toggle", () => { if (det.open) prevOuverts.add(cle); else prevOuverts.delete(cle); });
    const sm = el("summary", "prev-resume");
    const tete = el("div", "prev-tete");
    tete.appendChild(el("strong", null, (b.equipe1_nom || "?") + " – " + (b.equipe2_nom || "?")));
    const em = g.match ? etatPrevision(g.match) : null;
    if (em && g.match.res_statut) {
      let t = em.txt;
      if (aVal(g.match.res_score1) && aVal(g.match.res_score2)) t += " · " + g.match.res_score1 + "–" + g.match.res_score2;
      tete.appendChild(el("span", "puce " + em.cl, t));
    } else {
      tete.appendChild(el("span", "puce avenir", "À venir"));
    }
    sm.appendChild(tete);
    const quand = b.debut_aff ? libJour(b.debut_aff) + " " + heureSeule(b.debut_aff) : "début inconnu";
    const sous = [quand, aVal(b.tournoi) ? b.tournoi : null, aVal(b.format_bo) ? "BO" + b.format_bo : null].filter(Boolean).join(" · ");
    sm.appendChild(el("p", "discret petit prev-sous", sous));
    const p1 = pMatchGroupe(g);
    sm.appendChild(ligneProbaPrev(p1, b.equipe1_nom, b.equipe2_nom));
    if (p1 !== null) sm.appendChild(barreDeux(p1));
    const tags = el("div", "prev-tags");
    paliersGroupe(g).forEach((t) => tags.appendChild(el("span", "badge", t === "—" ? "Palier —" : "Palier " + t.toUpperCase())));
    if (essai) tags.appendChild(el("span", "puce peu", "ESSAI : ne compte pas"));
    if (b.drapeau_peu_vue) tags.appendChild(el("span", "puce peu", "Équipe peu vue"));
    tags.appendChild(el("span", "discret petit", "Créée le " + heurePar(b.cree_le)));
    sm.appendChild(tags);
    det.appendChild(sm);

    const corps = el("div", "prev-corps");
    const lignes = g.rows.slice().sort((x, y) => {
      const ord = (r) => r.type_prevision === "match" ? 0 : r.type_prevision === "carte_quelconque" ? 99 : Number(r.carte_no) || 50;
      return ord(x) - ord(y);
    });
    const noms = nomsCartesVeto(anaVetos[String(b.hltv_id || "")]);
    lignes.forEach((r) => {
      const l = el("div", "ligne-carte");
      let lib;
      if (r.type_prevision === "match") lib = "Match";
      else if (r.type_prevision === "carte_quelconque") lib = "Carte quelconque (avant veto)";
      else {
        const n = Number(r.carte_no);
        const nomC = aVal(r.res_carte) ? r.res_carte : noms[n - 1];
        lib = "Carte " + n + (nomC ? " · " + nomCarte(nomC) : "");
      }
      const top = el("div", "prev-tete");
      top.appendChild(el("strong", null, lib));
      const e = etatPrevision(r);
      top.appendChild(el("span", "puce " + e.cl, e.txt));
      l.appendChild(top);
      l.appendChild(ligneProbaPrev(aVal(r.p_equipe1) ? Number(r.p_equipe1) : null, r.equipe1_nom, r.equipe2_nom));
      const meta = [];
      if (aVal(r.tier)) meta.push("Palier " + String(r.tier).toUpperCase());
      meta.push("créée le " + heurePar(r.cree_le));
      if (aVal(r.p_existe) && Number(r.p_existe) < 1) meta.push("chance d'être jouée : " + fmtPct(r.p_existe));
      l.appendChild(el("p", "discret petit", meta.join(" · ")));
      corps.appendChild(l);
    });
    const nb = lignes.find((r) => aVal(r.note1) && aVal(r.note2));
    if (nb) {
      let t = "Notes de force : " + (nb.equipe1_nom || "?") + " " + fmtNb(nb.note1, 0) + " contre " + (nb.equipe2_nom || "?") + " " + fmtNb(nb.note2, 0);
      if (aVal(nb.force_tranche)) t += " (" + (LIB_FORCE[nb.force_tranche] || String(nb.force_tranche).replace(/_/g, " ")) + ")";
      corps.appendChild(el("p", "petit", t));
    }
    corps.appendChild(el("p", "discret petit", (aVal(b.version_reglages) ? b.version_reglages : "version —") + " · " + g.rows.length + (g.rows.length > 1 ? " lignes" : " ligne")));
    det.appendChild(corps);
    return det;
  }

  function resumeReussite(groupes) {
    // Compte par MATCH (un match = un seul compte, même s'il a plusieurs prévisions : on garde la plus récente), officielles seulement
    const parMatch = {};
    groupes.forEach((g) => {
      if (!(g.match && g.match.res_statut === "evalue")) return;
      const k = String(g.base.hltv_id || g.base.hltv_match_id || g.id);
      const cree = String(g.match.cree_le || "");
      if (!parMatch[k] || cree > String(parMatch[k].match.cree_le || "")) parMatch[k] = g;
    });
    const ev = Object.keys(parMatch).map((k) => parMatch[k]);
    const n = ev.length, j = ev.filter((g) => g.match.res_juste).length;
    const r = el("div", "carte");
    r.appendChild(el("strong", null, "Prévisions de vainqueur du match, déjà jouées"));
    if (n < 10) {
      r.appendChild(el("p", null, "Trop peu de matchs (" + n + " évalué" + (n > 1 ? "s" : "") + ")"));
    } else {
      r.appendChild(el("p", null, j + " justes sur " + n + " matchs évalués (" + fmtNb(j / n * 100, 0) + " %)"));
    }
    r.appendChild(el("p", "discret petit", "Fiabilité : " + libFiabilite(n) + ". Résultats lus dans la base de la Collecte. Descriptif, pas un test de l'agent."));
    return r;
  }

  function dessinerListePrevisions(cont) {
    vider(cont);
    const tousG = grouperPrevisions(anaPrev.filter((p) => p.comptage !== "refusee"));
    const tousE = grouperPrevisions(anaEssais);
    const dansPalier = (g) => prevPalier === "tous" || paliersGroupe(g).includes(prevPalier);
    const groupes = tousG.filter(dansPalier);
    const maintenant = Date.now();
    const debutDe = (g) => g.base.debut_aff ? new Date(g.base.debut_aff).getTime() : 0;
    const aVenirG = groupes.filter((g) => debutDe(g) > maintenant).sort((a, b) => debutDe(a) - debutDe(b));
    const passesG = groupes.filter((g) => debutDe(g) <= maintenant).sort((a, b) => debutDe(b) - debutDe(a));

    // Contrôle : lignes lues contre prévisions affichées
    const nOff = anaPrev.length, nEss = anaEssais.length;
    const ctrl = el("p", "discret petit");
    cont.appendChild(ctrl);
    const majControle = () => {
      const aff = aVenirG.length + (prevPassesOuvert ? passesG.length : 0);
      ctrl.textContent = "Lignes lues dans la base : " + prevLignesLues + " (" + nOff + " officielles, " + nEss + " d'essai) · " + tousG.length + " prévisions officielles, " + tousE.length + " d'essai · " + aff + " prévisions affichées sur " + groupes.length + (prevPassesOuvert ? "" : " (Passés repliés)") + (prevPartielle ? " · ATTENTION : lecture incomplète" : "");
    };
    majControle();

    const fl = el("div", "filtres");
    [["tous", "Tous"], ["s", "Palier S"], ["a", "Palier A"], ["b", "Palier B"]].forEach(([k, t]) => {
      const bt = el("button", "filtre" + (prevPalier === k ? " actif" : ""), t);
      bt.type = "button";
      bt.addEventListener("click", () => { prevPalier = k; dessinerListePrevisions(cont); });
      fl.appendChild(bt);
    });
    cont.appendChild(fl);

    cont.appendChild(resumeReussite(passesG));

    cont.appendChild(el("h3", "titre-jour", "À venir (" + aVenirG.length + ")"));
    if (!aVenirG.length) cont.appendChild(el("p", "discret petit", "Aucune prévision à venir avec ce filtre."));
    aVenirG.forEach((g) => cont.appendChild(carteMatchPrevision(g, false)));

    // Passés : ouverts par défaut, repliables ; cartes dessinées à l'ouverture seulement
    const dp = el("details", "bloc-passes");
    dp.open = prevPassesOuvert;
    dp.appendChild(el("summary", "titre-jour", "Passés (" + passesG.length + ")"));
    const corpsP = el("div");
    dp.appendChild(corpsP);
    let dessines = false;
    const dessinerPasses = () => { if (dessines) return; dessines = true; passesG.forEach((g) => corpsP.appendChild(carteMatchPrevision(g, false))); };
    if (dp.open) dessinerPasses();
    dp.addEventListener("toggle", () => { prevPassesOuvert = dp.open; if (dp.open) dessinerPasses(); majControle(); });
    if (!passesG.length) corpsP.appendChild(el("p", "discret petit", "Aucune prévision passée avec ce filtre."));
    cont.appendChild(dp);

    // Essais : séparés et marqués
    if (tousE.length) {
      const d = el("details", "carte");
      d.open = prevEssaisOuvert;
      d.appendChild(el("summary", null, "Essais (" + tousE.length + " prévisions, " + nEss + " lignes) : ne comptent dans aucun chiffre"));
      let faits = false;
      const faire = () => { if (faits) return; faits = true; tousE.filter(dansPalier).forEach((g) => d.appendChild(carteMatchPrevision(g, true))); };
      if (d.open) faire();
      d.addEventListener("toggle", () => { prevEssaisOuvert = d.open; if (d.open) faire(); });
      cont.appendChild(d);
    }
  }

  function carteListePrevisions() {
    const c = el("div", "bloc-previsions");
    c.appendChild(el("h2", null, "Prévisions"));
    c.appendChild(el("div", "bandeau fantome", "👻 FANTÔME : prévisions seulement, aucune cote, aucun conseil de pari, aucun argent réel."));
    const cont = el("div");
    c.appendChild(cont);
    dessinerListePrevisions(cont);
    return c;
  }

  /* ---------- écran « Agent » (v2.38) : lecture seule de la vue app_agent_decisions, ARGENT FICTIF ---------- */
  // Aucune écriture ; aucune vue posée par l'Appli ; totaux, tranches et simulation Kelly calculés ici (agent-calcul.js).
  const AC = window.AgentCalcul;
  let agRows = [], agLignesLues = 0, agPartielle = false, agSignature = null;
  let agVersion = null, agOnglet = "decisions", agLecture = "moment", agMoment = "tous";

  async function chargerToutesDecisions() {
    const PAGE = 200, out = [];
    for (let de = 0; de < 100000; de += PAGE) {
      const r = await sb.from("app_agent_decisions").select("*")
        .order("decide_le_utc", { ascending: true }).order("id", { ascending: true }).range(de, de + PAGE - 1);
      if (r.error) return { data: out, error: out.length ? null : r.error, partielle: out.length > 0 };
      const d = r.data || [];
      out.push(...d);
      if (d.length < PAGE) break;
    }
    return { data: out, error: null, partielle: false };
  }

  async function chargerAgent() {
    const zone = $("agent-contenu");
    const r = await chargerToutesDecisions();
    if (r.error) {
      vider(zone);
      const c = el("div", "carte");
      c.appendChild(el("strong", null, "En attente des données"));
      c.appendChild(el("p", "discret petit", "La liste des décisions de l'agent n'est pas lisible pour le moment."));
      zone.appendChild(c);
      agSignature = "erreur";
      return;
    }
    const sig = JSON.stringify((r.data || []).map((d) => [d.id, d.statut, d.gain_unites, d.regle_le, d.version_agent]));
    if (sig === agSignature && zone.firstChild) return;
    agSignature = sig;
    agLignesLues = (r.data || []).length;
    agPartielle = !!r.partielle;
    agRows = (r.data || []).filter((d) => d.demo !== true); // la démonstration n'apparaît jamais
    const yAvant = window.scrollY;
    dessinerAgent();
    if (yAvant > 0) window.scrollTo(0, yAvant);
  }

  function puceStatut(st) {
    if (st === "gagne") return el("span", "puce juste", "Gagné");
    if (st === "perdu") return el("span", "puce rate", "Perdu");
    if (st === "annule") return el("span", "puce nonev", "Annulé");
    return el("span", "puce avenir", "En attente");
  }
  const u2 = (x) => (x === null || x === undefined || x === "" ? "—" : Number(x).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const sgn = (x) => (x > 0 ? "+" : "") + u2(x);

  function badgeFaible(n) { return n < 30 ? el("span", "badge-gris", "échantillon faible") : null; }

  function ligneRoi(a) {
    const l = el("span", "roi-ligne");
    const r = AC.roi(a);
    l.appendChild(el("strong", null, "ROI " + (r === null ? "—" : fmtNb(r * 100, 1) + " %")));
    l.appendChild(document.createTextNode(" · gain " + (a.termines ? sgn(a.gain) : "—") + " u · " + a.termines + " pari" + (a.termines > 1 ? "s" : "") + " terminé" + (a.termines > 1 ? "s" : "") + " "));
    const b = badgeFaible(a.termines); if (b) l.appendChild(b);
    return l;
  }

  function courbeAgentSvg(points, fmtY) {
    const W = 320, H = 110, P = 8;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.setAttribute("class", "courbe-agent");
    if (points.length < 2) return null;
    const ys = points.map((p) => p.y), mn = Math.min.apply(null, ys), mx = Math.max.apply(null, ys), sp = (mx - mn) || 1;
    const X = (i) => P + (W - 2 * P) * i / (points.length - 1), Y = (v) => H - P - (H - 2 * P) * (v - mn) / sp;
    const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    poly.setAttribute("points", points.map((p, i) => X(i).toFixed(1) + "," + Y(p.y).toFixed(1)).join(" "));
    poly.setAttribute("fill", "none"); poly.setAttribute("stroke", "currentColor"); poly.setAttribute("stroke-width", "2");
    svg.appendChild(poly);
    const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
    t.setAttribute("x", W - P); t.setAttribute("y", 12); t.setAttribute("text-anchor", "end"); t.setAttribute("class", "courbe-txt");
    t.textContent = fmtY(points[points.length - 1].y);
    svg.appendChild(t);
    return svg;
  }

  function dessinerAgent() {
    const zone = $("agent-contenu");
    vider(zone);
    zone.appendChild(el("div", "bandeau fantome", "👻 ARGENT FICTIF : aucune mise réelle. Lecture seule : ce que fait l'agent, jamais un conseil de pari."));

    const versions = [];
    agRows.forEach((d) => { const v = d.version_agent || "version inconnue"; if (!versions.includes(v)) versions.push(v); });
    versions.sort();
    if (!agVersion || !versions.includes(agVersion)) {
      const dernier = agRows.slice().sort((a, b) => String(b.decide_le_utc).localeCompare(String(a.decide_le_utc)))[0];
      agVersion = dernier ? (dernier.version_agent || "version inconnue") : null;
    }
    const lignesV = agRows.filter((d) => (d.version_agent || "version inconnue") === agVersion);
    const dansMoment = (d) => agMoment === "tous" || d.moment === agMoment;
    const rowsF = lignesV.filter(dansMoment);

    if (!agRows.length) {
      const c = el("div", "carte");
      c.appendChild(el("strong", null, "Aucune décision pour l'instant"));
      c.appendChild(el("p", "discret petit", "L'agent n'a encore rien décidé (ou rien n'est encore importé). Totaux : 0 pari, ROI —."));
      zone.appendChild(c);
      zone.appendChild(el("p", "discret petit", "Lignes lues : 0 · 0 décision affichée sur 0"));
      return;
    }

    // Version : jamais mélangées
    const ver = el("div", "filtres");
    versions.forEach((v) => { const b = el("button", "filtre" + (v === agVersion ? " actif" : ""), "Agent " + v); b.type = "button"; b.addEventListener("click", () => { agVersion = v; dessinerAgent(); }); ver.appendChild(b); });
    zone.appendChild(ver);
    zone.appendChild(el("h3", "titre-version", "Version de l'agent : " + agVersion));

    // Totaux de la version (mise plate = mesure officielle)
    const tot = AC.total(rowsF);
    const cT = el("div", "carte");
    cT.appendChild(el("strong", null, "Mise plate (1 unité) : la mesure"));
    cT.appendChild(el("p", null, tot.n + " décision" + (tot.n > 1 ? "s" : "") + " · " + tot.gagnes + " gagnée" + (tot.gagnes > 1 ? "s" : "") + " sur " + tot.termines + " terminée" + (tot.termines > 1 ? "s" : "") + " · " + tot.attente + " en attente · " + tot.annules + " annulée" + (tot.annules > 1 ? "s" : "")));
    const pr = el("p"); pr.appendChild(ligneRoi(tot)); cT.appendChild(pr);
    zone.appendChild(cT);

    // Contrôle de lecture
    zone.appendChild(el("p", "discret petit", "Lignes lues : " + agLignesLues + " · " + lignesV.length + " décisions de cette version, " + rowsF.length + " affichées sur " + rowsF.length + (agPartielle ? " · ATTENTION : lecture incomplète" : "")));

    // Onglets de lecture et filtre moment
    const on = el("div", "filtres");
    [["decisions", "Décisions"], ["totaux", "Totaux"], ["kelly", "Simulation Kelly"]].forEach(([k, t]) => { const b = el("button", "filtre" + (agOnglet === k ? " actif" : ""), t); b.type = "button"; b.addEventListener("click", () => { agOnglet = k; dessinerAgent(); }); on.appendChild(b); });
    zone.appendChild(on);
    if (agOnglet !== "kelly") {
      const fm = el("div", "filtres");
      [["tous", "Tous"], ["avant_match", "Avant match"], ["en_direct", "En direct"]].forEach(([k, t]) => { const b = el("button", "filtre" + (agMoment === k ? " actif" : ""), t); b.type = "button"; b.addEventListener("click", () => { agMoment = k; dessinerAgent(); }); fm.appendChild(b); });
      zone.appendChild(fm);
    }

    if (agOnglet === "decisions") dessinerAgentDecisions(zone, rowsF);
    else if (agOnglet === "totaux") dessinerAgentTotaux(zone, rowsF);
    else dessinerAgentKelly(zone, lignesV);
  }

  function dessinerAgentDecisions(zone, rows) {
    const liste = rows.slice().sort((a, b) => String(b.decide_le_utc).localeCompare(String(a.decide_le_utc)) || b.id - a.id);
    if (!liste.length) zone.appendChild(el("p", "discret petit", "Aucune décision avec ce filtre."));
    liste.forEach((d) => {
      const det = el("details", "carte prev-match");
      const sm = el("summary", "prev-resume");
      const tete = el("div", "prev-tete");
      tete.appendChild(el("strong", null, (d.equipe1 || "?") + " – " + (d.equipe2 || "?")));
      tete.appendChild(puceStatut(d.statut));
      sm.appendChild(tete);
      const marche = [d.marche || "marché inconnu", d.issue, d.ligne !== null && d.ligne !== undefined ? "ligne " + d.ligne : null].filter(Boolean).join(" · ");
      sm.appendChild(el("p", "petit", marche + (aVal(d.nom_carte) ? " · " + nomCarte(d.nom_carte) : (aVal(d.carte) && Number(d.carte) > 0 ? " · carte " + d.carte : ""))));
      const quand = d.moment === "en_direct" ? "En direct" + (aVal(d.round_decision) ? " R" + d.round_decision : "") : (d.moment === "avant_match" ? "Avant match" : "Moment inconnu");
      const tags = el("div", "prev-tags");
      tags.appendChild(el("span", "badge", quand + " · " + (d.decide_le_utc ? heureSeule(d.decide_le_utc) : "—")));
      if (aVal(d.tier)) tags.appendChild(el("span", "badge", "Palier " + String(d.tier).toUpperCase()));
      sm.appendChild(tags);
      sm.appendChild(el("p", "petit", "p agent " + fmtPct(d.p_agent) + " · cote " + u2(d.cote_prise) + " · mise " + u2(d.mise_unites) + " u" + (d.statut === "gagne" || d.statut === "perdu" ? " · gain " + sgn(d.gain_unites) + " u" : "")));
      det.appendChild(sm);
      const corps = el("div", "prev-corps");
      if (aVal(d.note)) corps.appendChild(el("p", "petit", "Justification : " + d.note));
      if (aVal(d.ressources)) corps.appendChild(el("p", "discret petit", "Ressources : " + d.ressources));
      const meta = [aVal(d.tournoi) ? d.tournoi : null, aVal(d.bo) ? "BO" + d.bo : null, d.score_e1 !== null && d.score_e1 !== undefined ? "score à la décision " + d.score_e1 + "–" + d.score_e2 : null, aVal(d.equipe_pariee) ? "équipe pariée : " + d.equipe_pariee : null, d.regle_le ? "réglée le " + heurePar(d.regle_le) : (d.statut === "gagne" || d.statut === "perdu" || d.statut === "annule" ? "heure de règlement INCONNUE" : null), "décidée le " + heurePar(d.decide_le_utc), "importée le " + heurePar(d.cree_le)].filter(Boolean);
      corps.appendChild(el("p", "discret petit", meta.join(" · ")));
      det.appendChild(corps);
      zone.appendChild(det);
    });
  }

  function dessinerAgentTotaux(zone, rows) {
    const jours = AC.gainParJour(rows);
    if (jours.length >= 2) {
      const c = el("div", "carte");
      c.appendChild(el("strong", null, "Gain cumulé par jour (mise plate)"));
      const sv = courbeAgentSvg(jours.map((j) => ({ y: j.cumul })), (v) => sgn(v) + " u");
      if (sv) c.appendChild(sv);
      zone.appendChild(c);
    }
    const ch = el("div", "filtres");
    AC.LECTURES.forEach(([k, nom]) => { const b = el("button", "filtre" + (agLecture === k ? " actif" : ""), nom); b.type = "button"; b.addEventListener("click", () => { agLecture = k; dessinerAgent(); }); ch.appendChild(b); });
    zone.appendChild(ch);
    const lect = AC.LECTURES.find((l) => l[0] === agLecture) || AC.LECTURES[0];
    const groupes = AC.agreger(rows, lect[2]);
    if (!groupes.length) { zone.appendChild(el("p", "discret petit", "Aucune décision avec ce filtre.")); return; }
    groupes.forEach((a) => {
      const c = el("div", "carte");
      const t = el("div", "prev-tete");
      t.appendChild(el("strong", null, a.libelle));
      t.appendChild(el("span", "discret petit", a.n + " décision" + (a.n > 1 ? "s" : "")));
      c.appendChild(t);
      const p = el("p", "petit"); p.appendChild(ligneRoi(a)); c.appendChild(p);
      let d = a.gagnes + " gagnée" + (a.gagnes > 1 ? "s" : "") + " sur " + a.termines + (a.termines ? " (taux réel " + fmtNb(a.gagnes / a.termines * 100, 0) + " %)" : "") + " · " + a.attente + " en attente";
      if (a.annules) d += " · " + a.annules + " annulée" + (a.annules > 1 ? "s" : "");
      c.appendChild(el("p", "discret petit", d));
      zone.appendChild(c);
    });
  }

  function dessinerAgentKelly(zone, lignesV) {
    zone.appendChild(el("div", "bandeau fantome", "Simulation : suppose les probabilités de l'agent bien calibrées ; la mise plate reste la mesure."));
    zone.appendChild(el("p", "discret petit", "Mêmes décisions, banque fictive de départ 1 000 unités, deux formules FIXÉES : K4 (1/4 de Kelly, plafond 2 % de la banque) et K8 (1/8, plafond 1 %). Mise nulle si f* ≤ 0 ; plancher 0,25 % ; plafond 4 % de la banque par match. Ignore les filtres de l'écran."));
    [["K4", 0.25, 0.02], ["K8", 0.125, 0.01]].forEach(([nom, fr, pl]) => {
      const r = AC.simulerKelly(lignesV, fr, pl);
      const c = el("div", "carte");
      c.appendChild(el("strong", null, nom + " · banque " + u2(r.banque) + " u (" + (r.variation >= 0 ? "+" : "") + fmtNb(r.variation * 100, 2) + " %)"));
      c.appendChild(el("p", "petit", "Mise moyenne " + (r.miseMoyenne === null ? "—" : fmtNb(r.miseMoyenne * 100, 2) + " %") + " de la banque · mise maximale " + (r.miseMax === null ? "—" : fmtNb(r.miseMax * 100, 2) + " %") + " · creux maximal " + fmtNb(r.creux * 100, 2) + " % · " + r.nbMiseNulle + " pari" + (r.nbMiseNulle > 1 ? "s" : "") + " à mise nulle" + (r.nbManquant ? " (dont " + r.nbManquant + " sans p ou sans cote)" : "")));
      const sv = courbeAgentSvg(r.courbe.map((p) => ({ y: p.banque })), (v) => u2(v) + " u");
      if (sv) c.appendChild(sv); else c.appendChild(el("p", "discret petit", "Pas encore de pari réglé : pas de courbe."));
      c.appendChild(el("p", "discret petit", "En attente de règlement (hors banque) : " + r.attente.n + " décision" + (r.attente.n > 1 ? "s" : "") + ", mises " + u2(r.attente.mises) + " u" + (lignesV.some((d) => (d.statut === "gagne" || d.statut === "perdu" || d.statut === "annule") && !d.regle_le) ? " · certaines décisions réglées n'ont pas d'heure de règlement : elles attendent." : "")));
      zone.appendChild(c);
    });
  }


  /* ---------- page « Agents » (v2.39 puis v2.40) : lecture seule de la vue app_paris_fantome, ARGENT FICTIF ---------- */
  // Aucune écriture ; la vue est créée par la Collecte. Banque de départ 1 000 € par agent.
  // Mise affichée : A 10 € fixes (calculée ici si la colonne est vide), B 1 % de la banque et C Kelly ¼ (colonnes mise_* / gain_* de la vue ; si vides : A).
  const FA_DEPART = 1000, FA_MISE_A = 10;
  const FA_ROBOTS = {
    safe: { nom: "SAFE", couleur: "var(--ok)" },
    modere: { nom: "MODÉRÉ", couleur: "var(--retard)" },
    risque: { nom: "RISQUÉ", couleur: "var(--rouge)" },
    v1: { nom: "v1 (référence)", couleur: "var(--veille)" }
  };
  const FA_ORDRE = ["safe", "modere", "risque", "v1"];
  // noms de colonnes acceptés pour chaque choix de mise (le premier présent et rempli est utilisé)
  const FA_COLS = {
    A: { mise: ["mise_a", "mise_fixe", "mise_10"], gain: ["gain_a", "gain_fixe", "gain_10"], nom: "10 € fixes" },
    B: { mise: ["mise_b", "mise_pct", "mise_1pct", "mise_1_pct"], gain: ["gain_b", "gain_pct", "gain_1pct", "gain_1_pct"], nom: "1 % de la banque" },
    C: { mise: ["mise_c", "mise_kelly", "mise_kelly4", "mise_k4"], gain: ["gain_c", "gain_kelly", "gain_kelly4", "gain_k4"], nom: "Kelly ¼" }
  };
  let faRows = [], faLignesLues = 0, faPartielle = false, faSignature = null, faAffiche = 100;
  let faRobot = null, faPeriode = "tout", faFamille = "toutes", faMode = "A", faAge = "tous", faCols = { A: {}, B: {}, C: {} };

  async function chargerToutesFantome() {
    const PAGE = 200, out = [];
    for (let de = 0; de < 100000; de += PAGE) {
      const r = await sb.from("app_paris_fantome").select("*")
        .order("heure_decision_utc", { ascending: true }).order("n", { ascending: true }).range(de, de + PAGE - 1);
      if (r.error) return { data: out, error: out.length ? null : r.error, partielle: out.length > 0 };
      const d = r.data || [];
      out.push(...d);
      if (d.length < PAGE) break;
    }
    return { data: out, error: null, partielle: false };
  }

  async function chargerFantome() {
    const zone = $("fantome-contenu");
    const r = await chargerToutesFantome();
    if (r.error) {
      vider(zone);
      const c = el("div", "carte");
      c.appendChild(el("strong", null, "En attente des données"));
      c.appendChild(el("p", "discret petit", "La liste des paris des agents n'est pas lisible pour le moment."));
      zone.appendChild(c);
      faSignature = "erreur";
      return;
    }
    const sig = JSON.stringify((r.data || []).map((d) => [d.n, d.robot, d.resultat, d.heure_fin_carte_utc, d.importe_le]));
    if (sig === faSignature && zone.firstChild) return;
    faSignature = sig;
    faLignesLues = (r.data || []).length;
    faPartielle = !!r.partielle;
    faRows = (r.data || []).filter((d) => faRobotCle(d) !== "v1"); // v2.41 : un seul agent, 3 profils ; la v1 reste en base, non affichée
    const yAvant = window.scrollY;
    dessinerFantome();
    if (yAvant > 0) window.scrollTo(0, yAvant);
  }

  // résultat lu tel qu'il arrive ; une valeur non reconnue n'est jamais devinée : elle compte en attente et est signalée
  function faStatut(x) {
    const s = String(x === null || x === undefined ? "" : x).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
    if (/^(gagn|win|won)/.test(s)) return "gagne";
    if (/^(perd|lost|loss|lose)/.test(s)) return "perdu";
    if (/^(annul|void|rembours)/.test(s)) return "annule";
    if (s === "" || /^(en_?attente|attente|pending|en cours)/.test(s)) return "attente";
    return "inconnu";
  }
  // robot lu tel qu'il arrive ; un nom inconnu est affiché tel quel (jamais deviné)
  function faRobotCle(d) {
    const s = String(d.robot === null || d.robot === undefined ? "" : d.robot).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
    if (!s) return "inconnu";
    if (/^safe/.test(s)) return "safe";
    if (/^mod/.test(s)) return "modere";
    if (/^risq/.test(s)) return "risque";
    if (/^(v1|projection)/.test(s)) return "v1";
    return "autre:" + String(d.robot);
  }
  const faInfoRobot = (cle) => FA_ROBOTS[cle] || { nom: cle.startsWith("autre:") ? cle.slice(6) : "inconnu", couleur: "var(--veille)" };
  const eur = (x) => (x === null || x === undefined || x === "" || isNaN(Number(x)) ? "—" : Number(x).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €");
  const sgnEur = (x) => (Number(x) > 0 ? "+" : "") + eur(x);
  const faNum = (x) => (x === null || x === undefined || x === "" || !isFinite(Number(x)) ? null : Number(x));
  const faPhase = (d) => { const p = String(d.phase || "").toLowerCase(); return p.startsWith("avant") ? "avant" : (p.startsWith("direct") ? "direct" : "inconnue"); };
  const faNomPhase = { avant: "Avant match", direct: "En direct", inconnue: "Phase inconnue" };
  const faHeure = (iso) => (iso ? heurePar(iso) : "—");
  // « equipe1 / equipe2 » dans le texte du pari → nom de l'équipe ; ligne et sens ajoutés seulement s'ils ne sont pas déjà dans le texte
  function faPariTxt(d) {
    if (!aVal(d.pari)) return "pari ?";
    let t = String(d.pari);
    if (aVal(d.equipe1)) t = t.replace(/equipe1/g, d.equipe1);
    if (aVal(d.equipe2)) t = t.replace(/equipe2/g, d.equipe2);
    const bas = t.toLowerCase();
    if (aVal(d.sens)) {
      let sn = String(d.sens); // codes equipe1 / equipe2 (y compris « equipe1 plus ») → noms ; autres valeurs affichées telles quelles
      if (aVal(d.equipe1)) sn = sn.replace(/equipe1/g, d.equipe1);
      if (aVal(d.equipe2)) sn = sn.replace(/equipe2/g, d.equipe2);
      if (!bas.includes(sn.toLowerCase())) t += " · sens " + sn;
    }
    if (aVal(d.ligne) && !bas.includes(String(Number(d.ligne))) && !bas.includes(String(d.ligne))) t += " · ligne " + d.ligne;
    return t;
  }
  const faFam = (d) => (aVal(d.famille) ? String(d.famille) : "famille inconnue");

  // repère les colonnes de mise / gain réellement remplies dans la vue
  function faReperer() {
    ["A", "B", "C"].forEach((m) => {
      const trouve = (liste) => liste.find((c) => faRows.some((d) => faNum(d[c]) !== null)) || null;
      faCols[m] = { mise: trouve(FA_COLS[m].mise), gain: trouve(FA_COLS[m].gain) };
    });
  }
  const faModeEff = () => (faMode !== "A" && !(faCols[faMode].mise && faCols[faMode].gain) ? "A" : faMode);
  function faMise(d) {
    const m = faModeEff(), c = faCols[m].mise;
    if (c && faNum(d[c]) !== null) return faNum(d[c]);
    return m === "A" ? FA_MISE_A : null;
  }
  // mise B ou C égale à 0 : le robot n'aurait pas parié avec cette méthode (exclu des compteurs, visible dans la liste)
  function faExclu(d) {
    const m = faModeEff();
    if (m === "A") return false;
    const c = faCols[m].mise;
    return !!c && faNum(d[c]) === 0;
  }
  function faGain(d, st) {
    if (st !== "gagne" && st !== "perdu") return 0;
    const m = faModeEff(), c = faCols[m].gain;
    if (c && faNum(d[c]) !== null) return faNum(d[c]);
    if (m !== "A") return null;
    const mise = faMise(d), cote = faNum(d.cote);
    if (st === "perdu") return -mise;
    return cote !== null && cote > 0 ? mise * (cote - 1) : null;
  }

  // âge de la cote en secondes (colonne age_cote_s) ; null si absent (v1, ou ligne sans âge)
  function faAgeS(d) { const v = faNum(d.age_cote_s); return v === null || v < 0 ? null : v; }
  function faAgeTxt(s) { const m = Math.floor(s / 60), r = Math.round(s % 60); return m + ":" + (r < 10 ? "0" : "") + r; }
  function faFiltrer(rows) {
    let lim = null;
    if (faPeriode === "7j") lim = Date.now() - 7 * 86400e3;
    if (faPeriode === "30j") lim = Date.now() - 30 * 86400e3;
    return rows.filter((d) => (lim === null || Date.parse(d.heure_decision_utc) >= lim) && (faFamille === "toutes" || faFam(d) === faFamille) && (faAge === "tous" || (faAgeS(d) !== null && faAgeS(d) <= 120)));
  }

  // points de la banque (ordre de règlement) et pire baisse
  function faCourbe(rows) {
    const fin = rows.filter((d) => { const st = faStatut(d.resultat); return (st === "gagne" || st === "perdu") && !faExclu(d); })
      .sort((x, y) => String(x.heure_fin_carte_utc || x.heure_decision_utc).localeCompare(String(y.heure_fin_carte_utc || y.heure_decision_utc)) || (Number(x.n) - Number(y.n)));
    let b = FA_DEPART; const pts = [];
    fin.forEach((d) => { const g = faGain(d, faStatut(d.resultat)); b += g === null ? 0 : g; pts.push({ t: Date.parse(d.heure_fin_carte_utc || d.heure_decision_utc), y: b }); });
    let pic = FA_DEPART, pire = 0, pirePct = 0;
    pts.forEach((p) => { if (p.y > pic) pic = p.y; const bais = pic - p.y; if (bais > pire) { pire = bais; pirePct = bais / pic * 100; } });
    return { pts, pire, pirePct };
  }

  function faAgreger(rows) {
    const a = { n: 0, exclus: 0, gagnes: 0, perdus: 0, annules: 0, attente: 0, inconnus: 0, sansGain: 0, gain: 0, mises: 0, coteS: 0, coteN: 0 };
    rows.forEach((d) => {
      const st = faStatut(d.resultat);
      if (faExclu(d)) { a.exclus++; return; }
      if (st === "annule") { a.annules++; return; }
      if (st === "gagne" || st === "perdu") {
        const g = faGain(d, st), m = faMise(d);
        if (g === null || m === null) { a.sansGain++; return; }
        const c = faNum(d.cote); if (c !== null) { a.coteS += c; a.coteN++; }
        if (st === "gagne") a.gagnes++; else a.perdus++;
        a.gain += g; a.mises += m;
      } else if (st === "inconnu") { a.inconnus++; a.attente++; }
      else a.attente++;
    });
    a.termines = a.gagnes + a.perdus;
    a.n = a.termines; // « paris » = paris terminés (gagnés + perdus) ; « en cours » et « annulés » comptés à part
    a.roi = a.mises > 0 ? a.gain / a.mises : null;
    a.reussite = a.termines > 0 ? a.gagnes / a.termines : null;
    a.coteMoy = a.coteN ? a.coteS / a.coteN : null;
    const cb = faCourbe(rows);
    a.pts = cb.pts; a.pire = cb.pire; a.pirePct = cb.pirePct;
    a.banque = FA_DEPART + a.gain;
    return a;
  }
  function faLigneStats(a) {
    const l = el("span", "roi-ligne");
    l.appendChild(el("strong", null, "ROI " + (a.roi === null ? "—" : fmtNb(a.roi * 100, 1) + " %")));
    l.appendChild(document.createTextNode(" · réussite " + (a.reussite === null ? "—" : fmtNb(a.reussite * 100, 0) + " %") + " · " + a.n + " pari" + (a.n > 1 ? "s" : "") + (a.attente ? " (+ " + a.attente + " en cours)" : "") + " · gain " + (a.termines ? sgnEur(a.gain) : "—") + " "));
    const b = badgeFaible(a.termines); if (b) l.appendChild(b);
    return l;
  }

  // courbes de plusieurs banques sur un même graphique (x = heure de règlement)
  function courbeMultiSvg(series) {
    const NS = "http://www.w3.org/2000/svg", W = 320, H = 130, P = 8;
    const toutes = [].concat.apply([], series.map((s) => s.pts));
    if (toutes.length < 2) return null;
    const ts = toutes.map((p) => p.t), ys = toutes.map((p) => p.y).concat([FA_DEPART]);
    const t0 = Math.min.apply(null, ts), t1 = Math.max.apply(null, ts), spT = (t1 - t0) || 1;
    const mn = Math.min.apply(null, ys), mx = Math.max.apply(null, ys), spY = (mx - mn) || 1;
    const X = (t) => P + (W - 2 * P) * (t - t0) / spT, Y = (v) => H - P - (H - 2 * P) * (v - mn) / spY;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.setAttribute("class", "courbe-agent");
    const ligne0 = document.createElementNS(NS, "line");
    ligne0.setAttribute("x1", P); ligne0.setAttribute("x2", W - P); ligne0.setAttribute("y1", Y(FA_DEPART).toFixed(1)); ligne0.setAttribute("y2", Y(FA_DEPART).toFixed(1));
    ligne0.setAttribute("stroke", "currentColor"); ligne0.setAttribute("stroke-width", "0.5"); ligne0.setAttribute("opacity", "0.35");
    svg.appendChild(ligne0);
    series.forEach((s) => {
      if (!s.pts.length) return;
      const pts = [{ t: s.pts[0].t, y: FA_DEPART }].concat(s.pts);
      const poly = document.createElementNS(NS, "polyline");
      poly.setAttribute("points", pts.map((p) => X(p.t).toFixed(1) + "," + Y(p.y).toFixed(1)).join(" "));
      poly.setAttribute("fill", "none"); poly.setAttribute("stroke-width", "2");
      poly.style.stroke = s.couleur;
      if (s.pointille) poly.setAttribute("stroke-dasharray", "4 3");
      svg.appendChild(poly);
    });
    return svg;
  }

  function faBarreFiltres(zone, avecMise) {
    const barre = (titre, options, actuel, choisir) => {
      const l = el("div", "filtres");
      l.appendChild(el("span", "discret petit", titre + " : "));
      options.forEach(([val, txt]) => {
        const b = el("button", "filtre" + (val === actuel ? " actif" : ""), txt); b.type = "button";
        b.addEventListener("click", () => { choisir(val); faAffiche = 100; dessinerFantome(); });
        l.appendChild(b);
      });
      zone.appendChild(l);
    };
    barre("Période", [["7j", "7 jours"], ["30j", "30 jours"], ["tout", "Tout"]], faPeriode, (v) => { faPeriode = v; });
    const fams = Array.from(new Set(faRows.map(faFam))).sort();
    barre("Famille", [["toutes", "Toutes"]].concat(fams.map((f) => [f, f])), faFamille, (v) => { faFamille = v; });
    if (avecMise) barre("Mise", ["A", "B", "C"].map((m) => [m, m + " · " + FA_COLS[m].nom]), faMode, (v) => { faMode = v; });
    if (faMode !== "A" && faModeEff() === "A") zone.appendChild(el("p", "discret petit", "Les colonnes de mise « " + FA_COLS[faMode].nom + " » sont vides pour le moment : mise A (10 € fixes) affichée."));
    barre("Âge de la cote", [["tous", "Tous"], ["2min", "≤ 2 min"]], faAge === "tous" ? "tous" : "2min", (v) => { faAge = v === "tous" ? "tous" : "2min"; });
    if (faAge !== "tous") { const sans = faRows.filter((d) => faAgeS(d) === null).length; if (sans) zone.appendChild(el("p", "discret petit", sans + " pari(s) sans âge de cote : exclus tant que ce filtre est actif.")); }
    if (faPeriode !== "tout" || faFamille !== "toutes" || faAge !== "tous") zone.appendChild(el("p", "discret petit", "Filtres actifs : la banque ne compte que les paris filtrés."));
  }

  function faPied(zone) {
    const imp = faRows.map((d) => d.importe_le).filter(Boolean).sort().pop();
    zone.appendChild(el("p", "discret petit", "Dernier import : " + (imp ? faHeure(imp) : "—")));
  }

  function dessinerFantome() {
    const zone = $("fantome-contenu");
    vider(zone);
    zone.appendChild(el("div", "bandeau fantome", "👻 ARGENT FICTIF : aucune mise réelle. Banque de départ 1 000 € par agent. Lecture seule."));
    faReperer();
    const cles = [];
    faRows.forEach((d) => { const k = faRobotCle(d); if (!cles.includes(k)) cles.push(k); });
    ["safe", "modere", "risque"].forEach((k) => { if (!cles.includes(k)) cles.push(k); });
    cles.sort((a, b) => { const ia = FA_ORDRE.indexOf(a), ib = FA_ORDRE.indexOf(b); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
    if (faRobot && !cles.includes(faRobot)) faRobot = null;
    if (faRobot) dessinerFantomeRobot(zone, cles); else dessinerFantomeAccueil(zone, cles);
  }

  function dessinerFantomeAccueil(zone, cles) {
    faBarreFiltres(zone, true);
    zone.appendChild(el("p", "discret petit", "Lignes lues : " + faLignesLues + " · " + faRows.length + " paris, 3 profils" + (faPartielle ? " · ATTENTION : lecture incomplète" : "")));
    if (!faRows.length) zone.appendChild(el("p", "discret petit", "Aucun pari pour le moment : ils apparaîtront ici après le prochain import."));
    const filtre = faFiltrer(faRows);
    const stats = {}; cles.forEach((k) => { stats[k] = faAgreger(filtre.filter((d) => faRobotCle(d) === k)); });

    const carte = (k, ref) => {
      const a = stats[k], info = faInfoRobot(k);
      const c = el("div", "carte fa-carte" + (ref ? " fa-ref" : ""));
      c.style.borderTopColor = info.couleur;
      const t = el("strong", null, "Agent " + info.nom); t.style.color = info.couleur; c.appendChild(t);
      if (!faRows.some((d) => faRobotCle(d) === k)) { c.appendChild(el("div", "discret petit", "Aucun pari pour l'instant")); return c; }
      c.setAttribute("role", "button"); c.tabIndex = 0;
      c.appendChild(el("div", "fa-banque", eur(a.banque)));
      c.appendChild(el("div", "discret petit", a.n + " paris · " + a.gagnes + " G / " + a.perdus + " P" + (a.attente ? " · " + a.attente + " en cours" : "") + (a.annules ? " · " + a.annules + " annulé" + (a.annules > 1 ? "s" : "") : "")));
      c.appendChild(el("div", null, "Réussite " + (a.reussite === null ? "—" : fmtNb(a.reussite * 100, 0) + " %")));
      c.appendChild(el("div", null, "Cote moy. " + (a.coteMoy === null ? "—" : fmtNb(a.coteMoy, 2))));
      c.appendChild(el("div", null, "ROI " + (a.roi === null ? "—" : fmtNb(a.roi * 100, 1) + " %")));
      c.appendChild(el("div", null, "Gain " + (a.termines ? sgnEur(a.gain) : "—")));
      c.appendChild(el("div", null, "Pire baisse " + (a.pire > 0 ? "−" + eur(a.pire) : "—")));
      const b = badgeFaible(a.termines); if (b) c.appendChild(b);
      c.addEventListener("click", () => { faRobot = k; faAffiche = 100; dessinerFantome(); window.scrollTo(0, 0); });
      return c;
    };
    const principaux = cles.filter((k) => k !== "v1");
    const grille = el("div", "fa-grille");
    principaux.forEach((k) => grille.appendChild(carte(k, false)));
    zone.appendChild(grille);
    if (cles.includes("v1")) { const g2 = el("div", "fa-grille fa-grille-ref"); g2.appendChild(carte("v1", true)); zone.appendChild(g2); }
    const alertes = [];
    cles.forEach((k) => { const a = stats[k]; if (a.inconnus) alertes.push(faInfoRobot(k).nom + " : " + a.inconnus + " résultat(s) non reconnu(s), comptés en cours"); if (a.sansGain) alertes.push(faInfoRobot(k).nom + " : " + a.sansGain + " pari(s) terminé(s) sans mise ou gain, non comptés"); });
    if (alertes.length) zone.appendChild(el("p", "discret petit", "⚠ " + alertes.join(" · ")));
    zone.appendChild(el("p", "discret petit", "Touche un agent pour voir son détail."));

    // courbe : les banques sur le même graphique, v1 en pointillé
    const cb = el("div", "carte");
    cb.appendChild(el("strong", null, "Courbe des banques"));
    const series = cles.filter((k) => faRows.some((d) => faRobotCle(d) === k)).map((k) => ({ cle: k, pts: stats[k].pts, couleur: faInfoRobot(k).couleur, pointille: k === "v1" }));
    const sv = courbeMultiSvg(series);
    if (sv) {
      cb.appendChild(sv);
      const lg = el("p", "discret petit");
      series.forEach((s, i) => { const sp = el("span", null, (i ? " · " : "") + (s.pointille ? "┄ " : "━ ") + "Agent " + faInfoRobot(s.cle).nom + " " + eur(stats[s.cle].banque)); sp.style.color = s.couleur; lg.appendChild(sp); });
      cb.appendChild(lg);
    } else cb.appendChild(el("p", "discret petit", "La courbe apparaît à partir de 2 paris terminés."));
    zone.appendChild(cb);
    faPied(zone);
  }

  function dessinerFantomeRobot(zone, cles) {
    const info = faInfoRobot(faRobot);
    const retour = el("button", "bouton-mini", "← Les agents"); retour.type = "button";
    retour.addEventListener("click", () => { faRobot = null; faAffiche = 100; dessinerFantome(); window.scrollTo(0, 0); });
    zone.appendChild(retour);
    const h = el("h3", "titre-version", "Agent " + info.nom); h.style.color = info.couleur; zone.appendChild(h);
    const sel = el("div", "filtres");
    cles.forEach((k) => { const b = el("button", "filtre" + (k === faRobot ? " actif" : ""), faInfoRobot(k).nom); b.type = "button"; b.addEventListener("click", () => { faRobot = k; faAffiche = 100; dessinerFantome(); }); sel.appendChild(b); });
    zone.appendChild(sel);
    faBarreFiltres(zone, true);
    const rows = faFiltrer(faRows.filter((d) => faRobotCle(d) === faRobot));
    const a = faAgreger(rows);
    zone.appendChild(el("p", "discret petit", "Lignes lues : " + faLignesLues + " · " + rows.length + " paris de cet agent (filtres appliqués), " + Math.min(faAffiche, rows.length) + " affichés dans la liste" + (faPartielle ? " · ATTENTION : lecture incomplète" : "")));

    const c = el("div", "carte");
    c.style.borderTop = "4px solid " + info.couleur;
    c.appendChild(el("strong", null, "Banque fictive : " + eur(a.banque)));
    c.appendChild(el("p", "discret petit", "Départ " + eur(FA_DEPART) + " · mise " + FA_COLS[faModeEff()].nom + " · pire baisse " + (a.pire > 0 ? "−" + eur(a.pire) + " (−" + fmtNb(a.pirePct, 1) + " %)" : "—")));
    c.appendChild(el("p", null, a.n + " pari" + (a.n > 1 ? "s" : "") + " · " + a.gagnes + " gagné" + (a.gagnes > 1 ? "s" : "") + " · " + a.perdus + " perdu" + (a.perdus > 1 ? "s" : "") + " · " + a.attente + " en cours" + (a.annules ? " · " + a.annules + " annulé" + (a.annules > 1 ? "s" : "") + " (non compté" + (a.annules > 1 ? "s" : "") + ")" : "") + (a.exclus ? " · " + a.exclus + " non pris par cette méthode (non compté" + (a.exclus > 1 ? "s" : "") + ")" : "") + " · cote moyenne " + (a.coteMoy === null ? "—" : fmtNb(a.coteMoy, 2))));
    c.appendChild(faLigneStats(a));
    if (a.inconnus) c.appendChild(el("p", "discret petit", "⚠ " + a.inconnus + " résultat(s) non reconnu(s), comptés en cours et affichés tels quels."));
    if (a.sansGain) c.appendChild(el("p", "discret petit", "⚠ " + a.sansGain + " pari(s) terminé(s) sans mise ou gain : non comptés."));
    zone.appendChild(c);
    if (!rows.length) { zone.appendChild(el("div", "carte", faRows.some((d) => faRobotCle(d) === faRobot) ? "Aucun pari avec ces filtres." : "Aucun pari pour l'instant.")); faPied(zone); return; }

    const cb = el("div", "carte");
    cb.appendChild(el("strong", null, "Courbe de la banque (pari après pari)"));
    const sv = courbeMultiSvg([{ pts: a.pts, couleur: info.couleur, pointille: false }]);
    if (sv) cb.appendChild(sv); else cb.appendChild(el("p", "discret petit", "La courbe apparaît à partir de 2 paris terminés."));
    zone.appendChild(cb);

    // tableau famille × phase
    const grp = (rs, cle) => { const m = new Map(); rs.forEach((d) => { const k = cle(d); if (!m.has(k)) m.set(k, []); m.get(k).push(d); }); return m; };
    Array.from(grp(rows, faFam).entries()).sort((x, y) => y[1].length - x[1].length).forEach(([nom, rs]) => {
      const cf = el("div", "carte");
      cf.appendChild(el("strong", null, nom));
      const ligne = (titre, r) => { const l = el("div", "ligne-carte"); l.style.display = "block"; l.appendChild(el("div", "discret petit", titre)); l.appendChild(faLigneStats(faAgreger(r))); cf.appendChild(l); };
      ligne("Toutes phases", rs);
      ["avant", "direct", "inconnue"].forEach((ph) => { const r = rs.filter((d) => faPhase(d) === ph); if (r.length) ligne(faNomPhase[ph], r); });
      zone.appendChild(cf);
    });

    zone.appendChild(el("h3", null, "Les paris, du plus récent au plus ancien"));
    const liste = rows.slice().sort((x, y) => String(y.heure_decision_utc).localeCompare(String(x.heure_decision_utc)) || (Number(y.n) - Number(x.n)));
    liste.slice(0, faAffiche).forEach((d) => {
      const st = faStatut(d.resultat);
      const cp = el("div", "carte" + (st === "perdu" ? " fa-perdu" : "") + (st === "annule" ? " fa-annule" : ""));
      const t = el("div", null);
      t.appendChild(el("strong", null, (aVal(d.equipe1) ? d.equipe1 : "?") + " – " + (aVal(d.equipe2) ? d.equipe2 : "?")));
      t.appendChild(el("div", "discret petit", faHeure(d.heure_decision_utc) + " · " + (aVal(d.carte_nom) ? d.carte_nom : (aVal(d.carte) ? "carte " + d.carte : "carte ?")) + " · " + faNomPhase[faPhase(d)] + (faPhase(d) === "direct" && aVal(d.round) ? " · round " + d.round : "") + (faPhase(d) === "direct" && aVal(d.score_e1_e2) ? " · score " + d.score_e1_e2 : "")));
      const ag = faAgeS(d);
      if (ag !== null) { const sa = el("span", "age-cote " + (ag <= 120 ? "age-n" : ag <= 600 ? "age-o" : "age-r"), "âge cote " + faAgeTxt(ag)); t.lastChild.appendChild(document.createTextNode(" · ")); t.lastChild.appendChild(sa); }
      cp.appendChild(t);
      const p = faNum(d.p), pTxt = p !== null ? fmtNb(p <= 1 ? p * 100 : p, 1) + " %" : "—";
      cp.appendChild(el("p", null, (aVal(d.famille) ? d.famille + " · " : "") + faPariTxt(d) + " · proba " + pTxt + " · cote " + (aVal(d.cote) ? fmtNb(d.cote, 2) : "—")));
      const r = el("p", null);
      if (st === "inconnu") r.appendChild(el("span", "puce avenir", String(d.resultat)));
      else if (st === "attente") r.appendChild(el("span", "puce avenir", "En cours"));
      else r.appendChild(puceStatut(st));
      const excl = faExclu(d), m = excl ? null : faMise(d), g = faGain(d, st);
      r.appendChild(document.createTextNode(" mise " + (m === null ? "—" : eur(m)) + (excl ? " (non pris par cette méthode)" : (st === "annule" ? " (remboursé)" : "")) + ((st === "gagne" || st === "perdu") && !excl ? " · " + (g === null ? "gain —" : sgnEur(g)) + (aVal(d.heure_fin_carte_utc) ? " · réglé " + faHeure(d.heure_fin_carte_utc) : "") : "")));
      cp.appendChild(r);
      zone.appendChild(cp);
    });
    if (liste.length > faAffiche) {
      const b = el("button", "bouton secondaire", "Afficher 100 de plus (" + (liste.length - faAffiche) + " restants)");
      b.type = "button"; b.addEventListener("click", () => { faAffiche += 100; dessinerFantome(); });
      zone.appendChild(b);
    }
    faPied(zone);
  }

  $("btn-agent-retour").addEventListener("click", () => aller("fantome"));

  function dessinerAnalyse() {
    const zone = $("analyse-contenu");
    vider(zone);
    const s = anaSyn || {};

    zone.appendChild(carteListePrevisions());
    zone.appendChild(el("h2", null, "Bilan de l'analyse"));
    zone.appendChild(carteMarches(s));

    // Filtres
    const fl = el("div", "filtres");
    [["match", "Match"], ["carte", "Cartes en détail"]].forEach(([k, t]) => {
      const b = el("button", "filtre" + (anaFiltre === k ? " actif" : ""), t);
      b.addEventListener("click", () => { anaFiltre = k; dessinerAnalyse(); });
      fl.appendChild(b);
    });
    zone.appendChild(fl);
    zone.appendChild(el("div", "bandeau", "Une seule prévision par match : d'abord le match, puis les cartes (repliées). Tant que le veto n'est pas utilisé, la prévision est la même pour toutes les cartes."));

    // Bandeau échantillon faible
    const nC = aVal(s.n_cartes_principal) ? Number(s.n_cartes_principal) : null;
    const nM = aVal(s.n_matchs_principal) ? Number(s.n_matchs_principal) : null;
    if (nC === null || nM === null || nC < 30 || nM < 20) {
      zone.appendChild(el("div", "bandeau", "Échantillon faible : " + fmtNb(nC, 0) + " cartes et " + fmtNb(nM, 0) + " matchs dans le groupe principal. Il faut au moins 30 cartes et 20 matchs avant de tirer une conclusion."));
    }
    zone.appendChild(el("div", "bandeau fantome", "👻 FANTÔME : prévisions seulement, aucun argent réel."));

    // Carte résumé
    const aVenir = anaPrev.filter((p) => !(aVal(p.version_contrat) && p.type_prevision === "carte_quelconque") && etatPrevision(p).cl === "avenir").length;
    const r = el("div", "carte");
    r.appendChild(el("strong", null, "Résumé"));
    const lignes = [
      ["Prévisions dans le groupe principal", fmtNb(s.n_cartes_principal, 0) + " cartes · " + fmtNb(s.n_matchs_principal, 0) + " matchs"],
      ["Comptées à part (équipe peu vue)", fmtNb(s.n_cartes_a_part, 0) + " cartes"],
      ["En attente de résultat", String(aVenir)],
      ["Réussite observée", fmtPct(s.reussite) + (aVal(s.reussite_ic_bas) ? " (entre " + fmtPct(s.reussite_ic_bas) + " et " + fmtPct(s.reussite_ic_haut) + ")" : "")],
      ["Taux attendu (moyenne des probabilités annoncées)", fmtPct(s.attendu)],
      ["Brier", aVal(s.brier) && nC !== null && nC >= 30 ? fmtNb(s.brier, 3) + (aVal(s.brier_ic_bas) ? " (entre " + fmtNb(s.brier_ic_bas, 3) + " et " + fmtNb(s.brier_ic_haut, 3) + ")" : "") + " · référence « toujours 50 % » : " + fmtNb(s.brier_ref || 0.25, 3) : "— (dès 30 cartes)"],
      ["Perte logarithmique", aVal(s.log_loss) && nC !== null && nC >= 30 ? fmtNb(s.log_loss, 3) + " · référence : " + fmtNb(s.log_loss_ref || 0.693, 3) : "— (dès 30 cartes)"],
      ["Version des réglages", aVal(s.version_reglages) ? s.version_reglages : "—"],
      ["Version des tranches", aVal(s.version_tranches) ? s.version_tranches : "—"]
    ];
    lignes.forEach(([k, v]) => {
      const l = el("div", "ligne-kv");
      l.appendChild(el("span", "discret petit", k));
      l.appendChild(el("span", null, v));
      r.appendChild(l);
    });
    if (s.intervalle_indicatif) r.appendChild(el("p", "discret petit", "Intervalles indicatifs : moins de 20 matchs. Ils sont calculés par match par l'analyse."));
    else if (aVal(s.reussite_ic_bas)) r.appendChild(el("p", "discret petit", "Intervalles calculés par match par l'analyse."));
    zone.appendChild(r);

    // Calibration
    const toutes = listeJson(s.calibration);
    const aLarges = toutes.some((t) => t.largeur === "large");
    const largeEff = anaLarge && aLarges;
    const cal = toutes.filter((t) => (largeEff ? t.largeur === "large" : t.largeur !== "large"));
    const c = el("div", "carte");
    c.appendChild(el("strong", null, "Prévu contre réalisé"));
    const seg = el("div", "segment");
    [[true, "Tranches larges"], [false, "Tranches de 5 points"]].forEach(([v, t]) => {
      const b = el("button", largeEff === v ? "actif" : null, t);
      b.addEventListener("click", () => { anaLarge = v; dessinerAnalyse(); });
      seg.appendChild(b);
    });
    c.appendChild(seg);
    if (anaLarge && !aLarges) c.appendChild(el("p", "discret petit", "Tranches larges : pas encore définies par l'analyse. Les tranches de 5 points sont affichées."));
    if (!cal.length) c.appendChild(el("p", "discret petit", "Pas encore de tranche à afficher."));
    cal.forEach((t) => {
      const ok = aVal(t.observe) && Number(t.n_cartes) >= 20;
      const l = el("div", "ligne-kv" + (ok ? "" : " grise"));
      l.appendChild(el("span", null, "Tranche " + (t.tranche || "—") + " · " + fmtNb(t.n_cartes, 0) + " cartes, " + fmtNb(t.n_matchs, 0) + (Number(t.n_matchs) > 1 ? " matchs" : " match")));
      l.appendChild(el("span", null, ok ? fmtPct(t.observe) + (aVal(t.ic_bas) ? " (" + fmtPct(t.ic_bas) + " à " + fmtPct(t.ic_haut) + ")" : "") : "— (dès 20 cartes)"));
      c.appendChild(l);
    });
    c.appendChild(el("p", "discret petit", "Une tranche n'est lue qu'à partir de 20 cartes. Pas de conclusion globale avant environ 100 cartes."));
    zone.appendChild(c);

    // Alertes de l'analyse
    const al = [];
    if (s.derive) al.push("Dérive de calibration signalée par l'analyse (calcul du dimanche).");
    if (aVal(s.nouvelle_version_motif)) al.push("Nouvelle version des réglages : " + s.nouvelle_version_motif);
    if (Number(s.n_refus_selection) > 0) al.push(s.n_refus_selection + " match(s) non prévus (équipe à déterminer, tier incertain ou statut non admis).");
    anaPrev.filter((p) => p.comptage === "refusee").forEach((p) => al.push("Prévision refusée : " + titrePrevision(p) + (aVal(p.raison_refus) ? " (" + p.raison_refus + ")" : "")));
    const limite = Date.now() - 48 * 3600 * 1000;
    anaPrev.filter((p) => p.comptage !== "refusee" && !(aVal(p.version_contrat) && p.type_prevision !== "match") && !p.res_statut && p.debut_aff && new Date(p.debut_aff).getTime() < limite)
      .forEach((p) => al.push("Résultat manquant depuis plus de 48 h : " + titrePrevision(p)));
    if (al.length) {
      const a = el("div", "carte alerte-ana");
      a.appendChild(el("strong", null, "Alertes de l'analyse"));
      al.forEach((t) => a.appendChild(el("p", "petit", "• " + t)));
      zone.appendChild(a);
    }

    // Cartes de prévision, groupées par jour de Paris
    // v2.29 : une carte par match (les lignes d'un même id_saisie sont regroupées)
    const liste = grouperPrevisions(anaPrev.filter((p) => p.comptage !== "refusee"));
    if (!liste.length) zone.appendChild(el("p", "discret", "Aucune prévision à afficher."));
    let jourCourant = null;
    liste.forEach((g) => {
      const j = g.base.debut_aff ? jourParis(g.base.debut_aff) : "?";
      if (j !== jourCourant) { jourCourant = j; zone.appendChild(el("h3", "titre-jour", libJour(g.base.debut_aff))); }
      zone.appendChild(carteMatchAna(g));
    });

    // v2.28 : prévisions d'essai, repliées et séparées (non comptées)
    const essais = grouperPrevisions(anaEssais.filter((p) => p.comptage !== "refusee"));
    if (essais.length) {
      const det = document.createElement("details");
      det.className = "carte essais";
      const sm = document.createElement("summary");
      sm.textContent = "Prévisions d'essai (" + essais.length + ") · non comptées";
      det.appendChild(sm);
      det.appendChild(el("p", "discret petit", "Essais de la chaîne automatique en mode essai. Ils ne sont dans aucun chiffre ci-dessus."));
      essais.forEach((g) => det.appendChild(carteMatchAna(g)));
      zone.appendChild(det);
    }
  }

  // v2.29 : regroupe les lignes d'un même match (id_saisie). Ancien format : une prévision par match, copiée une fois par résultat.
  // Nouveau format (marches_v1) : lignes « match », « carte » (1 à 3) et « carte_quelconque ».
  function grouperPrevisions(liste) {
    const ordre = [], par = {};
    liste.forEach((p, i) => {
      const k = String(p.id_saisie || ("?" + i));
      if (!par[k]) { par[k] = []; ordre.push(k); }
      par[k].push(p);
    });
    return ordre.map((k) => {
      const rows = par[k];
      const nouveau = rows.some((p) => aVal(p.version_contrat));
      const g = { id: k, rows, nouveau };
      g.match = rows.find((p) => p.type_prevision === "match") || null;
      g.quelconque = rows.find((p) => p.type_prevision === "carte_quelconque") || (nouveau ? null : rows[0]);
      g.base = g.match || g.quelconque || rows[0];
      return g;
    });
  }

  // Cartes dans l'ordre de jeu d'après le veto : cartes choisies dans l'ordre, puis la carte restante
  function nomsCartesVeto(veto) {
    if (!Array.isArray(veto)) return [];
    const l = veto.slice().sort((a, b) => a.n - b.n);
    const noms = l.filter((v) => v.action === "picked").map((v) => v.carte);
    const reste = l.find((v) => v.action === ACTION_RESTANTE);
    if (reste) noms.push(reste.carte);
    return noms;
  }

  // Point de jauge pour le match
  function pointMatch(g) {
    if (g.match) return pointDe(g.match);
    const b = g.base;
    return pointDe({ equipe1_nom: b.equipe1_nom, equipe2_nom: b.equipe2_nom, p_equipe1: b.p_match_equipe1 });
  }

  // État du match : ligne « match » si elle existe, sinon déduit des cartes jouées (BO3 : 2 cartes gagnées)
  function etatMatch(g) {
    const b = g.base;
    if (g.match && g.match.res_statut) {
      const e = etatPrevision(g.match);
      const gag = g.match.res_gagnant;
      return { cl: e.cl, txt: e.txt, fini: e.cl === "juste" || e.cl === "rate", gagnant: gag, s1: g.match.res_score1, s2: g.match.res_score2, deduit: false };
    }
    let w1 = 0, w2 = 0;
    g.rows.forEach((p) => {
      if (Number(p.carte_no) > 0 && p.res_statut === "evalue") { if (p.res_gagnant === 1) w1++; else if (p.res_gagnant === 2) w2++; }
    });
    const bo = aVal(b.format_bo) ? Number(b.format_bo) : 3;
    const besoin = Math.floor(bo / 2) + 1;
    if (w1 >= besoin || w2 >= besoin) {
      const gag = w1 > w2 ? 1 : 2;
      const pm = Number(b.p_match_equipe1);
      if (!isNaN(pm) && aVal(b.p_match_equipe1)) {
        const fav = pm >= 0.5 ? 1 : 2;
        return { cl: fav === gag ? "juste" : "rate", txt: fav === gag ? "Juste" : "Raté", fini: true, gagnant: gag, s1: w1, s2: w2, deduit: true };
      }
      return { cl: "avenir", txt: "Terminé", fini: true, gagnant: gag, s1: w1, s2: w2, deduit: true };
    }
    if (w1 + w2 > 0) return { cl: "avenir", txt: "En cours", fini: false, deduit: true };
    return { cl: "avenir", txt: "À venir", fini: false, deduit: false };
  }

  // Carte d'un match : le match d'abord, les cartes dans un repli
  function carteMatchAna(g) {
    const b = g.base;
    const em = etatMatch(g);
    const boite = el("div", "carte carte-match");
    const haut = el("button", "carte-prev-haut");
    const tete = el("div", "prev-tete");
    tete.appendChild(el("strong", null, (b.equipe1_nom || "?") + " – " + (b.equipe2_nom || "?")));
    if (estEssai(b)) tete.appendChild(el("span", "puce peu", "Essai"));
    tete.appendChild(el("span", "puce " + em.cl, em.txt));
    haut.appendChild(tete);
    haut.appendChild(el("p", "discret petit", sousTitrePrevision(b)));
    const f = pointMatch(g);
    haut.appendChild(el("p", "petit", "Victoire du match"));
    if (aVal(f.p)) {
      haut.appendChild(jauge(f));
      let t = (f.nom || "?") + " favorite : " + fmtPct(f.p);
      if (aVal(f.bas) && aVal(f.haut)) t += " (entre " + fmtPct(f.bas) + " et " + fmtPct(f.haut) + ")";
      haut.appendChild(el("p", null, t));
    } else {
      haut.appendChild(el("p", "discret", "Probabilité du match : —"));
    }
    if (em.fini && em.gagnant) {
      const gn = em.gagnant === 1 ? b.equipe1_nom : b.equipe2_nom;
      haut.appendChild(el("p", "petit", "Gagnant : " + (gn || "—") + (aVal(em.s1) ? " · " + em.s1 + "–" + em.s2 : "")));
      if (em.deduit) haut.appendChild(el("p", "discret petit", "Résultat du match déduit des cartes jouées (calcul de l'appli). Le chiffre officiel est celui de la synthèse de l'analyse."));
    }
    const pied = el("div", "prev-pied");
    if (b.drapeau_peu_vue) pied.appendChild(el("span", "puce peu", "Équipe peu vue" + (aVal(b.equipe_peu_vue) ? " : " + b.equipe_peu_vue : "")));
    pied.appendChild(el("span", "discret petit", aVal(b.version_reglages) ? b.version_reglages : "version —"));
    haut.appendChild(pied);
    haut.addEventListener("click", () => ouvrirPrevision(g.match || Object.assign({}, b, { carte_no: 0 })));
    boite.appendChild(haut);

    const det = document.createElement("details");
    det.className = "detail-cartes";
    if (anaFiltre === "carte") det.open = true;
    const sm = document.createElement("summary");
    sm.textContent = "Détail par carte";
    det.appendChild(sm);
    if (!g.nouveau) det.appendChild(el("p", "discret petit", "Même prévision pour toutes les cartes tant que le veto n'est pas utilisé."));
    const bo = aVal(b.format_bo) ? Math.max(1, Number(b.format_bo)) : 3;
    const parNo = {};
    g.rows.forEach((p) => { if (Number(p.carte_no) > 0 && (!g.nouveau || p.type_prevision === "carte")) parNo[p.carte_no] = p; });
    for (let n = 1; n <= bo; n++) {
      const p = parNo[n] || null;
      const nonJouee = (p && p.res_statut === "non_evaluee") || (!p && em.fini);
      const fc = g.nouveau ? (p ? pointDe(p) : null) : pointDe(b);
      const l = el("div", "ligne-carte" + (nonJouee ? " grise" : ""));
      const nomsVeto = nomsCartesVeto(anaVetos[String(b.hltv_id || "")]);
      const nomC = (p && aVal(p.res_carte)) ? p.res_carte : nomsVeto[n - 1];
      l.appendChild(el("strong", null, "Carte " + n + (nomC ? " · " + nomCarte(nomC) : "")));
      if (nonJouee) {
        l.appendChild(el("p", "petit", "Non jouée. Exclue des calculs."));
      } else {
        if (fc && aVal(fc.p)) l.appendChild(el("p", "petit", (fc.nom || "?") + " favorite : " + fmtPct(fc.p)));
        else l.appendChild(el("p", "discret petit", "Prévision de cette carte : —"));
        // v2.30 : condition et chance d'exister seulement quand la carte n'est pas toujours jouée (carte 3)
        if (p && aVal(p.p_existe) && Number(p.p_existe) < 1) {
          if (aVal(p.condition_marche)) l.appendChild(el("p", "discret petit", "Condition : " + String(p.condition_marche).replace(/^./, (c) => c.toUpperCase())));
          l.appendChild(el("p", "discret petit", "Chance qu'elle soit jouée : " + fmtPct(p.p_existe)));
        }
        if (p && p.res_statut === "evalue") {
          const gn = p.res_gagnant === 1 ? p.equipe1_nom : p.res_gagnant === 2 ? p.equipe2_nom : null;
          l.appendChild(el("p", "petit", "Gagnant : " + (gn || "—") + (aVal(p.res_score1) ? " · " + p.res_score1 + "–" + p.res_score2 : "")));
        } else if (!em.fini) {
          l.appendChild(el("p", "discret petit", "À venir"));
        }
      }
      det.appendChild(l);
    }
    if (g.nouveau && g.quelconque) {
      const fq = pointDe(g.quelconque);
      const l = el("div", "ligne-carte");
      l.appendChild(el("strong", null, "Une carte quelconque (repère)"));
      l.appendChild(el("p", "discret petit", aVal(fq.p) ? (fq.nom || "?") + " favorite : " + fmtPct(fq.p) + ". Simple repère, pas un pari." : "—"));
      det.appendChild(l);
    }
    boite.appendChild(det);
    return boite;
  }

  function cartePrevision(p) {
    const b = el("button", "carte carte-prev");
    const e = etatPrevision(p);
    const f = anaFiltre === "match"
      ? pointDe({ equipe1_nom: p.equipe1_nom, equipe2_nom: p.equipe2_nom, p_equipe1: p.p_match_equipe1 })
      : pointDe(p);
    const tete = el("div", "prev-tete");
    tete.appendChild(el("strong", null, titrePrevision(p)));
    if (estEssai(p)) tete.appendChild(el("span", "puce peu", "Essai"));
    tete.appendChild(el("span", "puce " + e.cl, e.txt));
    b.appendChild(tete);
    b.appendChild(el("p", "discret petit", sousTitrePrevision(p)));
    if (aVal(f.p)) {
      b.appendChild(jauge(f));
      let t = (f.nom || "?") + " favorite : " + fmtPct(f.p);
      if (aVal(f.bas) && aVal(f.haut)) t += " (entre " + fmtPct(f.bas) + " et " + fmtPct(f.haut) + ")";
      b.appendChild(el("p", anaFiltre === "match" ? "grise" : null, t));
      const ec = ligneEcart(f);
      if (ec && anaFiltre !== "match") b.appendChild(el("p", "discret petit", ec));
    } else {
      b.appendChild(el("p", "discret", "Probabilité : —"));
    }
    if (p.res_statut === "evalue") {
      const g = p.res_gagnant === 1 ? p.equipe1_nom : p.res_gagnant === 2 ? p.equipe2_nom : null;
      b.appendChild(el("p", "petit", "Gagnant : " + (g || "—") + (aVal(p.res_score1) ? " · " + p.res_score1 + "–" + p.res_score2 : "")));
    } else if (p.res_statut === "non_evaluee") {
      b.appendChild(el("p", "discret petit", "Carte non jouée" + (aVal(p.res_raison) ? " : " + p.res_raison : "") + ". Exclue de tous les calculs."));
    }
    const pied = el("div", "prev-pied");
    if (p.drapeau_peu_vue) pied.appendChild(el("span", "puce peu", "Équipe peu vue" + (aVal(p.equipe_peu_vue) ? " : " + p.equipe_peu_vue : "")));
    pied.appendChild(el("span", "discret petit", aVal(p.version_reglages) ? p.version_reglages : "version —"));
    b.appendChild(pied);
    b.addEventListener("click", () => ouvrirPrevision(p));
    return b;
  }

  function ouvrirPrevision(p) {
    ficheDirectId = null;
    $("fiche-titre").textContent = titrePrevision(p);
    $("fiche-sous").textContent = "Pourquoi cette prévision ?";
    vider($("fiche-badges"));
    const zone = $("fiche-detail");
    vider(zone);
    const f = pointDe(p);
    const bloc = (titre, lignes) => {
      const c = el("div", "carte");
      c.appendChild(el("strong", null, titre));
      lignes.forEach((t) => c.appendChild(el("p", "petit", t)));
      zone.appendChild(c);
    };
    const un = Number(p.p_equipe1) >= 0.5;
    const eq = (n) => p["equipe" + n + "_nom"] || "?";
    let force = "Notes de force : " + eq(1) + " " + fmtNb(p.note1, 0) + " contre " + eq(2) + " " + fmtNb(p.note2, 0);
    if (aVal(p.force_tranche)) force += " (" + (LIB_FORCE[p.force_tranche] || String(p.force_tranche).replace(/_/g, " ")) + ")";
    bloc("Force", [force + "."]);
    bloc("Solidité", [
      eq(1) + " : " + fmtNb(p.nb_cartes_1, 0) + " cartes vues, dernière le " + (aVal(p.derniere_carte_1) ? new Date(p.derniere_carte_1).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) : "—"),
      eq(2) + " : " + fmtNb(p.nb_cartes_2, 0) + " cartes vues, dernière le " + (aVal(p.derniere_carte_2) ? new Date(p.derniere_carte_2).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) : "—")
    ].concat(p.drapeau_peu_vue ? ["Équipe peu vue : prévision comptée à part, hors calibration principale."] : []));
    bloc("Contexte", [[aVal(p.tournoi) ? p.tournoi : null, aVal(p.format_bo) ? "BO" + p.format_bo : null, aVal(p.tier) ? libTier(p.tier) : null, p.debut_aff ? (p.debut_retenu_utc ? "début retenu " : "début annoncé ") + heurePar(p.debut_aff) : null].filter(Boolean).join(" · ") || "—"]);
    const prob = [(f.nom || "?") + " : " + fmtPct(f.p) + (aVal(f.bas) ? " (entre " + fmtPct(f.bas) + " et " + fmtPct(f.haut) + ")" : "")];
    const ec = ligneEcart(f);
    prob.push(ec || "Base sans condition : —");
    if (aVal(p.tranche)) prob.push("Tranche : " + p.tranche);
    bloc("Probabilité", prob);
    bloc("Version et preuve", [
      "Réglages : " + (aVal(p.version_reglages) ? p.version_reglages : "—") + (aVal(p.version_date) ? " (" + new Date(p.version_date).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) + ")" : ""),
      "Données jusqu'au : " + heurePar(p.donnees_jusqu_au),
      "Prévision créée le : " + heurePar(p.cree_le),
      "Empreinte du fichier (SHA-256) : " + (aVal(p.sha256_fichier) ? p.sha256_fichier : "—"),
      "Fichier : " + (aVal(p.nom_fichier) ? p.nom_fichier : "—")
    ]);
    $("fiche").classList.add("sans-bientot");
    $("fiche").classList.remove("cache");
  }

  /* ---------- écran Matchs ---------- */
  const SOURCES_STATUT = { bo3: "BO3GG", hltv: "HLTV", oddspapi: "ODDSPAPI", heure: "l'heure de début" };
  const LIBELLES_MATCH = { en_cours: "en cours", a_venir: "à venir", termine: "terminé", inconnu: "inconnu" };

  function jourParis(dateIso) {
    return new Date(dateIso).toLocaleDateString("en-CA", { timeZone: "Europe/Paris" }); // AAAA-MM-JJ
  }
  function ecartJours(dateIso) {
    const a = jourParis(dateIso).split("-").map(Number);
    const b = jourParis(new Date().toISOString()).split("-").map(Number);
    return Math.round((Date.UTC(a[0], a[1] - 1, a[2]) - Date.UTC(b[0], b[1] - 1, b[2])) / 86400000);
  }
  function heureAvecJour(dateIso) {
    if (!dateIso) return "—";
    const e = ecartJours(dateIso), h = heureSeule(dateIso);
    if (e === 0) return h;
    if (e === -1) return "hier " + h;
    if (e === 1) return "demain " + h;
    return new Date(dateIso).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" }) + " " + h;
  }
  function libelleJour(dateIso) {
    const e = ecartJours(dateIso);
    if (e === 0) return "Aujourd'hui";
    if (e === 1) return "Demain";
    if (e === -1) return "Hier";
    return new Date(dateIso).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", weekday: "long", day: "2-digit", month: "2-digit" });
  }

  // Rang d'un match pour le regroupement : direct / a_venir / termine / inconnu
  function categorieMatch(m, lm) {
    const etat = lm ? etatSerie(lm) : (m.statut_match === "en_cours" ? "en_jeu" : "inactif");
    if (etat === "en_jeu" || etat === "entre_cartes") return "direct";
    if (etat === "termine") return "termine";
    const st = m.statut_match || "inconnu";
    if (st === "en_cours") return "direct";
    return st; // a_venir | termine | inconnu
  }
  function liveDe(m) {
    if (!directCache || !m.hltv_match_id) return null;
    return (directCache.matchs || []).find((x) => x.hltv_match_id === m.hltv_match_id) || null;
  }
  function aDuDirect() {
    return !!(directCache && (directCache.matchs || []).some((x) => { const e = etatSerie(x); return e === "en_jeu" || e === "entre_cartes"; }));
  }

  let filtreMatchs = "jour";
  try { const f = localStorage.getItem("filtre_matchs"); if (f === "jour" || f === "tournoi" || f === "tier") filtreMatchs = f; } catch (e) { /* facultatif */ }
  let peuVues = {}; // hltv_match_id -> équipe(s) peu vue(s), d'après l'analyse
  let replayCartes = []; // résultats par carte des matchs de la fenêtre (vue app_replay_cartes)

  async function chargerMatchs() {
    const [jour] = await Promise.all([
      sb.from("app_matchs").select("*").order("start_time", { ascending: true }),
      chargerDonneesDirect()
    ]);
    if (jour.error) throw jour.error;
    matchsCache = jour.data || [];
    // Résultats carte par carte : facultatif (si la vue n'existe pas encore, la liste reste correcte)
    replayCartes = [];
    try {
      const ids = matchsCache.map((m) => m.hltv_match_id).filter(Boolean);
      if (ids.length) {
        const rc = await sb.from("app_replay_cartes").select("*").in("hltv_match_id", ids).order("carte_no", { ascending: true });
        if (!rc.error) replayCartes = rc.data || [];
      }
    } catch (e) { replayCartes = []; }
    // Équipes peu vues signalées par l'analyse : facultatif (vue absente = aucune pastille)
    peuVues = {};
    try {
      const ids2 = matchsCache.map((m) => m.hltv_match_id).filter(Boolean).map(String);
      if (ids2.length) {
        const pv = await sb.from("app_analyse_previsions").select("hltv_match_id,id_saisie,drapeau_peu_vue,equipe_peu_vue")
          .or("hltv_match_id.in.(" + ids2.join(",") + "),id_saisie.in.(" + ids2.map((i) => "hltv_" + i).concat(ids2.map((i) => "essai_hltv_" + i)).join(",") + ")").eq("drapeau_peu_vue", true);
        if (!pv.error) (pv.data || []).forEach((x) => { const k = idHltvPrevision(x); if (k) peuVues[k] = x.equipe_peu_vue || ""; });
      }
    } catch (e) { peuVues = {}; }
    dessinerMatchs();
  }

  function dessinerFiltresMatchs() {
    const f = $("filtres-matchs");
    vider(f);
    [["jour", "Par jour"], ["tournoi", "Par tournoi"], ["tier", "Par tier"]].forEach(([id, nom]) => {
      const b = el("button", "filtre" + (filtreMatchs === id ? " actif" : ""), nom);
      b.type = "button";
      b.addEventListener("click", () => {
        filtreMatchs = id;
        try { localStorage.setItem("filtre_matchs", id); } catch (e) { /* facultatif */ }
        dessinerMatchs();
      });
      f.appendChild(b);
    });
  }

  function groupesMatchs(items) {
    // items : { m, lm } hors direct. Retourne [{ titre, items }]
    const carte = {};
    const ordre = [];
    const ajouter = (cle, titre, it) => {
      if (!carte[cle]) { carte[cle] = { titre, items: [] }; ordre.push(cle); }
      carte[cle].items.push(it);
    };
    items.forEach((it) => {
      const m = it.m;
      if (filtreMatchs === "jour") ajouter(jourParis(m.start_time), libelleJour(m.start_time), it);
      else if (filtreMatchs === "tournoi") ajouter(m.league || "ligue inconnue", m.league || "Ligue inconnue", it);
      else ajouter(m.tier ? String(m.tier).toLowerCase() : "zz", m.tier ? "Tier " + String(m.tier).toUpperCase() : "Sans tier", it);
    });
    const groupes = ordre.map((k) => ({ cle: k, titre: carte[k].titre, items: carte[k].items }));
    const t = (it) => new Date(it.m.start_time).getTime();
    if (filtreMatchs === "jour") {
      const auj = jourParis(new Date().toISOString());
      // aujourd'hui, puis les jours à venir, puis les jours passés (le plus récent d'abord)
      groupes.sort((x, y) => {
        const fx = x.cle >= auj, fy = y.cle >= auj;
        if (fx !== fy) return fx ? -1 : 1;
        return fx ? x.cle.localeCompare(y.cle) : y.cle.localeCompare(x.cle);
      });
      groupes.forEach((g) => g.items.sort((a, b) => t(a) - t(b)));
    } else {
      groupes.forEach((g) => {
        const venir = g.items.filter((it) => it.m.statut_match !== "termine").sort((a, b) => t(a) - t(b));
        const fini = g.items.filter((it) => it.m.statut_match === "termine").sort((a, b) => t(b) - t(a));
        g.items = venir.concat(fini);
        g.cleTri = venir.length ? t(venir[0]) : Infinity;
        g.cleFin = fini.length ? t(fini[0]) : 0;
      });
      if (filtreMatchs === "tier") { const rang = (c) => { const i = ["s", "a", "b", "zz"].indexOf(c); return i < 0 ? 9 : i; }; groupes.sort((x, y) => rang(x.cle) - rang(y.cle)); }
      else groupes.sort((x, y) => (x.cleTri !== y.cleTri) ? (x.cleTri < y.cleTri ? -1 : 1) : y.cleFin - x.cleFin);
    }
    return groupes;
  }

  function dessinerMatchs() {
    dessinerFiltresMatchs();
    const liste = $("liste-matchs");
    vider(liste);
    if (matchsCache.length === 0) {
      liste.appendChild(el("div", "carte discret", "Aucun match entre hier et après-demain."));
    }
    const direct = [], autres = [], inconnu = [];
    matchsCache.forEach((m) => {
      const lm = liveDe(m);
      const cat = categorieMatch(m, lm);
      if (cat === "direct") direct.push({ m, lm });
      else if (cat === "inconnu") inconnu.push({ m, lm });
      else autres.push({ m, lm });
    });
    direct.sort((x, y) => String((y.lm && y.lm.dernier_round_le) || "").localeCompare(String((x.lm && x.lm.dernier_round_le) || "")));

    // 1. En direct : toujours en premier, quel que soit le filtre
    const secD = section("m-direct", "En direct", "live", direct.length, { sansPastille: true, pliable: false });
    liste.appendChild(secD.racine);
    if (!direct.length) secD.corps.appendChild(el("p", "discret petit", "Aucun match en direct pour le moment."));
    direct.forEach(({ m, lm }) => secD.corps.appendChild(lm ? carteDirect(lm) : carteMatch(m)));

    // 2. Le reste, regroupé selon le filtre ; les petits tournois (tier B) sont rangés à part, repliés
    const estB = (it) => String(it.m.tier || "").toLowerCase() === "b";
    if (filtreMatchs === "tier") {
      groupesMatchs(autres).forEach((g) => {
        const s = section("m-tier-" + g.cle, g.titre, "tier-" + (g.cle === "zz" ? "x" : g.cle), g.items.length, { sansPastille: true, pliable: true, ferme: g.cle === "b" });
        g.items.forEach(({ m }) => s.corps.appendChild(carteMatch(m)));
        liste.appendChild(s.racine);
      });
    } else {
      const hauts = autres.filter((it) => !estB(it)), bas = autres.filter(estB);
      groupesMatchs(hauts).forEach((g) => {
        const s = section("m-" + filtreMatchs + "-" + g.cle, g.titre, "groupe", g.items.length, { sansPastille: true, pliable: true });
        g.items.forEach(({ m }) => s.corps.appendChild(carteMatch(m)));
        liste.appendChild(s.racine);
      });
      if (bas.length) {
        const sb2 = section("m-tierb", "Tier B : petits tournois", "tier-b", bas.length, { sansPastille: true, pliable: true, ferme: true });
        sb2.corps.appendChild(el("p", "discret petit", "Les matchs de tier B sont rangés ici pour alléger la liste. Touche le titre pour les déplier."));
        groupesMatchs(bas).forEach((g) => {
          sb2.corps.appendChild(el("h3", "groupe-titre", g.titre + " (" + g.items.length + ")"));
          g.items.forEach(({ m }) => sb2.corps.appendChild(carteMatch(m)));
        });
        liste.appendChild(sb2.racine);
      }
    }

    // 3. Sans confirmation (replié)
    if (inconnu.length) {
      const d = el("details", "carte");
      d.appendChild(el("summary", null, "Sans confirmation (" + inconnu.length + ")"));
      d.appendChild(el("p", "discret petit", "Heure de début passée, mais aucune source ne confirme que le match a eu lieu (pas de rounds HLTV, pas de résultat BO3GG ni ODDSPAPI)."));
      inconnu.forEach(({ m }) => d.appendChild(carteMatch(m)));
      liste.appendChild(d);
    }
  }

  function boDe(m) {
    const se = m.hltv_match_id ? serieDe(m) : null;
    return se && se.bo ? Number(se.bo) : null;
  }

  function carteMatch(m) {
    const bouton = el("button", "match tier-" + (m.tier ? String(m.tier).toLowerCase() : "x"));
    bouton.type = "button";
    const fini = m.statut_match === "termine";
    const haut = el("div", "ligne-haut");
    const eq = el("span", "equipes");
    if (fini && m.score1 !== null && m.score1 !== undefined && m.score2 !== null && m.score2 !== undefined) {
      eq.appendChild(el("span", "eq-a" + (m.score1 > m.score2 ? " gagne" : ""), m.team1 || "?"));
      eq.appendChild(el("span", "score-res", " " + m.score1 + " – " + m.score2 + " "));
      eq.appendChild(el("span", "eq-b" + (m.score2 > m.score1 ? " gagne" : ""), m.team2 || "?"));
    } else eq.textContent = (m.team1 || "?") + "  –  " + (m.team2 || "?");
    haut.appendChild(eq);
    const lib = { termine: "Terminé", a_venir: "À venir", en_cours: "● En cours", inconnu: "Sans confirmation" }[m.statut_match || "inconnu"] || "";
    haut.appendChild(el("span", "badge" + (m.statut_match === "en_cours" ? " live" : ""), lib));
    bouton.appendChild(haut);
    const bo = boDe(m);
    const meta = [m.league || "ligue inconnue", heureAvecJour(m.start_time)];
    if (bo) meta.push("BO" + bo);
    if (m.tier) meta.push("Tier " + String(m.tier).toUpperCase());
    bouton.appendChild(el("div", "meta-match", meta.join(" · ")));
    if (m.hltv_match_id && Object.prototype.hasOwnProperty.call(peuVues, String(m.hltv_match_id))) {
      const eqv = peuVues[String(m.hltv_match_id)];
      bouton.appendChild(el("span", "puce peu", "Équipe peu vue" + (eqv ? " : " + eqv : "")));
    }
    // Une ligne par carte jouée
    if (fini && m.hltv_match_id) {
      const cs = replayCartes.filter((c) => c.hltv_match_id === m.hltv_match_id);
      if (cs.length) {
        const z = el("div", "cartes-liste");
        cs.forEach((c) => {
          const l = el("div", "ligne-carte");
          let g = "Carte " + c.carte_no + " · " + nomCarte(c.carte);
          if (bo && bo >= 3 && Number(c.carte_no) === bo && c.finie) g += " · décisive";
          if (!c.finie) g += " · non terminée";
          l.appendChild(el("span", null, g));
          const o = orienter(m.team1, m.team2, c.equipe_ct, c.score_ct, c.equipe_t, c.score_t);
          const r = el("span", "res-carte");
          if (o) {
            r.appendChild(el("span", o.s1 > o.s2 ? "eq-a gagne" : "", String(o.s1)));
            r.appendChild(document.createTextNode(" – "));
            r.appendChild(el("span", o.s2 > o.s1 ? "eq-b gagne" : "", String(o.s2)));
          } else {
            const ga = c.score_ct > c.score_t ? c.equipe_ct : c.equipe_t;
            r.textContent = (ga || "?") + " " + Math.max(c.score_ct, c.score_t) + " – " + Math.min(c.score_ct, c.score_t);
          }
          l.appendChild(r);
          z.appendChild(l);
        });
        bouton.appendChild(z);
      }
    }
    bouton.addEventListener("click", () => ouvrirFiche(m));
    return bouton;
  }

  function badgesLiaison(m) {
    const b = el("div", "badges");
    if (m.statut_match === "en_cours") b.appendChild(el("span", "badge live", "● En cours"));
    if (m.tier) b.appendChild(el("span", "badge", "Tier " + String(m.tier).toUpperCase()));
    b.appendChild(el("span", "badge " + (m.lie_bo3 ? "ok" : "non"), m.lie_bo3 ? "BO3GG" : "BO3GG : non"));
    b.appendChild(el("span", "badge " + (m.lie_hltv ? "ok" : "non"), m.lie_hltv ? "HLTV" : "HLTV : non"));
    b.appendChild(el("span", "badge " + (m.lie_oddspapi ? "ok" : "non"), m.lie_oddspapi ? "ODDSPAPI" : "ODDSPAPI : non"));
    return b;
  }

  /* ---------- écran En direct ---------- */
  function classeFraicheur(sec, vert, orange) {
    if (sec === null || sec === undefined) return "silencieux";
    return sec <= vert ? "ok" : (sec <= orange ? "en_retard" : "silencieux");
  }
  function ageLisible(sec) {
    if (sec === null || sec === undefined) return "—";
    sec = Math.round(Number(sec));
    if (sec < 60) return sec + " s";
    return dureeLisible(sec / 60);
  }
  function nomPeriode(p) { return Number(p) === 0 ? "Match" : "Carte " + p; }
  function pct(x) { return x === null || x === undefined ? "—" : Number(x).toFixed(1) + " %"; }
  const TYPES_VICTOIRE = { Terrorists_Win: "élimination des CT", CTs_Win: "élimination des T", Target_Bombed: "bombe explosée", Bomb_Defused: "bombe désamorcée", Target_Saved: "temps écoulé" };
  // Pool actuel de 7 cartes (vérifié sur les vetos récents). À mettre à jour si HLTV change de pool.
  const POOL_CARTES = ["Ancient", "Anubis", "Cache", "Dust2", "Inferno", "Mirage", "Nuke"];
  const VERBES_VETO = { removed: "a banni", picked: "a choisi" };
  const ACTION_RESTANTE = "left_over";

  async function chargerDonneesDirect() {
    const res = await sb.from("app_direct_match").select("*");
    if (res.error) throw res.error;
    const matchs = res.data || [];
    let rounds = [], vetos = [], series = [];
    if (matchs.length) {
      const [r, v, se] = await Promise.all([
        sb.from("app_direct_rounds").select("*").order("t", { ascending: true }),
        sb.from("app_direct_veto").select("*"),
        sb.from("app_live_serie").select("*")
      ]);
      if (r.error) throw r.error; if (v.error) throw v.error; if (se.error) throw se.error;
      rounds = r.data || []; vetos = v.data || []; series = se.data || [];
    }
    directCache = { matchs, rounds, vetos, series };
    if (ficheDirectId !== null && !$("fiche").classList.contains("cache")) {
      const m = matchs.find((x) => x.maitre_id === ficheDirectId);
      if (m) remplirDetailDirect(m);
    }
  }

  function serieDe(m) { return (directCache.series || []).find((x) => x.hltv_match_id === m.hltv_match_id) || null; }
  // État réel du match : jeu en cours / entre deux cartes / terminé
  function etatSerie(m) {
    const se = serieDe(m);
    if (se && se.serie_terminee) return "termine";
    const recent = m.age_round_s !== null && m.age_round_s !== undefined && m.age_round_s < 1800;
    if (se && se.entre_cartes && recent) return "entre_cartes";
    if (recent) return "en_jeu";
    return "inactif";
  }
  function scoreCartes(m) {
    const se = serieDe(m);
    if (!se) return null;
    const noms = [];
    [m.ct_team, m.t_team].concat(Object.keys(se.victoires || {})).forEach((n) => { if (n && noms.indexOf(n) === -1) noms.push(n); });
    noms.sort((a, b) => a.localeCompare(b));
    if (!noms.length) return null;
    return noms.map((n) => n + " " + ((se.victoires || {})[n] || 0)).join(" – ");
  }

  function victoiresOrientees(m) {
    const se = serieDe(m);
    if (!se) return null;
    let v1 = 0, v2 = 0, ok = true;
    Object.keys(se.victoires || {}).forEach((n) => {
      const r = rangEquipe(n, m.team1, m.team2);
      if (r === "a") v1 += Number(se.victoires[n]); else if (r === "b") v2 += Number(se.victoires[n]); else ok = false;
    });
    return ok ? { v1, v2, bo: se.bo } : null;
  }

  function coteEquipeEl(nom, camp, cls) {
    const s = el("span", "cote-equipe " + cls);
    s.appendChild(el("div", "nom-eq", nom || "?"));
    if (camp) s.appendChild(el("div", "camp", camp));
    return s;
  }
  // Score de la carte en cours : équipe 1 à gauche (vert), équipe 2 à droite (violet), camp actuel sous le nom
  function blocScore(m) {
    const sc = el("div", "score-live");
    const o = orienter(m.team1, m.team2, m.ct_team, m.score_ct, m.t_team, m.score_t);
    if (o) {
      sc.appendChild(coteEquipeEl(m.team1, o.camp1, "eq-a"));
      sc.appendChild(el("span", "gros-score", o.s1 + " – " + o.s2));
      sc.appendChild(coteEquipeEl(m.team2, o.camp2, "eq-b"));
    } else {
      sc.appendChild(coteEquipeEl(m.ct_team, "CT", ""));
      sc.appendChild(el("span", "gros-score", m.score_ct + " – " + m.score_t));
      sc.appendChild(coteEquipeEl(m.t_team, "T", ""));
    }
    return sc;
  }
  function texteCartesGagnees(m) {
    const vo = victoiresOrientees(m);
    if (vo) return "Cartes gagnées : " + vo.v1 + " – " + vo.v2 + (vo.bo ? "  (BO" + vo.bo + ")" : "");
    const sc2 = scoreCartes(m);
    const se = serieDe(m);
    return sc2 ? "Cartes gagnées : " + sc2 + (se && se.bo ? "  (BO" + se.bo + ")" : "") : null;
  }

  function carteDirect(m) {
    const b = el("button", "match direct");
    b.type = "button";
    const haut = el("div", "ligne-haut");
    haut.appendChild(el("span", "equipes", (m.team1 || "?") + "  –  " + (m.team2 || "?")));
    const etat = etatSerie(m);
    if (etat === "en_jeu") haut.appendChild(el("span", "badge live", "● En jeu"));
    else if (etat === "entre_cartes") haut.appendChild(el("span", "badge pause", "⏸ Entre deux cartes"));
    else if (etat === "termine") haut.appendChild(el("span", "badge", "Terminé"));
    b.appendChild(haut);
    if (m.dernier_round_fini !== null && m.dernier_round_fini !== undefined) {
      b.appendChild(blocScore(m));
      const se = serieDe(m);
      let infos = nomCarte(m.carte) + " · carte " + m.carte_no + " · round " + m.dernier_round_fini;
      if (etat === "entre_cartes") infos = "Carte " + m.carte_no + " terminée" + (se && se.prochaine_carte ? " · prochaine : " + nomCarte(se.prochaine_carte) : "");
      else if (etat === "termine") infos = "Série terminée · dernière carte : " + nomCarte(m.carte);
      b.appendChild(el("div", "discret petit centre", infos));
      const t = texteCartesGagnees(m);
      if (t) b.appendChild(el("div", "discret petit centre", t));
    } else {
      b.appendChild(el("div", "discret petit", "Pas encore de round lu."));
    }
    const f = el("div", "fraicheur");
    f.appendChild(el("span", "voyant " + classeFraicheur(m.age_round_s, 90, 300)));
    f.appendChild(el("span", "discret petit", "dernier round il y a " + ageLisible(m.age_round_s) + " (HLTV a 35–60 s de retard)"));
    b.appendChild(f);
    b.addEventListener("click", () => ouvrirDirect(m));
    return b;
  }

  function ouvrirDirect(m) {
    ficheDirectId = m.maitre_id;
    carteChoisie = null;
    $("fiche-titre").textContent = (m.team1 || "?") + " – " + (m.team2 || "?");
    $("fiche-sous").textContent = "En direct · données HLTV";
    const zb = $("fiche-badges");
    vider(zb);
    const mm = matchsCache.find((x) => x.id === m.maitre_id);
    if (mm) zb.appendChild(badgesLiaison(mm));
    remplirDetailDirect(m);
    ficheToken++;
    chargerAnalyseMatch(m, ficheToken);
    $("fiche").classList.remove("cache");
  }

  function remplirDetailDirect(m) {
    const zone = $("fiche-detail");
    vider(zone);
    const rounds = directCache.rounds.filter((r) => r.hltv_match_id === m.hltv_match_id);
    const veto = directCache.vetos.find((v) => v.hltv_match_id === m.hltv_match_id);

    // Score en grand
    const sc = el("div", "carte");
    const etat = etatSerie(m);
    const libEtat = { en_jeu: "● En jeu", entre_cartes: "⏸ Entre deux cartes", termine: "Série terminée", inactif: "Aucune activité récente" }[etat];
    const se = serieDe(m);
    sc.appendChild(el("div", "discret petit", libEtat + (se && se.bo ? " · BO" + se.bo : "")));
    if (m.dernier_round_fini !== null && m.dernier_round_fini !== undefined) {
      sc.appendChild(blocScore(m));
      sc.appendChild(el("div", "discret petit centre", nomCarte(m.carte) + " · carte " + m.carte_no + " · round " + m.dernier_round_fini + " terminé à " + heureSeule(m.dernier_round_le)));
    } else sc.appendChild(el("p", "discret petit", "Pas encore de round lu."));
    const t = texteCartesGagnees(m);
    if (t) sc.appendChild(el("div", "discret petit centre", t));
    if (etat === "entre_cartes" && se && se.prochaine_carte) sc.appendChild(el("div", "petit centre", "Prochaine carte : " + nomCarte(se.prochaine_carte)));
    zone.appendChild(sc);

    dessinerReplay(zone, {
      t1: m.team1, t2: m.team2, rounds: rounds, veto: veto && Array.isArray(veto.veto) ? veto.veto : null, live: etat === "en_jeu"
    }, () => remplirDetailDirect(m));
  }

  /* ---------- déroulé des rounds (direct et replay) ---------- */
  let carteChoisie = null;
  let ficheToken = 0;

  function gagnantRound(r) {
    if (r.winner_team) return r.winner_team;
    const s = String(r.winner_side || "").toUpperCase();
    return s === "CT" ? r.ct_team : (s === "T" ? r.t_team : null);
  }

  // Associe chaque équipe de la carte à une ligne : "a" (équipe 1, vert) ou "b" (équipe 2, violet)
  function rangsCarte(rs, t1, t2) {
    const noms = [];
    rs.forEach((r) => [r.ct_team, r.t_team, r.winner_team].forEach((n) => { if (n && noms.indexOf(n) === -1) noms.push(n); }));
    const rang = {};
    const pris = {};
    noms.forEach((n) => { const x = rangEquipe(n, t1, t2); if (x && !pris[x]) { rang[n] = x; pris[x] = true; } });
    noms.forEach((n) => {
      if (rang[n]) return;
      const x = !pris.a ? "a" : (!pris.b ? "b" : "b");
      rang[n] = x; pris[x] = true;
    });
    let nomA = t1, nomB = t2;
    noms.forEach((n) => { if (rang[n] === "a" && !memeEquipe(n, t1)) nomA = nomA || n; if (rang[n] === "b" && !memeEquipe(n, t2)) nomB = nomB || n; });
    return { rang, nomA: nomA || "Équipe 1", nomB: nomB || "Équipe 2" };
  }

  function dessinerGrille(rs, rg, vivant) {
    const dernier = rs.length ? Number(rs[rs.length - 1].round_no) : 0;
    const cols = Math.max(24, dernier);
    const wrap = el("div", "grille-rounds");
    const leg = el("div", "leg-rounds");
    leg.appendChild(el("span", "leg-cote ct", "■ Côté CT"));
    leg.appendChild(el("span", "leg-cote t", "■ Côté T"));
    wrap.appendChild(leg);
    const g = el("div", "grille");
    g.style.gridTemplateColumns = "repeat(" + cols + ", 1fr)";
    const parNo = {};
    rs.forEach((r) => { parNo[r.round_no] = r; });
    [["a", rg.nomA], ["b", rg.nomB]].forEach(([ligne, nom]) => {
      g.appendChild(el("div", "nom-ligne", nom));
      for (let i = 1; i <= cols; i++) {
        const r = parNo[i];
        let cl = "cell";
        let txt = "";
        if (!r) cl += " futur";
        else {
          const w = rg.rang[gagnantRound(r)];
          if (w === ligne) {
            const cote = r.winner_side ? (String(r.winner_side).toUpperCase() === "CT" ? "ct" : "t") : (r.ct_team && r.ct_team === gagnantRound(r) ? "ct" : "t");
            cl += " " + cote;
            if (r.pistol) txt = "P";
            if (vivant && i === dernier) cl += " cur";
          } else cl += " vide";
        }
        if (i === 13) cl += " mt";
        g.appendChild(el("div", cl, txt));
      }
    });
    for (let i = 1; i <= cols; i++) {
      const n = el("div", "num" + (i === 13 ? " mt" : ""), (cols <= 24 || i % 3 === 0 || i === 1) ? String(i) : "");
      g.appendChild(n);
    }
    wrap.appendChild(g);
    const r1 = rs[0];
    if (r1) {
      const ctNom = rg.rang[r1.ct_team] === "a" ? rg.nomA : rg.nomB;
      const tNom = rg.rang[r1.ct_team] === "a" ? rg.nomB : rg.nomA;
      const mi = el("div", "mi");
      mi.appendChild(el("span", null, "1re mi-temps · " + ctNom + " CT, " + tNom + " T"));
      mi.appendChild(el("span", null, cols > 24 ? "2e · côtés inversés · prolongation" : "2e · côtés inversés"));
      wrap.appendChild(mi);
    }
    return wrap;
  }

  function dessinerVeto(zone, veto) {
    const vt = el("div", "carte");
    vt.appendChild(el("strong", null, "Picks et bans"));
    const liste = Array.isArray(veto) ? veto.slice().sort((a, b) => a.n - b.n) : [];
    if (!liste.length) vt.appendChild(el("p", "discret petit", "Pas de veto lu sur HLTV."));
    liste.forEach((v) => {
      if (v.action === ACTION_RESTANTE) vt.appendChild(el("p", "petit", v.n + ". " + (v.carte || "?") + " : carte restante (décisive)"));
      else vt.appendChild(el("p", "petit", v.n + ". " + (v.equipe || "?") + " " + (VERBES_VETO[v.action] || v.action || "") + " " + (v.carte || "?")));
    });
    if (liste.length === 6 && !liste.some((v) => v.action === ACTION_RESTANTE)) {
      const vues = liste.map((v) => String(v.carte || "").toLowerCase());
      const reste = POOL_CARTES.filter((c) => vues.indexOf(c.toLowerCase()) === -1);
      const toutesConnues = vues.every((c) => POOL_CARTES.some((p) => p.toLowerCase() === c));
      if (reste.length === 1 && toutesConnues) vt.appendChild(el("p", "petit", "7. " + reste[0] + " : carte restante (décisive), déduite faute de lecture HLTV"));
    }
    zone.appendChild(vt);
  }

  // ctx = { t1, t2, rounds, veto, live }
  function dessinerReplay(zone, ctx, redessiner) {
    const parCarte = {};
    ctx.rounds.forEach((r) => { (parCarte[r.carte_no] = parCarte[r.carte_no] || []).push(r); });
    Object.keys(parCarte).forEach((k) => parCarte[k].sort((a, b) => a.round_no - b.round_no));
    const nums = Object.keys(parCarte).map(Number).sort((a, b) => a - b);
    if (!nums.length) {
      const c = el("div", "carte");
      c.appendChild(el("strong", null, "Rounds"));
      c.appendChild(el("p", "discret petit", "Aucun round enregistré."));
      zone.appendChild(c);
    } else {
      if (carteChoisie === null || !parCarte[carteChoisie]) carteChoisie = nums[nums.length - 1];
      const tabs = el("div", "carte-onglets");
      nums.forEach((n) => {
        const b = el("button", "carte-onglet" + (n === carteChoisie ? " actif" : ""));
        b.type = "button";
        b.appendChild(el("span", null, "Carte " + n));
        b.appendChild(el("small", null, nomCarte(parCarte[n][0].carte)));
        b.addEventListener("click", () => { carteChoisie = n; redessiner(); });
        tabs.appendChild(b);
      });
      zone.appendChild(tabs);

      const rs = parCarte[carteChoisie];
      const rg = rangsCarte(rs, ctx.t1, ctx.t2);
      const dern = rs[rs.length - 1];
      const sCt = Number(dern.score_ct), sT = Number(dern.score_t);
      const sA = rg.rang[dern.ct_team] === "a" ? sCt : sT;
      const sB = rg.rang[dern.ct_team] === "a" ? sT : sCt;
      const c = el("div", "carte");
      const tit = el("strong", null, "Carte " + carteChoisie + " · " + nomCarte(rs[0].carte) + " · ");
      tit.appendChild(el("span", "eq-a", String(sA)));
      tit.appendChild(document.createTextNode(" – "));
      tit.appendChild(el("span", "eq-b", String(sB)));
      c.appendChild(tit);
      c.appendChild(dessinerGrille(rs, rg, ctx.live && carteChoisie === nums[nums.length - 1]));
      zone.appendChild(c);
    }
    dessinerVeto(zone, ctx.veto);
  }

  async function chargerReplay(m, token) {
    const zone = $("fiche-detail");
    vider(zone);
    zone.appendChild(el("p", "discret petit", "Chargement du replay…"));
    let ctx = null, erreur = false;
    try {
      const [r, v] = await Promise.all([
        sb.from("app_replay_rounds").select("*").eq("hltv_match_id", m.hltv_match_id).order("carte_no", { ascending: true }).order("round_no", { ascending: true }),
        sb.from("app_replay_veto").select("*").eq("hltv_match_id", m.hltv_match_id).limit(1)
      ]);
      if (r.error) throw r.error;
      ctx = { t1: m.team1, t2: m.team2, rounds: r.data || [], veto: (!v.error && v.data && v.data[0] && Array.isArray(v.data[0].veto)) ? v.data[0].veto : null, live: false };
    } catch (e) { erreur = true; }
    if (token !== ficheToken) return; // une autre fiche a été ouverte entre-temps
    vider(zone);
    if (erreur) { zone.appendChild(el("p", "discret petit", "Replay indisponible pour l'instant.")); return; }
    const redess = () => {
      vider(zone);
      dessinerReplay(zone, ctx, redess);
    };
    redess();
  }


  /* ---------- Alertes (cloche + page) ---------- */
  const NIVEAUX = { critique: "Critique", important: "Important", info: "Info" };
  let filtreAlertes = "tous";
  let alertesCache = [];

  async function majPastille() {
    try {
      const r = await sb.from("app_notifications").select("niveau").is("lu_le", null).limit(200);
      if (r.error) return;
      const pannes = (r.data || []).filter((x) => x.niveau !== "info");
      const n = pannes.length;
      const p = $("pastille-alertes");
      p.textContent = n >= 100 ? "99+" : String(n);
      p.classList.toggle("cache", n === 0);
      p.classList.toggle("critique", pannes.some((x) => x.niveau === "critique"));
    } catch (e) { /* la cloche est facultative */ }
  }

  $("btn-alertes").addEventListener("click", () => aller("alertes"));

  async function chargerAlertes() {
    const r = await sb.from("app_notifications").select("*").order("t", { ascending: false }).limit(100);
    if (r.error) throw r.error;
    alertesCache = r.data || [];
    dessinerAlertes();
  }

  function dessinerAlertes() {
    // filtres
    const f = $("filtres-alertes");
    vider(f);
    const nbInfos = alertesCache.filter((a) => a.niveau === "info" && !a.lu_le).length;
    [["tous", "Pannes"], ["critique", "Critiques"], ["important", "Importantes"], ["info", "Infos" + (nbInfos ? " (" + nbInfos + ")" : "")]].forEach(([id, nom]) => {
      const b = el("button", "filtre" + (filtreAlertes === id ? " actif" : ""), nom);
      b.type = "button";
      b.addEventListener("click", () => { filtreAlertes = id; dessinerAlertes(); });
      f.appendChild(b);
    });
    // liste
    const zone = $("liste-alertes");
    vider(zone);
    const liste = alertesCache.filter((a) => filtreAlertes === "tous" ? a.niveau !== "info" : a.niveau === filtreAlertes);
    if (!liste.length) {
      zone.appendChild(el("p", "discret", alertesCache.length ? "Aucune alerte dans ce filtre." : "Aucune alerte pour le moment."));
      return;
    }
    liste.forEach((a) => {
      const carte = el("button", "alerte niv-" + a.niveau + (a.lu_le ? "" : " nonlue") + (a.resolu_le ? " resolue" : ""));
      carte.type = "button";
      const t = el("div", "alerte-titre");
      if (!a.lu_le) t.appendChild(el("span", "point-nonlu"));
      t.appendChild(document.createTextNode(a.titre));
      carte.appendChild(t);
      if (a.corps) carte.appendChild(el("div", "alerte-corps", a.corps));
      const m = el("div", "alerte-meta");
      m.appendChild(el("span", null, heureAvecJour(a.t) + (a.source ? " · " + a.source : "")));
      carte.appendChild(m);
      const b = el("div", "badges");
      b.appendChild(el("span", "badge niv-" + a.niveau, NIVEAUX[a.niveau] || a.niveau));
      if (a.resolu_le) b.appendChild(el("span", "badge ok", "résolue à " + heureSeule(a.resolu_le)));
      if (a.repetitions > 0) b.appendChild(el("span", "badge", "répétée " + a.repetitions + " fois"));
      carte.appendChild(b);
      if (/tournois_sans_tier/.test((a.cle || "") + " " + (a.source || "")) || /sans tier/i.test(a.titre || "")) {
        const lien = el("span", "lien-tiers", "Choisir les tiers ›");
        lien.setAttribute("role", "button");
        lien.addEventListener("click", (ev) => { ev.stopPropagation(); aller("collecte"); });
        carte.appendChild(lien);
      }
      carte.addEventListener("click", async () => {
        if (a.lu_le) return;
        const r = await sb.from("app_notifications").update({ lu_le: new Date().toISOString() }).eq("id", a.id);
        if (!r.error) { await chargerAlertes(); majPastille(); }
      });
      zone.appendChild(carte);
    });
  }

  $("btn-tout-lu").addEventListener("click", async () => {
    const r = await sb.from("app_notifications").update({ lu_le: new Date().toISOString() }).is("lu_le", null);
    if (!r.error) { await chargerAlertes(); majPastille(); }
  });



  /* ---------- Réglage des notifications ---------- */
  const GROUPES_NOTIF = [["critique", "Critiques"], ["important", "Importantes"], ["info", "Infos"]];
  const MODES_NOTIF = [["auto", "Auto"], ["push", "Push"], ["lecture", "Lecture"]];
  let reglageNotifCache = [];
  // Alertes de sources abandonnées (PS3838 fermé le 14/10) : on ne les affiche plus
  const FAMILLES_MORTES = /^(ps3838_|lecteur_|bulletin_)/;

  $("btn-reglage-notif").addEventListener("click", () => aller("notif"));
  $("btn-notif-retour").addEventListener("click", () => aller("alertes"));

  function enPush(r) {
    if (r.protege) return true;
    if (r.mode === "push") return true;
    if (r.mode === "lecture") return false;
    return r.niveau_defaut === "critique" || r.niveau_defaut === "important"; // auto
  }

  async function chargerReglageNotif() {
    const r = await sb.from("notif_reglages").select("*").order("libelle", { ascending: true });
    if (r.error) throw r.error;
    reglageNotifCache = (r.data || []).filter((x) => !FAMILLES_MORTES.test(x.famille));
    dessinerReglageNotif();
  }

  function dessinerReglageNotif() {
    const zone = $("liste-notif");
    vider(zone);
    GROUPES_NOTIF.forEach(([niveau, titre]) => {
      const lignes = reglageNotifCache.filter((x) => x.niveau_defaut === niveau);
      if (!lignes.length) return;
      zone.appendChild(el("h3", "groupe-titre", titre + " (" + lignes.length + ")"));
      lignes.forEach((x) => zone.appendChild(ligneNotif(x)));
    });
    if (!reglageNotifCache.length) zone.appendChild(el("p", "discret", "Aucun type d'alerte enregistré."));
  }

  function ligneNotif(x) {
    const carte = el("div", "carte reglage-notif");
    carte.appendChild(el("div", "nom-notif", x.libelle || x.famille));
    const push = enPush(x);
    carte.appendChild(el("div", "etat-notif " + (push ? "push" : "lecture"),
      push ? "🔔 En push sur l'iPhone" : "📋 Dans la liste seulement"));
    if (x.protege) {
      const l = el("label", "verrou");
      const cb = document.createElement("input");
      cb.type = "checkbox"; cb.checked = true; cb.disabled = true;
      l.appendChild(cb);
      l.appendChild(el("span", null, "🔒 Toujours en push (alerte de panne)"));
      carte.appendChild(l);
      return carte;
    }
    const seg = el("div", "segment");
    MODES_NOTIF.forEach(([id, nom]) => {
      const b = el("button", id === x.mode ? "actif" : "", nom);
      b.type = "button";
      b.addEventListener("click", () => changerModeNotif(x, id));
      seg.appendChild(b);
    });
    carte.appendChild(seg);
    return carte;
  }

  async function changerModeNotif(x, mode) {
    if (x.protege || x.mode === mode) return;
    const msg = $("msg-notif");
    msg.textContent = "";
    const r = await sb.from("notif_reglages").update({ mode: mode, maj_le: new Date().toISOString() }).eq("famille", x.famille);
    if (r.error) { msg.textContent = "Échec de l'enregistrement : " + r.error.message; return; }
    try { await chargerReglageNotif(); } catch (e) { msg.textContent = "Enregistré, mais impossible de relire la liste."; }
  }

  /* ---------- Notifications push (cet appareil) ---------- */
  function pushPris() { return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window; }
  function iosNonInstallee() {
    return /iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone &&
      !(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  }
  function cleVersOctets(b64) {
    const pad = "=".repeat((4 - (b64.length % 4)) % 4);
    const brut = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(brut.length);
    for (let i = 0; i < brut.length; i++) out[i] = brut.charCodeAt(i);
    return out;
  }
  async function monAbonnement() {
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }

  async function majEtatPush() {
    const texte = $("texte-push");
    const bA = $("btn-push-activer"), bT = $("btn-push-test"), bD = $("btn-push-desactiver");
    [bA, bT, bD].forEach((b) => b.classList.add("cache"));
    try {
      if (!pushPris()) {
        texte.textContent = iosNonInstallee()
          ? "Ouvre l'appli depuis son icône de l'écran d'accueil pour pouvoir activer les notifications."
          : "Ce navigateur ne gère pas les notifications.";
        return;
      }
      if (Notification.permission === "denied") {
        texte.textContent = "Notifications bloquées. Réactive-les dans Réglages de l'iPhone > Notifications > Sy(m)phon-e.";
        return;
      }
      const sub = await monAbonnement();
      if (sub && Notification.permission === "granted") {
        texte.textContent = "Activées sur cet appareil.";
        bT.classList.remove("cache"); bD.classList.remove("cache");
      } else {
        texte.textContent = "Désactivées sur cet appareil.";
        bA.classList.remove("cache");
      }
    } catch (e) { texte.textContent = "État des notifications indisponible."; }
  }

  $("btn-push-activer").addEventListener("click", async () => {
    const msg = $("msg-push");
    msg.textContent = "";
    try {
      const perm = await Notification.requestPermission(); // doit rester le premier appel (geste de l'utilisateur)
      if (perm !== "granted") { msg.textContent = "Autorisation refusée."; await majEtatPush(); return; }
      const r = await sb.functions.invoke("envoyer-push", { body: { action: "cle" } });
      if (r.error || !r.data || !r.data.publicKey) throw new Error("clé d'envoi indisponible");
      const reg = await navigator.serviceWorker.ready;
      const ancien = await reg.pushManager.getSubscription();
      if (ancien) await ancien.unsubscribe();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: cleVersOctets(r.data.publicKey) });
      const j = sub.toJSON();
      const ins = await sb.from("app_push_abonnements").upsert(
        { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, agent: navigator.userAgent.slice(0, 200) },
        { onConflict: "endpoint" });
      if (ins.error) throw ins.error;
      msg.textContent = "";
    } catch (err) { msg.textContent = "Échec : " + (err.message || err); }
    await majEtatPush();
  });

  $("btn-push-desactiver").addEventListener("click", async () => {
    const msg = $("msg-push");
    msg.textContent = "";
    try {
      const sub = await monAbonnement();
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe();
        await sb.from("app_push_abonnements").delete().eq("endpoint", endpoint);
      }
    } catch (err) { msg.textContent = "Échec : " + (err.message || err); }
    await majEtatPush();
  });

  $("btn-push-test").addEventListener("click", async () => {
    const msg = $("msg-push");
    msg.textContent = "";
    const r = await sb.rpc("notifier", {
      p_niveau: "important", p_source: "appli", p_cle: "test_push_" + Date.now(),
      p_titre: "Test de notification", p_corps: "Si tu lis ceci sur ton iPhone, les notifications marchent.", p_delai_min: 0
    });
    msg.textContent = r.error ? "Échec de l'envoi du test : " + r.error.message : "Test envoyé : la notification arrive dans quelques secondes.";
    majPastille();
  });

  /* ---------- écran Réglages ---------- */
  const MODES = [
    { id: "lecture_seule", nom: "Lecture seule", desc: "Le robot observe et ne place aucun pari." },
    { id: "fictif", nom: "Paris fictifs", desc: "Le robot note des paris pour de faux, avec le capital fictif." },
    { id: "reel", nom: "Réel", desc: "Argent réel chez le bookmaker choisi. Demande ta confirmation." }
  ];
  const LIBELLES_CHAMP = { mode: "Mode", mise_max_pari: "Mise max par pari", mise_max_jour: "Mise max par jour",
    perte_max_jour: "Perte max par jour", arret_urgence: "Arrêt d'urgence" };
  let reglages = null;
  let gardeFousModifies = false;

  function nomMode(id) { const m = MODES.find((x) => x.id === id); return m ? m.nom : id; }
  function valeurJournal(champ, v) {
    if (v === null || v === undefined) return "—";
    if (champ === "mode") return nomMode(v);
    if (champ === "arret_urgence") return v === "true" ? "activé" : "levé";
    return Number(v).toString().replace(".", ",") + " €";
  }
  function lireMontant(texte) {
    const t = String(texte).trim().replace(",", ".");
    if (t === "" || !/^\d+(\.\d{1,2})?$/.test(t)) return null;
    return Number(t);
  }
  function aucunChampActif() {
    const a = document.activeElement;
    return !a || !$("form-garde-fous").contains(a);
  }

  // Fenêtre de confirmation. motAttendu (facultatif) : l'utilisateur doit le taper.
  function confirmer(titre, texte, motAttendu, libelleOui) {
    return new Promise((resolve) => {
      $("confirm-titre").textContent = titre;
      $("confirm-texte").textContent = texte;
      $("confirm-msg").textContent = "";
      $("confirm-oui").textContent = libelleOui || "Confirmer";
      const champ = $("confirm-champ");
      champ.value = "";
      champ.classList.toggle("cache", !motAttendu);
      champ.placeholder = motAttendu ? "Tape " + motAttendu : "";
      $("confirm").classList.remove("cache");
      const norm = (x) => String(x).trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
      function fin(v) {
        $("confirm").classList.add("cache");
        $("confirm-oui").onclick = null; $("confirm-non").onclick = null;
        resolve(v);
      }
      $("confirm-non").onclick = () => fin(false);
      $("confirm-oui").onclick = () => {
        if (motAttendu && norm(champ.value) !== norm(motAttendu)) {
          $("confirm-msg").textContent = "Le mot ne correspond pas.";
          return;
        }
        fin(true);
      };
    });
  }

  async function chargerReglages() {
    const r = await sb.from("app_reglages").select("*").eq("id", 1).maybeSingle();
    if (r.error) throw r.error;
    if (!r.data) throw new Error("réglages introuvables");
    reglages = r.data;
    dessinerReglages();
    majEtatPush();
    const j = await sb.from("app_reglages_journal").select("*").order("t", { ascending: false }).limit(30);
    if (j.error) throw j.error;
    dessinerJournal(j.data || []);
  }

  function dessinerReglages() {
    const g = reglages;
    // Bandeau
    const b = $("bandeau-mode");
    b.className = "bandeau " + (g.arret_urgence ? "rouge" : (g.mode === "reel" ? "rouge" : (g.mode === "fictif" ? "alerte" : "ok")));
    b.textContent = g.arret_urgence ? "ARRÊT D'URGENCE ACTIF — le robot ne doit rien placer"
      : "Mode actuel : " + nomMode(g.mode);

    // Choix du mode
    const zone = $("choix-mode");
    vider(zone);
    MODES.forEach((m) => {
      const bt = el("button", m.id === "reel" ? "reel" : "");
      bt.type = "button";
      if (g.mode === m.id) bt.classList.add("actif");
      bt.appendChild(el("strong", null, m.nom + (g.mode === m.id ? "  ✓" : "")));
      bt.appendChild(el("span", "desc", m.desc));
      bt.addEventListener("click", () => changerMode(m.id));
      zone.appendChild(bt);
    });

    // Garde-fous (on ne réécrit pas les champs pendant la saisie)
    if (!gardeFousModifies && aucunChampActif()) {
      $("champ-mise-pari").value = String(Number(g.mise_max_pari)).replace(".", ",");
      $("champ-mise-jour").value = String(Number(g.mise_max_jour)).replace(".", ",");
      $("champ-perte-jour").value = String(Number(g.perte_max_jour)).replace(".", ",");
    }

    // Arrêt d'urgence
    const u = $("btn-urgence");
    u.classList.toggle("lever", !!g.arret_urgence);
    u.textContent = g.arret_urgence ? "Lever l'arrêt d'urgence" : "ARRÊT D'URGENCE";
    $("texte-urgence").textContent = g.arret_urgence
      ? "Actif depuis " + heurePar(g.modifie_le) + ". Le robot doit rester à l'arrêt tant qu'il n'est pas levé."
      : "Un appui coupe tout immédiatement, sans confirmation. Le mode et les garde-fous ne changent pas.";
  }

  function dessinerJournal(lignes) {
    const zone = $("journal-reglages");
    vider(zone);
    if (!lignes.length) { zone.appendChild(el("p", "discret petit", "Aucun changement enregistré.")); return; }
    lignes.forEach((l) => {
      const d = el("div", "ligne-journal");
      d.appendChild(el("div", null, (LIBELLES_CHAMP[l.champ] || l.champ) + " : " + valeurJournal(l.champ, l.ancienne) + " → " + valeurJournal(l.champ, l.nouvelle)));
      d.appendChild(el("div", "discret petit", heurePar(l.t)));
      zone.appendChild(d);
    });
  }

  async function enregistrer(champs) {
    const r = await sb.from("app_reglages").update(champs).eq("id", 1);
    if (r.error) throw r.error;
    await chargerReglages();
  }

  async function changerMode(id) {
    const msg = $("msg-mode");
    msg.textContent = "";
    if (!reglages || id === reglages.mode) return;
    try {
      if (id === "reel") {
        const g = reglages;
        if (g.arret_urgence) { msg.textContent = "Impossible : lève d'abord l'arrêt d'urgence."; return; }
        if (!(Number(g.mise_max_pari) > 0 && Number(g.mise_max_jour) > 0 && Number(g.perte_max_jour) > 0)) {
          msg.textContent = "Impossible : règle d'abord les trois garde-fous au-dessus de 0.";
          return;
        }
        const ok = await confirmer("Passer en mode RÉEL ?",
          "Le robot pourra engager de l'argent réel, dans la limite de " + g.mise_max_pari + " € par pari, " +
          g.mise_max_jour + " € par jour et " + g.perte_max_jour + " € de perte par jour.", "RÉEL", "Passer en réel");
        if (!ok) return;
      } else if (id === "fictif") {
        const ok = await confirmer("Passer en paris fictifs ?", "Le robot notera des paris pour de faux, avec le capital fictif. Aucun argent réel.", null, "Passer en fictif");
        if (!ok) return;
      }
      await enregistrer({ mode: id });
    } catch (err) { msg.textContent = "Échec de l'enregistrement : " + (err.message || err); }
  }

  ["champ-mise-pari", "champ-mise-jour", "champ-perte-jour"].forEach((id) =>
    $(id).addEventListener("input", () => { gardeFousModifies = true; }));

  $("form-garde-fous").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("msg-garde-fous");
    msg.textContent = "";
    const pari = lireMontant($("champ-mise-pari").value);
    const jour = lireMontant($("champ-mise-jour").value);
    const perte = lireMontant($("champ-perte-jour").value);
    if (pari === null || jour === null || perte === null) { msg.textContent = "Entre des montants valides (ex. 5 ou 12,50)."; return; }
    if (pari > jour) { msg.textContent = "La mise par pari ne peut pas dépasser la mise par jour."; return; }
    try {
      await enregistrer({ mise_max_pari: pari, mise_max_jour: jour, perte_max_jour: perte });
      gardeFousModifies = false;
      await chargerReglages();
      msg.textContent = "";
    } catch (err) { msg.textContent = "Échec de l'enregistrement : " + (err.message || err); }
  });

  $("btn-urgence").addEventListener("click", async () => {
    if (!reglages) return;
    const msg = $("msg-mode");
    msg.textContent = "";
    try {
      if (reglages.arret_urgence) {
        const ok = await confirmer("Lever l'arrêt d'urgence ?", "Le robot pourra reprendre selon le mode et les garde-fous en place (mode actuel : " + nomMode(reglages.mode) + ").", null, "Lever l'arrêt");
        if (!ok) return;
        await enregistrer({ arret_urgence: false });
      } else {
        await enregistrer({ arret_urgence: true });
      }
    } catch (err) { msg.textContent = "Échec de l'enregistrement : " + (err.message || err); }
  });

  /* ---------- fiche d'un match ---------- */
  /* ---------- prévision de l'analyse dans la fiche d'un match (v2.13) ---------- */
  async function chargerAnalyseMatch(m, token) {
    const carte = $("fiche-analyse"), corps = $("fiche-analyse-corps");
    vider(corps);
    carte.classList.add("cache");
    if (!m.hltv_match_id) return;
    try {
      const idm = String(m.hltv_match_id);
      const r = await sb.from("app_analyse_previsions").select("*").or("hltv_match_id.eq." + idm + ",id_saisie.eq.hltv_" + idm + ",id_saisie.eq.essai_hltv_" + idm);
      if (token !== ficheToken) return;
      if (r.error) return; // vue absente : la carte reste cachée
      carte.classList.remove("cache");
      let rows = r.data || [];
      if (!rows.length) { corps.appendChild(el("p", "discret petit", "Pas de prévision de l'analyse pour ce match.")); return; }
      // v2.28 : la prévision officielle prime ; sans officielle, on montre l'essai, étiqueté
      const officielles = rows.filter((x) => !estEssai(x));
      const surEssai = !officielles.length;
      if (!surEssai) rows = officielles;
      rows = rows.slice().sort((a, b) => String(b.cree_le || "").localeCompare(String(a.cree_le || "")));
      const idRetenu = rows[0].id_saisie;
      rows = rows.filter((x) => x.id_saisie === idRetenu).sort((a, b) => Number(a.carte_no) - Number(b.carte_no));
      const p = rows[0];
      const f = pointDe(p);
      if (surEssai) corps.appendChild(el("p", "petit", "Prévision d'essai : elle ne compte pas dans les chiffres de l'analyse."));
      if (aVal(f.p)) {
        corps.appendChild(jauge(f));
        let t = (f.nom || "?") + " favorite : " + fmtPct(f.p);
        if (aVal(f.bas) && aVal(f.haut)) t += " (entre " + fmtPct(f.bas) + " et " + fmtPct(f.haut) + ")";
        corps.appendChild(el("p", null, t));
        const ec = ligneEcart(f);
        if (ec) corps.appendChild(el("p", "discret petit", ec));
      }
      const jouees = rows.filter((x) => x.res_statut);
      jouees.forEach((x) => {
        const e = etatPrevision(x);
        const l = el("div", "ligne-kv");
        l.appendChild(el("span", null, Number(x.carte_no) > 0 ? "Carte " + x.carte_no : "Match"));
        l.appendChild(el("span", "puce " + e.cl, e.txt));
        corps.appendChild(l);
      });
      if (!jouees.length) corps.appendChild(el("p", "discret petit", "À venir : pas encore de résultat."));
      const pied = el("div", "prev-pied");
      if (p.drapeau_peu_vue) pied.appendChild(el("span", "puce peu", "Équipe peu vue" + (aVal(p.equipe_peu_vue) ? " : " + p.equipe_peu_vue : "")));
      pied.appendChild(el("span", "discret petit", aVal(p.version_reglages) ? p.version_reglages : "version —"));
      corps.appendChild(pied);
      const bt = el("button", "bouton secondaire", "Voir dans l'analyse");
      bt.type = "button";
      bt.addEventListener("click", () => { fermerFiche(); aller("analyse"); });
      corps.appendChild(bt);
    } catch (err) {
      carte.classList.add("cache");
    }
  }

  function ouvrirFiche(m) {
    $("fiche-titre").textContent = (m.team1 || "?") + " – " + (m.team2 || "?");
    $("fiche-sous").textContent = (m.league || "ligue inconnue") + " · " + heurePar(m.start_time);
    ficheDirectId = null;
    carteChoisie = null;
    ficheToken++;
    vider($("fiche-detail"));
    const zone = $("fiche-badges");
    vider(zone);
    zone.appendChild(badgesLiaison(m));

    const lignes = el("div", "fiche-lignes");
    const statut = m.statut_match || "inconnu";
    let txt = "Statut du match : " + (LIBELLES_MATCH[statut] || statut);
    if (m.statut_source) txt += " (source " + (SOURCES_STATUT[m.statut_source] || m.statut_source) + ")";
    lignes.appendChild(el("p", "discret petit", txt));
    if (m.score1 !== null && m.score1 !== undefined && m.score2 !== null && m.score2 !== undefined) {
      const p = el("p", "score-fiche");
      p.appendChild(el("span", "eq-a" + (m.score1 > m.score2 ? " gagne" : ""), m.team1 || "?"));
      p.appendChild(el("span", "gros-score", " " + m.score1 + " – " + m.score2 + " "));
      p.appendChild(el("span", "eq-b" + (m.score2 > m.score1 ? " gagne" : ""), m.team2 || "?"));
      lignes.appendChild(p);
    }
    if (m.statut_match === "termine" && m.op_historique)
      lignes.appendChild(el("p", "discret petit", "L'historique des cotes (ODDSPAPI) est disponible pour ce match."));
    zone.appendChild(lignes);
    const lm = liveDe(m);
    if (lm && categorieMatch(m, lm) === "direct") {
      const bt = el("button", "bouton secondaire", "Voir le direct");
      bt.type = "button";
      bt.addEventListener("click", () => ouvrirDirect(lm));
      zone.appendChild(bt);
    } else if (m.hltv_match_id && m.statut_match !== "a_venir") {
      chargerReplay(m, ficheToken);
    }
    chargerAnalyseMatch(m, ficheToken);
    $("fiche").classList.remove("cache");
  }
  function fermerFiche() { ficheDirectId = null; $("fiche").classList.add("cache"); $("fiche").classList.remove("sans-bientot"); $("fiche-analyse").classList.add("cache"); }
  $("fiche-fermer").addEventListener("click", fermerFiche);
  $("fiche").addEventListener("click", (e) => { if (e.target === $("fiche")) fermerFiche(); });


  /* ---------- page « Réel » (v2.43) : alertes de pari (OBSERVATION / REEL), ARGENT RÉEL ---------- */
  const REEL_BANQUE = 250;
  const REEL_PROFILS = { safe: ["🟢 SAFE", "#3fb950"], modere: ["🟡 MODÉRÉ", "#d29922"], risque: ["🔴 RISQUÉ", "#f85149"] };
  const REEL_STATUTS = { en_attente: "À décider", pose: "Posé", pas_pose: "Pas posé", pris_en_test: "Pris en test", annulee: "Annulée", expiree: "Expirée" };
  const REEL_RAISONS = { ligne_absente_piwi: "Ligne absente chez PIWI", ligne_fermee: "Ligne fermée", cote_hors_fourchette: "Cote hors fourchette", pas_le_temps: "Pas le temps", trop_tard: "Trop tard", autre: "Autre" };
  let reelId = null, reelRows = [], reelSig = "", reelMin = null, reelNotifMode = null;

  function reelDuree(s) {
    if (s === null || s === undefined || isNaN(s)) return "—";
    const n = Math.max(0, Math.round(s)), m = Math.floor(n / 60), r = n % 60;
    return m + ":" + (r < 10 ? "0" : "") + r;
  }
  function reelNum(t) { const x = Number(String(t || "").trim().replace(",", ".")); return isFinite(x) && x > 0 ? x : null; }
  function reelProfil(p) { return REEL_PROFILS[p] || [String(p || "?"), "#8b98a7"]; }
  function reelLigneTxt(l) {
    if (aVal(l.cote_min) && aVal(l.cote_max)) return "Pose si cote entre " + fmtNb(l.cote_min, 2) + " et " + fmtNb(l.cote_max, 2);
    if (aVal(l.cote_min)) return "Parie si PIWI paie au moins " + fmtNb(l.cote_min, 2);
    return "Voir la cote";
  }
  function arreterReelMin() { if (reelMin) { clearInterval(reelMin); reelMin = null; } }

  function ouvrirReel(id) {
    reelId = id || null; reelSig = "";
    if (pageCourante === "reel") { rafraichir(); window.scrollTo(0, 0); } else aller("reel");
  }
  $("btn-reel").addEventListener("click", () => ouvrirReel(null));
  $("btn-reel-retour").addEventListener("click", () => { if (reelId) { reelId = null; reelSig = ""; rafraichir(); } else aller("fantome"); });

  async function majBoutonReel() {
    try {
      const r = await sb.from("app_alertes_reelles").select("id").eq("statut", "en_attente");
      const n = r.error ? 0 : (r.data || []).length;
      $("btn-reel").textContent = "💰 Réel" + (n ? " (" + n + " à décider)" : "");
    } catch (_) { /* sans importance */ }
  }

  async function chargerReel() {
    const [a, f, n] = await Promise.all([
      sb.from("app_alertes_reelles").select("*").order("heure_decision", { ascending: false }).limit(300),
      sb.from("app_hltv_flux_etat").select("*"),
      sb.from("notif_reglages").select("famille,mode").in("famille", ["alerte_observation", "alerte_obs_safe", "alerte_obs_modere", "alerte_obs_risque"])
    ]);
    $("btn-reel-retour").textContent = reelId ? "← Liste des alertes" : "← Agents";
    dessinerReelFlux(f.error ? null : (f.data || []), !!f.error);
    if (a.error) {
      const z = $("reel-contenu"); vider(z);
      z.appendChild(el("p", "discret petit", "Les alertes ne sont pas lisibles pour le moment."));
      reelSig = "erreur"; return;
    }
    reelRows = a.data || [];
    reelNotifMode = {}; (n.data || []).forEach((x) => { reelNotifMode[x.famille] = x.mode; });
    const sig = JSON.stringify([reelId, reelNotifMode, reelRows.map((r) => [r.id, r.mode, r.statut, r.round_faux, r.resultat, r.gain_reel, r.gain_test, r.cote_obtenue])]);
    if (sig === reelSig) return;
    reelSig = sig;
    dessinerReel();
  }

  function dessinerReelFlux(rows, erreur) {
    const z = $("reel-flux"); vider(z);
    if (erreur) { z.appendChild(el("div", "bandeau", "Témoin HLTV : non lisible pour le moment.")); return; }
    const l = (rows || []).slice().sort((x, y) => new Date(y.maj_le || 0) - new Date(x.maj_le || 0))[0];
    const age = l && l.maj_le ? (Date.now() - new Date(l.maj_le).getTime()) / 1000 : null;
    if (!l || age === null || age > 120) {
      z.appendChild(el("div", "bandeau rouge", "⚠ Témoin HLTV : lecteur arrêté" + (l ? " (dernier signe il y a " + reelDuree(age) + ")" : " (aucune donnée)") + ". Vérifier HLTV."));
      return;
    }
    const etat = String(l.etat || "");
    const mauvais = etat === "coupe" || etat === "verification_hltv";
    let txt = "Témoin HLTV : ";
    if (etat === "verification_hltv") txt += "HLTV demande de vérifier que tu es humain : vérification à faire";
    else if (etat === "coupe") txt += "flux coupé : vérification HLTV";
    else txt += (etat || "état inconnu");
    if (l.dernier_round_utc) txt += " · dernier round reçu il y a " + reelDuree((Date.now() - new Date(l.dernier_round_utc).getTime()) / 1000);
    if (l.match_en_cours) txt += " · " + l.match_en_cours;
    const b = el("div", "bandeau " + (mauvais ? "rouge" : (etat === "ok" ? "ok" : "alerte")), (mauvais ? "⚠ " : "") + txt);
    z.appendChild(b);
    if (aVal(l.message)) z.appendChild(el("p", "discret petit", l.message));
  }

  function reelBandeaux(zone, modeAlerte) {
    zone.appendChild(el("div", "bandeau rouge", "💰 ARGENT RÉEL · PIWI247 · banque " + REEL_BANQUE + " €, mise 10 € · tu poses toi-même"));
    const mode = modeAlerte || (reelRows[0] ? reelRows[0].mode : "OBSERVATION");
    if (mode === "OBSERVATION") zone.appendChild(el("div", "bandeau alerte", "👁 OBSERVATION : aucun pari. Mets le pari dans le bulletin PIWI SANS valider, puis fais une capture."));
  }

  function dessinerReel() {
    arreterReelMin();
    const z = $("reel-contenu"); vider(z);
    const a = reelId ? reelRows.find((r) => r.id === reelId) : null;
    reelBandeaux(z, a ? a.mode : null);
    if (a) dessinerReelAlerte(z, a); else { reelId = null; $("btn-reel-retour").textContent = "← Agents"; dessinerReelListe(z); }
  }

  function dessinerReelListe(z) {
    const poses = reelRows.filter((r) => r.statut === "pose");
    const gain = poses.reduce((s, r) => s + (aVal(r.gain_reel) ? Number(r.gain_reel) : 0), 0);
    const misesT = poses.filter((r) => aVal(r.gain_reel)).reduce((s, r) => s + Number(r.mise_reelle), 0);
    const enCours = poses.filter((r) => !aVal(r.gain_reel)).reduce((s, r) => s + Number(r.mise_reelle), 0);
    const c = el("div", "carte");
    c.appendChild(el("strong", null, "Banque réelle"));
    c.appendChild(el("div", "fa-banque", eur(REEL_BANQUE + gain)));
    c.appendChild(el("div", "discret petit", poses.length + " pari" + (poses.length > 1 ? "s" : "") + " posé" + (poses.length > 1 ? "s" : "") + " · gain " + (poses.some((r) => aVal(r.gain_reel)) ? sgnEur(gain) : "—") + " · ROI " + (misesT > 0 ? fmtNb(gain / misesT * 100, 1) + " %" : "—") + (enCours > 0 ? " · " + eur(enCours) + " en jeu" : "")));
    const bf = badgeFaible(poses.filter((r) => aVal(r.gain_reel)).length); if (bf) c.appendChild(bf);
    z.appendChild(c);

    const tousObs = reelRows.filter((r) => r.mode === "OBSERVATION" && Date.now() - new Date(r.heure_decision).getTime() < 7 * 86400000);
    const dec = tousObs.filter((r) => r.statut === "pris_en_test" || r.statut === "pas_pose");
    const pris = tousObs.filter((r) => r.statut === "pris_en_test");
    const moy = (arr) => arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null;
    const ecart = moy(pris.filter((r) => aVal(r.cote_obtenue) && aVal(r.cote_min_pose)).map((r) => Number(r.cote_obtenue) - (aVal(r.cote_max_pose) ? (Number(r.cote_min_pose) + Number(r.cote_max_pose)) / 2 : Number(r.cote_min_pose))));
    const delai = moy(pris.filter((r) => aVal(r.delai_capture_secondes)).map((r) => Number(r.delai_capture_secondes)));
    const gt = pris.filter((r) => aVal(r.gain_test)).reduce((s, r) => s + Number(r.gain_test), 0);
    const b = el("div", "carte");
    b.appendChild(el("strong", null, "Bilan observation · 7 derniers jours"));
    b.appendChild(el("div", null, tousObs.length + " alerte" + (tousObs.length > 1 ? "s" : "") + " · " + pris.length + " prise" + (pris.length > 1 ? "s" : "") + " en test" + (dec.length ? " (" + fmtNb(pris.length / dec.length * 100, 0) + " % des décidées)" : "")));
    b.appendChild(el("div", null, "Écart cote PIWI / cote minimum (ou milieu de la fourchette) : " + (ecart === null ? "—" : (ecart > 0 ? "+" : "") + fmtNb(ecart, 2))));
    b.appendChild(el("div", null, "Délai alerte → capture (moyen) : " + (delai === null ? "—" : reelDuree(delai))));
    b.appendChild(el("div", null, "Gain test (10 € fictifs à plat) : " + (pris.some((r) => aVal(r.gain_test)) ? sgnEur(gt) : "—")));
    const bf2 = badgeFaible(pris.filter((r) => aVal(r.gain_test)).length); if (bf2) b.appendChild(bf2);
    z.appendChild(b);

    const cn = el("div", "carte");
    cn.appendChild(el("strong", null, "🔔 Notifications d'observation, par profil"));
    const parProfil = ["safe", "modere", "risque"].filter((k) => reelNotifMode["alerte_obs_" + k] !== undefined);
    const familles = parProfil.length ? parProfil.map((k) => ["alerte_obs_" + k, reelProfil(k)[0]]) : [["alerte_observation", "Toutes les alertes d'observation"]];
    familles.forEach((f) => {
      const actif = reelNotifMode[f[0]] !== "lecture";
      const bn = el("button", "bouton secondaire", f[1] + " : " + (actif ? "notification ACTIVÉE (toucher pour couper)" : "notification COUPÉE (toucher pour activer)"));
      bn.type = "button";
      bn.addEventListener("click", async () => {
        bn.disabled = true;
        const r = await sb.from("notif_reglages").update({ mode: actif ? "lecture" : "push", maj_le: new Date().toISOString() }).eq("famille", f[0]);
        if (r.error) { bn.textContent = "Réglage impossible, réessaie"; bn.disabled = false; return; }
        reelSig = ""; rafraichir();
      });
      cn.appendChild(bn);
    });
    cn.appendChild(el("p", "discret petit", "Couper une notification ne supprime rien : l'alerte reste enregistrée et visible ici."));
    z.appendChild(cn);
    z.appendChild(el("p", "discret petit", "Les alertes en argent réel sont toujours notifiées (non coupables)."));
    z.appendChild(el("p", "discret petit", "Comparaison avec les agents fictifs : disponible dès qu'il y aura des paris posés."));

    z.appendChild(el("h2", null, "Alertes"));
    if (!reelRows.length) z.appendChild(el("p", "discret petit", "Aucune alerte pour le moment : elles apparaîtront ici dès que l'agent en envoie une."));
    reelRows.forEach((r) => {
      const p = reelProfil(r.profil);
      const k = el("div", "carte fa-carte"); k.style.borderTopColor = p[1]; k.setAttribute("role", "button"); k.tabIndex = 0;
      const t = el("strong", null, "#" + r.numero + " · " + p[0] + (r.essai ? " · ESSAI" : "") + (r.mode === "REEL" ? " · RÉEL" : " · observation")); t.style.color = p[1]; k.appendChild(t);
      k.appendChild(el("div", null, (r.equipe1 || "?") + " – " + (r.equipe2 || "?") + " · carte " + (aVal(r.carte) ? r.carte : "?") + (aVal(r.score_e1_e2) ? " · " + r.score_e1_e2 : "") + (aVal(r.round) ? " · round " + r.round : "")));
      k.appendChild(el("div", "discret petit", (REEL_STATUTS[r.statut] || r.statut) + " · " + heurePar(r.heure_decision) + (aVal(r.gain_reel) ? " · gain " + sgnEur(r.gain_reel) : "") + (aVal(r.gain_test) ? " · gain test " + sgnEur(r.gain_test) : "") + (r.round_faux ? " · ⚠ round douteux" : "")));
      k.addEventListener("click", () => ouvrirReel(r.id));
      z.appendChild(k);
    });
  }

  async function reelCompresser(fichier) {
    const bmp = await createImageBitmap(fichier);
    const k = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement("canvas"); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
    return await new Promise((ok, ko) => cv.toBlob((b) => (b ? ok(b) : ko(new Error("image illisible"))), "image/jpeg", 0.7));
  }
  async function reelEnvoyerCapture(id, fichier) {
    if (!fichier) return { chemin: null, le: null };
    const blob = await reelCompresser(fichier);
    const chemin = id + "-" + Date.now() + ".jpg";
    const r = await sb.storage.from("captures-reel").upload(chemin, blob, { contentType: "image/jpeg" });
    if (r.error) throw r.error;
    return { chemin: chemin, le: fichier.lastModified ? new Date(fichier.lastModified).toISOString() : null };
  }

  function dessinerReelAlerte(z, a) {
    const p = reelProfil(a.profil), lignes = Array.isArray(a.lignes) ? a.lignes : [];
    const tete = el("div", "carte fa-carte"); tete.style.borderTopColor = p[1];
    const t = el("strong", null, p[0] + " · " + (a.famille || "alerte") + (a.essai ? " · ESSAI" : "")); t.style.color = p[1]; tete.appendChild(t);
    tete.appendChild(el("div", null, (a.equipe1 || "?") + " – " + (a.equipe2 || "?")));
    tete.appendChild(el("div", null, "Carte " + (aVal(a.carte) ? a.carte : "?") + (aVal(a.score_e1_e2) ? " · score " + a.score_e1_e2 : "") + (aVal(a.round) ? " · round " + a.round : "") + (a.phase === "direct" ? " · direct" : (a.phase === "avant" ? " · avant match" : ""))));
    tete.appendChild(el("div", "discret petit", "Alerte #" + a.numero + " · " + (a.mode === "REEL" ? "ARGENT RÉEL" : "observation") + " · mise " + eur(a.mise_proposee)));
    const age = el("div", "discret petit"); tete.appendChild(age);
    z.appendChild(tete);
    const majAge = () => {
      if (!age.isConnected) { arreterReelMin(); return; }
      let s = "Alerte envoyée il y a " + reelDuree((Date.now() - new Date(a.heure_decision).getTime()) / 1000);
      if (a.statut === "en_attente" && aVal(a.valide_jusqua)) {
        const reste = (new Date(a.valide_jusqua).getTime() - Date.now()) / 1000;
        s += reste > 0 ? " · valable encore " + reelDuree(reste) : " · ⚠ validité dépassée";
      }
      age.textContent = s;
    };
    majAge(); reelMin = setInterval(majAge, 1000);

    if (a.round_faux) z.appendChild(el("div", "bandeau rouge", "⚠ Round douteux signalé par l'agent" + (aVal(a.motif_annulation) ? " : " + a.motif_annulation : "") + (a.statut === "pose" ? ". Le pari reste engagé." : "")));
    if (a.statut === "annulee") z.appendChild(el("div", "bandeau rouge", "Alerte ANNULÉE" + (aVal(a.motif_annulation) ? " : " + a.motif_annulation : "") + ". Ne pose rien."));
    if (a.statut === "expiree") z.appendChild(el("div", "bandeau alerte", "Alerte EXPIRÉE : un round plus récent existe ou la validité est dépassée. Ne pose rien."));

    const decidee = a.statut === "pose" || a.statut === "pas_pose" || a.statut === "pris_en_test";
    const ouverte = a.statut === "en_attente";
    let choix = null;
    const champCote = el("input"); champCote.type = "text"; champCote.setAttribute("inputmode", "decimal"); champCote.placeholder = a.mode === "REEL" ? "Cote obtenue (ex. 1,85)" : "Cote vue chez PIWI (ex. 1,85)";
    const avert = el("div", "discret petit");
    const verifier = () => {
      const l = lignes.find((x) => x.id === choix), c = reelNum(champCote.value);
      avert.textContent = ""; avert.style.color = "";
      if (l && c !== null) {
        if (aVal(l.cote_max)) { if (c < Number(l.cote_min) || c > Number(l.cote_max)) { avert.textContent = "⚠ Cote hors fourchette (" + fmtNb(l.cote_min, 2) + " – " + fmtNb(l.cote_max, 2) + ")."; avert.style.color = "var(--retard)"; } }
        else if (c < Number(l.cote_min)) { avert.textContent = "⚠ Cote trop basse : il faut au moins " + fmtNb(l.cote_min, 2) + "."; avert.style.color = "var(--retard)"; }
      }
    };
    champCote.addEventListener("input", verifier);

    z.appendChild(el("h2", null, "Menu : " + lignes.length + " ligne" + (lignes.length > 1 ? "s" : "")));
    lignes.forEach((l) => {
      const posee = a.ligne_posee_id === l.id;
      const k = el("div", "carte reel-ligne" + (posee ? " reel-posee" : "")); k.dataset.id = l.id;
      k.appendChild(el("strong", null, (posee ? "✔ " : "") + l.pari_clair));
      k.appendChild(el("div", null, reelLigneTxt(l)));
      const det = [];
      if (aVal(l.p)) det.push("proba " + fmtNb(Number(l.p) * 100, 0) + " %");
      if (aVal(l.cote_relevee)) det.push("cote relevée " + fmtNb(l.cote_relevee, 2) + (aVal(l.age_cote_s) ? " (âge " + reelDuree(l.age_cote_s) + ")" : ""));
      if (aVal(l.resultat)) det.push({ gagne: "gagné", perdu: "perdu", annule: "annulé" }[l.resultat] || l.resultat);
      if (det.length) k.appendChild(el("div", "discret petit", det.join(" · ")));
      if (ouverte) {
        k.setAttribute("role", "button"); k.tabIndex = 0;
        k.addEventListener("click", () => { choix = l.id; z.querySelectorAll(".reel-ligne").forEach((x) => x.classList.toggle("reel-choisie", x.dataset.id === String(l.id))); verifier(); });
      }
      z.appendChild(k);
    });

    if (decidee) {
      const c = el("div", "carte");
      c.appendChild(el("strong", null, REEL_STATUTS[a.statut]));
      if (a.statut === "pas_pose") c.appendChild(el("div", null, "Raison : " + (REEL_RAISONS[a.raison_pas_pose] || a.raison_pas_pose) + (aVal(a.raison_texte) ? " · " + a.raison_texte : "")));
      else {
        c.appendChild(el("div", null, "Cote " + (a.statut === "pose" ? "obtenue" : "PIWI vue") + " : " + fmtNb(a.cote_obtenue, 2) + (a.hors_fourchette ? (aVal(a.cote_max_pose) ? " ⚠ hors fourchette" : " ⚠ sous le minimum") : "")));
        if (a.statut === "pose") c.appendChild(el("div", null, "Mise réelle : " + eur(a.mise_reelle) + (aVal(a.gain_reel) ? " · gain " + sgnEur(a.gain_reel) : " · en cours")));
        else if (aVal(a.gain_test)) c.appendChild(el("div", null, "Gain test (10 € fictifs) : " + sgnEur(a.gain_test)));
      }
      if (aVal(a.delai_decision_secondes)) c.appendChild(el("div", "discret petit", "Décidé " + reelDuree(a.delai_decision_secondes) + " après l'alerte" + (aVal(a.delai_capture_secondes) ? " · capture " + reelDuree(a.delai_capture_secondes) + " après" : "")));
      if (aVal(a.capture)) {
        const bv = el("button", "bouton-mini", "Voir la capture"); bv.type = "button";
        bv.addEventListener("click", async () => {
          const r = await sb.storage.from("captures-reel").createSignedUrl(a.capture, 300);
          if (r.error || !r.data) { bv.textContent = "Capture illisible"; return; }
          window.open(r.data.signedUrl, "_blank");
        });
        c.appendChild(bv);
      }
      z.appendChild(c);
      return;
    }
    if (!ouverte) return;

    const f = el("div", "carte");
    f.appendChild(el("strong", null, a.mode === "REEL" ? "Ta décision" : "Ton test (sans valider)"));
    f.appendChild(el("div", "discret petit", "Choisis d'abord une ligne du menu en la touchant."));
    f.appendChild(champCote); f.appendChild(avert);
    let champMise = null;
    if (a.mode === "REEL") { champMise = el("input"); champMise.type = "text"; champMise.setAttribute("inputmode", "decimal"); champMise.value = String(a.mise_proposee).replace(".", ","); f.appendChild(el("div", "discret petit", "Mise réelle (€)")); f.appendChild(champMise); }
    const fichier = el("input"); fichier.type = "file"; fichier.accept = "image/*";
    f.appendChild(el("div", "discret petit", "Capture d'écran du bulletin (facultative)")); f.appendChild(fichier);
    const msg = el("div", "discret petit"); f.appendChild(msg);
    const erreur = (t) => { msg.textContent = t; msg.style.color = "var(--rouge)"; };
    const bOui = el("button", "bouton", a.mode === "REEL" ? "✅ Posé" : "✅ Pris en test"); bOui.type = "button";
    bOui.addEventListener("click", async () => {
      msg.style.color = "";
      if (choix === null) return erreur("Choisis une ligne du menu.");
      const c = reelNum(champCote.value); if (c === null || c <= 1) return erreur("Indique la cote (supérieure à 1).");
      let mise = 10; if (champMise) { mise = reelNum(champMise.value); if (mise === null) return erreur("Mise invalide."); }
      bOui.disabled = true; msg.textContent = "Envoi…";
      try {
        const cap = await reelEnvoyerCapture(a.id, fichier.files && fichier.files[0]);
        const r = a.mode === "REEL"
          ? await sb.rpc("app_poser_alerte", { p_id: a.id, p_ligne_id: choix, p_cote: c, p_mise: mise, p_capture: cap.chemin, p_capture_le: cap.le })
          : await sb.rpc("app_noter_test_alerte", { p_id: a.id, p_ligne_id: choix, p_cote: c, p_capture: cap.chemin, p_capture_le: cap.le });
        if (r.error) throw r.error;
        reelSig = ""; rafraichir();
      } catch (e) { erreur("Échec : " + (e && e.message ? e.message : e)); bOui.disabled = false; }
    });
    f.appendChild(bOui);
    const raisons = a.mode === "REEL" ? ["ligne_fermee", "cote_hors_fourchette", "trop_tard", "autre"] : ["ligne_absente_piwi", "ligne_fermee", "cote_hors_fourchette", "pas_le_temps", "autre"];
    const sel = el("select"); raisons.forEach((x) => { const o = el("option", null, REEL_RAISONS[x]); o.value = x; sel.appendChild(o); });
    f.appendChild(el("div", "discret petit", "Si tu ne le fais pas : pourquoi ?")); f.appendChild(sel);
    const bNon = el("button", "bouton secondaire", a.mode === "REEL" ? "❌ Pas posé" : "❌ Pas pris"); bNon.type = "button";
    bNon.addEventListener("click", async () => {
      bNon.disabled = true; msg.style.color = ""; msg.textContent = "Envoi…";
      const r = await sb.rpc("app_pas_poser_alerte", { p_id: a.id, p_raison: sel.value, p_texte: null });
      if (r.error) { erreur("Échec : " + r.error.message); bNon.disabled = false; return; }
      reelSig = ""; rafraichir();
    });
    f.appendChild(bNon);
    z.appendChild(f);
  }

  /* ---------- démarrage ---------- */
  (async function init() {
    const { data } = await sb.auth.getSession();
    if (data && data.session) montrerApp(); else montrerConnexion();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
      navigator.serviceWorker.addEventListener("message", (e) => {
        if (!e.data || $("vue-app").classList.contains("cache")) return;
        const mr = /#reel-(\d+)$/.exec(String(e.data.url || ""));
        if (mr) ouvrirReel(Number(mr[1]));
        else if (e.data.aller === "alertes") aller("alertes");
      });
    }
    sb.auth.onAuthStateChange((evenement) => { if (evenement === "SIGNED_OUT") montrerConnexion(); });
  })();
})();
