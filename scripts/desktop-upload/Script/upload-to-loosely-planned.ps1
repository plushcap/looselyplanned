# Copies the files in the folder that holds this script's own ("Loosely Planned Uploads", with Script,
# Projects, Purchases and so on in it) to Documents in Loosely Planned. One way only: it never moves,
# changes or deletes a file here, nor replaces or deletes one there. README.txt says how to use it. It
# needs nothing but the PowerShell Windows comes with (5.1), and calls only the MCP tools that a token
# reaches (Settings > MCP connections, with Documents on "See and change"), and the address beside them
# that takes a large file.
#
#   Upload to Loosely Planned.cmd  runs it in a window that stays open
#   -Preview                       says what a run would do, and sends, saves and makes nothing
#   -Resend                        asks which files deleted in Loosely Planned to send again, then runs
#   -NewToken                      asks for the address and the token again
#   -Schedule On | Off             a Windows task that runs it every 15 minutes, or none
#   -Unattended                    what that task runs: no window, no questions
#
# Exit codes: 0 done, 1 this run found files it didn't upload and says why, 2 it needs an address
# and a token, 3 Loosely Planned couldn't be reached or refused, or Settings.txt can't be read, 4 it is
# running already.
#
# Keep this file ASCII: Windows PowerShell reads a script with no BOM in the machine's code page.
[CmdletBinding()]
param(
    [switch]$Unattended,
    [switch]$Preview,
    [switch]$Resend,
    [switch]$NewToken,
    [ValidateSet('On', 'Off')][string]$Schedule,
    [string]$Root,
    [string]$SettingsFolder = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'LooselyPlannedUpload')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
# Not as param()'s default: Windows PowerShell may not have set $PSScriptRoot yet there. As a full
# path: "Turn on.cmd" names this file through its own folder and "..".
$Here = [IO.Path]::GetFullPath($PSScriptRoot)
if (-not $Root) { $Root = Split-Path -Parent $Here }
Add-Type -AssemblyName System.Net.Http
# Windows PowerShell on an older .NET offers TLS 1.0 only, unless told. 0 leaves it to Windows, which is better.
if ([Net.ServicePointManager]::SecurityProtocol -ne 0) { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 }

# One for each person who signs in to this computer: Windows keeps everyone's tasks in one list.
$TaskName = "Upload to Loosely Planned ($env:USERNAME)"
# What a tool call can carry (documents.upload takes 14,000,000 characters of base64). A larger file is
# sent as it is, where Loosely Planned is new enough to take it.
$CallBytes = 10MB
# The names of files and folders, and how deep folders go (folders.ts).
$MaxName = 200
$MaxDepth = 20
# Loosely Planned keeps any kind of file. These are only ways to one.
$Shortcuts = '.lnk', '.url'
# What a browser names a file it is still downloading.
$Unfinished = '.crdownload', '.part', '.partial', '.download', '.tmp'
# What Windows and macOS keep in a folder for themselves, which is nobody's document.
$Clutter = 'Thumbs.db', 'ehthumbs.db', 'desktop.ini', '.DS_Store'

$LogFile = Join-Path $Here 'Upload log.txt'
$AttentionFile = Join-Path $Root 'UPLOADS STOPPED - read me.txt'
# What in $Root is never uploaded, whatever Loosely Planned's folders are called: the script's own.
$OwnNames = (Split-Path -Leaf $Here), (Split-Path -Leaf $AttentionFile)
$ChoicesFile = Join-Path $Here 'Settings.txt'
$SettingsFile = Join-Path $SettingsFolder 'settings.json'
$SentFile = Join-Path $SettingsFolder 'sent.json'
$RecordsFile = Join-Path $SettingsFolder 'files.csv'
$WhereFile = Join-Path $SettingsFolder 'server.json'
$RootsFile = Join-Path $SettingsFolder 'locations.json'
$PlacesFile = Join-Path $SettingsFolder 'folders.json'
$Utf8 = New-Object System.Text.UTF8Encoding($false)

# --- Problems -----------------------------------------------------------------

# Stop what is being done, as one of: SignIn (the address or the token), Unreachable, Refused
# (this file or folder won't be taken), Later (this file waits for the next run), Settings
# (Settings.txt can't be followed, or this folder needs a person's yes).
function Stop-As([string]$Kind, [string]$Message) {
    $problem = New-Object System.Exception($Message)
    $problem.Data['Kind'] = $Kind
    throw $problem
}

function Get-Kind($ErrorRecord) { [string]$ErrorRecord.Exception.Data['Kind'] }

# --- Text, files --------------------------------------------------------------

function Write-Log([string]$Text) {
    if ($Preview) { return }
    $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}{2}' -f (Get-Date), $Text, [Environment]::NewLine
    # The log open in another program doesn't stop the uploads.
    try { [IO.File]::AppendAllText($LogFile, $line, $Utf8) } catch { Write-Verbose $_.Exception.Message }
}

function Write-Result([string]$What, [string]$Path, [string]$Note, [ConsoleColor]$Colour) {
    Write-Host ('  {0,-14}' -f $What) -ForegroundColor $Colour -NoNewline
    Write-Host $Path -NoNewline
    $suffix = ''
    if ($Note) { $suffix = "  ($Note)" }
    Write-Host $suffix -ForegroundColor DarkGray
    Write-Log ('{0,-14} {1}{2}' -f $What, $Path, $suffix)
}

function Save-Json([string]$Path, $Value) { Save-Text $Path (ConvertTo-Json -InputObject $Value -Depth 5) }

# Written whole or not at all: beside the file first, then over it. A preview saves nothing but the
# address and the token it asked for.
function Save-Text([string]$Path, [string]$Text) {
    if ($Preview -and $Path -ne $SettingsFile) { return }
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
    $temporary = "$Path.new"
    [IO.File]::WriteAllText($temporary, $Text, $Utf8)
    # [NullString]: PowerShell gives $null to .NET as an empty text, which Replace refuses.
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) } else { [IO.File]::Move($temporary, $Path) }
}

function Read-Saved([string]$Path) {
    try { [IO.File]::ReadAllText($Path) } catch { Stop-As Unreachable "$Path couldn't be opened: $($_.Exception.GetBaseException().Message)" }
}

# A table by path, name or id. Not @{}: Windows PowerShell's takes names that differ only in
# characters nobody sees for the same.
function New-Map { New-Object Collections.Hashtable ([StringComparer]::OrdinalIgnoreCase) }

# A saved table of texts; empty when there is none. One that can't be opened stops the run, since
# starting over would forget what was sent; only one that is spoiled starts over, kept as .bad.
function Read-Map([string]$Path) {
    $map = New-Map
    if (-not [IO.File]::Exists($Path)) { return $map }
    $text = Read-Saved $Path
    try { (ConvertFrom-Json $text).PSObject.Properties | ForEach-Object { $map[$_.Name] = [string]$_.Value } }
    catch {
        Write-Host "  $Path couldn't be read, so it starts over." -ForegroundColor Yellow
        if (-not $Preview) { [IO.File]::Copy($Path, "$Path.bad", $true) }
    }
    $map
}

# A name in Loosely Planned as Windows can have it: "Home/Auto" is the folder "Home_Auto" here.
function ConvertTo-WindowsName([string]$Name) {
    $safe = ($Name -replace '[<>:"/\\|?*\x00-\x1f]', '_').Trim().TrimEnd('.', ' ')
    if ($safe -match '^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$') { $safe = "_$safe" }
    if ($safe) { $safe } else { '_' }
}

# --- Settings.txt -----------------------------------------------------------------

$DefaultChoices = @'
# Settings for "Upload to Loosely Planned". Change them in Notepad and save; the next run uses them.
# A line that starts with # is a note.

[Ignored folders]
# Folders that aren't made on this computer, and whose files aren't uploaded, nor those of the
# folders in them. One on each line, from the top, such as
#   Contacts
#   Taxes\W2s

'@

# "Taxes/W2s/" and "taxes\W2s" are one folder: /Taxes/W2s, compared without regard to case.
function ConvertTo-FolderPath([string]$Path) {
    @($Path -split '[\\/]' | ForEach-Object { $_.Trim() } | Where-Object { $_ } | ForEach-Object { "/$_" }) -join ''
}

