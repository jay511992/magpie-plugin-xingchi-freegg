$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
    $root = Split-Path -Parent $PSScriptRoot
    $manifest = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $dist = Join-Path $root 'dist'
    [void](New-Item -ItemType Directory -Path $dist -Force)
    Push-Location -LiteralPath $root
    try {
        $packed = & npm.cmd pack --json --pack-destination $dist
        if ($LASTEXITCODE -ne 0) { throw 'npm pack failed' }
    } finally {
        Pop-Location
    }
    $tarball = Join-Path $dist (($packed | ConvertFrom-Json)[0].filename)
    $stage = Join-Path $dist ('package-' + [Guid]::NewGuid().ToString('N'))
    [void](New-Item -ItemType Directory -Path $stage)
    & tar -xzf $tarball -C $stage
    if ($LASTEXITCODE -ne 0) { throw 'Cannot extract the npm package' }
    $plugin = Join-Path $stage 'package'
    foreach ($file in @($manifest.main, 'freegg.mjs', 'jarvisai.mjs', 'twelvezx.mjs', 'twelvezx-models.mjs', 'cyber-policy.mjs', 'sites.mjs', 'browser.mjs', 'icons/128.png', 'LICENSE', 'THIRD_PARTY_NOTICES.md')) {
        if (-not (Test-Path -LiteralPath (Join-Path $plugin $file) -PathType Leaf)) { throw ('Missing package resource: ' + $file) }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = Join-Path $dist ($manifest.name + '-' + $manifest.version + '.zip')
    $temporary = Join-Path $stage 'plugin.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($plugin, $temporary)
    Move-Item -LiteralPath $temporary -Destination $archive -Force
    [ordered]@{ version = $manifest.version; directory = $plugin; archive = $archive; tarball = $tarball } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dist 'magpie-package.json') -Encoding UTF8
    Write-Output ('Packaged ' + $manifest.name + '@' + $manifest.version)
    Write-Output ('Plugin: ' + $plugin)
    Write-Output ('ZIP: ' + $archive)
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
