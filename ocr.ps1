# Text of an image with the OCR built into Windows (offline). Used by own.js.
#   powershell -File ocr.ps1 -Image <png/jpg> [-Lang en,ru]
# Prints JSON: {"languages": [...installed], "results": {"en": [{"t","x","y","w","h"}, ...lines], "ru": [...]}}
param([Parameter(Mandatory = $true)][string]$Image, [string]$Lang = 'en,ru')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
function Wait-Op($op, [type]$type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(); $t.Result }

$file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync((Resolve-Path -LiteralPath $Image).ProviderPath)) ([Windows.Storage.StorageFile])
$stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$out = @{ languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }); results = @{} }
try {
  $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  foreach ($l in $Lang.Split(',')) {
    $tag = $out.languages | Where-Object { $_ -eq $l -or $_ -like "$l-*" } | Select-Object -First 1
    if (-not $tag) { continue }
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $tag))
    $res = Wait-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $out.results[$l] = @(foreach ($line in $res.Lines) {
      $r = @($line.Words | ForEach-Object { $_.BoundingRect })
      $x = ($r | ForEach-Object { $_.X } | Measure-Object -Minimum).Minimum; $y = ($r | ForEach-Object { $_.Y } | Measure-Object -Minimum).Minimum
      $x2 = ($r | ForEach-Object { $_.X + $_.Width } | Measure-Object -Maximum).Maximum; $y2 = ($r | ForEach-Object { $_.Y + $_.Height } | Measure-Object -Maximum).Maximum
      @{ t = $line.Text; x = [int]$x; y = [int]$y; w = [int]($x2 - $x); h = [int]($y2 - $y) } })
  }
} finally { $stream.Dispose() }
$out | ConvertTo-Json -Depth 6 -Compress
