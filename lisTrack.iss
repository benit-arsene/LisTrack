; LisTrack Installer Script for Inno Setup
; Compile with: iscc lisTrack.iss

#define MyAppName "LisTrack"
#define MyAppPublisher "LisTrack"
#define MyAppURL "https://listrack-2.onrender.com"
#define MyAppExeName "LisTrack.exe"

[Setup]
AppId={{{E3F2A1B4-C5D6-4E7F-8A9B-0C1D2E3F4A5B}}}
AppName={#MyAppName}
AppPublisher={#MyAppPublisher}
AppURL={#MyAppURL}
AppVersion=1.0.0
DefaultDirName={pf}\{#MyAppName}
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
LicenseFile=
OutputDir=installer
OutputBaseFilename=LisTrack-Setup
SetupIconFile=
Compression=lzma
SolidCompression=yes
PrivilegesRequired=admin

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "autostart"; Description: "Start LisTrack automatically when I log in"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce

[Files]
Source: "dist\LisTrack.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, "&", "&&")}}"; Flags: nowait postinstall skipifsilent; Tasks: autostart

[Code]
function InitializeSetup(): Boolean;
begin
  Result := True;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  Command: String;
begin
  if CurStep = ssPostInstall then
  begin
    ; Register LisTrack to run at user login via the Run registry key
    ; This works per-user and does not require admin rights after install
    if RegWriteStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run',
                           'LisTrack', ExpandConstant('"{app}\{#MyAppExeName}"'), ResultCode) then
    begin
      ; Successfully registered for autostart
    end;
  end;
end;
