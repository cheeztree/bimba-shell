; SamShell portable launcher (compiled by scripts/build-portable.mjs).
;
; electron-builder's portable exe unpacks the whole app (~300 MB) to %TEMP% at every start and deletes it on exit:
; 11-12 seconds before the app even begins to load. This one unpacks each build once, to data\app\<build> next to the
; exe (the same data\ folder the app uses), and from then on starts it directly. Only the first start of a new
; version shows a small progress window; the folders of other versions are removed then.
;
; Defines passed by the build script: VERSION, VI_VERSION (x.x.x.x), BUILD_ID, APP_7Z, PLUGINS_DIR, APP_EXE,
; OUT_FILE, ICON.

Unicode true
ManifestDPIAware true
RequestExecutionLevel user
; a CRC check would read the whole exe (100+ MB) at every start
CRCCheck off
!addplugindir /x86-unicode "${PLUGINS_DIR}\x86-unicode"

!include "FileFunc.nsh"

!define DIR_NAME "${VERSION}-${BUILD_ID}"
!define MARKER ".samshell-ready"
; up to 0.1.10 the app was called BimbaShell: its unpacked builds are removed like those of older versions
!define OLD_MARKER ".bimbashell-ready"
!define OLD_EXE "BimbaShell.exe"
!define OLD_FALLBACK "$LOCALAPPDATA\BimbaShell"

Name "SamShell"
Caption "SamShell ${VERSION}"
OutFile "${OUT_FILE}"
Icon "${ICON}"
BrandingText " "
SubCaption 3 " "
SubCaption 4 " "
ShowInstDetails nevershow
AutoCloseWindow true
LoadLanguageFile "${NSISDIR}\Contrib\Language files\Italian.nlf"

VIProductVersion "${VI_VERSION}"
VIAddVersionKey /LANG=1040 "ProductName" "SamShell"
VIAddVersionKey /LANG=1040 "FileDescription" "SamShell"
VIAddVersionKey /LANG=1040 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1040 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1040 "LegalCopyright" "Copyright © 2026 cheeztree (GPL-3.0-or-later)"

Page instfiles

Var Root ; folder holding the unpacked builds

Function .onInit
  ; already unpacked (next to the exe, or in the fallback folder): start it, no window at all
  StrCpy $Root "$EXEDIR\data\app"
  IfFileExists "$Root\${DIR_NAME}\${MARKER}" launch
  StrCpy $Root "$LOCALAPPDATA\SamShell\app"
  IfFileExists "$Root\${DIR_NAME}\${MARKER}" launch

  ; a second double click while the first start is still unpacking: that one will open the app
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "SamShell-launcher-${DIR_NAME}") p .r1 ?e'
  Pop $0
  StrCmp $0 183 0 +2 ; ERROR_ALREADY_EXISTS
    Quit

  ; next to the exe, like data\; if that folder is read-only (as the app does) in %LOCALAPPDATA%
  StrCpy $Root "$EXEDIR\data\app"
  ClearErrors
  CreateDirectory "$Root"
  FileOpen $0 "$Root\.write-test" w
  IfErrors readonly
  FileClose $0
  Delete "$Root\.write-test"
  Goto unpack
  readonly:
    StrCpy $Root "$LOCALAPPDATA\SamShell\app"
  unpack:
  StrCpy $INSTDIR "$Root\${DIR_NAME}"
  Return

  launch:
  StrCpy $INSTDIR "$Root\${DIR_NAME}"
  Call Launch
  Quit
FunctionEnd

Section
  SetDetailsPrint textonly
  DetailPrint "Preparazione di SamShell ${VERSION}…"
  SetDetailsPrint none

  RMDir /r "$INSTDIR" ; leftovers of an interrupted first start
  ; the 7z is stored as it is (already compressed) and unpacked by Nsis7z, much faster than NSIS's own lzma
  InitPluginsDir
  SetCompress off
  File "/oname=$PLUGINSDIR\app.7z" "${APP_7Z}"
  SetCompress auto
  SetOutPath "$INSTDIR"
  SetDetailsPrint both
  Nsis7z::ExtractWithDetails "$PLUGINSDIR\app.7z" "Preparazione di SamShell ${VERSION}… %s"
  SetDetailsPrint none
  Delete "$PLUGINSDIR\app.7z"
  IfFileExists "$INSTDIR\${APP_EXE}" +3
    MessageBox MB_OK|MB_ICONSTOP "Non è stato possibile preparare SamShell in $INSTDIR (spazio su disco esaurito?)."
    Quit
  FileOpen $0 "$INSTDIR\${MARKER}" w
  FileClose $0

  StrCpy $R9 $Root
  Call RemoveOtherBuilds
  StrCpy $R9 "${OLD_FALLBACK}\app"
  Call RemoveOtherBuilds
  RMDir "${OLD_FALLBACK}\app" ; only when nothing else is left there
  RMDir "${OLD_FALLBACK}"
  Call Launch
SectionEnd

; Folders of other builds in $R9. Only ours (they hold the app's exe or the marker, with this name or the old one);
; one still in use stays and is removed at a later start.
Function RemoveOtherBuilds
  FindFirst $0 $1 "$R9\*"
  loop:
    StrCmp $1 "" done
    StrCmp $1 "." next
    StrCmp $1 ".." next
    StrCmp "$R9\$1" "$INSTDIR" next
    IfFileExists "$R9\$1\${MARKER}" remove
    IfFileExists "$R9\$1\${APP_EXE}" remove
    IfFileExists "$R9\$1\${OLD_MARKER}" remove
    IfFileExists "$R9\$1\${OLD_EXE}" remove next
    remove:
      RMDir /r "$R9\$1"
    next:
    FindNext $0 $1
    Goto loop
  done:
  FindClose $0
FunctionEnd

; The app finds data\ through PORTABLE_EXECUTABLE_DIR, as with electron-builder's portable exe.
Function Launch
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_DIR", t "$EXEDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_FILE", t "$EXEPATH")'
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_APP_FILENAME", t "SamShell")'
  ${GetParameters} $R0
  SetOutPath "$INSTDIR"
  Exec '"$INSTDIR\${APP_EXE}" $R0'
FunctionEnd
