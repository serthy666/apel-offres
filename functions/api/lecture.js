// Salon de lecture (fonction Cloudflare, adresse /api/lecture) : côté lecteurs.
//   GET  ?action=catalogue                    livres à lire en ligne et leurs chapitres (sans le texte)
//   GET  ?action=chapitre&livre=…&n=…          texte d'un chapitre (chapitres offerts, ou pass de lecture)
//   GET  ?action=reactions&livre=…&n=…&appareil=…
//   GET  ?action=media&cle=…                    vidéo ou affiche téléversée (lecture par morceaux pour les téléphones)
//   POST { action: "activer", code, appareil } un code de lecture donne un pass jusqu'à sa date de fin
//   POST { action: "payer", formule, telephone, appareil } lance un paiement Mobile Money CamPay (MTN / Orange)
//   POST { action: "verifier_paiement", ref, appareil } vérifie le paiement CamPay et active le pass dès confirmation
//   POST { action: "reagir", livre, n, emoji, appareil }
import { Refus, json, erreur, traiter, base, maintenant, signer, lireJeton, jetonDe, nouveauCode, cleCode, reglages, estGerant, video, adresseMedia, campayPret, campayBase, campayToken, montantFcfa, telCameroun, FORMULES, APPAREILS_MAX, EMOJIS, APPAREIL, ID_LIVRE, CLE_MEDIA, JOUR } from "../_lecture.js";

export function onRequest({ request, env }) {
  return traiter(async () => {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const action = url.searchParams.get("action");
      if (action === "catalogue") return catalogue(env);
      if (action === "chapitre") return chapitre(url, request, env);
      if (action === "reactions") return reactionsGet(url, env);
      if (action === "media") return media(url, request, env);
      return erreur(400, "Action inconnue.");
    }
    if (request.method !== "POST") return erreur(405, "Méthode non acceptée.");
    let corps;
    try { corps = await request.json(); } catch (e) { return erreur(400, "Requête illisible."); }
    if (corps && corps.action === "activer") return activer(corps, env);
    if (corps && corps.action === "payer") return payer(corps, env);
    if (corps && corps.action === "verifier_paiement") return verifierPaiement(corps, env);
    if (corps && corps.action === "reagir") return reagir(corps, env);
    return erreur(400, "Action inconnue.");
  });
}

async function catalogue(env) {
  const db = await base(env);
  const [livres, chapitres, r, vids, auds] = await Promise.all([
    db.prepare("SELECT id, titre, auteur, resume, genre, gratuits, ordre, maj FROM livres WHERE visible = 1 ORDER BY ordre, titre").all(),
    db.prepare("SELECT livre, n, titre, mots, maj FROM chapitres ORDER BY livre, n").all(),
    reglages(db),
    db.prepare("SELECT * FROM videos WHERE visible = 1 ORDER BY ordre, cree DESC").all(),
    db.prepare("SELECT livre, n, duree FROM audios").all()
  ]);
  const ecoute = {};
  (auds.results || []).forEach(a => { ecoute[a.livre + "/" + a.n] = Math.round(a.duree || 0); });
  const parLivre = {};
  (chapitres.results || []).forEach(c => { (parLivre[c.livre] = parLivre[c.livre] || []).push({ n: c.n, titre: c.titre || "", mots: c.mots || 0, maj: c.maj || 0, audio: ecoute[c.livre + "/" + c.n] || 0 }); });
  const liste = (livres.results || []).map(l => ({ id: l.id, titre: l.titre, auteur: l.auteur || "", resume: l.resume || "", genre: l.genre || "", gratuits: l.gratuits, maj: l.maj || 0, chapitres: parLivre[l.id] || [] }))
    .filter(l => l.chapitres.length);
  return json({
    livres: liste,
    videos: (vids.results || []).map(video).filter(Boolean),
    tarifs: { jour: r.prix_jour || "", semaine: r.prix_semaine || "", mois: r.prix_mois || "" },
    accueil: r.accueil || "",
    paiement: campayPret(env)
  }, 200, "public, max-age=60");
}

