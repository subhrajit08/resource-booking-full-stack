$ErrorActionPreference = "Stop"

$ApiBaseUrl = if ($env:API_BASE_URL) { $env:API_BASE_URL } else { "http://localhost:4000" }
$DemoWebhookSecret = if ($env:DEMO_WEBHOOK_SECRET) { $env:DEMO_WEBHOOK_SECRET } else { "dev_demo_webhook_secret" }
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Scripts = @("contention-200.js", "checkout-p95.js", "webhook-idempotency.js")

$HasK6 = $null -ne (Get-Command k6 -ErrorAction SilentlyContinue)
$HasDocker = $null -ne (Get-Command docker -ErrorAction SilentlyContinue)

if (-not $HasK6 -and -not $HasDocker) {
  Write-Error "Neither 'k6' nor 'docker' is installed on this host."
  exit 1
}

foreach ($Script in $Scripts) {
  Write-Host "==> Running $Script..." -ForegroundColor Cyan
  if ($HasK6) {
    & k6 run -e "API_BASE_URL=$ApiBaseUrl" -e "DEMO_WEBHOOK_SECRET=$DemoWebhookSecret" (Join-Path $ScriptDir $Script)
  } else {
    & docker compose --profile loadtest run --rm k6 run "/scripts/$Script"
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Load test $Script failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
  }
}

Write-Host "All SeatLock k6 load tests passed." -ForegroundColor Green
