param(
    [Parameter(Mandatory=$true)]
    [string]$NodeDistribution,
    [string]$Vcvars64,
    [switch]$BuildNativeText
)
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$nodeRoot = (Resolve-Path $NodeDistribution).Path
$node = Join-Path $nodeRoot "node.exe"
$nodeLicense = Join-Path $nodeRoot "LICENSE"
if (-not (Test-Path -LiteralPath $node -PathType Leaf) -or -not (Test-Path -LiteralPath $nodeLicense -PathType Leaf)) {
    throw "Supply an extracted official Node.js Windows x64 distribution, including LICENSE."
}
if ((& $node -p 'process.version + "/" + process.arch') -ne "v26.14.0/x64") {
    throw "Expected Node.js v26.14.0 Windows x64."
}
if (-not $Vcvars64 -and -not (Get-Command link.exe -ErrorAction SilentlyContinue)) {
    throw "Start in a Visual Studio developer PowerShell, or specify -Vcvars64 with the installed vcvars64.bat path."
}
if ($Vcvars64) {
    $vcvars = (Resolve-Path $Vcvars64).Path
    $variables = & cmd.exe /d /c "call `"$vcvars`" >nul && set"
    foreach ($line in $variables) {
        if ($line -match "^([^=]+)=(.*)$") { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2]) }
    }
}
# Build and package with the same verified distribution as the embedded runtime.
$env:Path = "$nodeRoot;$env:Path"
Push-Location $repo
try {
    npx --yes pnpm@9.15.9 install --frozen-lockfile
    npx --yes pnpm@9.15.9 build
    & $node scripts/build-native-search.mjs
    if ($BuildNativeText) { & $node scripts/build-native-text-scan.mjs }
    foreach ($dir in @(".desktop-runtime", ".desktop-bundle")) {
        $path = Join-Path $repo $dir
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
        New-Item -ItemType Directory -Path $path | Out-Null
    }
    npx --yes pnpm@9.15.9 --filter @actalk/inkos deploy --prod .desktop-runtime/app
    & $node scripts/pack-desktop-runtime.mjs .desktop-runtime/app .desktop-bundle
    Copy-Item -LiteralPath $node -Destination .desktop-bundle/node.exe
    Copy-Item -LiteralPath $nodeLicense -Destination .desktop-bundle/Node-LICENSE.txt
    Copy-Item -LiteralPath LICENSE -Destination .desktop-bundle/LICENSE
    Copy-Item -LiteralPath desktop/runtime.mjs -Destination .desktop-bundle/runtime.mjs
    & $node scripts/desktop-smoke.mjs .desktop-bundle
    cargo build --locked --release --manifest-path src-tauri/Cargo.toml
    npx --yes --package=@tauri-apps/cli@2.12.5 tauri bundle --bundles nsis
} finally {
    Pop-Location
}