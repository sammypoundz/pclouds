<?php
// notify_maintenance.php — BATCHED / QUEUED version (for large user lists)
//
// Instead of one long request that will hit PHP's max_execution_time with
// thousands of users, this works like a queue worker:
//
//   1. POST  action=send  → creates a job and sends the FIRST BATCH only,
//                           returns { job_id, sent, total, next_offset, done }
//   2. POST  action=send  with job_id returned → sends the NEXT batch (resumable)
//   3. POST  action=status with job_id → shows progress
//
// Just keep calling "send" until done=true, or point a cron job at it.
// Each batch finishes in a few seconds, so no timeout ever occurs.
//
// Requirements on the server (already present, per your helper file):
//   - config.php in the same folder, defining $pdo
//   - phpmailer/src/{Exception,PHPMailer,SMTP}.php in the same folder
//
// Usage — everything works from the BROWSER, no curl needed:
//
//   # Dashboard (recommended): open in a browser, fill the form, click Start.
//   # It sends batch after batch automatically — just leave the tab open:
//   https://yourdomain.com/notify_maintenance.php?page=dashboard&api_key=YOUR_KEY
//
//   # Or drive it manually with plain URLs (GET):
//   # Test one address:
//   ...notify_maintenance.php?api_key=KEY&test_email=you@example.com&starts_at=Sat 10PM
//   # Start the broadcast (first batch):
//   ...notify_maintenance.php?api_key=KEY&action=send&starts_at=Sat 10PM
//   # Continue next batches (repeat until done=true):
//   ...notify_maintenance.php?api_key=KEY&action=send&job_id=abc123
//   # Progress:
//   ...notify_maintenance.php?api_key=KEY&action=status&job_id=abc123
//
//   POST bodies (JSON / form) also still work.

require_once __DIR__ . '/config.php';
require_once __DIR__ . '/phpmailer/src/Exception.php';
require_once __DIR__ . '/phpmailer/src/PHPMailer.php';
require_once __DIR__ . '/phpmailer/src/SMTP.php';

use PHPMailer\PHPMailer\PHPMailer;
use PHPMailer\PHPMailer\Exception;

// ==================== SETTINGS ====================
// Change this to a long random string and use it in your request
define('API_KEY', 'CHANGE_THIS_KEY');

define('MAIL_HOST',     'www.afmjonline.com');
define('MAIL_PORT',     465);
define('MAIL_USER',     'afmjmailer@afmjonline.com');
define('MAIL_PASS',     'Precious1035@');
define('MAIL_FROM',     'editorinchief@afmjonline.com');
define('MAIL_FROM_NAME','PCLOUDs');
define('SITE_URL',      'https://pclouds.online');

define('DEFAULT_BATCH_SIZE', 50);   // emails per request
define('MAX_BATCH_SIZE', 200);
define('PER_EMAIL_DELAY_US', 150000); // 0.15s pause between emails

header('Content-Type: application/json');

// ==================== HELPERS ====================
function respond($data, $code = 200) {
    http_response_code($code);
    echo json_encode($data);
    exit;
}