// Fichier du stockage R2, avec les « morceaux » (Range) que demandent les lecteurs vidéo des téléphones.
async function media(url, request, env) {
  const cle = String(url.searchParams.get("cle") || "");
  if (!CLE_MEDIA.test(cle) || !env.MEDIAS) return erreur(404, "Fichier introuvable.");
  const plage = (request.headers.get("range") || "").match(/^bytes=(\d*)-(\d*)$/);
  let options = {};
  if (plage && (plage[1] || plage[2])) options.range = plage[1] ? (plage[2] ? { offset: +plage[1], length: +plage[2] - +plage[1] + 1 } : { offset: +plage[1] }) : { suffix: +plage[2] };
  const o = await env.MEDIAS.get(cle, options);
  if (!o) return erreur(404, "Fichier introuvable.");
  const h = new Headers({ "content-type": (o.httpMetadata && o.httpMetadata.contentType) || "application/octet-stream", "cache-control": "public, max-age=31536000, immutable", "accept-ranges": "bytes" });
  if (options.range && o.range) {
    const debut = o.range.offset != null ? o.range.offset : o.size - o.range.suffix;
    const longueur = o.range.length != null ? o.range.length : o.size - debut;
    h.set("content-range", "bytes " + debut + "-" + (debut + longueur - 1) + "/" + o.size);
    h.set("content-length", String(longueur));
    return new Response(o.body, { status: 206, headers: h });
  }
  h.set("content-length", String(o.size));
  return new Response(o.body, { status: 200, headers: h });
}

// Pass valide : jeton signé, pas expiré, code toujours actif (un code révoqué coupe l'accès tout de suite).
async function pass(request, env, db) {
  const c = await lireJeton(jetonDe(request), env, "lecteur");
  if (!c) return null;
  const code = String(c.c || "");
  if (code.indexOf("gerant:") === 0) return (await estGerant(db, env, code.slice(7))) ? c : null;
  const row = await db.prepare("SELECT revoque FROM codes WHERE code = ?").bind(code).first();
  return row && !row.revoque ? c : null;
}

async function chapitre(url, request, env) {
  const db = await base(env);
  const livre = String(url.searchParams.get("livre") || "");
  const n = parseInt(url.searchParams.get("n"), 10);
  if (!ID_LIVRE.test(livre) || !(n >= 1)) return erreur(400, "Chapitre inconnu.");
  const l = await db.prepare("SELECT gratuits, visible FROM livres WHERE id = ?").bind(livre).first();
  if (!l || !l.visible) return erreur(404, "Ce livre n'est plus en ligne.");
  const c = await db.prepare("SELECT n, titre, blocs, mots FROM chapitres WHERE livre = ? AND n = ?").bind(livre, n).first();
  if (!c) return erreur(404, "Ce chapitre n'existe pas.");
  const offert = n <= (l.gratuits || 0);
  if (!offert && !(await pass(request, env, db))) return erreur(402, "Ce chapitre est réservé aux abonnés.", { verrou: true });
  // Voix IA du chapitre, s'il y en a une : donnée seulement à qui peut lire le chapitre.
  const a = await db.prepare("SELECT cle, voix, duree, reperes FROM audios WHERE livre = ? AND n = ?").bind(livre, n).first();
  const audio = a ? { src: adresseMedia(a.cle), voix: a.voix || "", duree: a.duree || 0, reperes: JSON.parse(a.reperes || "[]") } : null;
  return json({ n: c.n, titre: c.titre || "", mots: c.mots || 0, blocs: JSON.parse(c.blocs || "[]"), offert, audio });
}

