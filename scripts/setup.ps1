# feura setup for Windows. Run from the repository folder:
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# It creates a virtual environment, installs the Python dependencies and,
# if Ollama is installed, downloads the default chat and embedding models.
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

$py = Get-Command py -ErrorAction SilentlyContinue
if ($py) { & py -3 -m venv .venv } else { & python -m venv .venv }
if (-not (Test-Path ".venv\Scripts\python.exe")) { throw "Could not create .venv. Install Python 3.11+ from python.org first." }

& .\.venv\Scripts\python.exe -m pip install --upgrade pip
& .\.venv\Scripts\python.exe -m pip install -r requirements.txt

if (Get-Command ollama -ErrorAction SilentlyContinue) {
    Write-Host "`nDownloading models with Ollama (about 7 GB the first time)..."
    & ollama pull qwen3.5:9b
    & ollama pull nomic-embed-text
} else {
    Write-Host "`nOllama is not installed. Install it from https://ollama.com/download, then run:"
    Write-Host "  ollama pull qwen3.5:9b"
    Write-Host "  ollama pull nomic-embed-text"
}

Write-Host "`nChecking the installation..."
& .\.venv\Scripts\python.exe -m feura doctor
Write-Host "`nStart feura with:  .\run.bat"
