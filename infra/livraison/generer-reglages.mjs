// Génère docs/exploitation/reglages.md depuis infra/installation/reglages.json (une seule source de vérité).
// Usage : node infra/livraison/generer-reglages.mjs > docs/exploitation/reglages.md
// Aucune valeur secrète n'est lue ni écrite : le JSON ne porte que des noms, des natures et des renvois.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const racine = new URL('../../', import.meta.url);
const d = JSON.parse(readFileSync(new URL('infra/installation/reglages.json', racine), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('infra/installation/inventaire.schema.json', racine), 'utf8'));
const annotations = new Map(d.inventaire.map((r) => [r.chemin, r]));
/** Parcourt le schéma : un champ par propriété, dans l'ordre du schéma (les éléments de tableau portent « [] »). */
function champs(noeud, prefixe, sortie) {
  for (const [k, v] of Object.entries(noeud.properties ?? {})) {
    const chemin = prefixe === '' ? k : `${prefixe}.${k}`;
    sortie.push({ chemin, type: v.type, obligatoire: (noeud.required ?? []).includes(k) });
    champs(v, chemin, sortie);
    if (v.type === 'array' && v.items?.type === 'object') champs(v.items, `${chemin}[]`, sortie);
  }
  return sortie;
}
const rolesInventaire = schema.properties.machines.items.properties.roles.items.enum;
const c = (t) => String(t).replaceAll('|', '\\|').replaceAll('\n', ' ');
const ligne = (...cellules) => `| ${cellules.map(c).join(' | ')} |`;
const sortie = [];
const p = (t = '') => sortie.push(t);

