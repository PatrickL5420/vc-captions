; Inno Setup script for VoiceCaptions. CI builds it with:
;   iscc /DAppVersion=0.3.0 /DStage=<packaged app folder> /DOutDir=<output folder> VoiceCaptions.iss
;
; Installs for the current user only (no admin prompt), like Discord does:
;   %LOCALAPPDATA%\Programs\VoiceCaptions\
;     VoiceCaptions.cmd     launcher
;     current.txt           the version to run
;     versions\<version>\   app files with Node.js bundled
; The app updates itself by adding a new folder under versions\, and the launcher
; goes back to the version in good.txt if a new one fails to start.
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
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#Stage}\*"; DestDir: "{app}\versions\{#AppVersion}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "VoiceCaptions.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\app\assets\VoiceCaptions.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\VoiceCaptions"; Filename: "{app}\VoiceCaptions.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\VoiceCaptions.ico"; Flags: runminimized
Name: "{autodesktop}\VoiceCaptions"; Filename: "{app}\VoiceCaptions.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\VoiceCaptions.ico"; Flags: runminimized; Tasks: desktopicon

[Run]
Filename: "{app}\VoiceCaptions.cmd"; WorkingDir: "{app}"; Description: "Start VoiceCaptions"; Flags: postinstall nowait skipifsilent runminimized

[UninstallDelete]
Type: filesandordirs; Name: "{app}\versions"
Type: files; Name: "{app}\current.txt"
Type: files; Name: "{app}\current.txt.tmp"
Type: files; Name: "{app}\good.txt"
Type: files; Name: "{app}\good.txt.tmp"
Type: files; Name: "{app}\bad.txt"
Type: files; Name: "{app}\VoiceCaptions.cmd.tmp"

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
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopRunningApp(ExpandConstant('{app}'));
end;
