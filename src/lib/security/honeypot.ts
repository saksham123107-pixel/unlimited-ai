// Honeypot paths — the fixed set of files and endpoints that ONLY scanners,
// worm kits and pentest tools ever request (.env, .git, wp-admin, phpmyadmin,
// actuator, swagger.json, ai-plugin.json…). Any hit = automated attacker:
// the proxy tarpits the request a little (wastes scraper time) then 403s it.
// Real gateway routes (/v1/*, /api/*, dashboard) are never in this list.

const HONEYPOT_EXACT = new Set([
  '/.env.local',
  '/.env.production',
  '/.env.development',
  '/.env.staging',
  '/.env.backup',
  '/.env.example',
  '/.env.old',
  '/.env.bak',
  '/.env.save',
  '/wp-login.php',
  '/wp-config.php',
  '/wp-settings.php',
  '/xmlrpc.php',
  '/admin.php',
  '/config.php',
  '/install.php',
  '/setup.php',
  '/shell.php',
  '/cmd.php',
  '/eval-stdin.php',
  '/phpinfo.php',
  '/info.php',
  '/test.php',
  '/passwd',
  '/etc/passwd',
  '/.ds_store',
  '/.htaccess',
  '/.htpasswd',
  '/web.config',
  '/composer.json',
  '/composer.lock',
  '/.bash_history',
  '/server-status',
  '/backup.sql',
  '/database.sql',
  '/dump.sql',
  '/db.sql',
  '/db.sqlite',
  '/swagger.json',
  '/api/swagger.json',
  '/api/v1/swagger.json',
  '/.well-known/ai-plugin.json',
  '/admin/config',
  '/user/login',
  '/actuator/heapdump',
  '/actuator/env',
  '/env',
])

const HONEYPOT_PREFIX = [
  '/.git',
  '/.aws',
  '/.ssh',
  '/.svn',
  '/.hg',
  '/.env',
  '/wp-admin',
  '/wp-includes',
  '/wp-content/plugins',
  '/phpmyadmin',
  '/pma',
  '/actuator',
  '/cgi-bin',
  '/solr',
  '/web-inf',
  '/vendor/phpunit',
  '/manager/html',
  '/jenkins/script',
]

/** Pure matcher: true when the pathname is a known scanner/honeypot path. */
export function honeypotHit(rawPath: string): boolean {
  let p = rawPath.split('?')[0].split('#')[0]
  p = p.replace(/\0/g, '').toLowerCase()
  try {
    p = decodeURIComponent(p)
  } catch {
    /* malformed escape — keep the raw form */
  }
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  if (HONEYPOT_EXACT.has(p)) return true
  return HONEYPOT_PREFIX.some((pre) => p === pre || p.startsWith(pre + '/'))
}
