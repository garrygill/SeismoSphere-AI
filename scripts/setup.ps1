# feura setup for Windows. Run from the repository folder:
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# It creates a virtual environment, installs the Python dependencies and,
# if Ollama is installed, downloads the default chat and embedding models.
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

$DefaultModel = "qwen3.5:9b"
$EmbedModel = "nomic-embed-text"

# Windows PowerShell does not stop on a failing program (only on cmdlet errors),
# so every external step is checked by its exit code.
function Invoke-Step([string]$What, [scriptblock]$Run) {
    & $Run
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit code $LASTEXITCODE). See the messages above." }
}

# Without long-path support Windows limits a path to 260 characters. pip's own
# files sit about 95 characters below this folder, so a long folder path breaks
# the virtual environment half way through with confusing errors.
$longPaths = (Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" -Name LongPathsEnabled -ErrorAction SilentlyContinue).LongPathsEnabled
$here = (Get-Location).Path
if ($longPaths -ne 1 -and $here.Length -gt 150) {
    throw ("This folder's path is $($here.Length) characters long and Windows long paths are off, " +
        "so the Python packages cannot be installed here. Move feura to a shorter folder " +
        "(for example C:\feura) or enable long paths (LongPathsEnabled), then run this again.")
}

if ((Test-Path ".venv") -and -not (Test-Path ".venv\Scripts\python.exe")) { Remove-Item -Recurse -Force ".venv" }
$py = Get-Command py -ErrorAction SilentlyContinue
if ($py) { Invoke-Step "Creating .venv" { & py -3 -m venv .venv } } else { Invoke-Step "Creating .venv" { & python -m venv .venv } }
if (-not (Test-Path ".venv\Scripts\python.exe")) { throw "Could not create .venv. Install Python 3.11+ from python.org first." }

Invoke-Step "Upgrading pip" { & .\.venv\Scripts\python.exe -m pip install --upgrade pip }
Invoke-Step "Installing requirements" { & .\.venv\Scripts\python.exe -m pip install -r requirements.txt }

if (Get-Command ollama -ErrorAction SilentlyContinue) {
    Write-Host "`nDownloading models with Ollama (about 7 GB the first time)..."
    Invoke-Step "ollama pull $DefaultModel" { & ollama pull $DefaultModel }
    Invoke-Step "ollama pull $EmbedModel" { & ollama pull $EmbedModel }
} else {
    Write-Host "`nOllama is not installed. Install it from https://ollama.com/download, then run:"
    Write-Host "  ollama pull $DefaultModel"
    Write-Host "  ollama pull $EmbedModel"
}

Write-Host "`nChecking the installation..."
& .\.venv\Scripts\python.exe -m feura doctor
if ($LASTEXITCODE -ne 0) { Write-Host "`nfeura doctor reported a problem (see above)." }
Write-Host "`nStart feura with:  .\run.bat"