# What Settings.txt says. A line it can't follow stops the run: a folder meant to be ignored
# would be uploaded otherwise.
function Read-Choices {
    $choices = @{ Ignored = @() }
    $text = $DefaultChoices
    if ([IO.File]::Exists($ChoicesFile)) {
        # As UTF-8, or as an older Notepad saves it: read as the wrong one, a name with an accent matches nothing.
        try { $text = [IO.File]::ReadAllText($ChoicesFile, (New-Object Text.UTF8Encoding($false, $true))) }
        catch {
            if ($_.Exception.GetBaseException() -isnot [Text.DecoderFallbackException]) { Stop-As Settings "Settings.txt couldn't be opened: $($_.Exception.GetBaseException().Message)" }
            $text = [IO.File]::ReadAllText($ChoicesFile, [Text.Encoding]::Default)
        }
    }
    else { try { Save-Text $ChoicesFile ($DefaultChoices -replace '\r?\n', "`r`n") } catch { Write-Verbose $_.Exception.Message } }
    $section = ''
    $sections = @('Ignored folders')
    $seen = @()
    foreach ($line in ($text -split '\r?\n')) {
        $line = $line.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        if ($line -match '^\[(.*)\]$') {
            $section = $Matches[1].Trim()
            $seen += $section
            # Options is from an earlier version of this script: it had who sees new files.
            if ($section -in $sections -or $section -eq 'Options') { continue }
        } elseif ($section -eq 'Ignored folders') { $choices.Ignored += @((ConvertTo-FolderPath $line).Split('/') | Where-Object { $_ } | ForEach-Object { "/$(ConvertTo-WindowsName $_)" }) -join ''; continue }
        elseif ($section -eq 'Options' -and $line -match '^Who sees new files\s*=\s*everyone$') { continue }
        elseif ($section -eq 'Options' -and $line -match '^Who sees new files\s*=') { Stop-As Settings "Everyone in the household sees what this uploads, so it can't keep to this line in Settings.txt: $line. Delete the line if everyone may see these files" }
        Stop-As Settings "Settings.txt in the Script folder has a line it can't follow: $line"
    }
    foreach ($name in $sections) { if ($name -notin $seen) { Stop-As Settings "Settings.txt in the Script folder has no line [$name]. Put it back, or delete the file: the next run makes a new one" } }
    $choices
}

