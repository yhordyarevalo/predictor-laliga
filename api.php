<?php
// Descarga los CSV de La Liga (football-data.co.uk) con caché. Mismo formato que server.js.
const TTL = 21600;       // 6 horas
const MIN_FORCE = 300;   // "volver a descargar": como mucho cada 5 minutos

function download($url) {
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_TIMEOUT => 15]);
        $body = curl_exec($ch);
        $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = curl_error($ch);
        if ($body === false || $code !== 200) throw new Exception($err ?: "HTTP $code");
        return $body;
    }
    $body = @file_get_contents($url, false, stream_context_create(['http' => ['timeout' => 15]]));
    if ($body === false) throw new Exception('fallo de descarga');
    return $body;
}

$now = time();
$start = (int)date('n') >= 7 ? (int)date('Y') : (int)date('Y') - 1;
$force = isset($_GET['force']);
$out = ['seasons' => [], 'errors' => []];

foreach ([$start - 1, $start] as $y) {
    $code = substr((string)$y, 2) . substr((string)($y + 1), 2);
    $file = sys_get_temp_dir() . '/predictor-' . md5(__DIR__) . "-SP1-$code.csv";
    $age = is_file($file) ? $now - filemtime($file) : null;
    if ($age !== null && $age < ($force ? MIN_FORCE : TTL)) {
        $out['seasons'][] = ['start' => $y, 'csv' => file_get_contents($file), 'stale' => false];
        continue;
    }
    try {
        $csv = download("https://www.football-data.co.uk/mmz4281/$code/SP1.csv");
        if (strpos($csv, 'HomeTeam') === false) throw new Exception('la respuesta no es el CSV esperado');
        @file_put_contents($file, $csv, LOCK_EX);
        $out['seasons'][] = ['start' => $y, 'csv' => $csv, 'stale' => false];
    } catch (Exception $e) {
        if ($age !== null) $out['seasons'][] = ['start' => $y, 'csv' => file_get_contents($file), 'stale' => true];
        else $out['errors'][] = "No se pudo descargar la temporada $code: " . $e->getMessage();
    }
}

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
echo json_encode($out, JSON_INVALID_UTF8_SUBSTITUTE);
