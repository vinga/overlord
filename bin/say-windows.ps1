# The voice behind bin/say-windows. Text on stdin (UTF-8), options in SAY_VOICE,
# SAY_RATE (words per minute), SAY_OUT (a WAV file). SAY_SILENT=1: no sound (tests).
# Keep this file ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.
$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo })

if ($env:SAY_VOICE -eq '?') {
  $list = New-Object IO.StreamWriter ([Console]::OpenStandardOutput()), $utf8
  foreach ($v in $voices) { $list.Write(('{0} {1}    # {2}' -f $v.Name.PadRight(28), $v.Culture.Name.Replace('-', '_'), $v.Gender) + "`n") }
  $list.Flush()
  exit 0
}

$text = (New-Object IO.StreamReader ([Console]::OpenStandardInput()), $utf8).ReadToEnd().Trim()
if (-not $text) { exit 0 }

# The voice asked for. One that is not installed (a macOS name) falls back to the
# default; a Polish default must not read English, nor an English one Polish.
$voice = $null
if ($env:SAY_VOICE) {
  $voice = $voices | Where-Object { $_.Name -eq $env:SAY_VOICE } | Select-Object -First 1
  if (-not $voice) { $voice = $voices | Where-Object { $_.Name -match ('\b' + [regex]::Escape($env:SAY_VOICE) + '\b') } | Select-Object -First 1 }
}
if (-not $voice) {
  # a c e l n o s z z with Polish marks
  $polish = $text -match '[\u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c]'
  $default = $synth.Voice.Culture.TwoLetterISOLanguageName
  $want = if ($polish) { 'pl' } elseif ($default -eq 'pl') { 'en' } else { $default }
  if ($want -ne $default) { $voice = $voices | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $want } | Select-Object -First 1 }
}
if ($voice) { $synth.SelectVoice($voice.Name) }

# 175 words per minute is the normal pace; -10 is three times slower, 10 three times faster.
$wpm = 0
if ([int]::TryParse($env:SAY_RATE, [ref]$wpm) -and $wpm -gt 0) {
  $synth.Rate = [Math]::Max(-10, [Math]::Min(10, [int][Math]::Round(10 * [Math]::Log($wpm / 175, 3))))
}

if ($env:SAY_OUT) {
  $synth.SetOutputToWaveFile($env:SAY_OUT)
  $synth.Speak($text)
  $synth.Dispose()
  exit 0
}
if ($env:SAY_SILENT -eq '1') { $synth.SetOutputToNull() } else { $synth.SetOutputToDefaultAudioDevice() }

# Muted mid-sentence: stop at once. Windows has no signal the server could send and
# bin/say could recognise, so the voice asks. Overlord gone: speak to the end.
$base = if ($env:OVERLORD_HOST) { $env:OVERLORD_HOST } else { 'http://localhost:3173' }
# Windows tries ::1 first for "localhost" and loses 2 s when only IPv4 listens.
$bases = @(($base -replace '//localhost(?=[:/]|$)', '//127.0.0.1'), $base) | Select-Object -Unique
function Test-Muted([string]$url) {
  $req = [Net.WebRequest]::Create("$url/api/speech/agent-muted")
  $req.Timeout = 1000
  $req.Proxy = $null
  $res = $req.GetResponse()
  try { return (New-Object IO.StreamReader $res.GetResponseStream()).ReadToEnd() -match '"muted":\s*true' }
  finally { $res.Close() }
}
$prompt = $synth.SpeakAsync($text)
$failures = 0
$next = [DateTime]::UtcNow.AddMilliseconds(500)
while (-not $prompt.IsCompleted) {
  Start-Sleep -Milliseconds 50
  if ($failures -ge 4 -or [DateTime]::UtcNow -lt $next) { continue }
  try { $muted = Test-Muted (@($bases)[$failures % @($bases).Count]); $failures = 0 } catch { $muted = $false; $failures++ }
  if ($muted) {
    $synth.SpeakAsyncCancelAll()
    exit 143
  }
  $next = [DateTime]::UtcNow.AddMilliseconds(500)
}
exit 0
