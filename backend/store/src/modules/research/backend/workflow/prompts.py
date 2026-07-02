"""Prompt templates for each phase of the research workflow.

Every prompt that expects a machine-readable answer ends with a strict JSON
contract so the backend can parse it deterministically.
"""

from __future__ import annotations

import json

from .models import ClaimKB, UrlCandidate

ANGLE_LABELS = {
    "factual": "Factuel / définitionnel (faits de base, définitions)",
    "historical": "Historique / contextuel (genèse, évolution)",
    "data_statistics": "Données chiffrées / études / statistiques",
    "critical": "Perspectives critiques / contre-arguments / limites",
    "recent": "Actualité récente (moins de 6 mois)",
    "official": "Sources primaires / officielles / institutionnelles",
    "alternative": "Points de vue alternatifs / minoritaires",
}


def _lang_label(lang: str) -> str:
    return {"fr": "French", "en": "English", "de": "German", "es": "Spanish"}.get(lang, lang)


# ─── Phase 1 — Query generation ──────────────────────────────────────────────

def query_generation_prompt(query: str, angles: list[str], count: int, custom: str) -> str:
    angle_lines = "\n".join(f"- {a}: {ANGLE_LABELS.get(a, a)}" for a in angles)
    custom_block = f"\n## Contraintes utilisateur\n{custom}\n" if custom.strip() else ""
    return f"""Tu es un assistant de recherche. Génère exactement {count} requêtes de recherche web distinctes pour le sujet ci-dessous.

## Sujet
{query}

## Angles à couvrir
Génère AU PLUS une requête par angle pertinent. Ne produis pas de variantes syntaxiques d'un même angle.
{angle_lines}
{custom_block}
## Règles
- Chaque requête doit cibler un angle DIFFÉRENT.
- Requêtes courtes, optimisées pour un moteur de recherche (pas de phrases complètes).
- Pas de doublons sémantiques.

## Format de réponse (JSON strict, rien d'autre)
[
  {{"query": "...", "angle": "factual"}},
  {{"query": "...", "angle": "recent"}}
]"""


# ─── Phase 1/2 — Web search execution ────────────────────────────────────────

def search_execution_prompt(search_queries: list[dict], max_results_per_query: int = 6) -> str:
    queries_json = json.dumps(search_queries, ensure_ascii=False, indent=2)
    return f"""Exécute une recherche web pour CHACUNE des requêtes suivantes en utilisant ton outil web_search.

## Requêtes
{queries_json}

## Instructions
- Lance web_search pour chaque requête.
- Récupère jusqu'à {max_results_per_query} résultats par requête.
- Conserve le titre, l'URL, l'extrait (snippet) et le domaine de chaque résultat.
- N'invente AUCUNE URL : ne reporte que des résultats réellement retournés par l'outil.

## Format de réponse (JSON strict, rien d'autre)
{{
  "results": [
    {{"url": "https://...", "title": "...", "snippet": "...", "domain": "example.com", "query": "<la requête d'origine>", "angle": "<angle de la requête>"}}
  ]
}}"""


# ─── Phase 2 — Diversification ───────────────────────────────────────────────

def diversification_prompt(
    query: str,
    collected: list[UrlCandidate],
    covered_angles: list[str],
    missing_angles: list[str],
    count: int,
) -> str:
    seen = "\n".join(f"- [{c.angle}] {c.title} ({c.domain})" for c in collected[:30])
    missing_lines = "\n".join(f"- {a}: {ANGLE_LABELS.get(a, a)}" for a in missing_angles) or "- (aucun angle vide)"
    return f"""Tu affines une recherche sur le sujet suivant.

## Sujet
{query}

## Déjà trouvé ({len(collected)} sources)
{seen}

## Angles déjà couverts
{', '.join(covered_angles) or 'aucun'}

## Angles SOUS-couverts à cibler en priorité
{missing_lines}

## Tâche
Propose exactement {count} nouvelles requêtes web ciblées qui couvrent les angles manquants ou apportent des perspectives absentes. Évite tout recoupement avec ce qui est déjà trouvé.

## Format de réponse (JSON strict, rien d'autre)
[
  {{"query": "...", "angle": "..."}}
]"""


# ─── Phase 4 — Batch extraction ──────────────────────────────────────────────

def extraction_prompt(urls: list[str], topic: str, lang: str, kb_context: str) -> str:
    urls_json = json.dumps(urls, ensure_ascii=False, indent=2)
    kb_block = f"""
## Connaissances déjà établies (pour détecter accords/contradictions)
{kb_context}
""" if kb_context.strip() else ""
    return f"""Lis le contenu de CHACUNE des URLs suivantes avec ton outil web_extract, puis extrais une analyse structurée par rapport au sujet de recherche.

## Sujet de recherche
{topic}

## URLs à analyser
{urls_json}
{kb_block}
## Pour chaque URL, produis :
- key_facts : faits importants et vérifiables (phrases courtes, autonomes)
- quotes : citations textuelles marquantes (si présentes)
- contradictions : points qui CONTREDISENT les connaissances déjà établies ci-dessus
- open_questions : questions laissées ouvertes par la source
- date : date de publication si disponible (format ISO ou null)
- source_type : un parmi "news", "academic", "government", "blog", "other"
- limitations : biais ou limites de cette source

Règles : n'invente rien. Si une URL est inaccessible, marque success=false pour cette URL.

## Format de réponse (JSON strict, rien d'autre)
{{
  "extractions": [
    {{
      "url": "https://...",
      "success": true,
      "key_facts": ["..."],
      "quotes": ["..."],
      "contradictions": ["..."],
      "open_questions": ["..."],
      "date": "2024-01-15",
      "source_type": "news",
      "limitations": "..."
    }}
  ]
}}"""