async function activer(corps, env) {
  const db = await base(env);
  const code = cleCode(corps.code), appareil = String(corps.appareil || "");
  if (!APPAREIL.test(appareil)) throw new Refus(400, "Appareil non reconnu : rechargez la page.");
  if (code.length < 4) throw new Refus(400, "Entrez le code reçu sur WhatsApp.");
  const row = await db.prepare("SELECT * FROM codes WHERE code = ?").bind(code).first();
  if (!row || row.revoque) throw new Refus(404, "Ce code n'existe pas. Vérifiez-le ou écrivez-nous sur WhatsApp.");
  const t = maintenant();
  let fin;
  const deja = await db.prepare("SELECT fin FROM activations WHERE code = ? AND appareil = ?").bind(code, appareil).first();

  if (row.type === "promo") {
    if (deja) {
      if (deja.fin <= t) throw new Refus(410, "Vous avez déjà profité de ce code promo sur cet appareil.");
      fin = deja.fin;
    } else {
      if (row.jusqua && t > row.jusqua) throw new Refus(410, "Ce code promo n'est plus valable.");
      // Compteur augmenté seulement s'il reste des places : deux lecteurs en même temps ne dépassent pas le maximum.
      const r = await db.prepare("UPDATE codes SET utilises = utilises + 1 WHERE code = ? AND (max = 0 OR utilises < max)").bind(code).run();
      if (!r.meta || !r.meta.changes) throw new Refus(410, "Ce code promo a déjà été utilisé par le nombre maximum de lecteurs.");
      fin = t + Math.round(row.jours * JOUR);
      await db.prepare("INSERT OR REPLACE INTO activations (code, appareil, debut, fin) VALUES (?, ?, ?, ?)").bind(code, appareil, t, fin).run();
    }
  } else {
    // Code personnel : la durée part de la première utilisation.
    if (!row.debut) {
      await db.prepare("UPDATE codes SET debut = ?, fin = ?, utilises = 1 WHERE code = ? AND debut IS NULL").bind(t, t + Math.round(row.jours * JOUR), code).run();
    }
    const a = await db.prepare("SELECT debut, fin FROM codes WHERE code = ?").bind(code).first();
    fin = a.fin;
    if (fin <= t) throw new Refus(410, "Ce code a expiré. Écrivez-nous sur WhatsApp pour prolonger votre lecture.");
    if (!deja) {
      const n = await db.prepare("SELECT COUNT(*) AS n FROM activations WHERE code = ?").bind(code).first();
      if ((n && n.n || 0) >= APPAREILS_MAX) throw new Refus(403, "Ce code est déjà utilisé sur " + APPAREILS_MAX + " appareils. Écrivez-nous sur WhatsApp si c'est bien le vôtre.");
      await db.prepare("INSERT INTO activations (code, appareil, debut, fin) VALUES (?, ?, ?, ?)").bind(code, appareil, t, fin).run();
    }
  }
  const jeton = await signer({ s: "lecteur", c: code, a: appareil, f: fin }, env);
  return json({ jeton, fin, type: row.type, formule: row.type === "promo" ? "Code promo" : (FORMULES[row.type] || {}).nom || "" });
}

async function compter(db, livre, n, appareil) {
  const r = await db.prepare("SELECT emoji, COUNT(*) AS n FROM reactions WHERE livre = ? AND n = ? GROUP BY emoji").bind(livre, n).all();
  const comptes = {}; (r.results || []).forEach(x => { comptes[x.emoji] = x.n; });
  let moi = "";
  if (APPAREIL.test(appareil || "")) { const m = await db.prepare("SELECT emoji FROM reactions WHERE livre = ? AND n = ? AND appareil = ?").bind(livre, n, appareil).first(); moi = m ? m.emoji : ""; }
  return { comptes, moi };
}
async function reactionsGet(url, env) {
  const db = await base(env);
  const livre = String(url.searchParams.get("livre") || ""), n = parseInt(url.searchParams.get("n"), 10);
  if (!ID_LIVRE.test(livre) || !(n >= 1)) return erreur(400, "Chapitre inconnu.");
  return json(await compter(db, livre, n, url.searchParams.get("appareil")));
}
async function reagir(corps, env) {
  const db = await base(env);
  const livre = String(corps.livre || ""), n = parseInt(corps.n, 10), appareil = String(corps.appareil || ""), emoji = String(corps.emoji || "");
  if (!ID_LIVRE.test(livre) || !(n >= 1) || !APPAREIL.test(appareil)) throw new Refus(400, "Réaction refusée.");
  if (emoji && EMOJIS.indexOf(emoji) === -1) throw new Refus(400, "Réaction refusée.");
  const c = await db.prepare("SELECT n FROM chapitres WHERE livre = ? AND n = ?").bind(livre, n).first();
  if (!c) throw new Refus(404, "Ce chapitre n'existe pas.");
  if (emoji) await db.prepare("INSERT OR REPLACE INTO reactions (livre, n, appareil, emoji, t) VALUES (?, ?, ?, ?, ?)").bind(livre, n, appareil, emoji, maintenant()).run();
  else await db.prepare("DELETE FROM reactions WHERE livre = ? AND n = ? AND appareil = ?").bind(livre, n, appareil).run();
  return json(await compter(db, livre, n, appareil));
}