# What the ignored lines mean in Loosely Planned: for each folder on a line's way, what is left of the
# line below it ('' for the one ignored). A folder's name there can differ from its name here and be
# changed later: each one a line ever meant is remembered, so a rename is followed; a move isn't. A line
# that means nothing, here or there, stops the run: it is most likely misspelled, and the folder that was
# meant would be uploaded.
function Confirm-Choices($Library) {
    $script:IgnoredThere = New-Map
    $keys = @()
    foreach ($path in $script:Choices.Ignored) {
        $line = $path.Substring(1).Replace('/', '\')
        $parents = @($null)
        $means = @()
        $walked = ''
        foreach ($name in $path.Substring(1).Split('/')) {
            $walked = "$walked/$name"
            $key = "ignored:$walked"
            $keys += $key
            $before = @(([string]$Library.Places[$key]).Split(' ') | Where-Object { $_ })
            $next = @(foreach ($parent in $parents) {
                $named = @(Find-Folder $Library $parent $name)
                if ($named.Count) { $named } else { Find-Renamed $Library $parent $walked }
                foreach ($id in $before) { Get-Folder $Library $id | Where-Object { $_.parentId -eq $parent } }
            })
            $means = @($next | Where-Object { $_ } | ForEach-Object { $_.id } | Select-Object -Unique)
            $parents = $means
            foreach ($id in $means) {
                if (-not $script:IgnoredThere.ContainsKey($id)) { $script:IgnoredThere[$id] = @() }
                $script:IgnoredThere[$id] += $path.Substring($walked.Length)
            }
            $Library.Places[$key] = @($before + $means | Select-Object -Unique) -join ' '
        }
        if ($means.Count -or "/$($path.Split('/')[1])" -in $Library.Apart -or [IO.Directory]::Exists((Join-Path $Root $path))) { continue }
        Stop-As Settings "Settings.txt ignores a folder that is neither here nor in Loosely Planned: $line. Write it from the top, like Taxes\W2s, or delete the line"
    }
    foreach ($key in @($Library.Places.Keys | Where-Object { $_ -like 'ignored:*' -and $_ -notin $keys })) { $Library.Places.Remove($key) }
    Save-Json $PlacesFile $Library.Places
}

# Is this folder of Loosely Planned ignored, or what is in it at $Below ("/2026/Private")?
function Test-IgnoredThere($Id, [string]$Below) {
    if ($Id) { foreach ($rest in $script:IgnoredThere[$Id]) { if ($null -ne $rest -and "$Below/".StartsWith("$rest/", [StringComparison]::OrdinalIgnoreCase)) { return $true } } }
    $false
}

function Test-Ignored([string]$Folder) {
    $path = (ConvertTo-FolderPath $Folder) + '/'
    foreach ($ignored in $script:Choices.Ignored) {
        if ($path.StartsWith("$ignored/", [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    $false
}

# --- The address and the token --------------------------------------------------

# The address someone typed or copied, as the MCP endpoint: what a browser shows at the top of Loosely
# Planned gets /mcp, and one with a path, as Settings > MCP connections shows it, is taken as it is.
function ConvertTo-Address([string]$Text) {
    $text = $Text.Trim()
    if ($text -and $text -notmatch '^[a-z][a-z0-9+.-]*://') { $text = "https://$text" }
    $uri = $null
    if (-not [Uri]::TryCreate($text, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin 'https', 'http' -or -not $uri.Host) {
        Stop-As SignIn 'Type the address you open Loosely Planned at, such as https://planned.example.com.'
    }
    if ($uri.AbsolutePath.TrimEnd('/')) { $uri.GetLeftPart([UriPartial]::Path).TrimEnd('/') } else { $uri.GetLeftPart([UriPartial]::Authority) + '/mcp' }
}

function Get-PlainText([Security.SecureString]$Secret) { (New-Object Net.NetworkCredential('', $Secret)).Password }

# The saved address and token, or null. Windows encrypted the token for this Windows account on
# this computer (DPAPI): nobody else's account, and no other computer, can read it.
function Read-Settings {
    if (-not [IO.File]::Exists($SettingsFile)) { return $null }
    try {
        $saved = ConvertFrom-Json ([IO.File]::ReadAllText($SettingsFile))
        return @{ Address = [string]$saved.address; Token = ConvertTo-SecureString $saved.token }
    } catch {
        return $null
    }
}

function Save-Settings($Settings) {
    Save-Json $SettingsFile @{ address = $Settings.Address; token = (ConvertFrom-SecureString $Settings.Token) }
}

# The window that asks for the address and the token, and tries them before it closes. Null when
# it is closed without them. With a saved token, an empty box keeps it: what it may
# reach may have been changed in Loosely Planned, or the address be what changes.
function Read-SignIn($Saved, [string]$Why) {
    $address = ''
    $tokenText = '&Token (Settings > MCP connections > Create a token; Documents: See and change)'
    if ($Saved) {
        $address = $Saved.Address
        $tokenText = '&Token (leave it empty to keep the one saved here)'
    }
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object Windows.Forms.Form -Property @{
        Text = 'Upload to Loosely Planned'; ClientSize = '480,260'; StartPosition = 'CenterScreen'; TopMost = $true
        FormBorderStyle = 'FixedDialog'; MaximizeBox = $false; MinimizeBox = $false; Font = 'Segoe UI, 9'
    }
    $addressLabel = New-Object Windows.Forms.Label -Property @{ Text = 'Loosely Planned &address (what you open in your browser)'; Location = '16,14'; Size = '448,18' }
    $addressBox = New-Object Windows.Forms.TextBox -Property @{ Text = $address; Location = '16,34'; Size = '448,24' }
    $tokenLabel = New-Object Windows.Forms.Label -Property @{ Text = $tokenText; Location = '16,70'; Size = '448,18' }
    $tokenBox = New-Object Windows.Forms.TextBox -Property @{ Location = '16,90'; Size = '448,24'; UseSystemPasswordChar = $true }
    $message = New-Object Windows.Forms.Label -Property @{ Text = $Why; Location = '16,126'; Size = '448,78'; ForeColor = 'Firebrick' }
    $save = New-Object Windows.Forms.Button -Property @{ Text = '&Save'; Location = '282,216'; Size = '88,28' }
    $cancel = New-Object Windows.Forms.Button -Property @{ Text = 'Cancel'; Location = '376,216'; Size = '88,28'; DialogResult = 'Cancel' }
    $form.Controls.AddRange(@($addressLabel, $addressBox, $tokenLabel, $tokenBox, $message, $save, $cancel))
    $form.AcceptButton = $save
    $form.CancelButton = $cancel
    $answer = @{ Settings = $null }
    $save.Add_Click({
        $message.Text = 'Checking...'
        $form.Refresh()
        try {
            $where = ConvertTo-Address $addressBox.Text
            if ($tokenBox.Text.Trim()) { $token = ConvertTo-SecureString $tokenBox.Text.Trim() -AsPlainText -Force }
            elseif ($Saved) { $token = $Saved.Token }
            else { Stop-As SignIn 'Paste the token Loosely Planned showed when you created it.' }
            if ($where -like 'http://*' -and -not ([Uri]$where).IsLoopback) {
                $sure = [Windows.Forms.MessageBox]::Show($form, "This address starts with http, not https, so the token and your files cross your network unencrypted. Use it anyway?", 'Upload to Loosely Planned', 'YesNo', 'Warning', 'Button2')
                if ($sure -ne 'Yes') { $message.Text = 'Type the address that starts with https.'; return }
            }
            $settings = @{ Address = $where; Token = $token }
            Connect-LooselyPlanned $settings
            Test-Access
            $answer.Settings = $settings
            $form.DialogResult = 'OK'
        } catch {
            $message.Text = $_.Exception.Message
        }
    })
    $form.Add_Shown({ $form.Activate(); if ($addressBox.Text) { [void]$tokenBox.Focus() } })
    try { [void]$form.ShowDialog() } finally { $tokenBox.Clear(); $form.Dispose() }
    $answer.Settings
}

# --- The API --------------------------------------------------------------------

$script:Api = $null
$script:IgnoredCount = 0
$script:IgnoredThere = @{}
$script:Unread = @()

function Connect-LooselyPlanned($Settings) {
    if ($script:Api) { $script:Api.Dispose() }
    # Redirects aren't followed, so the token goes to the address given and nowhere else.
    $handler = New-Object Net.Http.HttpClientHandler -Property @{ AllowAutoRedirect = $false; UseCookies = $false }
    $script:Api = New-Object Net.Http.HttpClient($handler) -Property @{ BaseAddress = [Uri]$Settings.Address; Timeout = [TimeSpan]::FromMinutes(15) }
    foreach ($type in 'application/json', 'text/event-stream') { $script:Api.DefaultRequestHeaders.Accept.ParseAdd($type) }
    $script:Api.DefaultRequestHeaders.Authorization = New-Object Net.Http.Headers.AuthenticationHeaderValue('Bearer', (Get-PlainText $Settings.Token))
    # Read again from the Loosely Planned this is now.
    $script:MaxBytes = $null
    Clear-Library
}

function Clear-Library {
    $script:Library = $null
    $script:Documents = $null
}

# The largest file Loosely Planned takes, asked once: the server's own limit, or what a tool call carries
# where it is too old to say.
function Get-MaxBytes {
    if ($null -eq $script:MaxBytes) {
        $script:MaxBytes = $CallBytes
        try {
            $most = Get-Field (ConvertFrom-Json ($script:Api.GetStringAsync("$($script:Api.BaseAddress)/files").GetAwaiter().GetResult())) 'maxMb'
            if ($most) { $script:MaxBytes = $most * 1MB }
        } catch { Write-Verbose $_.Exception.Message }
    }
    $script:MaxBytes
}

# Send one request and read its answer: @{ Status; Message; Text }. $Content makes the body, again for each
# try. What no file can be blamed for stops the run (SignIn, Unreachable), and one too large goes no further.
function Send-Request([string]$Address, [scriptblock]$Content) {
    for ($try = 1; ; $try++) {
        $request = New-Object Net.Http.HttpRequestMessage([Net.Http.HttpMethod]::Post, $Address)
        $request.Content = & $Content
        try {
            $response = $script:Api.SendAsync($request).GetAwaiter().GetResult()
            $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        } catch {
            Stop-As Unreachable "Loosely Planned didn't answer at $($script:Api.BaseAddress): $($_.Exception.GetBaseException().Message)"
        } finally {
            $request.Dispose()
        }
        $status = [int]$response.StatusCode
        if ($status -eq 429 -and $try -le 3) {
            # Its limit is a number of calls in a minute, for everything at this address.
            $wait = 60
            if ($response.Headers.RetryAfter -and $response.Headers.RetryAfter.Delta) { $wait = [Math]::Ceiling($response.Headers.RetryAfter.Delta.TotalSeconds) + 1 }
            if ($wait -le 1000) {
                Write-Host "  Loosely Planned asked for a pause. Going on in $wait seconds..." -ForegroundColor DarkGray
                Start-Sleep -Seconds $wait
                continue
            }
        }
        if ($status -ge 300 -and $status -lt 400) {
            Stop-As SignIn "That address sends you on to $($response.Headers.Location). Use the address Loosely Planned is really at."
        }
        if ($status -eq 401) { Stop-As SignIn "Loosely Planned didn't accept the token. It may have ended, or been disconnected." }
        # The answer comes as an event stream, whose data lines are the messages, or as plain JSON.
        $message = $null
        foreach ($json in @(if ("$($response.Content.Headers.ContentType)" -like 'text/event-stream*') { $text -split '\r?\n' | Where-Object { $_ -like 'data:*' } | ForEach-Object { $_.Substring(5) } } else { $text })) {
            try { $one = ConvertFrom-Json $json } catch { $one = $null }
            if ($one) { $message = $one }
        }
        $reason = [string](Get-Field $message 'error')
        if ($status -eq 413) {
            # Loosely Planned always gives a code; what is in front of it, which may dislike one file, doesn't.
            if (Get-Field $message 'code') { Stop-As Refused 'Loosely Planned says it is too large' }
            Stop-As Later 'something in front of Loosely Planned says it is too large'
        }
        if ($status -eq 429 -or $status -in 502, 503, 504) { Stop-As Unreachable ("Loosely Planned can't answer now (status $status). $reason".Trim()) }
        return @{ Status = $status; Message = $message; Text = $text }
    }
}

# One call of a tool, such as documents_tree. $Arguments is its JSON. Answers @{ Code; Body; Reason }: Code
# is '' when it was done, else the refusal's own. A server error leaves the file for later.
function Invoke-Tool([string]$Name, [string]$Arguments) {
    $answer = Send-Request $script:Api.BaseAddress {
        New-Object Net.Http.StringContent(('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"' + $Name + '","arguments":' + $Arguments + '}}'), [Text.Encoding]::UTF8, 'application/json')
    }
    $status = $answer.Status
    $message = $answer.Message
    if ($status -ne 200) {
        $reason = [string](Get-Field $message 'error')
        if ($status -ge 500 -or $status -in 408, 425) { Stop-As Later ("Loosely Planned had a problem (status $status). $reason".Trim()) }
        if ($status -eq 404) { Stop-As SignIn "Loosely Planned doesn't answer at $($script:Api.BaseAddress). Use the address in Settings > MCP connections." }
        Stop-As Unreachable ("something refused it (status $status). $reason".Trim())
    }
    # A tool's answer is JSON in the text of its result. A call it can't read gets an error of the protocol's own.
    $result = Get-Field $message 'result'
    $failed = Get-Field $message 'error'
    if ($failed) { return @{ Code = 'INVALID'; Body = $null; Reason = [string](Get-Field $failed 'message') } }
    $said = [string](Get-Field (@(Get-Field $result 'content') | Select-Object -First 1) 'text')
    if (-not $said) {
        if ($answer.Text -like '*<html*') { Stop-As SignIn "Something else than Loosely Planned answers at $($script:Api.BaseAddress)." }
        Stop-As Later "Loosely Planned's answer was cut short"
    }
    try { $body = ConvertFrom-Json $said } catch { $body = $null }
    if (Get-Field $result 'isError') {
        $code = [string](Get-Field $body 'code')
        $reason = [string](Get-Field $body 'error')
        if (-not $code) { $code = 'INVALID'; $reason = $said }
        return @{ Code = $code; Body = $body; Reason = $reason }
    }
    if ($null -eq $body) { Stop-As Later "Loosely Planned's answer wasn't the one expected" }
    @{ Code = ''; Body = $body; Reason = '' }
}

# documents_upload for a file larger than a tool call carries, sent as it is. $About is what the tool is
# told of it. Answers as Invoke-Tool does.
function Send-Bytes([Collections.IDictionary]$About, [byte[]]$Bytes) {
    $query = @($About.Keys | ForEach-Object { "$_=$([Uri]::EscapeDataString($About[$_]))" }) -join '&'
    $answer = Send-Request "$($script:Api.BaseAddress)/files?$query" {
        $content = New-Object Net.Http.ByteArrayContent(, $Bytes)
        $content.Headers.ContentType = 'application/octet-stream'
        $content
    }
    if ($answer.Status -eq 200) { return @{ Code = ''; Body = $answer.Message; Reason = '' } }
    $code = [string](Get-Field $answer.Message 'code')
    $reason = [string](Get-Field $answer.Message 'error')
    if ($code -and ($answer.Status -lt 500 -or $code -eq 'DISK_FULL')) { return @{ Code = $code; Body = $answer.Message; Reason = $reason } }
    Stop-As Later ("Loosely Planned had a problem (status $($answer.Status)). $reason".Trim())
}

# A field of an answer, or null: strict mode refuses one that isn't there.
function Get-Field($Object, [string]$Name) {
    if ($Object -isnot [Management.Automation.PSCustomObject]) { return $null }
    $field = $Object.PSObject.Properties[$Name]
    if ($field) { $field.Value }
}

# The tools this may call, and which of them change something.
$Changes = 'documents_upload', 'documents_create_folder'

# What a call was for, done. One that is refused refuses the file; but a folder that went or changed since the library was read
# only makes it wait, and the library is read again.
function Get-Answer([string]$Name, [string]$Arguments) {
    if ($Preview -and $Name -in $Changes) { throw 'A preview tried to change something in Loosely Planned.' }
    Read-Answer $Name (Invoke-Tool $Name $Arguments)
}

function Read-Answer([string]$Name, $Answer) {
    switch ($answer.Code) {
        '' {
            # Nothing was done: a person who needs an adult's yes for each change would be asked for every file.
            if ($Name -in $Changes -and (Get-Field $answer.Body 'status') -eq 'pending_approval') {
                Stop-As SignIn "This token is for someone whose agent needs an adult's approval for each change, and it has asked for one. Use an adult's token."
            }
            return $answer.Body
        }
        'FORBIDDEN' {
            # The token's doing, or this one folder's?
            if ($Name -notin $Changes) { Stop-As SignIn "The token can't see Documents. $TokenHelp" }
            Test-Access
            Stop-As Later $answer.Reason
        }
        { $_ -in 'INVALID', 'FILE_TOO_LARGE' } { Stop-As Refused $answer.Reason }
        'DISK_FULL' { Stop-As Unreachable $answer.Reason }
        default { Clear-Library; Stop-As Later $answer.Reason }
    }
}

$TokenHelp = 'In Loosely Planned, open Settings > MCP connections > Change access, and set Documents to "See and change"'

# The token reads Documents and may add to it. The second call names a folder that isn't there, so it
# makes nothing: a token that may add is told so, and another is refused.
function Test-Access {
    $answer = Invoke-Tool 'documents_tree' '{}'
    if ($answer.Code -eq 'FORBIDDEN') { Stop-As SignIn "The token can't see Documents. $TokenHelp" }
    if ($null -eq (Get-Field $answer.Body 'folders')) { Stop-As SignIn ("That address didn't answer as Loosely Planned does. $($answer.Reason)".Trim()) }
    $answer = Invoke-Tool 'documents_create_folder' ('{"name":"Access check","parentId":"' + [Guid]::NewGuid() + '"}')
    if ($answer.Code -eq 'FORBIDDEN') { Stop-As SignIn "The token can't add documents. $TokenHelp" }
}

# Every document of the library, read once a run, 200 to a call: what each file is compared with,
# so no file needs a call of its own.
# @{ ById; ByName ("<folder's id>/<file name>" to its documents); At (when it was read) }
function Get-Documents {
    if ($script:Documents) { return $script:Documents }
    for ($try = 1; ; $try++) {
        $found = @{ ById = New-Map; ByName = New-Map; At = [DateTimeOffset]::UtcNow }
        for ($offset = 0; ; $offset += 200) {
            $page = @((Get-Answer 'documents_list' ('{"limit":200,"offset":' + $offset + '}')).files)
            foreach ($document in $page) { if (-not $found.ById.ContainsKey($document.id)) { Add-Document $found $document } }
            if ($page.Count -lt 200) { break }
        }
        # One added or deleted between two pages moves the others along, and one could be missed.
        if ($found.ById.Count -eq (Get-Answer 'documents_tree' '{}').all) { break }
        if ($try -eq 3) { Stop-As Unreachable 'The documents in Loosely Planned keep changing while they are read. Try again in a minute' }
    }
    $script:Documents = $found
    $found
}

function Get-NameKey($Folder, [string]$Name) { "$(Get-Field $Folder 'id')/$($Name.Trim())" }

function Add-Document($Documents, $Document) {
    $Documents.ById[$Document.id] = $Document
    $key = "$(Get-Field $Document 'folderId')/$($Document.name)"
    if (-not $Documents.ByName.ContainsKey($key)) { $Documents.ByName[$key] = @() }
    $Documents.ByName[$key] += $Document
}

# --- The library's folders --------------------------------------------------------

# Read once a run. Health and Family are left out with all that is in them: what is added there is a
# person's own record, which agents add in Healthcare or not at all.
function Get-Library {
    if ($script:Library) { return $script:Library }
    $folders = New-Object Collections.ArrayList
    $all = @((Get-Answer 'documents_tree' '{}').folders)
    $left = @($all | Where-Object { $_.root -in 'health', 'family' })
    $out = New-Map
    for ($next = $left; $next.Count; $next = @($all | Where-Object { $_.parentId -and $out.ContainsKey($_.parentId) -and -not $out.ContainsKey($_.id) })) {
        foreach ($folder in $next) { $out[$folder.id] = $true }
    }
    foreach ($folder in $all) {
        if ($out.ContainsKey($folder.id)) { continue }
        $folder | Add-Member -NotePropertyName problem -NotePropertyValue ''
        [void]$folders.Add($folder)
    }
    # Places is kept from run to run, so a folder renamed in Loosely Planned is still found: which folder each
    # folder of $Root was made for ("/Taxes"). Apart is how the two left out would be written in Settings.txt.
    $script:Library = @{ Folders = $folders; Resolved = New-Map; Places = Read-Map $PlacesFile; Apart = @($left | ForEach-Object { "/$(ConvertTo-WindowsName $_.name)" }) }
    $script:Library
}

function Get-Folder($Library, $Id) {
    if ($Id) { foreach ($folder in $Library.Folders) { if ($folder.id -eq $Id) { return $folder } } }
}

# Is a folder of this name straight in $Root one of the two left out, and not one of the household's own?
# One made for it would be a second of its name.
function Test-Apart($Library, [string]$Name) {
    $name = $Name.Trim()
    "/$(ConvertTo-WindowsName $name)" -in $Library.Apart -and -not @(Find-Folder $Library $null $name).Count -and -not @(Find-Renamed $Library $null "/$name").Count
}

# The folders in $ParentId (null: at the top) that are called $Name on this computer.
function Find-Folder($Library, $ParentId, [string]$Name) {
    $Library.Folders | Where-Object { $_.parentId -eq $ParentId -and (ConvertTo-WindowsName $_.name) -eq $Name }
}

# The folder in section $Section of the item called $Name. Loosely Planned puts a date and a word round an
# item's name ("2026.05.01 Kitchen Project"), which nobody would type here.
function Find-ItemFolder($Library, $Section, [string]$Name) {
    $Library.Folders | Where-Object {
        $_.parentId -eq $Section.id -and (Get-Field $_ 'item') -and $_.name -match '^\d{4}\.\d\d\.\d\d (.+) (Project|Trip|Contact|Purchase)$' -and (ConvertTo-WindowsName $Matches[1]) -eq $Name
    }
}

# The folder that $Path of $Root was made for, renamed in Loosely Planned since but still in $ParentId.
function Find-Renamed($Library, $ParentId, [string]$Path) {
    Get-Folder $Library $Library.Places[$Path] | Where-Object { $_ -and $_.parentId -eq $ParentId }
}

# A folder Loosely Planned hasn't yet. It is made there by New-Folder, once a file is to go in it, so none
# is made for a file that isn't sent, or in a preview.
function Add-Folder($Library, [string]$Name, $ParentId) {
    # Loosely Planned's own limits, so that a preview says it too.
    if ($Name.Length -gt $MaxName) { Stop-As Later "the folder name '$Name' is longer than the $MaxName characters Loosely Planned takes" }
    $deep = 1
    for ($above = Get-Folder $Library $ParentId; $above; $above = Get-Folder $Library $above.parentId) { $deep++ }
    if ($deep -gt $MaxDepth) { Stop-As Later "Loosely Planned has folders $MaxDepth deep at most, so none for '$Name'. Put the file nearer the top" }
    $folder = [pscustomobject]@{ id = "new $([Guid]::NewGuid())"; parentId = $ParentId; name = $Name; root = $null; problem = '' }
    [void]$Library.Folders.Add($folder)
    $folder
}

function New-Folder($Library, $Folder) {
    if (-not $Folder -or $Folder.id -notlike 'new *') { return }
    New-Folder $Library (Get-Folder $Library $Folder.parentId)
    # Refused once is refused for its other files too. It is the folder that is, not the file.
    if ($Folder.problem) { Stop-As Later $Folder.problem }
    $new = @{ name = $Folder.name }
    if ($Folder.parentId) { $new.parentId = $Folder.parentId }
    try { $made = Get-Answer 'documents_create_folder' (ConvertTo-Json -Compress -InputObject $new) }
    catch {
        if ((Get-Kind $_) -ne 'Refused') { throw }
        $Folder.problem = "the folder $($Folder.name) couldn't be made in Loosely Planned: $($_.Exception.Message)"
        Stop-As Later $Folder.problem
    }
    $was = $Folder.id
    $Folder.id = $made.id
    foreach ($one in $Library.Folders) { if ($one.parentId -eq $was) { $one.parentId = $made.id } }
}

# Where a file of $Root's subfolder $Path goes: a folder, or null for none. A folder Loosely Planned hasn't
# is made, at the top of Documents and in a section (Projects, Purchases, Trips, Contacts, Autos, House,
# Stuff) too, where one with the name of an item that has a folder is that item's. A section itself holds no files.
function Resolve-Place([string]$Path) {
    $library = Get-Library
    if ($library.Resolved.ContainsKey($Path)) { return $library.Resolved[$Path] }
    $at = $null
    $walked = ''
    $whole = ConvertTo-FolderPath $Path
    foreach ($part in ($Path -split '[\\/]' | Where-Object { $_ })) {
        $name = $part.Trim()
        $walked = "$walked/$name"
        $parent = Get-Field $at 'id'
        $next = @(Find-Folder $library $parent $name)
        if (-not $next.Count) { $next = @(Find-Renamed $library $parent $walked) }
        if (-not $next.Count -and $at -and $at.root) { $next = @(Find-ItemFolder $library $at $name) }
        if ($next.Count -gt 1) { Stop-As Later "Loosely Planned has more than one folder that could be '$name'" }
        if (-not $next.Count) {
            if (-not $at -and (Test-Apart $library $name)) { Stop-As Later "files for $name are added in Loosely Planned itself" }
            # Moved in Loosely Planned: one made here again would split what is in it over two.
            $moved = Get-Folder $library $library.Places[$walked]
            if ($moved) {
                $into = Get-Field (Get-Folder $library $moved.parentId) 'name'
                if ($into) { $into = "into $into" } else { $into = 'to the top of Documents' }
                Stop-As Later "the folder '$name' was moved in Loosely Planned, $into. Put the file in the folder it has here now"
            }
            $next = @(Add-Folder $library $name $parent)
        }
        $at = $next[0]
        if (Test-IgnoredThere $at.id ($whole.Substring($walked.Length))) { Stop-As Later 'Settings.txt ignores this folder, by a name it has or had' }
    }
    if ($at -and $at.root) { Stop-As Later "$($at.name) holds only folders. Put the file in one of them" }
    $library.Resolved[$Path] = $at
    $at
}

# Make the library's folders here, but for the ignored ones.
function Sync-Folders {
    $library = Get-Library
    function Add-Below($ParentId, [string]$Path) {
        foreach ($folder in @($library.Folders | Where-Object { $_.parentId -eq $ParentId })) {
            $name = ConvertTo-WindowsName $folder.name
            if (-not $Path -and $name -in $OwnNames) { continue }
            $here = "$Path/$name"
            if ((Test-Ignored $here) -or (Test-IgnoredThere $folder.id '')) { continue }
            # One that can't be made (its path is too long, or a file has its name) doesn't stop the others.
            try { [void][IO.Directory]::CreateDirectory((Join-Path $Root $here)) }
            catch { Write-Host "  The folder $here couldn't be made: $($_.Exception.GetBaseException().Message)" -ForegroundColor Yellow; continue }
            $library.Places[$here] = $folder.id
            Add-Below $folder.id $here
        }
    }
    Add-Below $null ''
    Save-Places $library
}

# With the folders that files went to in this run, some of which it made.
function Save-Places($Library) {
    foreach ($path in $Library.Resolved.Keys) {
        $folder = $Library.Resolved[$path]
        if ($folder -and $folder.id -notlike 'new *') { $Library.Places[(ConvertTo-FolderPath $path)] = $folder.id }
    }
    Save-Json $PlacesFile $Library.Places
}

# --- Files -----------------------------------------------------------------------

# The whole file, or Later while another program is writing it.
function Read-File($File) {
    try { , [IO.File]::ReadAllBytes($File.FullName) } catch { Stop-As Later "it couldn't be read: $($_.Exception.GetBaseException().Message)" }
}

# Two things are kept from run to run, both in the settings folder.
#   sent.json: each content ever sent, by the SHA-256 of its bytes: its document's id, or, from
#     just before it is sent until the answer, "sending", the time, and the folder and name it got.
#   files.csv: each file here, by its path in $Root: its size, time and SHA-256 when it was last
#     looked at, the document it is or was, and what came of it. A file that hasn't changed since is
#     neither read nor asked about again.
$RecordFields = 'path', 'size', 'modified', 'sha256', 'document', 'result', 'note', 'at'
# The results that stand until the file changes. The other two are looked at in every run:
# Different (the document in its way may be gone), which costs no call, and Left (it waits).
$Settled = 'Uploaded', 'Already there', 'Deleted', 'Refused'
# Saved with the file, and compared in the next run to tell what is new.
$DeletedNote = 'deleted in Loosely Planned, so not uploaded again'

function Read-Records {
    $records = New-Map
    $script:FoundAs = New-Map
    if (-not [IO.File]::Exists($RecordsFile)) { return $records }
    $text = Read-Saved $RecordsFile
    if (-not $text.Trim()) { return $records }
    $rows = @(ConvertFrom-Csv $text)
    # Spoiled, or saved by another program in its own way: every file is only looked at again.
    if ($rows.Count -and @($RecordFields | Where-Object { -not $rows[0].PSObject.Properties[$_] }).Count) { return $records }
    foreach ($row in $rows) {
        # Refused by an earlier version of this script, whatever the server took: it is looked at again.
        if ($row.result -eq 'Refused' -and $row.note -like 'larger than *') { $row.result = 'Left' }
        $records[$row.path] = $row
        Add-Found $row
    }
    $records
}

function Save-Records($Records) {
    $rows = @($Records.Values | Sort-Object { $_.path } | Select-Object $RecordFields | ConvertTo-Csv -NoTypeInformation)
    # It can be open in Excel. What was sent is in sent.json all the same.
    try { Save-Text $RecordsFile ($rows -join "`r`n") } catch { Write-Host "  $RecordsFile couldn't be saved: $($_.Exception.GetBaseException().Message)" -ForegroundColor Yellow }
}

# The records are of one Loosely Planned. With the address of another, everything sent would seem deleted
# there, so they are set aside for that one. Another address may also be another way to the same one: then it
# has a document that was sent or a folder that was used.
function Select-Records($Settings) {
    $where = @{ address = $Settings.Address }
    $was = Read-Map $WhereFile
    if ($was.Count -and $was.address -ne $where.address) {
        $known = @((Read-Map $SentFile).Values) + @((Read-Records).Values | ForEach-Object { $_.document }) | Where-Object { $_ -and $_ -notlike 'sending *' }
        $known = @($known) + @((Read-Map $PlacesFile).Values) | Where-Object { $_ }
        $here = (Get-Documents).ById
        if (@($known).Count -and -not @($known | Where-Object { $here.ContainsKey($_) -or (Get-Folder (Get-Library) $_) }).Count) {
            Write-Host '  This is another Loosely Planned than before: nothing sent to the other one counts here.' -ForegroundColor Yellow
            # Each has its own records, found again on the way back.
            $aside = foreach ($one in $was, $where) { Join-Path $SettingsFolder (ConvertTo-WindowsName $one.address) }
            foreach ($name in 'SentFile', 'RecordsFile', 'PlacesFile') {
                $path = Get-Variable $name -ValueOnly
                $kept, $its = $aside | ForEach-Object { Join-Path $_ (Split-Path -Leaf $path) }
                if ($Preview) { Set-Variable $name $its -Scope Script; continue }
                [void][IO.Directory]::CreateDirectory($aside[0])
                [IO.File]::Delete($kept)
                if ([IO.File]::Exists($path)) { [IO.File]::Move($path, $kept) }
                if ([IO.File]::Exists($its)) { [IO.File]::Move($its, $path) }
            }
            # What is here was meant for the other one: ask before any of it goes to this one.
            $roots = Read-Map $RootsFile
            $roots.Remove($Root)
            Save-Json $RootsFile $roots
            Clear-Library
        }
    }
    Save-Json $WhereFile $where
}

function Get-Stamp($File) { $File.LastWriteTimeUtc.ToString('o') }

# Which document each content was found to be, but not sent by this script, so that a copy, or the
# file under another name, is known too: by the SHA-256, from files.csv. A picture that may be
# another one isn't kept: under another name it is uploaded.
$script:FoundAs = New-Map

$UnsureNote = "a picture of this name; it can't tell whether it is another version"
$UnsureDeletedNote = 'a picture of this name was deleted in Loosely Planned, so not uploaded; if yours is another, give it another name'

function Test-Unsure($Record) { $Record -and $Record.note -and $Record.note.StartsWith('a picture of this name') }
function Get-DeletedNote($Record) { if (Test-Unsure $Record) { $UnsureDeletedNote } else { $DeletedNote } }

function Add-Found($Record) {
    if ($Record.result -notin 'Already there', 'Deleted' -or -not $Record.sha256 -or -not $Record.document) { return }
    if (-not (Test-Unsure $Record)) { $script:FoundAs[$Record.sha256] = $Record.document }
}

function Set-Record($Records, [string]$Path, $File, [string]$Hash, [string]$Document, [string]$Result, [string]$Note) {
    $size = ''
    $modified = ''
    if ($File) { $size = [string]$File.Length; $modified = Get-Stamp $File }
    $Records[$Path] = [pscustomobject]@{ path = $Path; size = $size; modified = $modified; sha256 = $Hash; document = $Document; result = $Result; note = $Note; at = [DateTimeOffset]::UtcNow.ToString('o') }
    Add-Found $Records[$Path]
}

function Test-Unchanged($Record, $File) { $Record -and $Record.size -eq [string]$File.Length -and $Record.modified -eq (Get-Stamp $File) }

# Was the document this file is, or was before it was edited, deleted in Loosely Planned?
function Test-Gone($Record) { $Record -and $Record.document -and -not (Get-Documents).ById.ContainsKey($Record.document) }

function Save-Sent($Sent, [string]$Hash, $Value) {
    if ($Value) { $Sent[$Hash] = $Value } else { $Sent.Remove($Hash) }
    Save-Json $SentFile $Sent
}

# PowerShell 7 reads a time in JSON as a DateTime, 5.1 as text.
function ConvertTo-Instant($Value) {
    if ($Value -is [DateTime]) { [DateTimeOffset]$Value } else { [DateTimeOffset]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture) }
}

# Loosely Planned stores a picture without its metadata, so smaller: its size can't tell whether it is the same.
$Pictures = '.jpg', '.jpeg', '.png', '.webp'

# Is this document this file? Same, Different, or Unsure. Loosely Planned tells a document's size but not its
# hash, so for one this script didn't send, the size decides.
function Compare-Document($File, [string]$Hash, $Document, $Sent, $Records) {
    if ($Sent[$Hash] -eq $Document.id) { return 'Same' }
    if ($Document.id -in $Sent.Values) { return 'Different' }
    if ([long]$Document.sizeBytes -eq $File.Length) {
        # Unless a file was found to be it before, by its size, and was edited since to the same size.
        $is = 'Same'
        foreach ($one in $Records.Values) {
            if ($one.document -ne $Document.id -or $one.size -ne [string]$File.Length -or $one.result -notin 'Already there', 'Different') { continue }
            if ($one.sha256 -eq $Hash -and $one.result -eq 'Already there') { return 'Same' }
            $is = 'Different'
        }
        return $is
    }
    if ($File.Extension -in $Pictures) { 'Unsure' } else { 'Different' }
}

# What Loosely Planned has of a file already: @{ Is; Document }, where Is is Same, Different, Unsure,
# Deleted (it was there, and was deleted there) or empty, for a file that can be sent.
function Find-Earlier($File, [string]$Hash, $Folder, $Sent, $Records, $Record) {
    $key = Get-NameKey $Folder $File.Name
    $known = [string]$Sent[$Hash]
    if ($known -like 'sending *') {
        # The answer never came (the connection or the computer stopped), for this file or a copy of
        # it: it is the one of its name that Loosely Planned got since, in its folder or, moved there, in
        # another; ten minutes allow for two clocks.
        $parts = $known.Split(' ', 3)
        $since = ConvertTo-Instant $parts[1]
        $sentAs = $key
        if ($parts.Count -gt 2) { $sentAs = $parts[2] }
        # Sent in this same run, after the documents were read.
        if ($since -ge (Get-Documents).At) { $script:Documents = $null }
        $name = $sentAs.Substring($sentAs.IndexOf('/') + 1)
        $among = @((Get-Documents).ByName[$sentAs])
        # A picture's size can't tell it from another of its name elsewhere, such as "image.jpg".
        if ($File.Extension -notin $Pictures) { $among += @((Get-Documents).ById.Values) }
        $its = @($among | Where-Object { $_ -and $_.name -eq $name -and (ConvertTo-Instant $_.createdAt) -ge $since.AddMinutes(-10) -and $_.id -notin $Sent.Values -and ($File.Extension -in $Pictures -or [long]$_.sizeBytes -eq $File.Length) })
        $known = ''
        if ($its.Count) { $known = $its[0].id }
        Save-Sent $Sent $Hash $known
    }
    if (-not $known) { $known = $script:FoundAs[$Hash] }
    $documents = Get-Documents
    if ($known) {
        if ($documents.ById.ContainsKey($known)) { return @{ Is = 'Same'; Document = $documents.ById[$known] } }
        return @{ Is = 'Deleted'; Document = $null }
    }
    # Found to be this one before, and moved in Loosely Planned since.
    if ($Record -and $Record.result -eq 'Already there' -and $Record.sha256 -eq $Hash -and $Record.document -and $documents.ById.ContainsKey($Record.document)) {
        $is = 'Same'
        if (Test-Unsure $Record) { $is = 'Unsure' }
        return @{ Is = $is; Document = $documents.ById[$Record.document] }
    }
    # Edited since, or never sent because it was there already: once deleted, it isn't brought back either.
    if (Test-Gone $Record) { return @{ Is = 'Deleted'; Document = $null } }
    $first = $null
    foreach ($document in @($documents.ByName[$key] | Where-Object { $_ })) {
        $is = Compare-Document $File $Hash $document $Sent $Records
        if ($is -eq 'Same' -or -not $first) { $first = @{ Is = $is; Document = $document } }
        if ($is -eq 'Same') { break }
    }
    if ($first) { $first } else { @{ Is = ''; Document = $null } }
}

# Upload one file, or say why not. Answers @{ What; Note; Hash; Document }.
function Send-File($File, [string]$Subfolder, $Sent, $Records, $Record) {
    if ($File.Extension -in $Shortcuts) { Stop-As Refused 'a shortcut, not a file' }
    # Later, not Refused: an update or a setting of the server can raise it.
    if ($File.Length -gt $CallBytes -and $File.Length -gt (Get-MaxBytes)) { Stop-As Later "larger than $((Get-MaxBytes) / 1MB) MB, the most this Loosely Planned takes from here" }
    if ($File.Name.Length -gt $MaxName) { Stop-As Refused "its name is longer than $MaxName characters" }
    # What a download makes before its first byte.
    if ($File.Length -eq 0) { Stop-As Later 'it is empty' }
    $bytes = Read-File $File
    $hash = (Get-FileHash -InputStream (New-Object IO.MemoryStream(, $bytes)) -Algorithm SHA256).Hash
    $folder = Resolve-Place $Subfolder
    $earlier = Find-Earlier $File $hash $folder $Sent $Records $Record
    $document = $earlier.Document
    $was = ''
    if ($Record) { $was = $Record.document }
    if ($earlier.Is -eq 'Deleted') {
        # Which one it was, so that it is known again once the file is edited.
        $note = $DeletedNote
        if ($Sent[$hash]) { $was = $Sent[$hash] } elseif ($script:FoundAs[$hash]) { $was = $script:FoundAs[$hash] } else { $note = Get-DeletedNote $Record }
        return @{ What = 'Deleted'; Note = $note; Hash = $hash; Document = $was }
    }
    if ($earlier.Is -eq 'Different') {
        return @{ What = 'Different'; Note = 'different version, not uploaded: the folder in Loosely Planned has a file of this name'; Hash = $hash; Document = $was }
    }
    $answer = @{ What = 'Uploaded'; Note = ''; Hash = $hash; Document = (Get-Field $document 'id') }
    $notes = @()
    if ($document) {
        $answer.What = 'Already there'
        if ($earlier.Is -eq 'Unsure') { $notes += $UnsureNote }
        if ($document.name -ne $File.Name) { $notes += "as $($document.name)" }
        $in = Get-Field $document 'folderId'
        if ($in -ne (Get-Field $folder 'id')) {
            $other = Get-Folder (Get-Library) $in
            if ($other) { $notes += "in the folder $($other.name)" } elseif ($in) { $notes += 'in another folder' } else { $notes += 'in no folder' }
        }
    } else {
        # Said once, and not kept with the file: it can be moved there later.
        if (-not $folder) { $answer.Place = 'in Documents, under "Not in a folder"' } elseif ($folder.id -like 'new *') { $answer.Place = 'in a new folder' }
        $id = "new $hash"
        if (-not $Preview) {
            New-Folder (Get-Library) $folder
            $about = @{ name = [string]$File.Name }
            if ($folder) { $about.folderId = $folder.id }
            Save-Sent $Sent $hash "sending $([DateTimeOffset]::UtcNow.ToString('o')) $(Get-NameKey $folder $File.Name)"
            try {
                if ($File.Length -gt $CallBytes) { $body = Read-Answer 'documents_upload' (Send-Bytes $about $bytes) }
                else {
                    # The base64 is put in by hand: base64 needs no escaping, and ConvertTo-Json is slow over megabytes.
                    $head = (ConvertTo-Json -Compress -InputObject $about).TrimEnd('}')
                    $body = Get-Answer 'documents_upload' ($head + ',"contentBase64":"' + [Convert]::ToBase64String($bytes) + '"}')
                }
            }
            catch {
                if ((Get-Kind $_) -eq 'Refused') { Save-Sent $Sent $hash $null }
                throw
            }
            $id = Get-Field $body 'id'
            if (-not $id) { Stop-As Later "Loosely Planned's answer wasn't the one expected" }
        }
        # In a preview as if it had been sent, so that a copy of it further on is seen as one.
        $document = [pscustomobject]@{ id = $id; name = $File.Name; sizeBytes = $File.Length; folderId = (Get-Field $folder 'id'); createdAt = [DateTimeOffset]::UtcNow.ToString('o') }
    }
    if (-not $earlier.Is) {
        # Kept before anything else can fail: the next run then knows this file, and doesn't send it again.
        Save-Sent $Sent $hash $document.id
        $answer.Document = $document.id
        Add-Document (Get-Documents) $document
    }
    $answer.Note = $notes -join '; '
    $answer
}

# What is in $Root but for the script's own. Without -Force: a hidden file (desktop.ini) isn't yours.
function Get-RootItems { @(Get-ChildItem -LiteralPath $Root | Where-Object { $_.Name -notin $OwnNames }) }

function Get-RelativePath([string]$Path) { $Path.Substring($Root.Length).TrimStart('\', '/') }

# The files in a folder of $Root's, but for unfinished downloads and what Settings.txt ignores.
function Get-FolderFiles($Folder) {
    Get-ChildItem -LiteralPath $Folder.FullName -Recurse -File -ErrorAction SilentlyContinue -ErrorVariable unread |
        Where-Object { $_.Extension -notin $Unfinished -and $_.Name -notin $Clutter } |
        ForEach-Object { if (Test-Ignored (Get-RelativePath $_.DirectoryName)) { $script:IgnoredCount++ } else { $_ } }
    foreach ($one in $unread) { $script:Unread += @{ Path = Get-RelativePath "$($one.TargetObject)"; Why = $one.Exception.Message } }
}

# Is there anything new, by the records alone? Asked before Loosely Planned is, so the schedule makes no
# call while nothing here has changed. What waits for something else is asked about again: a file left
# before, once an hour or when Settings.txt changed; a folder left alone, once a day.
function Test-Something {
    $records = Read-Records
    foreach ($item in (Get-RootItems)) {
        if ($item.PSIsContainer) {
            $record = $records["$($item.Name)\"]
            if ($record -and (ConvertTo-Instant $record.at).AddDays(1) -gt [DateTimeOffset]::UtcNow) { continue }
            $files = @(Get-FolderFiles $item)
        } else { $files = @($item | Where-Object { $_.Extension -notin $Unfinished -and $_.Name -notin $Clutter -and $_.Extension -notin $Shortcuts }) }
        foreach ($file in $files) {
            $record = $records[(Get-RelativePath $file.FullName)]
            if (-not (Test-Unchanged $record $file)) { return $true }
            if ($record.result -ne 'Left') { continue }
            $last = ConvertTo-Instant $record.at
            if ($last.AddMinutes(50) -lt [DateTimeOffset]::UtcNow -or $last.UtcDateTime -lt [IO.File]::GetLastWriteTimeUtc($ChoicesFile)) { return $true }
        }
    }
    $false
}

# The files to send: those straight in $Root but for shortcuts, and every file in a folder there, but for
# the two left out.
function Get-Files($Library) {
    $files = @()
    $script:LeftAlone = @()
    $script:Unread = @()
    $script:IgnoredCount = 0
    foreach ($item in (Get-RootItems)) {
        if (-not $item.PSIsContainer) {
            if ($item.Extension -in $Shortcuts) { $script:LeftAlone += $item.Name } elseif ($item.Extension -notin $Unfinished -and $item.Name -notin $Clutter) { $files += $item }
            continue
        }
        if (-not (Test-Apart $Library $item.Name)) { $files += @(Get-FolderFiles $item) }
        elseif (-not (Test-Ignored $item.Name)) { $script:LeftAlone += "$($item.Name)\" }
    }
    @($files | Sort-Object FullName)
}

function Write-Some([string[]]$Lines) {
    $Lines | Select-Object -First 10 | ForEach-Object { Write-Host "    $_" }
    if ($Lines.Count -gt 10) { Write-Host "    and $($Lines.Count - 10) more" }
}

# May this folder's documents be sent? Yes from the first run in a folder that holds nothing but the
# script; one that holds more (the script's folder was moved to Documents, say) is asked about,
# once, before anything there is sent. A yes to an earlier version of this script, which sent only the
# folders Loosely Planned had, isn't one to sending them all: those are saved without "all".
function Confirm-Root {
    $roots = Read-Map $RootsFile
    if ([string]$roots[$Root] -like 'all *') { return $true }
    if (@(Get-RootItems).Count) {
        if ($Unattended) { Stop-As Settings "It hasn't uploaded every folder in $Root to this Loosely Planned before, and there are other things in it." }
        $files = @(Get-Files (Get-Library))
        Write-Host "  It hasn't uploaded every folder in here to this Loosely Planned before, and there are other things in it:" -ForegroundColor Yellow
        Write-Host "    $Root"
        Write-Host '  Every time it runs, it copies to Loosely Planned every file in this folder and in the folders in it,'
        Write-Host "  and makes the folders Documents hasn't. Your files stay where they are, and it adds Loosely Planned's folders here."
        Write-Host "  Now that is $($files.Count) file(s), less those Loosely Planned has already:"
        Write-Some @($files | ForEach-Object { Get-RelativePath $_.FullName })
        Write-Host '  To see first what it would do with each, press Enter, then double-click "Preview".'
        # As text first: no answer at all (the window's input closed) is an empty list, which matches nothing and so isn't a no.
        $answer = [string](Read-Host '  Use this folder? Type Y for yes, or just press Enter for no')
        if (-not ($answer -match '^\s*y(es)?\s*$')) {
            Write-Host '  Nothing was uploaded.'
            return $false
        }
    }
    $roots[$Root] = "all $((Get-Date).ToString('yyyy-MM-dd'))"
    Save-Json $RootsFile $roots
    $true
}

# -Resend: forget, of the files deleted in Loosely Planned, those a person picks, so that they are sent as new
# ones. Answers their paths. A copy that wasn't picked stays deleted until the picked one is there.
function Reset-Deleted($Files, $Sent, $Records) {
    $deleted = @($Files | ForEach-Object { Get-RelativePath $_.FullName } | Where-Object {
        Test-Gone $Records[$_]
    })
    if (-not $deleted.Count) { Write-Host '  No file here was deleted in Loosely Planned.'; return }
    Write-Host "  $($deleted.Count) file(s) here were deleted in Loosely Planned:"
    $deleted | ForEach-Object { Write-Host "    $_" }
    $answer = ([string](Read-Host '  Upload which again? Type ALL, or part of a name, or just press Enter for none')).Trim()
    if (-not $answer) { return }
    foreach ($path in $deleted) {
        if ($answer -ne 'all' -and $path.IndexOf($answer, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        $record = $Records[$path]
        foreach ($hash in @($Sent.Keys | Where-Object { $_ -eq $record.sha256 -or $Sent[$_] -eq $record.document })) { $Sent.Remove($hash) }
        foreach ($hash in @($script:FoundAs.Keys | Where-Object { $_ -eq $record.sha256 -or $script:FoundAs[$_] -eq $record.document })) { $script:FoundAs.Remove($hash) }
        $Records.Remove($path)
        Write-Host "  To upload again: $path"
        $path
    }
    Save-Json $SentFile $Sent
    Save-Records $Records
}

$Colours = @{ Uploaded = 'Green'; 'Already there' = 'Cyan'; Different = 'Yellow'; Deleted = 'Yellow'; Left = 'Yellow'; Refused = 'Red' }
$PreviewWords = @{ Uploaded = 'Would upload'; 'Already there' = 'Would skip'; Different = 'Would skip'; Deleted = 'Would skip'; Left = 'Would wait'; Refused = 'Would refuse' }

# Send every file there is to send. Answers the exit code.
function Send-Files {
    $files = @(Get-Files (Get-Library))
    $sent = Read-Map $SentFile
    $records = Read-Records
    if ($Preview) { Write-Host '  A preview: nothing is sent, and nothing is changed here or in Loosely Planned.' -ForegroundColor Cyan }
    if ($script:LeftAlone.Count) {
        Write-Host "  Left alone, as they are shortcuts, or folders whose files are added in Loosely Planned itself:" -ForegroundColor DarkGray
        Write-Some $script:LeftAlone
    }
    if ($script:IgnoredCount) { Write-Host "  Not uploaded: $($script:IgnoredCount) file(s) in folders that Settings.txt ignores." -ForegroundColor DarkGray }
    # Kept for Test-Something. One that isn't left alone now is forgotten.
    foreach ($path in @($records.Keys | Where-Object { $_.EndsWith('\') })) { $records.Remove($path) }
    foreach ($name in $script:LeftAlone) { if ($name.EndsWith('\')) { Set-Record $records $name $null '' '' 'Left alone' '' } }
    if ($Resend) {
        $picked = @(Reset-Deleted $files $sent $records)
        # First, so that it is the one uploaded, not a copy of it.
        $files = @($files | Sort-Object { (Get-RelativePath $_.FullName) -notin $picked }, FullName)
    }
    $count = @{ Uploaded = 0; 'Already there' = 0; Different = 0; Deleted = 0; Left = 0; Refused = 0 }
    $unchanged = 0
    $asBefore = @()
    $done = 0
    foreach ($folder in $script:Unread) {
        Write-Result 'Left' $folder.Path "the folder couldn't be opened, so nothing in it was uploaded: $($folder.Why)" 'Yellow'
        $count.Left++
    }
    try {
        foreach ($file in $files) {
            $path = Get-RelativePath $file.FullName
            # As it is now: a run may have waited minutes on the rate limit.
            $file.Refresh()
            if (-not $file.Exists) { continue }
            $record = $records[$path]
            $same = Test-Unchanged $record $file
            $documents = Get-Documents
            # One deleted there that is back (a restored backup, or a copy of it sent again) is looked at anew.
            $known = $same -and $record.result -in $Settled -and ($record.result -ne 'Deleted' -or ((Test-Gone $record) -and -not $documents.ById.ContainsKey([string]$sent[$record.sha256])))
            if ($known) {
                $result = @{ What = $record.result; Note = $record.note; Hash = $record.sha256; Document = $record.document }
                if (Test-Gone $record) { $result.What = 'Deleted'; $result.Note = Get-DeletedNote $record }
                elseif ($Preview -and $record.result -eq 'Uploaded') { $result.What = 'Already there' }
            } else { $result = Invoke-File $file $path $sent $records $record }
            Set-Record $records $path $file $result.Hash $result.Document $result.What $result.Note
            $old = $same -and $record.result -eq $result.What -and $record.note -eq $result.Note
            $said = (@($result['Place'], $result.Note) | Where-Object { $_ }) -join '; '
            if ($Preview) {
                $note = $said
                if ($result.What -eq 'Already there') { $note = (@('already in Loosely Planned', $note) | Where-Object { $_ }) -join '; ' }
                Write-Result $PreviewWords[$result.What] $path $note $Colours[$result.What]
                $count[$result.What]++
            } elseif ($old -and $result.What -in 'Uploaded', 'Already there') { $unchanged++ }
            elseif ($old) { $asBefore += "$path  ($($result.Note))" }
            else {
                Write-Result $result.What $path $said $Colours[$result.What]
                $count[$result.What]++
            }
            # Not after each: with thousands of files the whole table would be written thousands of times.
            if (-not $known -and ++$done % 50 -eq 0) { Save-Records $records }
        }
    } finally {
        Save-Records $records
        if ($script:Library) { Save-Places $script:Library }
    }
    Write-Host ''
    $not = $count.Different + $count.Deleted + $count.Left + $count.Refused
    if ($Preview) {
        Write-Host ('  It would upload {0}, skip {1} already in Loosely Planned, and not upload {2} for the reasons above.' -f $count.Uploaded, $count['Already there'], $not)
        Write-Host '  This was only a preview: nothing was uploaded. To upload, double-click "Upload to Loosely Planned".' -ForegroundColor Cyan
        return 0
    }
    if ($asBefore.Count) {
        Write-Host '  Still not uploaded, as in the last run:' -ForegroundColor DarkGray
        Write-Some $asBefore
    }
    if (-not $files.Count -and -not $not) {
        Write-Host '  There is nothing to upload. Put files in the folder they belong in, then run this again:'
        Write-Host "  $Root"
        return 0
    }
    Write-Host ('  {0} uploaded, {1} already in Loosely Planned, {2} not uploaded, {3} unchanged since the last run.' -f $count.Uploaded, $count['Already there'], ($not + $asBefore.Count), $unchanged)
    Write-Host '  Your files are all still where they were.'
    if ($not) { 1 } else { 0 }
}

# Send-File, with what may go wrong with one file turned into its result; what no file can be blamed for stops the run.
function Invoke-File($File, [string]$Path, $Sent, $Records, $Record) {
    try { return Send-File $File ([string][IO.Path]::GetDirectoryName($Path)) $Sent $Records $Record }
    catch {
        $problem = $_.Exception
        $kind = Get-Kind $_
        if ($kind -eq 'Unreachable') {
            # This file alone, such as one a proxy hangs up on? Then the others needn't wait for it.
            try { [void](Invoke-Tool 'documents_tree' '{}') } catch { throw $problem }
            $kind = 'Later'
        }
        # The document it was is kept, so one deleted meanwhile is still known.
        $document = ''
        if ($Record) { $document = $Record.document }
        if ($kind -eq 'Refused') { return @{ What = 'Refused'; Note = $problem.Message; Hash = ''; Document = $document } }
        if ($kind -eq 'Later') { return @{ What = 'Left'; Note = "$($problem.Message); it will be tried again"; Hash = ''; Document = $document } }
        throw $problem
    }
}

# --- The schedule ------------------------------------------------------------------

function Set-Schedule([string]$OnOff) {
    $there = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($OnOff -eq 'Off') {
        if ($there) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
        Write-Host '  The schedule is off. Double-click "Upload to Loosely Planned" to upload.'
        return
    }
    # conhost --headless: no window, not even for a moment.
    $arguments = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{0}" -Unattended' -f (Join-Path $Here (Split-Path -Leaf $PSCommandPath))
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
    $rules = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2)
    [void](Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $rules -Description 'Uploads the documents in the Loosely Planned Uploads folder to Loosely Planned.' -Force)
    Write-Host '  The schedule is on: every 15 minutes while you are signed in to Windows.'
}

# --- Run -----------------------------------------------------------------------------

# What the schedule leaves for a person to find, since it has no window.
function Save-Attention([string]$Text) {
    [IO.File]::WriteAllText($AttentionFile, "$Text`r`n`r`nPut it right, then double-click ""Upload to Loosely Planned"" in the Script folder.`r`n", $Utf8)
}

function Invoke-Run {
    if ($Schedule -eq 'Off') { Set-Schedule Off; return 0 }
    $settings = Read-Settings
    $why = ''
    $ask = $NewToken -or -not $settings
    while ($true) {
        try {
            $script:Choices = Read-Choices
            # The schedule asks nothing of Loosely Planned until there is something to send.
            if ($Unattended -and -not (Test-Something)) { return 0 }
            if ($ask) {
                if ($Unattended) { Stop-As SignIn 'It has no address and token yet.' }
                $given = Read-SignIn $settings $why
                if (-not $given) { Write-Host '  Nothing was uploaded: it needs an address and a token.'; return 2 }
                $settings = $given
                $ask = $false
                Save-Settings $settings
                Write-Host '  The address and the token work, and are saved for next time.'
            }
            Connect-LooselyPlanned $settings
            if ($Schedule -eq 'On') { Test-Access } else { Write-Host "  Loosely Planned: $($settings.Address)" }
            Select-Records $settings
            Confirm-Choices (Get-Library)
            if ($Preview) { return Send-Files }
            if (-not (Confirm-Root)) { return 0 }
            if ($Schedule -eq 'On') { Set-Schedule On; return 0 }
            Sync-Folders
            $code = Send-Files
            if ([IO.File]::Exists($AttentionFile)) { [IO.File]::Delete($AttentionFile) }
            return $code
        } catch {
            $kind = Get-Kind $_
            $problem = $_.Exception.Message
            if ($kind -eq 'SignIn' -and -not $Unattended) {
                Write-Host "  $problem" -ForegroundColor Yellow
                $why = $problem
                $ask = $true
                continue
            }
            if (-not $kind) { throw }
            Write-Host "  $problem" -ForegroundColor Red
            Write-Host '  Nothing on this computer was changed. The next run goes on from here.'
            Write-Log "Stopped: $problem"
            # Only a person can put these right.
            if ($kind -eq 'SignIn') { $problem += "`r`n`r`nA new token is made in Loosely Planned: Settings > MCP connections > Create a token." }
            if ($Unattended -and $kind -in 'SignIn', 'Settings') { Save-Attention $problem }
            if ($kind -ne 'SignIn') { return 3 }
            return 2
        }
    }
}

# One at a time: the schedule's and a double-click's would send the same files.
$mutex = New-Object Threading.Mutex($false, 'LooselyPlannedUpload')
try { $mine = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) {
    Write-Host '  It is running already. Try again in a minute.'
    exit 4
}
$exitCode = 3
try {
    if (@($Unattended, $Preview, $Resend, $NewToken, [bool]$Schedule | Where-Object { $_ }).Count -gt 1) { throw 'Use one of -Unattended, -Preview, -Resend, -NewToken and -Schedule at a time.' }
    Write-Host ''
    $exitCode = Invoke-Run
} catch {
    Write-Host "  Something went wrong: $($_.Exception.Message)" -ForegroundColor Red
    Write-Log "Stopped: $($_.Exception.Message) $($_.InvocationInfo.PositionMessage)"
} finally {
    if ($script:Api) { $script:Api.Dispose() }
    $mutex.ReleaseMutex()
}
exit $exitCode