function ensureJobsTable(PDO $pdo) {
    $pdo->exec("
        CREATE TABLE IF NOT EXISTS maintenance_email_jobs (
            job_id      VARCHAR(32) PRIMARY KEY,
            subject     VARCHAR(255) NOT NULL,
            body_html   MEDIUMTEXT   NOT NULL,
            total       INT NOT NULL DEFAULT 0,
            offset_next INT NOT NULL DEFAULT 0,
            sent        INT NOT NULL DEFAULT 0,
            failed      INT NOT NULL DEFAULT 0,
            last_error  TEXT NULL,
            done        TINYINT(1) NOT NULL DEFAULT 0,
            created_at  DATETIME NOT NULL,
            updated_at  DATETIME NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    ");
}

function buildMaintenanceHtml($userName, $startsAt, $endsAt, $message) {
    $greeting = $userName ? 'Dear ' . htmlspecialchars($userName) . ',' : 'Dear User,';
    $window   = htmlspecialchars($startsAt) . ($endsAt ? ' &ndash; ' . htmlspecialchars($endsAt) : '');
    $extra    = $message ? '<p>' . nl2br(htmlspecialchars($message)) . '</p>' : '';
    $year     = date('Y');
    $siteUrl  = SITE_URL;

    return <<<HTML
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>Scheduled Server Maintenance</title></head>
<body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
  <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
    <div style="border-bottom: 2px solid #0066cc; padding-bottom: 10px; margin-bottom: 20px;">
      <h2 style="margin:0;">PCLOUDs</h2>
    </div>
    <h3 style="color:#b45309;">&#9888; Scheduled Server Maintenance Notice</h3>
    <p>{$greeting}</p>
    <p>We will be carrying out scheduled server maintenance this weekend.
       During this window, some or all of our services may be temporarily unavailable.</p>
    <p style="background:#fef3c7; border-left:4px solid #f59e0b; padding:12px;">
      <strong>Maintenance window:</strong> {$window}
    </p>
    {$extra}
    <p>No action is required on your part &mdash; all data will remain safe, and services
       will resume automatically once the maintenance is complete.</p>
    <p>We apologise for any inconvenience this may cause, and we thank you for your patience.</p>
    <p style="margin-top:24px;">Kind regards,<br/><strong>PCLOUDs Technical Team</strong></p>
    <div style="margin-top:30px; padding-top:10px; border-top:1px solid #ddd; font-size:12px; color:#777; text-align:center;">
      <p>PCLOUDs &copy; {$year} | <a href="{$siteUrl}">{$siteUrl}</a></p>
    </div>
  </div>
</body>
</html>
HTML;
}

function htmlToText($html) {
    $text = preg_replace('/<style[\s\S]*?<\/style>/i', '', $html);
    $text = preg_replace('/<br\s*\/?>/i', "\n", $text);
    $text = preg_replace('/<\/(p|h\d|div|li)>/i', "\n", $text);
    $text = strip_tags($text);
    $text = html_entity_decode($text);
    $text = preg_replace("/\n{3,}/", "\n\n", $text);
    return trim($text);
}

function sendMaintenanceEmail($to, $subject, $html, &$error = null) {
    $mail = new PHPMailer(true);
    try {
        $mail->isSMTP();
        $mail->Host       = MAIL_HOST;
        $mail->SMTPAuth   = true;
        $mail->Username   = MAIL_USER;
        $mail->Password   = MAIL_PASS;
        $mail->SMTPSecure = PHPMailer::ENCRYPTION_SMTPS;
        $mail->Port       = MAIL_PORT;
        $mail->Timeout    = 15;

        $mail->setFrom(MAIL_FROM, MAIL_FROM_NAME);
        $mail->addAddress($to);

        $mail->isHTML(true);
        $mail->Subject = $subject;
        $mail->Body    = $html;
        $mail->AltBody = htmlToText($html);

        $mail->send();
        return true;
    } catch (Exception $e) {
        $error = $mail->ErrorInfo;
        error_log("Maintenance email to $to failed: " . $mail->ErrorInfo);
        return false;
    }
}

// ==================== INPUT (GET query string, POST form, or JSON) ====================
$raw   = file_get_contents('php://input');
$input = json_decode($raw, true);
if (!is_array($input)) {
    $input = $_POST;
}
$input = array_merge($_GET, $input); // GET params take lowest precedence, then POST/JSON

$apiKey    = $input['api_key']    ?? ($_SERVER['HTTP_X_API_KEY'] ?? '');
$action    = $input['action']     ?? 'send';
$jobId     = trim($input['job_id'] ?? '');
$startsAt  = trim($input['starts_at'] ?? '');
$endsAt    = trim($input['ends_at']   ?? '');
$message   = trim($input['message']   ?? '');
$testEmail = trim($input['test_email'] ?? '');
$batchSize = max(1, min(MAX_BATCH_SIZE, (int)($input['batch_size'] ?? DEFAULT_BATCH_SIZE)));
$page      = trim($input['page'] ?? '');

// ==================== DASHBOARD PAGE (browser UI) ====================
if ($page === 'dashboard') {
    if (!hash_equals(API_KEY, (string)$apiKey)) {
        http_response_code(401);
        exit('Unauthorized - add ?api_key=YOUR_KEY to the URL');
    }
    $self = htmlspecialchars($_SERVER['PHP_SELF']);
    $key  = htmlspecialchars($apiKey);
    echo <<<PAGE
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>Maintenance Notice Sender</title>
<style>
 body { font-family: Arial, sans-serif; background:#f3f4f6; color:#333; max-width:640px; margin:40px auto; padding:0 20px; }
 .card { background:#fff; border-radius:10px; padding:24px; box-shadow:0 2px 8px rgba(0,0,0,.08); }
 h2 { margin-top:0; }
 label { display:block; margin-top:14px; font-weight:bold; font-size:14px; }
 input, textarea { width:100%; padding:8px; margin-top:4px; border:1px solid #ccc; border-radius:6px; box-sizing:border-box; }
 button { margin-top:18px; background:#0066cc; color:#fff; border:0; padding:10px 22px; border-radius:6px; font-size:15px; cursor:pointer; }
 button:disabled { background:#999; cursor:not-allowed; }
 #log { margin-top:18px; background:#111827; color:#d1fae5; font-family:monospace; font-size:13px; padding:14px; border-radius:6px; max-height:300px; overflow-y:auto; white-space:pre-wrap; display:none; }
 .bar { height:18px; background:#e5e7eb; border-radius:9px; margin-top:16px; overflow:hidden; display:none; }
 .bar > div { height:100%; background:#0066cc; width:0%; transition:width .4s; }
 .done { color:#15803d; font-weight:bold; }
</style>
</head>
<body>
<div class="card">
  <h2>&#9888; Maintenance Notice Sender</h2>
  <p>Sends a maintenance notice email to every active user, in batches.<br/>
     <small>Tip: use “Test email” first to preview it in your own inbox.</small></p>
  <form id="f" onsubmit="return false;">
    <label>Starts at *</label><input id="starts" placeholder="Saturday 15 Nov, 10:00 PM WAT">
    <label>Ends at</label><input id="ends" placeholder="Sunday 16 Nov, 6:00 AM WAT">
    <label>Extra message (optional)</label><textarea id="msg" rows="3" placeholder="Submissions may be delayed during this window."></textarea>
    <label>Batch size</label><input id="batch" type="number" value="50" min="1" max="200">
    <label>Test email (optional — sends only to this address)</label><input id="test" placeholder="you@example.com">
    <button id="btn" onclick="run()">Start Sending</button>
  </form>
  <div class="bar" id="bar"><div id="fill"></div></div>
  <div id="log"></div>
</div>
<script>
const KEY = "{$key}";
const SELF = "{$self}";
let jobId = null;
function log(s){ const el=document.getElementById('log'); el.style.display='block'; el.textContent += s + "\n"; el.scrollTop = el.scrollHeight; }
async function call(params){
  const r = await fetch(SELF + "?api_key=" + encodeURIComponent(KEY) + "&" + params);
  const t = await r.text();
  try { return JSON.parse(t); } catch(e){ log("Unexpected response: " + t); return null; }
}
async function run(){
  const btn = document.getElementById('btn');
  btn.disabled = true;
  document.getElementById('log').textContent = '';
  document.getElementById('bar').style.display = 'block';
  const g = id => document.getElementById(id).value.trim();
  const q = new URLSearchParams({ action:'send', starts_at:g('starts'), ends_at:g('ends'),
      message:g('msg'), batch_size:g('batch'), test_email:g('test') });
  let data = await call(q.toString());
  if (!data || !data.ok) { log("Error: " + ((data && data.error) || 'unknown')); btn.disabled = false; return; }
  if (g('test')) { log("Test email sent ✔"); btn.disabled = false; return; }
  jobId = data.job_id;
  log("Job started: " + jobId + " — " + data.total_users + " users");
  while (data && data.ok && !data.done) {
    log("Batch sent... total " + data.sent + " / " + data.total_users + (data.last_error ? "  [last error: " + data.last_error + "]" : ""));
    document.getElementById('fill').style.width = Math.round(100 * data.sent / data.total_users) + '%';
    await new Promise(r => setTimeout(r, 1000));
    data = await call("action=send&job_id=" + jobId);
  }
  if (data && data.done) {
    document.getElementById('fill').style.width = '100%';
    log("✔ ALL DONE — " + data.sent + " sent, " + data.failed + " failed.");
    log("<span class='done'>✔ ALL DONE</span>");
  } else { btn.disabled = false; }
}
</script>
</body>
</html>
PAGE;
    exit;
}

// ==================== VALIDATION ====================
if (!hash_equals(API_KEY, (string)$apiKey)) {
    respond(['ok' => false, 'error' => 'Unauthorized - invalid API key'], 401);
}

// ==================== TEST MODE (single address, no job needed) ====================
if ($testEmail !== '') {
    if ($startsAt === '') {
        respond(['ok' => false, 'error' => 'Missing required field: starts_at'], 400);
    }
    $html = buildMaintenanceHtml(null, $startsAt, $endsAt, $message);
    $err  = null;
    if (sendMaintenanceEmail($testEmail, "[TEST] Scheduled Server Maintenance This Weekend", $html, $err)) {
        respond(['ok' => true, 'mode' => 'test', 'sent' => 1]);
    }
    respond(['ok' => false, 'mode' => 'test', 'error' => $err], 500);
}

try {
    ensureJobsTable($pdo);
} catch (PDOException $e) {
    respond(['ok' => false, 'error' => 'Cannot create jobs table: ' . $e->getMessage()], 500);
}

// ==================== ACTION: STATUS ====================
if ($action === 'status') {
    if ($jobId === '') {
        respond(['ok' => false, 'error' => 'job_id is required for action=status'], 400);
    }
    $stmt = $pdo->prepare("SELECT job_id, subject, total, offset_next, sent, failed, last_error, done, created_at, updated_at
                           FROM maintenance_email_jobs WHERE job_id = ?");
    $stmt->execute([$jobId]);
    $job = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$job) {
        respond(['ok' => false, 'error' => 'Job not found'], 404);
    }
    respond(['ok' => true, 'job' => $job]);
}

// ==================== ACTION: SEND (create or continue a job) ====================
if ($startsAt === '' && $jobId === '') {
    respond([
        'ok'    => false,
        'error' => "Provide starts_at (new job) or job_id (continue existing job). e.g. starts_at='Saturday 15 Nov, 10:00 PM WAT'",
    ], 400);
}

// ----- Create a new job (first call) -----
if ($startsAt !== '') {
    $jobId = bin2hex(random_bytes(16));

    try {
        $countStmt = $pdo->query("SELECT COUNT(*) FROM users WHERE active = 1 AND suspended = 0 AND email IS NOT NULL AND email != ''");
        $total = (int)$countStmt->fetchColumn();
    } catch (PDOException $e) {
        respond(['ok' => false, 'error' => 'Database error: ' . $e->getMessage()], 500);
    }

    if ($total === 0) {
        respond(['ok' => false, 'error' => 'No active users found in the database'], 404);
    }

    $subject  = 'Scheduled Server Maintenance This Weekend';
    $bodyHtml = buildMaintenanceHtml(null, $startsAt, $endsAt, $message);

    $stmt = $pdo->prepare("
        INSERT INTO maintenance_email_jobs (job_id, subject, body_html, total, offset_next, sent, failed, done, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, 0, 0, 0, NOW(), NOW())
    ");
    $stmt->execute([$jobId, $subject, $bodyHtml, $total]);
}

// ----- Load the job -----
$stmt = $pdo->prepare("SELECT * FROM maintenance_email_jobs WHERE job_id = ?");
$stmt->execute([$jobId]);
$job = $stmt->fetch(PDO::FETCH_ASSOC);
if (!$job) {
    respond(['ok' => false, 'error' => 'Job not found'], 404);
}
if ((int)$job['done'] === 1) {
    respond(['ok' => true, 'done' => true, 'job' => $job, 'note' => 'Job already completed']);
}

// ----- Fetch the next batch of users -----
$stmt = $pdo->prepare("
    SELECT email, name FROM users
    WHERE active = 1 AND suspended = 0 AND email IS NOT NULL AND email != ''
    ORDER BY id
    LIMIT " . $batchSize . " OFFSET " . (int)$job['offset_next'] . "
");
$stmt->execute();
$users = $stmt->fetchAll(PDO::FETCH_ASSOC);

$batchSent   = 0;
$batchFailed = 0;
$lastError   = null;
$subject     = $job['subject'];
$bodyHtml    = $job['body_html'];

foreach ($users as $user) {
    // Personalize the greeting inside the stored template
    $personalized = $bodyHtml;
    if (!empty($user['name'])) {
        $personalized = str_replace('Dear User,', 'Dear ' . htmlspecialchars($user['name']) . ',', $personalized);
    }

    $err = null;
    if (sendMaintenanceEmail($user['email'], $subject, $personalized, $err)) {
        $batchSent++;
    } else {
        $batchFailed++;
        $lastError = $user['email'] . ': ' . $err;
    }
    usleep(PER_EMAIL_DELAY_US);
}

// ----- Update job progress -----
$offsetNext = (int)$job['offset_next'] + count($users);
$sentTotal  = (int)$job['sent'] + $batchSent;
$failTotal  = (int)$job['failed'] + $batchFailed;
$done       = ($offsetNext >= (int)$job['total']) || count($users) === 0 ? 1 : 0;

$stmt = $pdo->prepare("
    UPDATE maintenance_email_jobs
    SET offset_next = ?, sent = ?, failed = ?, last_error = ?, done = ?, updated_at = NOW()
    WHERE job_id = ?
");
$stmt->execute([$offsetNext, $sentTotal, $failTotal, $lastError, $done, $jobId]);

respond([
    'ok'          => true,
    'job_id'      => $jobId,
    'done'        => (bool)$done,
    'total_users' => (int)$job['total'],
    'sent'        => $sentTotal,
    'failed'      => $failTotal,
    'batch_size'  => count($users),
    'last_error'  => $lastError,
    'next_step'   => $done
        ? 'All done.'
        : "Call again with action=send&job_id={$jobId} to send the next batch",
]);
