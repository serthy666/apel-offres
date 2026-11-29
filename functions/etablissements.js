// Page relais pour la présentation dédiée aux chefs d'établissement : /etablissements
// Fournit un aperçu WhatsApp/Facebook/LinkedIn complet, puis ouvre directement #/etablissements dans l'appli.
import { pageRelais } from './_partage.js';

export function onRequestGet(context) {
  const url = new URL(context.request.url);
  const en = url.searchParams.get('lang') === 'en';
  const p = new URLSearchParams(url.search);
  p.delete('livre');
  p.delete('pack');
  if (!p.has('src')) p.set('src', 'etablissements');
  p.set('vue', 'etablissements');
  const a = {
    origine: url.origin,
    titre: en
      ? 'School Leaders: The Augmented Teacher’s Pedagogical Scenario · APEL Éditions'
      : 'Chefs d’établissement : Le scénario pédagogique de l’enseignant augmenté · APEL Éditions',
    description: en
      ? 'Official video presentation, APC/ESV AI method, offline Plan B, group rates from 8,500 FCFA & 2h/4h teacher AI workshops in Cameroon.'
      : 'Vidéos officielles, méthode APC/ESV, Plan B sans courant, tarifs groupés dès 8 500 FCFA et ateliers IA 2h/4h dans votre établissement au Cameroun.',
    image: { src: url.origin + '/assets/livres/scenario-pedagogique-og.jpg', l: 1200, h: 630 },
    alt: en
      ? 'Cover of Le scénario pédagogique de l’enseignant augmenté — Serthy AYISSI'
      : 'Couverture : Le scénario pédagogique de l’enseignant augmenté — Serthy AYISSI',
    cible: '/?' + p.toString()
  };
  return new Response(pageRelais(a, en), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' }
  });
}
