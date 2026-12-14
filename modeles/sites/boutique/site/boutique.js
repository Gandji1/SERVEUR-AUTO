// Boutique simple : catalogue lu dans catalogue.json (même origine), panier gardé dans le navigateur
// (localStorage), commande transmise par courriel (lien mailto). Aucun appel à un service extérieur.
const CLE = 'panier-v1';
const lirePanier = () => {
  try {
    return JSON.parse(localStorage.getItem(CLE) ?? '{}');
  } catch {
    return {};
  }
};
const ecrirePanier = (p) => {
  try {
    localStorage.setItem(CLE, JSON.stringify(p));
  } catch {
    /* navigation privée : le panier reste vide */
  }
};
const monnaie = (n, devise) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: devise }).format(n);
const catalogue = await (await fetch('catalogue.json')).json();

const liste = document.querySelector('#produits');
if (liste) {
  for (const p of catalogue.produits) {
    const carte = document.createElement('article');
    carte.className = 'carte';
    const img = document.createElement('img');
    img.src = p.image;
    img.alt = p.nom;
    img.width = 400;
    img.height = 240;
    img.loading = 'lazy';
    const titre = document.createElement('h3');
    titre.textContent = p.nom;
    const desc = document.createElement('p');
    desc.textContent = p.description;
    const prix = document.createElement('p');
    prix.className = 'prix';
    prix.textContent = monnaie(p.prix, catalogue.devise);
    const bouton = document.createElement('button');
    bouton.type = 'button';
    bouton.className = 'bouton';
    bouton.textContent = 'Ajouter au panier';
    bouton.addEventListener('click', () => {
      const panier = lirePanier();
      panier[p.id] = (panier[p.id] ?? 0) + 1;
      ecrirePanier(panier);
      bouton.textContent = 'Ajouté';
    });
    carte.append(img, titre, desc, prix, bouton);
    liste.append(carte);
  }
}

const corps = document.querySelector('#lignes');
if (corps) {
  const panier = lirePanier();
  let total = 0;
  const lignes = [];
  for (const p of catalogue.produits) {
    const q = panier[p.id] ?? 0;
    if (q === 0) continue;
    total += q * p.prix;
    lignes.push(`${q} x ${p.nom}`);
    const tr = document.createElement('tr');
    for (const t of [p.nom, String(q), monnaie(q * p.prix, catalogue.devise)]) {
      const td = document.createElement('td');
      td.textContent = t;
      tr.append(td);
    }
    corps.append(tr);
  }
  document.querySelector('#total').textContent = monnaie(total, catalogue.devise);
  const commander = document.querySelector('#commander');
  if (lignes.length > 0) {
    const sujet = encodeURIComponent('Commande');
    const texte = encodeURIComponent(`${lignes.join('\n')}\nTotal : ${monnaie(total, catalogue.devise)}`);
    commander.href = `mailto:${catalogue.contact}?subject=${sujet}&body=${texte}`;
  } else {
    commander.hidden = true;
  }
  document.querySelector('#vider').addEventListener('click', () => {
    ecrirePanier({});
    location.reload();
  });
}
