# VoiceCaptions tray icon. Started by core/tray.mjs; $IconPath is set before this runs.
# Reads state as JSON lines on stdin ({ "captions": true, "tip": "..." }) and writes
# "open", "toggle" or "quit" on stdout. Exits when stdin closes (the app quit).
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$icon = New-Object System.Windows.Forms.NotifyIcon
if ($IconPath -and (Test-Path -LiteralPath $IconPath)) { $icon.Icon = New-Object System.Drawing.Icon($IconPath) }
else { $icon.Icon = [System.Drawing.SystemIcons]::Application }
$icon.Text = "VoiceCaptions"

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = New-Object System.Windows.Forms.ToolStripMenuItem("Open VoiceCaptions")
$open.Font = New-Object System.Drawing.Font($open.Font, [System.Drawing.FontStyle]::Bold)
$toggle = New-Object System.Windows.Forms.ToolStripMenuItem("Captions")
$quit = New-Object System.Windows.Forms.ToolStripMenuItem("Quit")
[void]$menu.Items.Add($open)
[void]$menu.Items.Add($toggle)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($quit)
$icon.ContextMenuStrip = $menu

function Send([string]$message) {
    [Console]::Out.WriteLine($message)
    [Console]::Out.Flush()
}
$open.add_Click({ Send "open" })
$toggle.add_Click({ Send "toggle" })
$quit.add_Click({ Send "quit" })
$icon.add_MouseClick({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Send "open" } })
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
            $state = $line | ConvertFrom-Json
            $toggle.Checked = [bool]$state.captions
            $tip = [string]$state.tip
            if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 62) + [char]0x2026 }
            $icon.Text = $tip
        } catch { }
        $global:pending = [Console]::In.ReadLineAsync()
    }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
