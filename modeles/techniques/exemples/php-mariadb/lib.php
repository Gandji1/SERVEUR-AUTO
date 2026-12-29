<?php
declare(strict_types=1);

function reponse(int $statut, string $corps, string $type = 'application/json; charset=utf-8'): never
{
    http_response_code($statut);
    header('Content-Type: ' . $type);
    header('Cache-Control: no-store');
    echo $corps;
    exit;
}

/** Connexion MariaDB d'après DATABASE_URL (§10.4). */
function bd(): mysqli
{
    static $c = null;
    if ($c instanceof mysqli) { return $c; }
    $u = parse_url((string)getenv('DATABASE_URL'));
    if ($u === false || !isset($u['host'], $u['user'], $u['path'])) { throw new RuntimeException('DATABASE_URL absente ou invalide'); }
    mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
    $c = new mysqli($u['host'], rawurldecode($u['user']), rawurldecode($u['pass'] ?? ''), ltrim($u['path'], '/'), (int)($u['port'] ?? 3306));
    $c->set_charset('utf8mb4');
    return $c;
}
