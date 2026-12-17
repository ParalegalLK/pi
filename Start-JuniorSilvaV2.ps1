$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Test-Path -LiteralPath '.env')) { throw 'Missing .env.' }
$pairs = @{}
Get-Content -LiteralPath '.env' | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
        $name, $value = $line.Split('=', 2)
        $pairs[$name.Trim()] = $value.Trim().Trim('"').Trim("'")
    }
}
foreach ($name in @('GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY')) { if ($pairs[$name]) { Set-Item -Path "Env:$name" -Value $pairs[$name] } }
$workspaceRoot = if ($pairs['JUNIOR_SILVA_WORKSPACE_ROOT']) { $pairs['JUNIOR_SILVA_WORKSPACE_ROOT'] } else { Join-Path $PSScriptRoot 'bridge\workspace' }
New-Item -ItemType Directory -Force -Path $workspaceRoot | Out-Null
Set-Item -Path 'Env:JUNIOR_SILVA_WORKSPACE_ROOT' -Value $workspaceRoot
Set-Item -Path 'Env:JS_NATIVE_DEV' -Value '1'
Set-Item -Path 'Env:AGENT' -Value 'junior-silva'
foreach ($name in @('JUNIOR_SILVA_KB_ROOT', 'JUNIOR_SILVA_DATA_ROOT', 'JUNIOR_SILVA_ARTIFACT_ROOT', 'JUNIOR_SILVA_UPLOAD_ROOT')) {
    if ($pairs[$name]) { Set-Item -Path "Env:$name" -Value $pairs[$name] }
}
$provider = if ($pairs['PI_PROVIDER']) { $pairs['PI_PROVIDER'] } else { 'google' }
$model = if ($pairs['PI_MODEL']) { $pairs['PI_MODEL'] } else { 'gemini-3.7-flash' }
$thinking = if ($pairs['PI_THINKING']) { $pairs['PI_THINKING'] } else { 'medium' }
$citationDelivery = Join-Path $PSScriptRoot 'agents/junior-silva/extensions/legal-research-citation-delivery.ts'
$previewDelivery = Join-Path $PSScriptRoot 'agents/junior-silva/extensions/librechat-preview-delivery.ts'
$legalContext = Join-Path $PSScriptRoot 'agents/junior-silva/extensions/junior-silva-legal-context.ts'
$scopeGuard = Join-Path $PSScriptRoot 'agents/junior-silva/extensions/junior-silva-scope-guard.ts'
$traceLogger = Join-Path $PSScriptRoot 'agents/junior-silva/extensions/junior-silva-local-trace.ts'
$skills = Join-Path $PSScriptRoot 'agents/junior-silva/skills'
& node (Join-Path $PSScriptRoot 'packages/coding-agent/dist/bundle/cli.js') --tui-mode regular --approve --provider $provider --model $model --thinking $thinking --extension $legalContext --extension $scopeGuard --extension $citationDelivery --extension $previewDelivery --extension $traceLogger --skill $skills @args
