// Exemple « base de données » : lit DATABASE_URL et en décrit les éléments sans l'afficher en entier (jamais de secret
// dans un journal). La connexion elle-même relève du pilote de l'application (pg, mysql2…).
const url = new URL(process.env.DATABASE_URL ?? '');
console.log(
  JSON.stringify({
    protocole: url.protocol,
    hote: url.hostname,
    base: url.pathname.slice(1),
    sslmode: url.searchParams.get('sslmode'),
  }),
);
