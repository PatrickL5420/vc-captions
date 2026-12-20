# VoiceCaptions tray icon. Started by core/tray.mjs; $IconPath is set before this runs.
# Reads JSON lines on stdin: { "captions": true, "tip": "..." } for the state, or
# { "balloon": { "title": "...", "text": "..." } } for a notification. Writes "toggle",
# "logs", "sessions", "quit" or "balloon" (a notification was clicked) on stdout.
# Exits when stdin closes (the app quit).
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$icon = New-Object System.Windows.Forms.NotifyIcon
if ($IconPath -and (Test-Path -LiteralPath $IconPath)) { $icon.Icon = New-Object System.Drawing.Icon($IconPath) }
else { $icon.Icon = [System.Drawing.SystemIcons]::Application }
$icon.Text = "VoiceCaptions"

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$toggle = New-Object System.Windows.Forms.ToolStripMenuItem("Captions")
$toggle.Font = New-Object System.Drawing.Font($toggle.Font, [System.Drawing.FontStyle]::Bold)
$logs = New-Object System.Windows.Forms.ToolStripMenuItem("Open log folder")
$sessions = New-Object System.Windows.Forms.ToolStripMenuItem("Open sessions folder")
$quit = New-Object System.Windows.Forms.ToolStripMenuItem("Quit")
[void]$menu.Items.Add($toggle)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($sessions)
[void]$menu.Items.Add($logs)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($quit)
$icon.ContextMenuStrip = $menu

function Send([string]$message) {
    [Console]::Out.WriteLine($message)
    [Console]::Out.Flush()
}
$toggle.add_Click({ Send "toggle" })
$logs.add_Click({ Send "logs" })
$sessions.add_Click({ Send "sessions" })
$quit.add_Click({ Send "quit" })
$icon.add_BalloonTipClicked({ Send "balloon" })
# Settings live in Discord now, so a left click shows the same menu as a right click.
$showMenu = [System.Windows.Forms.NotifyIcon].GetMethod("ShowContextMenu", [System.Reflection.BindingFlags]"Instance,NonPublic")
$icon.add_MouseClick({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left -and $showMenu) { [void]$showMenu.Invoke($icon, $null) }
})
$icon.Visible = $true

$global:pending = [Console]::In.ReadLineAsync()
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.add_Tick({
    while ($global:pending.IsCompleted) {
        $line = $global:pending.Result
        if ($null -eq $line) {
            $timer.Stop()
            $icon.Visible = $false
            $icon.Dispose()
            [System.Windows.Forms.Application]::Exit()
            return
        }
        try {
            $msg = $line | ConvertFrom-Json
            if ($msg.balloon) {
                $icon.ShowBalloonTip(15000, [string]$msg.balloon.title, [string]$msg.balloon.text, [System.Windows.Forms.ToolTipIcon]::Info)
            } else {
                $toggle.Checked = [bool]$msg.captions
                $tip = [string]$msg.tip
                if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 62) + [char]0x2026 }
                $icon.Text = $tip
            }
        } catch { }
        $global:pending = [Console]::In.ReadLineAsync()
    }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
