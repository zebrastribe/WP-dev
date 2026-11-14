<?php
/**
 * wp-dev admin: load/save wp-dev.config.json from the browser (same origin as /admin/).
 * Config and logs are bind-mounted at /wp-dev-repo/ (see docker-compose.yml).
 * Auth: unlock via POST action=auth (HttpOnly session + X-WP-DEV-Nonce on mutations), or legacy header X-WP-DEV-Admin-Token.
 * POST action=save-docker-env: JSON {"WPDEV_SIMPLY_API_KEY":"…"} → upserts into bind-mounted docker/.env (not the whole docker/ tree).
 * Validation uses wp-dev.config.schema.json (generated from Zod via `npm run generate:schema`).
 * Appends one line per request to /wp-dev-repo/logs/wp-dev-admin-api.log (no request body logged).
 */
declare(strict_types=1);

require_once __DIR__ . '/schema-validate.inc.php';
require_once __DIR__ . '/auth-session.inc.php';
require_once __DIR__ . '/runner-proxy.inc.php';

wpdev_enforce_local_admin_only();

header('Content-Type: application/json; charset=utf-8');

$repoRoot = '/wp-dev-repo';
$configPath = $repoRoot . '/wp-dev.config.json';
$dockerDir = $repoRoot . '/docker';
$dockerEnvPath = $dockerDir . '/.env';
$dockerEnvExamplePath = $dockerDir . '/.env.example';
$logDir = $repoRoot . '/logs';
$logFile = $logDir . '/wp-dev-admin-api.log';
$schemaPath = __DIR__ . '/wp-dev.config.schema.json';

/**
 * @param array<string, string> $updates
 */
function wpdev_upsert_dotenv_file(string $path, array $updates): void
{
    $filtered = [];
    foreach ($updates as $k => $v) {
        if (!is_string($k) || !is_string($v) || $v === '') {
            continue;
        }
        if (preg_match('/[\r\n\0]/', $v) === 1) {
            throw new InvalidArgumentException('invalid env value for ' . $k);
        }
        $filtered[$k] = $v;
    }
    if (count($filtered) === 0) {
        return;
    }
    $cur = is_file($path) ? (string) file_get_contents($path) : '';
    $next = $cur;
    foreach ($filtered as $k => $v) {
        $line = $k . '=' . $v;
        $pat = '/^' . preg_quote($k, '/') . '=.*$/m';
        if (preg_match($pat, $next) === 1) {
            // Escape $ and \ so secret values like "$1pass" are not mangled by preg_replace.
            $repl = str_replace(['\\', '$'], ['\\\\', '\\$'], $line);
            $next = preg_replace($pat, $repl, $next, 1);
        } else {
            $next = $next === '' ? ($line . "\n") : (rtrim($next) . "\n" . $line . "\n");
        }
    }
    // In-place write. rename() replaces the inode and breaks a file bind mount.
    if (file_put_contents($path, $next, LOCK_EX) === false) {
        throw new RuntimeException('write_failed');
    }
    // Secrets: owner + www-data group only (host CLI + admin API). Not world-readable.
    @chmod($path, 0660);
    $dir = dirname($path);
    if (is_dir($dir)) {
        // Never 0777 — keep group-writable for host tools, not world-writable.
        @chmod($dir, 0775);
    }
}

function wpdev_dotenv_value(string $path, string $key): ?string
{
    if (!is_file($path) || !is_readable($path)) {
        return null;
    }
    $raw = (string) file_get_contents($path);
    // Accept common dotenv variants:
    //   KEY=value
    //   export KEY=value
    // with optional leading/trailing whitespace.
    $pat = '/^\s*(?:export\s+)?' . preg_quote($key, '/') . '\s*=\s*(.*)\s*$/m';
    if (preg_match($pat, $raw, $m) !== 1) {
        return null;
    }
    $v = trim((string) ($m[1] ?? ''));
    if ($v === '') {
        return null;
    }
    $q1 = substr($v, 0, 1);
    $q2 = substr($v, -1);
    if (($q1 === '"' && $q2 === '"') || ($q1 === "'" && $q2 === "'")) {
        $v = substr($v, 1, -1);
    }
    $v = trim($v);
    return $v === '' ? null : $v;
}

function wpdev_resolve_admin_save_token(string $envPath): string
{
    $fromEnv = getenv('WPDEV_ADMIN_SAVE_TOKEN');
    if (is_string($fromEnv) && trim($fromEnv) !== '') {
        return trim($fromEnv);
    }
    $fromFile = wpdev_dotenv_value($envPath, 'WPDEV_ADMIN_SAVE_TOKEN');
    return is_string($fromFile) && $fromFile !== '' ? $fromFile : '';
}

$token = wpdev_resolve_admin_save_token($dockerEnvPath);

function wpdev_simply_api_key(): ?string
{
    global $dockerEnvPath;
    $fromEnv = getenv('WPDEV_SIMPLY_API_KEY');
    if (is_string($fromEnv) && trim($fromEnv) !== '') {
        return trim($fromEnv);
    }
    return wpdev_dotenv_value($dockerEnvPath, 'WPDEV_SIMPLY_API_KEY');
}

function wpdev_parse_http_status_from_headers(array $headers): int
{
    foreach ($headers as $h) {
        if (!is_string($h)) {
            continue;
        }
        if (preg_match('/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/i', $h, $m) === 1) {
            return (int) $m[1];
        }
    }
    return 0;
}

function wpdev_header_value(array $headers, string $name): ?string
{
    $want = strtolower($name);
    foreach ($headers as $h) {
        if (!is_string($h)) {
            continue;
        }
        $p = strpos($h, ':');
        if ($p === false) {
            continue;
        }
        $k = strtolower(trim(substr($h, 0, $p)));
        if ($k !== $want) {
            continue;
        }
        $v = trim(substr($h, $p + 1));
        return $v !== '' ? $v : null;
    }
    return null;
}

function wpdev_json_error(int $status, string $error, ?string $detail = null): void
{
    http_response_code($status);
    $o = ['ok' => false, 'error' => $error];
    if ($detail !== null && $detail !== '') {
        $o['detail'] = $detail;
    }
    echo json_encode($o, JSON_UNESCAPED_SLASHES);
}

function wpdev_require_mutation_token(string $token, string $action): void
{
    if ($token === '') {
        wpdev_json_error(503, 'token_not_configured', 'Set WPDEV_ADMIN_SAVE_TOKEN in docker/.env and restart.');
        wpdev_admin_api_log("POST {$action} 503 token_not_configured");
        exit;
    }
    if (wpdev_admin_auth_ok($token, true)) {
        return;
    }
    wpdev_json_error(403, 'forbidden', 'Unlock admin in the browser or send a valid admin token and nonce.');
    wpdev_admin_api_log("POST {$action} 403 forbidden");
    exit;
}

/** Require admin token for sensitive GET/POST actions (503 when token not configured). */
function wpdev_require_admin_token(string $token, string $action): void
{
    if ($token === '') {
        wpdev_json_error(503, 'token_not_configured', 'Set WPDEV_ADMIN_SAVE_TOKEN in docker/.env and restart.');
        wpdev_admin_api_log("{$action} 503 token_not_configured");
        exit;
    }
    if (wpdev_admin_auth_ok($token, false)) {
        return;
    }
    wpdev_json_error(403, 'forbidden', 'Unlock admin in the browser or send a valid admin token.');
    wpdev_admin_api_log("{$action} 403 forbidden");
    exit;
}

/** @deprecated alias — always requires token now */
function wpdev_require_admin_token_if_configured(string $token, string $action): void
{
    wpdev_require_admin_token($token, $action);
}