# ─── Phase 5 — Rolling synthesis (KB consolidation) ──────────────────────────

def rolling_synthesis_prompt(topic: str, kb: ClaimKB) -> str:
    claims_json = json.dumps(
        [{"text": c.text, "sources": c.sources, "contested_by": c.contested_by} for c in kb.claims],
        ensure_ascii=False,
        indent=2,
    )
    return f"""Tu consolides une base de connaissances de recherche en cours sur le sujet ci-dessous.

## Sujet
{topic}

## Claims accumulés (bruts, possiblement redondants)
{claims_json}

## Tâche
Déduplique et fusionne les claims qui disent la même chose, en regroupant leurs sources. Conserve les contradictions. Évalue une confiance (0–1) par claim selon le nombre et la qualité des sources.

## Format de réponse (JSON strict, rien d'autre)
{{
  "claims": [
    {{"text": "...", "sources": ["url1", "url2"], "confidence": 0.85, "contested_by": ["url3"]}}
  ],
  "open_questions": ["..."]
}}"""


# ─── Phase 6 — Final synthesis ───────────────────────────────────────────────

def final_synthesis_prompt(topic: str, kb: ClaimKB, lang: str, depth: str) -> str:
    kb_context = kb.to_context_str(max_claims=80)
    lang_label = _lang_label(lang)
    length_hint = {
        "quick": "700 à 1 100 mots",
        "standard": "1 200 à 1 800 mots",
        "thorough": "1 800 à 2 800 mots",
        "expert": "2 500 à 3 800 mots",
    }.get(depth, "1 200 à 1 800 mots")
    return f"""Tu produis le RAPPORT FINAL d'une recherche approfondie, à partir de la base de connaissances consolidée.

## Sujet
{topic}

## Base de connaissances consolidée
{kb_context}

## Consignes
- Rédige le rapport en {lang_label}.
- Base-toi UNIQUEMENT sur les claims fournis. N'ajoute pas d'information externe.
- Produis un vrai corps de rapport narratif en Markdown, avec des paragraphes développés et des sous-titres.
- Longueur attendue du corps de rapport: {length_hint}, sauf si les claims sont insuffisants.
- Explique le contexte, les faits importants, leur portée, les limites des sources et ce que l'on peut raisonnablement conclure.
- Chaque résultat clé doit lister ses sources (URLs depuis les claims).
- Signale explicitement les contradictions et questions ouvertes.
- Évalue une confiance globale: "high", "medium" ou "low".

## Format de réponse (JSON strict, rien d'autre)
{{
  "task_status": "done",
  "confidence": "high",
  "confidence_why": ["raison 1", "raison 2"],
  "executive_summary": ["point 1", "point 2"],
  "body_markdown": "## Titre de section\\n\\nParagraphe développé avec citations de sources entre parenthèses.\\n\\n## Autre section\\n\\n...",
  "key_findings": [
    {{"text": "...", "sources": ["url1"], "confidence": "high", "verified_primary": true}}
  ],
  "sources": [
    {{"id": "S1", "title": "...", "domain": "...", "date": "...", "url": "https://..."}}
  ],
  "conflicts_or_gaps": ["..."],
  "missing_info": ["..."],
  "research_scope": "..."
}}"""


# ─── Phase 7b (Expert) — Contradiction resolution ────────────────────────────

def contradiction_resolution_prompt(contradictions: list[str], topic: str) -> str:
    items = json.dumps(contradictions, ensure_ascii=False, indent=2)
    return f"""Des contradictions ont été détectées dans une recherche sur le sujet ci-dessous. Tranche-les en lançant des recherches web ciblées.

## Sujet
{topic}

## Contradictions à résoudre
{items}

## Tâche
Pour chaque contradiction, lance une recherche web ciblée afin de déterminer quelle version est la plus étayée. Privilégie les sources récentes et autoritatives.

## Format de réponse (JSON strict, rien d'autre)
{{
  "resolutions": [
    {{"contradiction": "...", "verdict": "...", "winning_source_url": "https://...", "confidence": "high"}}
  ]
}}"""


# ─── Phase 7 (Expert) — Primary source verification ──────────────────────────

def verification_prompt(claims: list[str], topic: str) -> str:
    claims_json = json.dumps(claims, ensure_ascii=False, indent=2)
    return f"""Vérifie les affirmations à fort enjeu ci-dessous en cherchant des SOURCES PRIMAIRES (sites gouvernementaux, institutions, publications scientifiques officielles).

## Sujet
{topic}

## Affirmations à vérifier
{claims_json}

## Tâche
Pour chaque affirmation, lance une recherche web ciblée vers des sources primaires. Indique si une source primaire la confirme.

## Format de réponse (JSON strict, rien d'autre)
{{
  "verifications": [
    {{"claim": "...", "verified_primary": true, "primary_source_url": "https://...", "note": "..."}}
  ]
}}"""
