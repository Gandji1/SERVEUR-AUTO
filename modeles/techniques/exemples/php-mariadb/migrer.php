<?php
// Migrations MariaDB (APP-06) : fichiers migrations/NNN_nom.sql dans l'ordre, journal schema_migrations, rejouable.
// ETAPE_SCHEMA limite l'étape maximale (voir l'exemple web-avec-base). MariaDB valide le DDL à chaque instruction
// (pas de transaction sur DDL) : une migration doit donc rester petite et rejouable.
declare(strict_types=1);
require __DIR__ . '/lib.php';

$etape = (int)(getenv('ETAPE_SCHEMA') ?: 999);
$dossier = $argv[1] ?? __DIR__ . '/migrations';
$bd = bd();
$bd->query('CREATE TABLE IF NOT EXISTS schema_migrations (nom VARCHAR(190) PRIMARY KEY, appliquee_le TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)');
$faites = array_column($bd->query('SELECT nom FROM schema_migrations')->fetch_all(MYSQLI_ASSOC), 'nom');
$fichiers = glob($dossier . '/[0-9][0-9][0-9]_*.sql') ?: [];
sort($fichiers);
$n = 0;
foreach ($fichiers as $f) {
    $nom = basename($f);
    if ((int)substr($nom, 0, 3) > $etape || in_array($nom, $faites, true)) { continue; }
    if ($bd->multi_query((string)file_get_contents($f))) { do { if ($r = $bd->store_result()) { $r->free(); } } while ($bd->more_results() && $bd->next_result()); }
    $q = $bd->prepare('INSERT INTO schema_migrations (nom) VALUES (?)');
    $q->bind_param('s', $nom);
    $q->execute();
    $n++;
    echo "migration $nom appliquée\n";
}
echo "migrations : $n appliquée(s)\n";