/* Paiement automatique Mobile Money (CamPay) → génération et activation immédiate du code de lecture */
function refPaiement() {
  const o = crypto.getRandomValues(new Uint8Array(8));
  let s = "ap" + Date.now().toString(36);
  for (const x of o) s += x.toString(16).padStart(2, "0");
  return s.slice(0, 32);
}

async function payer(corps, env) {
  if (!campayPret(env)) throw new Refus(503, "Le paiement Mobile Money automatique n'est pas encore activé. Commandez votre code sur WhatsApp.");
  const db = await base(env);
  const formule = String(corps.formule || ""), f = FORMULES[formule];
  if (!f) throw new Refus(400, "Choisissez 24 heures, 1 semaine ou 1 mois.");
  const appareil = String(corps.appareil || "");
  if (!APPAREIL.test(appareil)) throw new Refus(400, "Appareil non reconnu : rechargez la page.");
  const tel = telCameroun(corps.telephone);
  if (!tel) throw new Refus(400, "Entrez un numéro camerounais MTN MoMo ou Orange Money (9 chiffres commençant par 6).");
  const r = await reglages(db);
  const montant = montantFcfa(r["prix_" + formule]);
  if (montant < 50 || montant > 100000) throw new Refus(400, "Le tarif de cette formule n'est pas configuré pour le paiement automatique. Passez par WhatsApp.");
  const ref = refPaiement();
  const token = await campayToken(env);
  const rep = await fetch(campayBase(env) + "/collect/", {
    method: "POST",
    headers: { "authorization": "Token " + token, "content-type": "application/json" },
    body: JSON.stringify({
      amount: String(montant),
      currency: "XAF",
      from: tel,
      description: "APEL Editions - Salon de lecture (" + f.nom + ")",
      external_reference: ref
    })
  });
  const d = await rep.json().catch(() => ({}));
  if (!rep.ok || !d.reference) {
    const msg = String(d.message || d.detail || d.error || "").trim();
    throw new Refus(502, msg ? "CamPay : " + msg : "Impossible de lancer la demande Mobile Money. Vérifiez le numéro ou passez par WhatsApp.");
  }
  const t = maintenant();
  await db.prepare("INSERT INTO paiements (ref, campay_ref, formule, montant, telephone, appareil, statut, cree, maj) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)")
    .bind(ref, String(d.reference), formule, montant, tel, appareil, t, t).run();
  return json({ ok: true, ref, montant, formule: f.nom, operateur: String(d.operator || ""), ussd: String(d.ussd_code || "") });
}