p('# Référence unique des réglages de SouverainNet');
p();
p(
  '<!-- Généré par infra/livraison/generer-reglages.mjs depuis infra/installation/reglages.json : ne pas éditer à la main (tests/infra/reglages.test.ts compare les deux). -->',
);
p();
p(
  "Ce fichier est LE point de départ de l'installation : tout ce que le MOA règle y figure, avec sa nature, son caractère obligatoire, sa valeur par défaut quand une source (TDR, errata, registre des décisions) la fixe, le lieu où la saisir et le document de référence. Il ne contient AUCUNE valeur secrète ni réelle (ENG-10). Rien n'est à coder le jour de l'installation (ENG-08).",
);
p();
p(d.avertissement);
p();
p('Lecture des colonnes :');
p();
p(
  "- **Nature** : `secret` (à tirer du coffre, jamais dans le dépôt), `config` (valeur non secrète), `fichier` (chemin d'un fichier qui porte la valeur), `automatique` (posée par la plateforme).",
);
p(
  "- **Obligatoire** : jugé d'après le code lu (`apps/api/src`, `infra/installation`). « tout ou rien » : un groupe de variables qui s'active ensemble.",
);
p(
  "- **Défaut** : « aucun » = rien n'est posé ; une valeur citée est celle du code ; elle n'a une source (TDR, errata, registre) que si la colonne le dit ; sinon : « à décider par le MOA ».",
);
p("- **Lieu de saisie** : inventaire, fichier d'environnement, coffre, fichier déposé, panneau.");
p();
p("## 1. Variables de l'API (profil `prod`)");
p();
p(
  'Détail du sens de chaque variable : `docs/exploitation/variables-api.md`. Modèle sans valeur : `infra/installation/variables-api.exemple.env`. Liste des obligatoires et de leur origine (générée ou fournie) : `infra/installation/variables-api.obligatoires`.',
);
p();
p(ligne('Nom', 'Nature', 'Obligatoire', 'Défaut', 'Lieu de saisie', 'Renvoi', 'Remarque'));
p(ligne('---', '---', '---', '---', '---', '---', '---'));
for (const r of d.api) p(ligne(`\`${r.nom}\``, r.nature, r.obligatoire, r.defaut, r.lieu, r.renvoi, r.note));
p();
p('## 2. Installateur, vérifications et outils');
p();
p(
  "Variables lues par `infra/installation/*.sh` et par `infra/livraison/construire.sh`. La plupart servent aux essais : sur une vraie machine, aucune n'est à poser, sauf mention contraire.",
);
p();
p(ligne('Nom', 'Nature', 'Obligatoire', 'Défaut', 'Lieu de saisie', 'Renvoi', 'Remarque'));
p(ligne('---', '---', '---', '---', '---', '---', '---'));
for (const r of d.installateur) p(ligne(`\`${r.nom}\``, r.nature, r.obligatoire, r.defaut, r.lieu, r.renvoi, r.note));
p();
p("## 3. L'inventaire (`inventaire.yaml`)");
p();
p(
  "Modèles : `infra/installation/inventaire.exemple.yaml` (une machine ou deux) et `infra/installation/inventaire.exemple-multipostes.yaml` (neuf machines). Schéma : `infra/installation/inventaire.schema.json`. Validation : `./installer valider inventaire.yaml`. Aucun secret ne s'écrit dans l'inventaire. « Obligatoire » vaut au sein de l'objet qui le porte.",
);
p();
p(`Rôles admis pour \`machines[].roles\` (liste du schéma) : ${rolesInventaire.map((r) => `\`${r}\``).join(', ')}.`);
p();
p(ligne('Champ', 'Type', 'Obligatoire', 'Défaut', 'Lieu de saisie', 'Renvoi', 'Sens'));
p(ligne('---', '---', '---', '---', '---', '---', '---'));
for (const f of champs(schema, '', [])) {
  const r = annotations.get(f.chemin);
  p(
    ligne(
      `\`${f.chemin}\``,
      f.type,
      f.obligatoire ? 'oui' : 'non',
      r?.defaut ?? 'à décider par le MOA',
      'inventaire (`inventaire.yaml`, hors dépôt)',
      r?.renvoi ?? 'infra/installation/inventaire.schema.json',
      r?.note ?? 'voir le schéma (champ ajouté sans annotation)',
    ),
  );
}
p();
p('## 4. Fichiers que le MOA dépose (hors dépôt, mode 0600)');
p();
p("Dossier : `/etc/souverain/secrets/`. L'installateur ne les écrase jamais et ne les affiche jamais.");
p();
p(ligne('Fichier', 'Nature', 'Obligatoire', 'Fourni par', 'Renvoi'));
p(ligne('---', '---', '---', '---', '---'));
for (const r of d.fichiers_moa) p(ligne(`\`${r.nom}\``, r.nature, r.obligatoire, r.fourni_par, r.renvoi));
p();
p(
  "Les secrets de la machine (`pg-migration`, `pg-app`, `valkey`, `cle-curseurs`, `cle-crochets`, `garage-*`, `mariadb-racine`, `cle-tsig`) sont tirés sur place par l'installateur : ne pas les fournir.",
);
p();
p('## 5. Valeurs posées sans source : à décider par le MOA');
p();
p(
  'Rassemblées depuis `docs/suivi/decisions-moa-a-signer.md` et `docs/suivi/coordination.md`. La colonne « Valeur posée » est celle du code ou du document de coordination, citée telle quelle ; elle ne vaut pas décision. Les colonnes « Décision » et « Approuvé par » restent au MOA : elles ne sont pas remplies ici.',
);
p();
p(ligne('Id', 'Sujet', 'Valeur posée', 'Où elle se règle', 'Renvoi'));
p(ligne('---', '---', '---', '---', '---'));
for (const r of d.sans_source) p(ligne(r.id, r.sujet, r.valeur_posee, r.ou_se_regle, r.renvoi));
p();
p("## 6. Ce qui n'est pas un réglage");
p();
p('- Les versions des composants : `versions.lock` (jamais « latest »), changement par ADR uniquement (ENG-01).');
p(
  '- Les clés racine, les certificats de signature de code et les clés de signature des archives : cérémonies du MOA, hors machines et hors dépôt (ENG-10).',
);
p(
  "- Les machines, batteries et onduleurs : choix et câblage du MOA ; pour l'installateur, une machine reste une machine Ubuntu 26.04 x86_64.",
);
p();
process.stdout.write(`${sortie.join('\n')}\n`);
