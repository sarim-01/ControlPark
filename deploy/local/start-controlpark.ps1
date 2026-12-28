<#
.SYNOPSIS
  Starts ControlPark locally: PostgreSQL check, cloud backend, site server, booth.

.DESCRIPTION
  Deliberately a script and not an orchestration framework. Each service is a normal process in its
  own window, so any of them can be stopped, restarted or watched without the others caring — which
  is also the behaviour Phase 5 exists to prove.

  The ANPR worker is started separately (it needs model weights and a camera).

.PARAMETER Fresh
  Deletes the demo SQLite database and reseeds it. Does not touch PostgreSQL.

.PARAMETER NoCloud
  Starts only the site and the booth. The site accumulates events in its outbox, which is the
  offline case worth demonstrating.

.EXAMPLE
  .\deploy\local\start-controlpark.ps1 -Fresh
#>
[CmdletBinding()]
param(
    [switch]$Fresh,
    [switch]$NoCloud
)

$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$server = Join-Path $repo 'apps\server'
$booth = Join-Path $repo 'apps\booth'

function Write-Step($message) { Write-Host "`n==> $message" -ForegroundColor Cyan }
function Write-Note($message) { Write-Host "    $message" -ForegroundColor DarkGray }

# ---- environment ------------------------------------------------------------------------------
# The PostgreSQL credential lives in apps/server/.env, which is gitignored. It is never in source
# and never in a committed example.
$envFile = Join-Path $server '.env'
if (-not $NoCloud) {
    if (-not (Test-Path $envFile)) {
        Write-Host "`nMissing $envFile" -ForegroundColor Red
        Write-Host "Create it with the local database URL, for example:" -ForegroundColor Yellow
        Write-Host '  CP_PG_URL=postgresql://controlpark:<password>@127.0.0.1:5432/controlpark_cloud'
        Write-Host '  CP_PG_TEST_URL=postgresql://controlpark:<password>@127.0.0.1:5432/controlpark_cloud_test'
        Write-Host "`nCreate the PostgreSQL role and databases first.`n"
        exit 1
    }

    Write-Step 'PostgreSQL'
    $service = Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $service) {
        Write-Host '    No PostgreSQL service found. Install it, or run with -NoCloud.' -ForegroundColor Red
        exit 1
    }
    if ($service.Status -ne 'Running') {
        Write-Note "Starting $($service.Name)…"
        Start-Service $service.Name
    }
    Write-Note "$($service.Name): $((Get-Service $service.Name).Status)"

    Write-Step 'Cloud schema'
    Push-Location $server
    try { pnpm run cloud:migrate } finally { Pop-Location }
}

# ---- site database ----------------------------------------------------------------------------
Write-Step 'Site database'
Push-Location $server
try {
    $env:CP_DEMO = '1'
    $env:CP_DB = '.controlpark/demo-site.db'
    if ($Fresh) {
        node src/cli/seed-demo.ts --fresh
    } else {
        node src/cli/seed-demo.ts
    }
} finally { Pop-Location }

# ---- services ---------------------------------------------------------------------------------
# Each in its own window: a service that dies should be visibly dead, not buried in a shared log.
function Start-Service-Window($title, $workingDirectory, $command) {
    Start-Process powershell -ArgumentList @(
        '-NoExit', '-Command',
        "`$host.UI.RawUI.WindowTitle = '$title'; Set-Location '$workingDirectory'; $command"
    ) | Out-Null
}

if (-not $NoCloud) {
    Write-Step 'Cloud backend  :8090'
    Start-Service-Window 'ControlPark cloud' $server '$env:CP_MODE="cloud"; node src/main.ts'
    Start-Sleep -Seconds 3
}

Write-Step 'Site server  :8080'
$siteCommand = @(
    '$env:CP_DEMO="1"',
    '$env:CP_DB=".controlpark/demo-site.db"',
    '$env:CP_ANPR_OUTBOX=".controlpark/anpr-demo.jsonl"',
    '$env:CP_BOOTH_DIR="../booth/dist/booth/browser"'
)
if (-not $NoCloud) { $siteCommand += '$env:CP_CLOUD_URL="http://127.0.0.1:8090"' }
$siteCommand += 'node src/main.ts'
Start-Service-Window 'ControlPark site' $server ($siteCommand -join '; ')
Start-Sleep -Seconds 3

if (-not $NoCloud) {
    Write-Step 'Registering this site with the cloud'
    Push-Location $server
    try {
        $env:CP_DEMO = '1'
        $env:CP_CLOUD_URL = 'http://127.0.0.1:8090'
        node src/cli/cloud-register.ts
    } finally { Pop-Location }
}

# ---- booth ------------------------------------------------------------------------------------
$boothDist = Join-Path $booth 'dist\booth\browser\index.html'
if (-not (Test-Path $boothDist)) {
    Write-Step 'Booth is not built'
    Write-Note 'Run: pnpm --filter @controlpark/booth build'
    Write-Note 'Until then the site serves the API only.'
} else {
    Write-Step 'Booth'
    Write-Note 'Served by the site server at http://127.0.0.1:8080'
}

Write-Host "`n─────────────────────────────────────────────" -ForegroundColor DarkGray
Write-Host ' ControlPark is running locally' -ForegroundColor Green
Write-Host "─────────────────────────────────────────────" -ForegroundColor DarkGray
Write-Host '  Booth      http://127.0.0.1:8080          PIN 1234 (attendant) · 9999 (owner)'
if (-not $NoCloud) {
    Write-Host '  Cloud      http://127.0.0.1:8090/health'
    Write-Host '  Reconcile  pnpm --filter @controlpark/server cloud:reconcile'
}
Write-Host '  Camera     see the deploy folder'
Write-Host '  Sighting   node src/cli/sight.ts ABC-123   (from apps/server, stands in for the camera)'
Write-Host ''
