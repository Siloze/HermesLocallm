# Generated Frontend Artifacts

Ce dossier est généré automatiquement par le script:

```bash
npm run generate:modules
```

## Ne pas éditer à la main

- `module-frontends.ts` est produit automatiquement.
- `hermes-modules/` est une copie générée des frontends déclarés côté backend Hermes.
- Toute modification manuelle ici peut être écrasée au prochain `generate:modules`.

## Source de vérité

Les modules sont déclarés côté contrat Hermes, puis leurs assets frontend sont exposés par l'API Hermes:

```text
srcs/hermes/contract/contract.json
srcs/hermes/store/src/modules/<module>/backend/
srcs/hermes/store/src/modules/<module>/frontend/
```

Le générateur:

1. tente d'abord de lire les assets locaux dans `src/app/generated/hermes-modules/`
2. si Hermes est joignable et que les hashes diffèrent, il resynchronise uniquement les modules modifiés
3. réécrit certains imports pour le shell Angular
4. régénère `src/app/generated/module-frontends.ts`

## Workflow habituel

Quand un module change:

1. modifier le frontend ou le manifest du module côté Hermes
2. resynchroniser les fichiers générés côté Edge si nécessaire
3. relancer `npm run generate:modules` ou reconstruire `edge`
4. rebuild `edge` si le bundle Angular doit être régénéré

Pour forcer une resynchronisation distante, définir:

```bash
HERMES_MODULES_SYNC_MODE=remote
```

Le mode par défaut reste `auto`, ce qui tente la synchro distante mais retombe sur les fichiers déjà générés si Hermes n'est pas accessible.

## Raccourci mental

- backend module changé -> redémarrer Hermes puis `generate:modules`
- frontend Angular build changé -> rebuild `edge`
- ne pas modifier les fichiers générés directement