function wpdev_is_blocked_db_host(string $host): bool
{
    $h = strtolower(trim($host));
    // mysqli persistent prefix — strip before checks.
    if (str_starts_with($h, 'p:')) {
        $h = substr($h, 2);
    }
    if (
        $h === '' ||
        $h === 'db' ||
        $h === 'wordpress' ||
        $h === 'terminal' ||
        $h === 'localhost' ||
        $h === '127.0.0.1' ||
        $h === '127.1' ||
        $h === '0.0.0.0' ||
        $h === '::1' ||
        $h === 'host.docker.internal'
    ) {
        return true;
    }
    if (filter_var($h, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
        if (str_starts_with($h, '10.') || str_starts_with($h, '192.168.') || str_starts_with($h, '127.')) {
            return true;
        }
        if (preg_match('/^172\\.(1[6-9]|2\\d|3[0-1])\\./', $h) === 1) {
            return true;
        }
        if (str_starts_with($h, '169.254.')) {
            return true;
        }
    }
    // IPv6 ULA / link-local / loopback forms.
    if (str_starts_with($h, 'fe80:') || str_starts_with($h, 'fc') || str_starts_with($h, 'fd') || str_starts_with($h, '::ffff:127.')) {
        return true;
    }
    return false;
}

/**
 * @return list<string>
 */
function wpdev_config_url_hosts(string $configPath): array
{
    if (!is_file($configPath) || !is_readable($configPath)) {
        return [];
    }
    $raw = file_get_contents($configPath);
    $cfg = is_string($raw) && $raw !== '' ? json_decode($raw, true) : null;
    if (!is_array($cfg)) {
        return [];
    }
    $hosts = [];
    foreach (['local', 'staging', 'production'] as $env) {
        if (!isset($cfg[$env]) || !is_array($cfg[$env])) {
            continue;
        }
        $u = $cfg[$env]['url'] ?? null;
        if (!is_string($u) || trim($u) === '') {
            continue;
        }
        $p = parse_url(trim($u));
        $host = is_array($p) ? strtolower((string) ($p['host'] ?? '')) : '';
        if ($host !== '') {
            $hosts[] = $host;
        }
    }
    return array_values(array_unique($hosts));
}

function wpdev_url_host_allowed(string $url, string $configPath): bool
{
    $p = parse_url(trim($url));
    if (!is_array($p)) {
        return false;
    }
    $host = strtolower((string) ($p['host'] ?? ''));
    if ($host === '') {
        return false;
    }
    $allowed = wpdev_config_url_hosts($configPath);
    return in_array($host, $allowed, true);
}

function wpdev_parse_main_domain(string $raw): ?string
{
    $s = strtolower(trim($raw));
    if ($s === '') {
        return null;
    }
    $s = preg_replace('#^https?://#', '', $s);
    $host = preg_split('#[/:]#', $s)[0] ?? '';
    if ($host === '') {
        return null;
    }
    if (str_starts_with($host, 'www.')) {
        $host = substr($host, 4);
    }
    return preg_match('/^[a-z0-9.-]+$/', $host) === 1 ? $host : null;
}

function wpdev_is_ipv4(?string $s): bool
{
    return is_string($s) && filter_var(trim($s), FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false;
}

function wpdev_normalize_dns_name(string $s): string
{
    return rtrim(strtolower(trim($s)), '.');
}

function wpdev_dns_name_matches_fqdn(string $name, string $fqdn, string $apex): bool
{
    $n = wpdev_normalize_dns_name($name);
    $f = wpdev_normalize_dns_name($fqdn);
    $a = wpdev_normalize_dns_name($apex);
    if ($n === $f) {
        return true;
    }
    // Some APIs return short labels (e.g. "staging") instead of full FQDN.
    if ($n !== '' && strpos($n, '.') === false) {
        return ($n . '.' . $a) === $f;
    }
    return false;
}

function wpdev_domain_slug(string $host): string
{
    return str_replace('.', '-', strtolower($host));
}

/**
 * @param array<string, string> $headers
 * @return array{status:int, body:string}
 */
function wpdev_http_request(
    string $method,
    string $url,
    array $headers,
    ?string $body,
    bool $followRedirects = true,
): array {
    $hasUa = false;
    foreach ($headers as $k => $_v) {
        if (strtolower((string) $k) === 'user-agent') {
            $hasUa = true;
            break;
        }
    }
    if (!$hasUa) {
        $headers['User-Agent'] = 'wp-dev-admin/1.0 (+https://github.com/zebrastribe/WP-dev)';
    }
    $headerLines = [];
    foreach ($headers as $k => $v) {
        $headerLines[] = $k . ': ' . $v;
    }
    $ctx = stream_context_create([
        'http' => [
            'method' => $method,
            'header' => implode("\r\n", $headerLines) . "\r\n",
            'timeout' => 20,
            'ignore_errors' => true,
            'follow_location' => $followRedirects ? 1 : 0,
            'content' => $body ?? '',
        ],
        'ssl' => [
            'verify_peer' => true,
            'verify_peer_name' => true,
        ],
    ]);
    $res = @file_get_contents($url, false, $ctx);
    $respHeaders = isset($http_response_header) && is_array($http_response_header)
        ? $http_response_header
        : [];
    $status = wpdev_parse_http_status_from_headers($respHeaders);
    if ($res === false && $status === 0) {
        return ['status' => 0, 'body' => '', 'headers' => []];
    }
    return [
        'status' => $status,
        'body' => is_string($res) ? $res : '',
        'headers' => $respHeaders,
    ];
}

/**
 * @return array{ok:true, json:mixed}|array{ok:false, status:int, detail:string}
 */
function wpdev_simply_json(
    string $account,
    string $key,
    string $method,
    string $path,
    ?array $payload
): array {
    $url = 'https://api.simply.com/2' . (str_starts_with($path, '/') ? $path : ('/' . $path));
    $auth = base64_encode($account . ':' . $key);
    $headers = [
        'Authorization' => 'Basic ' . $auth,
        'Accept' => 'application/json',
    ];
    $body = null;
    if ($payload !== null) {
        $headers['Content-Type'] = 'application/json';
        $body = (string) json_encode($payload, JSON_UNESCAPED_SLASHES);
    }
    $r = wpdev_http_request($method, $url, $headers, $body);
    if ($r['status'] < 200 || $r['status'] >= 300) {
        return [
            'ok' => false,
            'status' => $r['status'] > 0 ? $r['status'] : 502,
            'detail' => substr($r['body'], 0, 240),
        ];
    }
    $json = json_decode($r['body'], true);
    if (!is_array($json)) {
        return ['ok' => false, 'status' => 502, 'detail' => 'Simply API returned non-JSON'];
    }
    return ['ok' => true, 'json' => $json];
}

function wpdev_admin_api_log(string $message): void
{
    global $logDir, $logFile;
    if (!is_dir($logDir)) {
        @mkdir($logDir, 0750, true);
    }
    $ip = $_SERVER['REMOTE_ADDR'] ?? '-';
    $line = date('c') . " ip={$ip} " . $message . "\n";
    @file_put_contents($logFile, $line, FILE_APPEND | LOCK_EX);
}

/**
 * @return array<string, mixed>
 */
/**
 * @return list<string>
 */
function wpdev_custom_theme_slugs(string $themesDir): array
{
    if (!is_dir($themesDir)) {
        return [];
    }
    $out = [];
    foreach (scandir($themesDir) ?: [] as $name) {
        if ($name === '.' || $name === '..') {
            continue;
        }
        if (preg_match('/^twenty(ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|twentyone|twentytwo|twentythree|twentyfour|twentyfive)$/', $name)) {
            continue;
        }
        $path = $themesDir . '/' . $name;
        if (!is_dir($path)) {
            continue;
        }
        if (is_file($path . '/style.css') || is_file($path . '/theme/style.css')) {
            $out[] = $name;
        }
    }
    sort($out);
    return $out;
}

/** True when the theme defines an npm "production" script. */
function wpdev_theme_has_production_script(string $themeAbs): bool
{
    $candidates = [$themeAbs . '/package.json', dirname($themeAbs) . '/package.json'];
    foreach ($candidates as $pkg) {
        if (!is_file($pkg)) {
            continue;
        }
        $raw = json_decode((string) file_get_contents($pkg), true);
        $script = is_array($raw) ? ($raw['scripts']['production'] ?? null) : null;
        if (is_string($script) && trim($script) !== '') {
            return true;
        }
    }
    return false;
}

/**
 * Theme used by theme-only sync (same defaults as CLI resolveTheme*).
 * @return array{slug: string, name: string, path: string, source: string, builds: bool}
 */
function wpdev_resolve_sync_theme(string $configPath, string $wpRoot): array
{
    $slug = '';
    $themePathRel = '';
    $source = 'default';
    if (is_file($configPath) && is_readable($configPath)) {
        $cfg = json_decode((string) file_get_contents($configPath), true);
        if (is_array($cfg) && isset($cfg['local']) && is_array($cfg['local'])) {
            $local = $cfg['local'];
            if (!empty($local['themeSlug']) && is_string($local['themeSlug'])) {
                $slug = trim($local['themeSlug']);
                $source = 'themeSlug';
            }
            if (!empty($local['themePath']) && is_string($local['themePath'])) {
                $themePathRel = trim($local['themePath']);
                if ($slug === '') {
                    $source = 'themePath';
                    $slug = basename(rtrim(str_replace('\\', '/', $themePathRel), '/'));
                }
            }
        }
    }
    if ($slug === '') {
        $slug = 'agency-starter';
        $source = 'default';
        $themesDir = rtrim($wpRoot, '/') . '/wp-content/themes';
        if (!is_dir($themesDir . '/' . $slug)) {
            $custom = wpdev_custom_theme_slugs($themesDir);
            if (count($custom) === 1) {
                $slug = $custom[0];
                $source = 'installed';
            }
        }
    }

    $absCandidates = [];
    if ($themePathRel !== '') {
        // Config paths are repo-relative; in the container the theme usually lives under wpRoot.
        $absCandidates[] = $wpRoot . '/' . ltrim(preg_replace('#^(\.\./)+#', '', str_replace('\\', '/', $themePathRel)), '/');
        if (str_contains($themePathRel, 'wp-content/themes/')) {
            $absCandidates[] = $wpRoot . '/wp-content/themes/' . basename(rtrim(str_replace('\\', '/', $themePathRel), '/'));
        }
    }
    $absCandidates[] = $wpRoot . '/wp-content/themes/' . $slug;

    $themeAbs = '';
    foreach ($absCandidates as $cand) {
        if (is_dir($cand)) {
            $themeAbs = $cand;
            break;
        }
    }
    if ($themeAbs === '') {
        $themeAbs = $wpRoot . '/wp-content/themes/' . $slug;
    }

    $name = $slug;
    $style = is_file($themeAbs . '/style.css')
        ? $themeAbs . '/style.css'
        : (is_file($themeAbs . '/theme/style.css') ? $themeAbs . '/theme/style.css' : '');
    if ($style !== '') {
        $header = substr((string) file_get_contents($style), 0, 8192);
        if (preg_match('/^\s*\*?\s*Theme Name:\s*(.+)$/mi', $header, $m)) {
            $name = trim($m[1]);
        }
        if ($source !== 'themeSlug' && preg_match('/^\s*\*?\s*Text Domain:\s*(.+)$/mi', $header, $m2)) {
            $fromStyle = strtolower(preg_replace('/[^a-z0-9-]/', '', str_replace(' ', '-', trim($m2[1]))));
            if ($fromStyle !== '') {
                $slug = $fromStyle;
                if ($source === 'default') {
                    $source = 'style.css';
                }
            }
        }
    }

    return [
        'slug' => $slug,
        'name' => $name,
        'path' => 'wp-content/themes/' . $slug,
        'source' => $source,
        'builds' => wpdev_theme_has_production_script($themeAbs),
    ];
}

function wpdev_local_status(): array
{
    global $configPath, $dockerEnvPath;
    $wpRoot = '/var/www/html';
    $configPresent = is_file($configPath) && is_readable($configPath);
    $configIsExample = false;
    if ($configPresent) {
        $raw = (string) file_get_contents($configPath);
        $configIsExample = str_contains($raw, 'example.invalid');
    }
    $adminBuilt = is_file($wpRoot . '/admin/index.html');
    $wpConfigPresent = is_file($wpRoot . '/wp-config.php');

    $pluginDirs = [];
    $pluginsPath = $wpRoot . '/wp-content/plugins';
    if (is_dir($pluginsPath)) {
        foreach (scandir($pluginsPath) ?: [] as $name) {
            if ($name === '.' || $name === '..' || $name === 'index.php') {
                continue;
            }
            if (is_dir($pluginsPath . '/' . $name)) {
                $pluginDirs[] = $name;
            }
        }
    }
    $defaultPlugins = ['akismet', 'hello-dolly', 'hello'];
    $nonDefaultPlugins = array_values(array_filter(
        $pluginDirs,
        static fn(string $p): bool => !in_array(strtolower($p), $defaultPlugins, true)
    ));
    $hasSyncedPlugins = count($nonDefaultPlugins) > 0;

    $uploadsPath = $wpRoot . '/wp-content/uploads';
    $hasUploads = false;
    if (is_dir($uploadsPath)) {
        foreach (scandir($uploadsPath) ?: [] as $name) {
            if ($name === '.' || $name === '..') {
                continue;
            }
            if (is_file($uploadsPath . '/' . $name) || is_dir($uploadsPath . '/' . $name)) {
                $hasUploads = true;
                break;
            }
        }
    }

    $wpInstalled = false;
    $dbHost = getenv('WORDPRESS_DB_HOST') ?: 'db:3306';
    $dbUser = getenv('WORDPRESS_DB_USER') ?: 'wordpress';
    $dbPass = getenv('WORDPRESS_DB_PASSWORD') ?: 'wordpress';
    $dbName = getenv('WORDPRESS_DB_NAME') ?: 'wordpress';
    $prefix = getenv('WORDPRESS_TABLE_PREFIX') ?: 'wp_';
    if (!preg_match('/^[a-zA-Z0-9_]+$/', $prefix)) {
        $prefix = 'wp_';
    }
    $host = $dbHost;
    $port = 3306;
    if (str_contains($dbHost, ':')) {
        [$host, $portStr] = explode(':', $dbHost, 2);
        $port = (int) $portStr;
        if ($port <= 0) {
            $port = 3306;
        }
    }
    // PHP 8.1+ mysqli may throw on missing tables; @ does not swallow exceptions.
    // Empty DB (before first pull/install) must still return ok JSON — not a 500.
    try {
        $mysqli = @new mysqli($host, $dbUser, $dbPass, $dbName, $port);
        if ($mysqli instanceof mysqli && !$mysqli->connect_errno) {
            $table = $prefix . 'options';
            $sql = "SELECT option_value FROM `{$table}` WHERE option_name='siteurl' LIMIT 1";
            try {
                $res = $mysqli->query($sql);
                if ($res instanceof mysqli_result && $res->num_rows > 0) {
                    $row = $res->fetch_assoc();
                    $wpInstalled = is_array($row) && trim((string) ($row['option_value'] ?? '')) !== '';
                }
            } catch (Throwable $e) {
                // Table missing / wrong prefix → treat as not installed.
                $wpInstalled = false;
            }
            $mysqli->close();
        }
    } catch (Throwable $e) {
        $wpInstalled = false;
    }

    $hasSyncedContent = $hasSyncedPlugins || $hasUploads;
    $needsSetup = !$wpInstalled || !$hasSyncedContent;
    $setupPhase = 'ready';
    if (!$configPresent || $configIsExample) {
        $setupPhase = 'fresh';
    } elseif ($needsSetup) {
        $setupPhase = $wpInstalled ? 'installed-empty' : 'configured';
    }

    $writable = [
        'wpContent' => is_dir($wpRoot . '/wp-content') && is_writable($wpRoot . '/wp-content'),
        'plugins' => is_dir($pluginsPath) && is_writable($pluginsPath),
        'upgrade' => is_dir($wpRoot . '/wp-content/upgrade') && is_writable($wpRoot . '/wp-content/upgrade'),
    ];
    if (!is_dir($wpRoot . '/wp-content/upgrade')) {
        $writable['upgrade'] = is_writable($wpRoot . '/wp-content');
    }

    $theme = wpdev_resolve_sync_theme($configPath, $wpRoot);

    return [
        'configPresent' => $configPresent,
        'configIsExample' => $configIsExample,
        'adminBuilt' => $adminBuilt,
        'wpConfigPresent' => $wpConfigPresent,
        'wpInstalled' => $wpInstalled,
        'hasSyncedContent' => $hasSyncedContent,
        'hasSyncedPlugins' => $hasSyncedPlugins,
        'pluginCount' => count($pluginDirs),
        'installedPlugins' => $pluginDirs,
        'needsSetup' => $needsSetup,
        'setupPhase' => $setupPhase,
        'writable' => $writable,
        'adminUrl' => '/admin/',
        'installUrl' => '/wp-admin/install.php',
        'theme' => $theme,
        'projectFolder' => wpdev_project_folder($dockerEnvPath, $configPath),
    ];
}

/** Folder name of this local project, for the admin header. Never the full path. */
function wpdev_project_folder(string $dockerEnvPath, string $configPath): string
{
    if (is_file($dockerEnvPath) && is_readable($dockerEnvPath)) {
        $raw = (string) file_get_contents($dockerEnvPath);
        if (preg_match('/^WPDEV_HOST_PROJECT_ROOT=(.*)$/m', $raw, $m) === 1) {
            $path = trim($m[1], " \t\"'");
            $base = basename(str_replace('\\', '/', $path));
            if ($base !== '' && $base !== '.' && $base !== '/') {
                return $base;
            }
        }
    }
    if (is_file($configPath) && is_readable($configPath)) {
        $cfg = json_decode((string) file_get_contents($configPath), true);
        if (is_array($cfg) && is_string($cfg['project'] ?? null) && $cfg['project'] !== '') {
            return $cfg['project'];
        }
    }
    return '';
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = $_GET['action'] ?? '';
wpdev_admin_api_log("request method={$method} action={$action}");

if ($method === 'GET' && $action === 'auth-status') {
    wpdev_session_start();
    $authenticated = wpdev_admin_session_valid();
    $payload = [
        'ok' => true,
        'tokenConfigured' => $token !== '',
        'authenticated' => $authenticated,
    ];
    if ($authenticated) {
        $payload['nonce'] = wpdev_admin_session_nonce();
    } elseif (wpdev_is_local_admin_request()) {
        // Challenge cookie for a later auth-bootstrap POST (blocks one-shot header spoof).
        wpdev_issue_bootstrap_challenge();
    }
    wpdev_admin_api_log('GET auth-status 200 authenticated=' . ($authenticated ? '1' : '0'));
    echo json_encode($payload, JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'auth-bootstrap') {
    $bodyRaw = file_get_contents('php://input');
    $bootstrapIn = is_string($bodyRaw) && trim($bodyRaw) !== '' ? json_decode($bodyRaw, true) : null;
    $explicitUnlock = is_array($bootstrapIn) && !empty($bootstrapIn['explicit']);
    if (wpdev_admin_explicitly_logged_out() && !$explicitUnlock) {
        wpdev_json_error(403, 'forbidden', 'Sign in again with Unlock.');
        wpdev_admin_api_log('POST auth-bootstrap 403 logged_out');
        exit;
    }
    // Defense-in-depth: require WPDEV_WP_BIND_LOCAL=1 for auto-unlock (guards against
    // Docker configurations that relay LAN traffic through the gateway).
    $localCheck = wpdev_is_local_admin_request_full(true);
    if ($localCheck['ok'] !== true) {
        wpdev_json_error(403, 'forbidden', 'Auto unlock is only available on localhost.');
        wpdev_admin_api_log('POST auth-bootstrap 403 not_local: ' . ($localCheck['reason'] ?? 'unknown'));
        exit;
    }
    // Browser same-origin fetch + Origin match — Sec-Fetch-Site alone is spoofable.
    if (!wpdev_is_browser_fetch_request()) {
        wpdev_json_error(403, 'forbidden', 'Auto unlock requires a same-origin browser request.');
        wpdev_admin_api_log('POST auth-bootstrap 403 not_browser_fetch');
        exit;
    }
    if (!wpdev_consume_bootstrap_challenge()) {
        wpdev_json_error(403, 'forbidden', 'Auto unlock requires a prior auth-status challenge.');
        wpdev_admin_api_log('POST auth-bootstrap 403 missing_bootstrap_challenge');
        exit;
    }
    $resolved = $token;
    if ($resolved === '') {
        $resolved = wpdev_generate_admin_save_token();
        try {
            wpdev_upsert_dotenv_file($dockerEnvPath, ['WPDEV_ADMIN_SAVE_TOKEN' => $resolved]);
            $token = $resolved;
            wpdev_admin_api_log('POST auth-bootstrap created WPDEV_ADMIN_SAVE_TOKEN in docker/.env');
        } catch (Throwable $e) {
            wpdev_json_error(500, 'token_create_failed', $e->getMessage());
            wpdev_admin_api_log('POST auth-bootstrap 500 token_create_failed');
            exit;
        }
    }
    $nonce = wpdev_admin_session_establish();
    wpdev_admin_api_log('POST auth-bootstrap 200 session established (local)');
    echo json_encode(['ok' => true, 'nonce' => $nonce, 'bootstrapped' => true], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'auth') {
    if ($token === '') {
        wpdev_json_error(503, 'token_not_configured', 'Set WPDEV_ADMIN_SAVE_TOKEN in docker/.env and restart.');
        wpdev_admin_api_log('POST auth 503 token_not_configured');
        exit;
    }
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $provided = is_array($in) && isset($in['token']) && is_string($in['token']) ? trim($in['token']) : '';
    if ($provided === '' || !hash_equals($token, $provided)) {
        wpdev_json_error(403, 'forbidden', 'Invalid admin token.');
        wpdev_admin_api_log('POST auth 403 forbidden');
        exit;
    }
    $nonce = wpdev_admin_session_establish();
    wpdev_admin_api_log('POST auth 200 session established');
    echo json_encode(['ok' => true, 'nonce' => $nonce], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'logout') {
    wpdev_admin_session_destroy();
    wpdev_admin_api_log('POST logout 200');
    echo json_encode(['ok' => true], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'load') {
    wpdev_require_admin_token($token, 'GET load');
    if (!file_exists($configPath)) {
        http_response_code(404);
        echo json_encode(['ok' => false, 'error' => 'not_found'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('GET load 404 not_found');
        exit;
    }
    if (!is_file($configPath) || !is_readable($configPath)) {
        http_response_code(403);
        echo json_encode(
            [
                'ok' => false,
                'error' => 'unreadable',
                'detail' => 'wp-dev.config.json exists but is not readable. Check file permissions.',
            ],
            JSON_UNESCAPED_SLASHES,
        );
        wpdev_admin_api_log('GET load 403 unreadable');
        exit;
    }
    $raw = file_get_contents($configPath);
    if ($raw === false) {
        http_response_code(500);
        echo json_encode(['ok' => false, 'error' => 'read_failed'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('GET load 500 read_failed');
        exit;
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        http_response_code(422);
        echo json_encode(
            [
                'ok' => false,
                'error' => 'invalid_json',
                'detail' => 'wp-dev.config.json exists but is not valid JSON. Fix or replace the file before saving from Setup.',
            ],
            JSON_UNESCAPED_SLASHES,
        );
        wpdev_admin_api_log('GET load 422 invalid_json');
        exit;
    }
    $len = strlen($raw);
    wpdev_admin_api_log("GET load 200 bytes={$len}");
    echo $raw;
    exit;
}

if ($method === 'GET' && $action === 'project-folder') {
    echo json_encode(
        [
            'ok' => true,
            'projectFolder' => wpdev_project_folder($dockerEnvPath, $configPath),
        ],
        JSON_UNESCAPED_SLASHES,
    );
    exit;
}

if ($method === 'GET' && $action === 'local-status') {
    wpdev_require_admin_token($token, 'GET local-status');
    $status = wpdev_local_status();
    wpdev_admin_api_log('GET local-status 200');
    echo json_encode(['ok' => true, ...$status], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'simply-status') {
    wpdev_require_admin_token($token, 'GET simply-status');
    $key = wpdev_simply_api_key();
    $cfgRaw = is_file($configPath) && is_readable($configPath) ? file_get_contents($configPath) : false;
    $account = null;
    if (is_string($cfgRaw) && $cfgRaw !== '') {
        $cfg = json_decode($cfgRaw, true);
        if (is_array($cfg) && isset($cfg['simply']) && is_array($cfg['simply'])) {
            $acc = $cfg['simply']['account'] ?? null;
            if (is_string($acc) && trim($acc) !== '') {
                $account = trim($acc);
            }
        }
    }
    wpdev_admin_api_log('GET simply-status 200');
    echo json_encode(
        [
            'ok' => true,
            'simplyAccount' => $account,
            'apiKeyPresent' => $key !== null,
        ],
        JSON_UNESCAPED_SLASHES
    );
    exit;
}

if ($method === 'GET' && $action === 'docker-env-public') {
    wpdev_require_admin_token($token, 'GET docker-env-public');
    $phpVersion = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_PHP_VERSION');
    if (!is_string($phpVersion) || preg_match('/^(7\.4|8\.[0-4])$/', $phpVersion) !== 1) {
        $phpVersion = '8.2';
    }
    wpdev_admin_api_log('GET docker-env-public 200');
    echo json_encode(
        [
            'ok' => true,
            'phpVersion' => $phpVersion,
        ],
        JSON_UNESCAPED_SLASHES
    );
    exit;
}

if ($method === 'GET' && $action === 'staging-db-secrets') {
    wpdev_require_admin_token($token, 'GET staging-db-secrets');
    $out = [
        'ok' => true,
        'host' => wpdev_dotenv_value($dockerEnvPath, 'WPDEV_STAGING_DB_HOST'),
        'name' => wpdev_dotenv_value($dockerEnvPath, 'WPDEV_STAGING_DB_NAME'),
        'user' => wpdev_dotenv_value($dockerEnvPath, 'WPDEV_STAGING_DB_USER'),
        'password' => wpdev_dotenv_value($dockerEnvPath, 'WPDEV_STAGING_DB_PASSWORD'),
        'prefix' => wpdev_dotenv_value($dockerEnvPath, 'WPDEV_STAGING_DB_PREFIX'),
    ];
    wpdev_admin_api_log('GET staging-db-secrets 200');
    echo json_encode($out, JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'terminal-runner-secrets') {
    wpdev_require_admin_token($token, 'GET terminal-runner-secrets');
    $auth = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_TERMINAL_AUTH');
    $runnerToken = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_TERMINAL_RUNNER_TOKEN');
    $runnerOrigin = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_TERMINAL_RUNNER_ORIGIN');
    $terminalPortRaw = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_TERMINAL_PORT');
    $runnerPortRaw = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_TERMINAL_RUNNER_PORT');
    $syncRunnerPortRaw = wpdev_dotenv_value($dockerEnvPath, 'WPDEV_HOST_RUNNER_PORT');
    $terminalPort = is_string($terminalPortRaw) && ctype_digit($terminalPortRaw) ? (int) $terminalPortRaw : 7681;
    $runnerPort = is_string($runnerPortRaw) && ctype_digit($runnerPortRaw) ? (int) $runnerPortRaw : 7682;
    $syncRunnerPort = is_string($syncRunnerPortRaw) && ctype_digit($syncRunnerPortRaw) ? (int) $syncRunnerPortRaw : 7683;
    if (!is_string($auth) || trim($auth) === '' || !is_string($runnerToken) || trim($runnerToken) === '') {
        http_response_code(503);
        echo json_encode(
            ['ok' => false, 'error' => 'runner_secrets_unavailable', 'detail' => 'Run wp-dev up to initialize runner secrets.'],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('GET terminal-runner-secrets 503 unavailable');
        exit;
    }
    wpdev_admin_api_log('GET terminal-runner-secrets 200');
    echo json_encode(
        [
            'ok' => true,
            // ttyd basic-auth for the embed iframe only (bound to 127.0.0.1). Runner token never leaves PHP.
            'terminalAuth' => $auth,
            'runnerToken' => null,
            'runnerOrigin' => null,
            'terminalPort' => $terminalPort,
            'runnerPort' => $runnerPort,
            'syncRunnerPort' => $syncRunnerPort,
        ],
        JSON_UNESCAPED_SLASHES
    );
    exit;
}

if ($method === 'GET' && $action === 'filesystem-health') {
    wpdev_require_admin_token($token, 'GET filesystem-health');
    $manifestPath = $repoRoot . '/logs/ownership-manifest.json';
    $manifest = null;
    if (is_readable($manifestPath)) {
        $raw = file_get_contents($manifestPath);
        if (is_string($raw)) {
            $decoded = json_decode($raw, true);
            if (is_array($decoded)) {
                $manifest = $decoded;
            }
        }
    }
    wpdev_admin_api_log('GET filesystem-health 200');
    echo json_encode(['ok' => true, 'manifest' => $manifest], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'services') {
    wpdev_require_admin_token($token, 'GET services');
    $registryPath = $repoRoot . '/logs/service-registry.json';
    $registry = null;
    if (is_readable($registryPath)) {
        $raw = file_get_contents($registryPath);
        if (is_string($raw)) {
            $decoded = json_decode($raw, true);
            if (is_array($decoded)) {
                $registry = $decoded;
            }
        }
    }
    wpdev_admin_api_log('GET services 200');
    echo json_encode(['ok' => true, 'registry' => $registry], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'runner-health') {
    wpdev_require_admin_token($token, 'GET runner-health');
    $health = wpdev_runner_health($dockerEnvPath);
    wpdev_admin_api_log('GET runner-health 200 terminal=' . ($health['terminal'] ? '1' : '0') . ' sync=' . ($health['sync'] ? '1' : '0'));
    echo json_encode($health, JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'runner-active-job') {
    wpdev_require_admin_token($token, 'GET runner-active-job');
    $kindRaw = $_GET['kind'] ?? 'terminal';
    $kind = $kindRaw === 'sync' ? 'sync' : 'terminal';
    $res = wpdev_runner_active_job($kind, $dockerEnvPath);
    if ($res['ok'] !== true) {
        http_response_code(503);
        echo json_encode(
            ['ok' => false, 'error' => $res['error'] ?? 'runner_error'],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('GET runner-active-job 503 ' . ($res['error'] ?? 'runner_error'));
        exit;
    }
    $activeJob = $res['activeJob'];
    wpdev_admin_api_log('GET runner-active-job 200 kind=' . $kind . ' active=' . ($activeJob !== null ? '1' : '0'));
    echo json_encode(['ok' => true, 'activeJob' => $activeJob], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'runner-run') {
    wpdev_require_mutation_token($token, 'runner-run');
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $input = is_array($in) ? $in : [];
    $kindRaw = $input['kind'] ?? 'terminal';
    $kind = $kindRaw === 'sync' ? 'sync' : 'terminal';
    $runnerAction = $input['action'] ?? '';
    if (!is_string($runnerAction) || trim($runnerAction) === '') {
        wpdev_json_error(400, 'invalid_action', 'Missing runner action.');
        wpdev_admin_api_log('POST runner-run 400 invalid_action');
        exit;
    }
    $args = isset($input['args']) && is_array($input['args']) ? $input['args'] : [];
    $payload = json_encode(['action' => $runnerAction, 'args' => $args], JSON_UNESCAPED_SLASHES);
    $proxied = wpdev_runner_proxy_json($kind, $dockerEnvPath, 'POST', '/run', is_string($payload) ? $payload : '{}');
    if ($proxied['ok'] !== true) {
        http_response_code(503);
        echo json_encode(
            [
                'ok' => false,
                'error' => $proxied['error'],
                'detail' => $proxied['detail'] ?? null,
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST runner-run 503 ' . $proxied['error']);
        exit;
    }
    wpdev_admin_api_log('POST runner-run 200 kind=' . $kind . ' action=' . $runnerAction);
    echo json_encode($proxied['data'], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'backup-import') {
    wpdev_require_mutation_token($token, 'backup-import');
    $upload = $_FILES['file'] ?? null;
    if (!is_array($upload)) {
        wpdev_json_error(400, 'missing_file', 'Choose a .sql or .tar.gz file.');
        wpdev_admin_api_log('POST backup-import 400 missing_file');
        exit;
    }
    $err = (int) ($upload['error'] ?? UPLOAD_ERR_NO_FILE);
    if ($err === UPLOAD_ERR_INI_SIZE || $err === UPLOAD_ERR_FORM_SIZE) {
        wpdev_json_error(413, 'backup_too_large', 'That file is larger than the admin upload limit.');
        wpdev_admin_api_log('POST backup-import 413 backup_too_large');
        exit;
    }
    if ($err !== UPLOAD_ERR_OK) {
        wpdev_json_error(400, 'upload_failed', 'The file did not upload.');
        wpdev_admin_api_log('POST backup-import 400 upload_failed');
        exit;
    }
    $original = is_string($upload['name'] ?? null) ? $upload['name'] : '';
    $name = basename(str_replace('\\', '/', $original));
    $validName = preg_match('/^[A-Za-z0-9._-]{1,180}$/', $name) === 1
        && !str_starts_with($name, '.')
        && (str_ends_with($name, '.sql') || str_ends_with($name, '.tar.gz'));
    if (!$validName) {
        wpdev_json_error(400, 'invalid_backup_name', 'Use a .sql or .tar.gz name made of letters, numbers, dots, and dashes.');
        wpdev_admin_api_log('POST backup-import 400 invalid_backup_name');
        exit;
    }
    $tmp = is_string($upload['tmp_name'] ?? null) ? $upload['tmp_name'] : '';
    if ($tmp === '' || !is_uploaded_file($tmp)) {
        wpdev_json_error(400, 'upload_failed', 'The file did not upload.');
        wpdev_admin_api_log('POST backup-import 400 not_uploaded');
        exit;
    }
    $proxied = wpdev_runner_proxy_upload($dockerEnvPath, $name, $tmp);
    if ($proxied['ok'] !== true) {
        $status = ($proxied['error'] ?? '') === 'backup_too_large' ? 413 : 503;
        http_response_code($status);
        echo json_encode(
            [
                'ok' => false,
                'error' => $proxied['error'],
                'detail' => $proxied['detail'] ?? null,
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST backup-import ' . $status . ' ' . ($proxied['error'] ?? 'runner_error'));
        exit;
    }
    wpdev_admin_api_log('POST backup-import 200 ' . $name);
    echo json_encode($proxied['data'], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'GET' && $action === 'runner-status') {
    wpdev_require_admin_token($token, 'GET runner-status');
    $kindRaw = $_GET['kind'] ?? 'terminal';
    $kind = $kindRaw === 'sync' ? 'sync' : 'terminal';
    $jobId = $_GET['jobId'] ?? '';
    if (!is_string($jobId) || !preg_match('/^[a-f0-9-]{36}$/i', $jobId)) {
        wpdev_json_error(400, 'invalid_job_id', 'Missing or invalid jobId.');
        wpdev_admin_api_log('GET runner-status 400 invalid_job_id');
        exit;
    }
    $proxied = wpdev_runner_proxy_json($kind, $dockerEnvPath, 'GET', '/status/' . $jobId, null);
    if ($proxied['ok'] !== true) {
        http_response_code(503);
        echo json_encode(
            [
                'ok' => false,
                'error' => $proxied['error'],
                'detail' => $proxied['detail'] ?? null,
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('GET runner-status 503 ' . $proxied['error']);
        exit;
    }
    wpdev_admin_api_log('GET runner-status 200 kind=' . $kind);
    echo json_encode($proxied['data'], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'runner-cancel') {
    wpdev_require_mutation_token($token, 'runner-cancel');
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $input = is_array($in) ? $in : [];
    $kindRaw = $input['kind'] ?? 'terminal';
    $kind = $kindRaw === 'sync' ? 'sync' : 'terminal';
    $jobId = $input['jobId'] ?? '';
    if (!is_string($jobId) || !preg_match('/^[a-f0-9-]{36}$/i', $jobId)) {
        wpdev_json_error(400, 'invalid_job_id', 'Missing or invalid jobId.');
        wpdev_admin_api_log('POST runner-cancel 400 invalid_job_id');
        exit;
    }
    $proxied = wpdev_runner_proxy_json($kind, $dockerEnvPath, 'POST', '/cancel/' . $jobId, null);
    if ($proxied['ok'] !== true) {
        http_response_code(503);
        echo json_encode(
            [
                'ok' => false,
                'error' => $proxied['error'],
                'detail' => $proxied['detail'] ?? null,
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST runner-cancel 503 ' . $proxied['error']);
        exit;
    }
    wpdev_admin_api_log('POST runner-cancel 200 kind=' . $kind);
    echo json_encode($proxied['data'], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'simply-test') {
    wpdev_require_admin_token($token, 'POST simply-test');
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $input = is_array($in) ? $in : [];

    $key = null;
    $inKey = $input['apiKey'] ?? null;
    if (is_string($inKey) && trim($inKey) !== '') {
        $key = trim($inKey);
    } else {
        $key = wpdev_simply_api_key();
    }

    $account = null;
    $inAccount = $input['account'] ?? null;
    if (is_string($inAccount) && trim($inAccount) !== '') {
        $account = trim($inAccount);
    } else {
        if (is_file($configPath) && is_readable($configPath)) {
            $cfgRaw = file_get_contents($configPath);
            $cfg = is_string($cfgRaw) && $cfgRaw !== '' ? json_decode($cfgRaw, true) : null;
            if (is_array($cfg) && isset($cfg['simply']) && is_array($cfg['simply'])) {
                $acc = $cfg['simply']['account'] ?? null;
                if (is_string($acc) && trim($acc) !== '') {
                    $account = trim($acc);
                }
            }
        }
    }

    if ($key === null) {
        http_response_code(400);
        echo json_encode(
            [
                'ok' => false,
                'error' => 'no_api_key',
                'detail' => 'No key provided and WPDEV_SIMPLY_API_KEY not found in PHP env or /wp-dev-repo/docker/.env',
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST simply-test 400 no_api_key');
        exit;
    }
    if ($account === null) {
        http_response_code(400);
        echo json_encode(
            [
                'ok' => false,
                'error' => 'missing_simply_account',
                'detail' => 'No account provided and simply.account was not found in wp-dev.config.json',
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST simply-test 400 missing_simply_account');
        exit;
    }

    $auth = base64_encode($account . ':' . $key);
    $ctx = stream_context_create([
        'http' => [
            'method' => 'GET',
            'header' => "Authorization: Basic {$auth}\r\nAccept: application/json\r\n",
            'timeout' => 15,
            'ignore_errors' => true,
        ],
    ]);
    $url = 'https://api.simply.com/2/my/products/';
    $body = @file_get_contents($url, false, $ctx);
    $headers = isset($http_response_header) && is_array($http_response_header) ? $http_response_header : [];
    $status = wpdev_parse_http_status_from_headers($headers);
    if ($body === false && $status === 0) {
        http_response_code(502);
        echo json_encode(
            ['ok' => false, 'error' => 'request_failed', 'detail' => 'Could not reach Simply API.'],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST simply-test 502 request_failed');
        exit;
    }
    $preview = is_string($body) ? substr($body, 0, 240) : '';
    if ($status >= 200 && $status < 300) {
        wpdev_admin_api_log("POST simply-test 200 ok status={$status}");
        echo json_encode(['ok' => true, 'status' => $status], JSON_UNESCAPED_SLASHES);
        exit;
    }
    http_response_code($status > 0 ? $status : 500);
    echo json_encode(
        ['ok' => false, 'error' => 'api_error', 'status' => $status, 'detail' => $preview],
        JSON_UNESCAPED_SLASHES
    );
    wpdev_admin_api_log("POST simply-test {$status} api_error");
    exit;
}

if ($method === 'POST' && $action === 'save') {
    wpdev_require_mutation_token($token, 'save');
    $body = file_get_contents('php://input');
    if ($body === false || $body === '') {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'empty_body'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 400 empty_body');
        exit;
    }
    $data = json_decode($body, true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'invalid_json'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 400 invalid_json');
        exit;
    }

    // Refuse to save when the file exists but is unreadable (permissions issue).
    if (file_exists($configPath) && !is_readable($configPath)) {
        http_response_code(403);
        echo json_encode(
            [
                'ok' => false,
                'error' => 'existing_config_unreadable',
                'detail' => 'Existing wp-dev.config.json exists but is not readable. Fix file permissions before saving.',
            ],
            JSON_UNESCAPED_SLASHES,
        );
        wpdev_admin_api_log('POST save 403 existing_config_unreadable');
        exit;
    }

    // Refuse to save over an unparseable existing config file (backup protection).
    // The user should fix the broken file manually or restore from backup first.
    if (is_file($configPath) && is_readable($configPath)) {
        $existingRaw = @file_get_contents($configPath);
        if ($existingRaw !== false && $existingRaw !== '') {
            $existingDecoded = @json_decode($existingRaw, true);
            if (!is_array($existingDecoded)) {
                http_response_code(409);
                echo json_encode(
                    [
                        'ok' => false,
                        'error' => 'existing_config_unparseable',
                        'detail' => 'Existing wp-dev.config.json is corrupt or invalid JSON. Fix it manually, restore from backup, or delete it before saving.',
                    ],
                    JSON_UNESCAPED_SLASHES,
                );
                wpdev_admin_api_log('POST save 409 existing_config_unparseable');
                exit;
            }
        }
    }

    if (!is_file($schemaPath) || !is_readable($schemaPath)) {
        http_response_code(500);
        echo json_encode(['ok' => false, 'error' => 'schema_unavailable'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 500 schema_unavailable');
        exit;
    }
    $schemaRaw = file_get_contents($schemaPath);
    if ($schemaRaw === false) {
        http_response_code(500);
        echo json_encode(['ok' => false, 'error' => 'schema_read_failed'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 500 schema_read_failed');
        exit;
    }
    try {
        $schemaDoc = json_decode($schemaRaw, true, 512, JSON_THROW_ON_ERROR);
    } catch (JsonException $e) {
        http_response_code(500);
        echo json_encode(['ok' => false, 'error' => 'schema_invalid'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 500 schema_invalid');
        exit;
    }
    if (!is_array($schemaDoc)) {
        http_response_code(500);
        echo json_encode(['ok' => false, 'error' => 'schema_invalid'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 500 schema_not_object');
        exit;
    }
    $data = wpdev_normalize_config_for_save($data);
    $vErr = wpdev_validate_against_schema($data, $schemaDoc);
    if ($vErr !== null) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'config_invalid', 'detail' => $vErr], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 400 config_invalid ' . $vErr);
        exit;
    }
    try {
        $encoded = json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    } catch (JsonException $e) {
        http_response_code(500);
        echo json_encode(['ok' => false, 'error' => 'json_encode'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save 500 json_encode');
        exit;
    }
    // In-place write. rename() replaces the inode and breaks the config bind mount.
    $wrote = file_put_contents($configPath, $encoded, LOCK_EX) !== false;
    if (!$wrote) {
            $perm = @substr(sprintf('%o', @fileperms($configPath)), -4);
            $owner = @fileowner($configPath);
            $group = @filegroup($configPath);
            http_response_code(500);
            echo json_encode(
                [
                    'ok' => false,
                    'error' => 'write_config_failed',
                    'detail' => 'Check host file permissions for wp-dev.config.json (chmod u+rw).',
                ],
                JSON_UNESCAPED_SLASHES
            );
            wpdev_admin_api_log(
                'POST save 500 write_config_failed' .
                ' perms=' . ($perm !== false ? (string)$perm : '-') .
                ' owner=' . ($owner !== false ? (string)$owner : '-') .
                ' group=' . ($group !== false ? (string)$group : '-')
            );
            exit;
    }
    $proj = is_string($data['project']) ? $data['project'] : '?';
    wpdev_admin_api_log("POST save 200 ok project={$proj}");
    echo json_encode(['ok' => true], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'save-docker-env') {
    wpdev_require_mutation_token($token, 'save-docker-env');
    $body = file_get_contents('php://input');
    if ($body === false || $body === '') {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'empty_body'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save-docker-env 400 empty_body');
        exit;
    }
    $data = json_decode($body, true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'invalid_json'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save-docker-env 400 invalid_json');
        exit;
    }
    $allowed = [
        'WPDEV_SIMPLY_API_KEY',
        'WPDEV_PHP_VERSION',
        'WPDEV_STAGING_DB_HOST',
        'WPDEV_STAGING_DB_NAME',
        'WPDEV_STAGING_DB_USER',
        'WPDEV_STAGING_DB_PASSWORD',
        'WPDEV_STAGING_DB_PREFIX',
        'WPDEV_TERMINAL_AUTH',
        'WPDEV_TERMINAL_WORKDIR',
    ];
    $updates = [];
    foreach ($allowed as $key) {
        if (!array_key_exists($key, $data)) {
            continue;
        }
        $val = $data[$key];
        if (!is_string($val) || $val === '') {
            continue;
        }
        if ($key === 'WPDEV_PHP_VERSION') {
            if (preg_match('/^(7\.4|8\.[0-4])$/', $val) !== 1) {
                http_response_code(400);
                echo json_encode(
                    ['ok' => false, 'error' => 'invalid_php_version', 'detail' => 'Allowed: 7.4, 8.0, 8.1, 8.2, 8.3, 8.4'],
                    JSON_UNESCAPED_SLASHES
                );
                wpdev_admin_api_log('POST save-docker-env 400 invalid_php_version');
                exit;
            }
        }
        $updates[$key] = $val;
    }
    if (count($updates) === 0) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'no_updates'], JSON_UNESCAPED_SLASHES);
        wpdev_admin_api_log('POST save-docker-env 400 no_updates');
        exit;
    }
    // .env is bind-mounted as a file; the docker/ directory need not be writable.
    if (
        (is_file($dockerEnvPath) && !is_writable($dockerEnvPath)) ||
        (!is_file($dockerEnvPath) && (!is_dir($dockerDir) || !is_writable($dockerDir)))
    ) {
        http_response_code(500);
        echo json_encode(
            [
                'ok' => false,
                'error' => 'docker_env_not_writable',
                'detail' => 'Mount ../docker into the wordpress service (see docker-compose.yml).',
            ],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST save-docker-env 500 docker_env_not_writable');
        exit;
    }
    if (!is_file($dockerEnvPath)) {
        if (is_file($dockerEnvExamplePath)) {
            copy($dockerEnvExamplePath, $dockerEnvPath);
        } else {
            file_put_contents($dockerEnvPath, "WP_PORT=8888\n");
        }
    }
    try {
        wpdev_upsert_dotenv_file($dockerEnvPath, $updates);
    } catch (Throwable $e) {
        http_response_code(500);
        echo json_encode(
            ['ok' => false, 'error' => 'write_env_failed', 'detail' => $e->getMessage()],
            JSON_UNESCAPED_SLASHES
        );
        wpdev_admin_api_log('POST save-docker-env 500 write_env_failed');
        exit;
    }
    wpdev_admin_api_log('POST save-docker-env 200 ok keys=' . implode(',', array_keys($updates)));
    echo json_encode(['ok' => true], JSON_UNESCAPED_SLASHES);
    exit;
}

if ($method === 'POST' && $action === 'simply-setup-staging') {
    wpdev_json_error(410, 'gone', 'This endpoint is deprecated and disabled.');
    wpdev_admin_api_log('POST simply-setup-staging 410 gone');
    exit;
}

if ($method === 'POST' && $action === 'staging-https-check') {
    wpdev_require_admin_token($token, 'POST staging-https-check');
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $input = is_array($in) ? $in : [];

    $url = null;
    $inUrl = $input['url'] ?? null;
    if (is_string($inUrl) && trim($inUrl) !== '') {
        $url = trim($inUrl);
    } elseif (is_file($configPath) && is_readable($configPath)) {
        $cfgRaw = file_get_contents($configPath);
        $cfg = is_string($cfgRaw) && $cfgRaw !== '' ? json_decode($cfgRaw, true) : null;
        if (is_array($cfg) && isset($cfg['staging']) && is_array($cfg['staging'])) {
            $u = $cfg['staging']['url'] ?? null;
            if (is_string($u) && trim($u) !== '') {
                $url = trim($u);
            }
        }
    }
    if ($url === null) {
        wpdev_json_error(400, 'missing_staging_url');
        wpdev_admin_api_log('POST staging-https-check 400 missing_staging_url');
        exit;
    }
    if (!str_starts_with(strtolower($url), 'https://')) {
        wpdev_json_error(400, 'invalid_staging_url', 'Expected https:// URL');
        wpdev_admin_api_log('POST staging-https-check 400 invalid_staging_url');
        exit;
    }
    if (!wpdev_url_host_allowed($url, $configPath)) {
        wpdev_json_error(403, 'url_not_allowed', 'URL host must match local/staging/production in wp-dev.config.json');
        wpdev_admin_api_log('POST staging-https-check 403 url_not_allowed');
        exit;
    }

    $httpsRes = wpdev_http_request('GET', $url, ['Accept' => 'text/html'], null);
    $httpsHeaders = is_array($httpsRes['headers'] ?? null) ? $httpsRes['headers'] : [];
    $httpsStatus = $httpsRes['status'];
    $httpsOk = $httpsStatus >= 200 && $httpsStatus < 400;
    $httpsLocation = wpdev_header_value($httpsHeaders, 'Location');

    $httpUrl = preg_replace('#^https://#i', 'http://', $url) ?? $url;
    $httpRes = wpdev_http_request('GET', $httpUrl, ['Accept' => 'text/html'], null, false);
    $httpHeaders = is_array($httpRes['headers'] ?? null) ? $httpRes['headers'] : [];
    $httpStatus = $httpRes['status'];
    $httpLocation = wpdev_header_value($httpHeaders, 'Location');
    $httpRedirectsToHttps =
        $httpLocation !== null && str_starts_with(strtolower($httpLocation), 'https://');

    wpdev_admin_api_log(
        'POST staging-https-check 200 https=' . $httpsStatus .
        ' http=' . $httpStatus .
        ' redirect=' . ($httpRedirectsToHttps ? 'yes' : 'no')
    );
    echo json_encode(
        [
            'ok' => true,
            'url' => $url,
            'https' => [
                'ok' => $httpsOk,
                'status' => $httpsStatus,
                'location' => $httpsLocation,
                'preview' => substr($httpsRes['body'], 0, 180),
            ],
            'http' => [
                'status' => $httpStatus,
                'location' => $httpLocation,
                'redirectsToHttps' => $httpRedirectsToHttps,
            ],
        ],
        JSON_UNESCAPED_SLASHES
    );
    exit;
}

if ($method === 'POST' && $action === 'staging-domain-check') {
    wpdev_require_admin_token($token, 'POST staging-domain-check');
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $input = is_array($in) ? $in : [];

    $url = null;
    $inUrl = $input['url'] ?? null;
    if (is_string($inUrl) && trim($inUrl) !== '') {
        $url = trim($inUrl);
    } elseif (is_file($configPath) && is_readable($configPath)) {
        $cfgRaw = file_get_contents($configPath);
        $cfg = is_string($cfgRaw) && $cfgRaw !== '' ? json_decode($cfgRaw, true) : null;
        if (is_array($cfg) && isset($cfg['staging']) && is_array($cfg['staging'])) {
            $u = $cfg['staging']['url'] ?? null;
            if (is_string($u) && trim($u) !== '') {
                $url = trim($u);
            }
        }
    }
    if ($url === null) {
        wpdev_json_error(400, 'missing_staging_url');
        wpdev_admin_api_log('POST staging-domain-check 400 missing_staging_url');
        exit;
    }

    $parts = @parse_url($url);
    $host = is_array($parts) && isset($parts['host']) && is_string($parts['host'])
        ? strtolower(trim($parts['host']))
        : '';
    if ($host === '') {
        wpdev_json_error(400, 'invalid_staging_url', 'Could not parse host from URL');
        wpdev_admin_api_log('POST staging-domain-check 400 invalid_staging_url');
        exit;
    }
    if (!wpdev_url_host_allowed($url, $configPath)) {
        wpdev_json_error(403, 'url_not_allowed', 'URL host must match local/staging/production in wp-dev.config.json');
        wpdev_admin_api_log('POST staging-domain-check 403 url_not_allowed');
        exit;
    }

    $records = [];
    $a = @dns_get_record($host, DNS_A);
    if (is_array($a)) {
        foreach ($a as $r) {
            if (is_array($r) && isset($r['ip']) && is_string($r['ip'])) {
                $records[] = 'A ' . $r['ip'];
            }
        }
    }
    $aaaa = @dns_get_record($host, DNS_AAAA);
    if (is_array($aaaa)) {
        foreach ($aaaa as $r) {
            if (is_array($r) && isset($r['ipv6']) && is_string($r['ipv6'])) {
                $records[] = 'AAAA ' . $r['ipv6'];
            }
        }
    }
    $cname = @dns_get_record($host, DNS_CNAME);
    if (is_array($cname)) {
        foreach ($cname as $r) {
            if (is_array($r) && isset($r['target']) && is_string($r['target'])) {
                $records[] = 'CNAME ' . rtrim($r['target'], '.');
            }
        }
    }
    $dnsOk = count($records) > 0;

    $httpsRes = wpdev_http_request('GET', $url, ['Accept' => 'text/html'], null);
    $httpsHeaders = is_array($httpsRes['headers'] ?? null) ? $httpsRes['headers'] : [];
    $httpsStatus = $httpsRes['status'];
    $httpsLocation = wpdev_header_value($httpsHeaders, 'Location');
    $httpsOk = $httpsStatus >= 200 && $httpsStatus < 400;

    $httpUrl = preg_replace('#^https://#i', 'http://', $url) ?? $url;
    $httpRes = wpdev_http_request('GET', $httpUrl, ['Accept' => 'text/html'], null, false);
    $httpHeaders = is_array($httpRes['headers'] ?? null) ? $httpRes['headers'] : [];
    $httpStatus = $httpRes['status'];
    $httpLocation = wpdev_header_value($httpHeaders, 'Location');
    $httpRedirectsToHttps =
        $httpLocation !== null && str_starts_with(strtolower($httpLocation), 'https://');

    $finalHost = $host;
    if (is_string($httpsLocation) && $httpsLocation !== '') {
        $locParts = @parse_url($httpsLocation);
        if (is_array($locParts) && isset($locParts['host']) && is_string($locParts['host'])) {
            $finalHost = strtolower(trim($locParts['host']));
        }
    }
    $finalHostMatches = $finalHost === $host;

    $hints = [];
    if (!$dnsOk) {
        $hints[] = 'No DNS records found for staging host. Add A/AAAA/CNAME in your hosting DNS panel.';
    }
    if (!$httpsOk) {
        if ($httpsStatus === 455) {
            $hints[] = 'HTTPS returned 455 (Simply.com WAF). Check Webserver Application Firewall logs in the control panel.';
        } else {
            $hints[] = 'HTTPS is not healthy yet. Issue/renew SSL certificate for this hostname.';
        }
    }
    if (!$httpRedirectsToHttps) {
        $hints[] = 'HTTP does not redirect to HTTPS. Enable forced HTTPS redirect in hosting settings.';
    }
    if (!$finalHostMatches) {
        $hints[] = 'HTTPS redirects to a different host. Check site URL settings and vhost/domain mapping.';
    }
    if (count($hints) === 0) {
        $hints[] = 'Staging domain check looks good.';
    }

    wpdev_admin_api_log(
        'POST staging-domain-check 200 host=' . $host .
        ' dns=' . ($dnsOk ? 'ok' : 'bad') .
        ' https=' . $httpsStatus .
        ' redirect=' . ($httpRedirectsToHttps ? 'yes' : 'no') .
        ' finalHost=' . $finalHost
    );
    echo json_encode(
        [
            'ok' => true,
            'url' => $url,
            'host' => $host,
            'dns' => ['ok' => $dnsOk, 'records' => $records],
            'https' => [
                'ok' => $httpsOk,
                'status' => $httpsStatus,
                'location' => $httpsLocation,
            ],
            'http' => [
                'status' => $httpStatus,
                'location' => $httpLocation,
                'redirectsToHttps' => $httpRedirectsToHttps,
            ],
            'finalHostMatches' => $finalHostMatches,
            'hints' => $hints,
        ],
        JSON_UNESCAPED_SLASHES
    );
    exit;
}

if ($method === 'POST' && $action === 'staging-db-check') {
    wpdev_require_admin_token($token, 'POST staging-db-check');
    $body = file_get_contents('php://input');
    $in = is_string($body) && trim($body) !== '' ? json_decode($body, true) : null;
    $input = is_array($in) ? $in : [];

    $host = isset($input['host']) && is_string($input['host']) ? trim($input['host']) : '';
    $name = isset($input['name']) && is_string($input['name']) ? trim($input['name']) : '';
    $user = isset($input['user']) && is_string($input['user']) ? trim($input['user']) : '';
    $pass = isset($input['password']) && is_string($input['password']) ? $input['password'] : '';
    $port = isset($input['port']) ? (int) $input['port'] : 3306;

    if ($host === '' || $name === '' || $user === '' || $pass === '') {
        wpdev_json_error(400, 'missing_db_fields', 'Need host, name, user, password');
        wpdev_admin_api_log('POST staging-db-check 400 missing_db_fields');
        exit;
    }
    if ($port < 1 || $port > 65535) {
        wpdev_json_error(400, 'invalid_db_port');
        wpdev_admin_api_log('POST staging-db-check 400 invalid_db_port');
        exit;
    }

    if (wpdev_is_blocked_db_host($host)) {
        wpdev_json_error(403, 'db_host_not_allowed', 'Blocked database host (internal/reserved).');
        wpdev_admin_api_log('POST staging-db-check 403 db_host_not_allowed');
        exit;
    }

    mysqli_report(MYSQLI_REPORT_OFF);
    $mysqli = mysqli_init();
    if ($mysqli === false) {
        wpdev_json_error(500, 'mysqli_init_failed');
        wpdev_admin_api_log('POST staging-db-check 500 mysqli_init_failed');
        exit;
    }
    mysqli_options($mysqli, MYSQLI_OPT_CONNECT_TIMEOUT, 8);
    $ok = @mysqli_real_connect($mysqli, $host, $user, $pass, $name, $port);
    if ($ok !== true) {
        $msg = mysqli_connect_error();
        @mysqli_close($mysqli);
        wpdev_json_error(400, 'db_connect_failed', is_string($msg) ? $msg : 'connect_failed');
        wpdev_admin_api_log('POST staging-db-check 400 db_connect_failed');
        exit;
    }
    $server = (string) @mysqli_get_server_info($mysqli);
    @mysqli_close($mysqli);
    wpdev_admin_api_log('POST staging-db-check 200 ok');
    echo json_encode(
        [
            'ok' => true,
            'message' => 'Database connection OK',
            'server' => $server,
            'database' => $name,
        ],
        JSON_UNESCAPED_SLASHES
    );
    exit;
}

http_response_code(404);
echo json_encode(['ok' => false, 'error' => 'not_found'], JSON_UNESCAPED_SLASHES);
wpdev_admin_api_log('response 404 unknown route');