async function verifierPaiement(corps, env) {
  if (!campayPret(env)) throw new Refus(503, "Le paiement Mobile Money automatique n'est pas encore activé.");
  const db = await base(env);
  const ref = String(corps.ref || ""), appareil = String(corps.appareil || "");
  if (!/^[a-z0-9]{8,40}$/.test(ref) || !APPAREIL.test(appareil)) throw new Refus(400, "Référence de paiement invalide.");
  const row = await db.prepare("SELECT * FROM paiements WHERE ref = ? AND appareil = ?").bind(ref, appareil).first();
  if (!row) throw new Refus(404, "Paiement introuvable.");
  const f = FORMULES[row.formule] || FORMULES.jour;

  // Déjà confirmé : renvoyer le même pass (idempotent en cas de double vérification ou reconnexion).
  if (row.statut === "SUCCESSFUL" && row.code) {
    const c = await db.prepare("SELECT fin FROM codes WHERE code = ?").bind(row.code).first();
    const fin = (c && c.fin) || (maintenant() + Math.round(f.jours * JOUR));
    const jeton = await signer({ s: "lecteur", c: row.code, a: appareil, f: fin }, env);
    return json({ statut: "SUCCESSFUL", jeton, fin, code: row.affiche || row.code, type: row.formule, formule: f.nom });
  }
  if (row.statut === "FAILED") {
    return json({ statut: "FAILED", erreur: "Le paiement n'a pas abouti ou a été annulé." });
  }

  const token = await campayToken(env);
  const rep = await fetch(campayBase(env) + "/transaction/" + encodeURIComponent(row.campay_ref) + "/", {
    headers: { "authorization": "Token " + token, "content-type": "application/json" }
  });
  const d = await rep.json().catch(() => ({}));
  if (!rep.ok) return json({ statut: "PENDING" });

  const st = String(d.status || "").toUpperCase();
  const t = maintenant();
  if (st === "FAILED") {
    await db.prepare("UPDATE paiements SET statut = 'FAILED', maj = ? WHERE ref = ? AND statut = 'PENDING'").bind(t, ref).run();
    return json({ statut: "FAILED", erreur: String(d.reason || d.message || "Le paiement a été refusé ou annulé.") });
  }
  if (st !== "SUCCESSFUL") return json({ statut: "PENDING" });

  // Vérification du montant encaissé si CamPay le renvoie.
  const recu = d.amount != null ? montantFcfa(d.amount) : row.montant;
  if (recu && recu < row.montant) {
    await db.prepare("UPDATE paiements SET statut = 'FAILED', maj = ? WHERE ref = ?").bind(t, ref).run();
    return json({ statut: "FAILED", erreur: "Montant reçu insuffisant. Contactez-nous sur WhatsApp avec la référence " + ref + "." });
  }

  // Verrou atomique pour ne jamais émettre deux codes si deux appels arrivent en même temps.
  const claim = await db.prepare("UPDATE paiements SET statut = 'PROCESSING', maj = ? WHERE ref = ? AND statut = 'PENDING'").bind(t, ref).run();
  if (!claim.meta || !claim.meta.changes) {
    const maj = await db.prepare("SELECT * FROM paiements WHERE ref = ?").bind(ref).first();
    if (maj && maj.statut === "SUCCESSFUL" && maj.code) {
      const c = await db.prepare("SELECT fin FROM codes WHERE code = ?").bind(maj.code).first();
      const fin = (c && c.fin) || (t + Math.round(f.jours * JOUR));
      const jeton = await signer({ s: "lecteur", c: maj.code, a: appareil, f: fin }, env);
      return json({ statut: "SUCCESSFUL", jeton, fin, code: maj.affiche || maj.code, type: row.formule, formule: f.nom });
    }
    return json({ statut: "PENDING" });
  }

  let affiche = nouveauCode(), essais = 0;
  while (await db.prepare("SELECT code FROM codes WHERE code = ?").bind(cleCode(affiche)).first()) {
    affiche = nouveauCode();
    if (++essais > 5) throw new Refus(500, "Erreur lors de la création du code. Contactez-nous sur WhatsApp.");
  }
  const code = cleCode(affiche);
  const fin = t + Math.round(f.jours * JOUR);
  const note = "CamPay " + (row.telephone || "") + " (" + row.montant + " FCFA)";
  await db.batch([
    db.prepare("INSERT INTO codes (code, affiche, type, jours, max, utilises, debut, fin, note, cree, par) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?, 'campay')")
      .bind(code, affiche, row.formule, f.jours, t, fin, note, t),
    db.prepare("INSERT INTO activations (code, appareil, debut, fin) VALUES (?, ?, ?, ?)")
      .bind(code, appareil, t, fin),
    db.prepare("UPDATE paiements SET statut = 'SUCCESSFUL', code = ?, affiche = ?, maj = ? WHERE ref = ?")
      .bind(code, affiche, t, ref)
  ]);
  const jeton = await signer({ s: "lecteur", c: code, a: appareil, f: fin }, env);
  return json({ statut: "SUCCESSFUL", jeton, fin, code: affiche, type: row.formule, formule: f.nom });
}
