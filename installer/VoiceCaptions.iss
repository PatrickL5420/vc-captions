; Inno Setup script for VoiceCaptions. CI builds it with:
;   iscc /DAppVersion=0.3.0 /DStage=<packaged app folder> /DOutDir=<output folder> VoiceCaptions.iss
;
; Installs for the current user only (no admin prompt), like Discord does:
;   %LOCALAPPDATA%\Programs\VoiceCaptions\
;     VoiceCaptions.cmd     launcher
;     current.txt           the version to run
;     versions\<version>\   app files with Node.js bundled
;     vencord\             Vencord with the VoiceCaptions plugin, which Vesktop loads
; The app updates itself by adding a new folder under versions\, and the launcher
; goes back to the version in good.txt if a new one fails to start.
;
; It also sets Discord up (setup.mjs, with the bundled Node.js): installs Vesktop if you
; tick it and it's missing, points Vesktop's Vencord Location at vencord\ and switches
; the plugin on. Uninstalling puts Vesktop's own Vencord back.
; Settings and sessions live in %APPDATA%\VoiceCaptions and are kept on uninstall.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Stage
  #define Stage "stage"
#endif
#ifndef OutDir
  #define OutDir "out"
#endif

[Setup]
AppId={{6F0C4F0E-5B7A-4C1D-9E59-2D4B8C1A7E31}
AppName=VoiceCaptions
AppVersion={#AppVersion}
AppVerName=VoiceCaptions {#AppVersion}
AppPublisher=VoiceCaptions
AppPublisherURL=https://github.com/PatrickL5420/vc-captions
AppSupportURL=https://github.com/PatrickL5420/vc-captions/issues
AppUpdatesURL=https://github.com/PatrickL5420/vc-captions/releases
DefaultDirName={localappdata}\Programs\VoiceCaptions
DisableDirPage=auto
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutDir}
OutputBaseFilename=VoiceCaptions-Setup-{#AppVersion}
SetupIconFile=..\app\assets\VoiceCaptions.ico
UninstallDisplayIcon={app}\VoiceCaptions.ico
UninstallDisplayName=VoiceCaptions
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no

[Tasks]
Name: "vesktop"; Description: "Install Vesktop, the Discord app VoiceCaptions works in (downloaded from its official GitHub release)"; Check: not VesktopInstalled
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#Stage}\*"; DestDir: "{app}\versions\{#AppVersion}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "VoiceCaptions.cmd"; DestDir: "{app}"; Flags: ignoreversion
; Starts the launcher without a console window (see launcher.cs); CI builds it into the stage.
Source: "{#Stage}\launcher\VoiceCaptions.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\app\assets\VoiceCaptions.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\VoiceCaptions"; Filename: "{app}\VoiceCaptions.exe"; WorkingDir: "{app}"; IconFilename: "{app}\VoiceCaptions.ico"
Name: "{autodesktop}\VoiceCaptions"; Filename: "{app}\VoiceCaptions.exe"; WorkingDir: "{app}"; IconFilename: "{app}\VoiceCaptions.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\VoiceCaptions.exe"; WorkingDir: "{app}"; Description: "Start VoiceCaptions"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\versions"
Type: files; Name: "{app}\current.txt"
Type: files; Name: "{app}\current.txt.tmp"
Type: files; Name: "{app}\good.txt"
Type: files; Name: "{app}\good.txt.tmp"
Type: files; Name: "{app}\bad.txt"
Type: files; Name: "{app}\VoiceCaptions.cmd.tmp"
Type: filesandordirs; Name: "{app}\vencord"
Type: filesandordirs; Name: "{app}\vencord.next"
Type: filesandordirs; Name: "{app}\vencord.old"

[Code]
// Stops a running copy of VoiceCaptions from this folder, so its files can be replaced or removed.
procedure StopRunningApp(Dir: String);
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -Command "Get-Process node -ErrorAction SilentlyContinue | ' +
    'Where-Object { $_.Path -and $_.Path.StartsWith(''' + Dir + '\'', [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function VesktopInstalled: Boolean;
begin
  Result := FileExists(ExpandConstant('{localappdata}\Programs\vesktop\Vesktop.exe')) or
    FileExists(ExpandConstant('{commonpf64}\Vesktop\Vesktop.exe'));
end;

// Runs setup.mjs from the given version folder with the bundled Node.js. Returns its exit code.
function RunSetupHelper(Version, Args: String): Integer;
var
  Dir: String;
begin
  Dir := ExpandConstant('{app}\versions\') + Version;
  if not Exec(Dir + '\node\node.exe', '"' + Dir + '\setup.mjs" --root "' + ExpandConstant('{app}') + '" ' + Args,
    Dir, SW_HIDE, ewWaitUntilTerminated, Result) then
    Result := 1;
end;

procedure SetUpDiscord;
var
  Args: String;
  Code: Integer;
begin
  WizardForm.StatusLabel.Caption := 'Setting up Discord (Vesktop) for VoiceCaptions...';
  Args := '';
  if WizardIsTaskSelected('vesktop') then
  begin
    Args := '--vesktop';
    WizardForm.StatusLabel.Caption := 'Downloading and installing Vesktop, then setting it up for VoiceCaptions...';
  end;
  Code := RunSetupHelper('{#AppVersion}', Args);
  if Code = 2 then
    SuppressibleMsgBox('Vesktop couldn''t be downloaded or installed. Install it from vesktop.dev, then run this setup again: it will set Vesktop up for VoiceCaptions.',
      mbError, MB_OK, IDOK)
  else if Code <> 0 then
    SuppressibleMsgBox('VoiceCaptions is installed, but setting up Vesktop for it didn''t work. The details are in %APPDATA%\VoiceCaptions\logs.',
      mbError, MB_OK, IDOK);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningApp(ExpandConstant('{app}'));
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    SaveStringToFile(ExpandConstant('{app}\current.txt'), '{#AppVersion}', False);
    // A fresh install of this version is no longer "bad", even if an update to it failed.
    DeleteFile(ExpandConstant('{app}\bad.txt'));
    SetUpDiscord;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Version: AnsiString;
  Code: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    StopRunningApp(ExpandConstant('{app}'));
    // Vesktop goes back to its own Vencord before the plugin's files are removed.
    if LoadStringFromFile(ExpandConstant('{app}\current.txt'), Version) then
      Code := RunSetupHelper(Trim(String(Version)), '--uninstall');
  end;
end;
