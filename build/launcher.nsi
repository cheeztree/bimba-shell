; BimbaShell portable launcher (compiled by scripts/build-portable.mjs).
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
!define MARKER ".bimbashell-ready"

Name "BimbaShell"
Caption "BimbaShell ${VERSION}"
OutFile "${OUT_FILE}"
Icon "${ICON}"
BrandingText " "
SubCaption 3 " "
SubCaption 4 " "
ShowInstDetails nevershow
AutoCloseWindow true
LoadLanguageFile "${NSISDIR}\Contrib\Language files\Italian.nlf"

VIProductVersion "${VI_VERSION}"
VIAddVersionKey /LANG=1040 "ProductName" "BimbaShell"
VIAddVersionKey /LANG=1040 "FileDescription" "BimbaShell"
VIAddVersionKey /LANG=1040 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1040 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1040 "LegalCopyright" "Copyright © 2026 cheeztree (GPL-3.0-or-later)"

Page instfiles

Var Root ; folder holding the unpacked builds

Function .onInit
  ; already unpacked (next to the exe, or in the fallback folder): start it, no window at all
  StrCpy $Root "$EXEDIR\data\app"
  IfFileExists "$Root\${DIR_NAME}\${MARKER}" launch
  StrCpy $Root "$LOCALAPPDATA\BimbaShell\app"
  IfFileExists "$Root\${DIR_NAME}\${MARKER}" launch

  ; a second double click while the first start is still unpacking: that one will open the app
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "BimbaShell-launcher-${DIR_NAME}") p .r1 ?e'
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
    StrCpy $Root "$LOCALAPPDATA\BimbaShell\app"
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
  DetailPrint "Preparazione di BimbaShell ${VERSION}…"
  SetDetailsPrint none

  RMDir /r "$INSTDIR" ; leftovers of an interrupted first start
  ; the 7z is stored as it is (already compressed) and unpacked by Nsis7z, much faster than NSIS's own lzma
  InitPluginsDir
  SetCompress off
  File "/oname=$PLUGINSDIR\app.7z" "${APP_7Z}"
  SetCompress auto
  SetOutPath "$INSTDIR"
  SetDetailsPrint both
  Nsis7z::ExtractWithDetails "$PLUGINSDIR\app.7z" "Preparazione di BimbaShell ${VERSION}… %s"
  SetDetailsPrint none
  Delete "$PLUGINSDIR\app.7z"
  IfFileExists "$INSTDIR\${APP_EXE}" +3
    MessageBox MB_OK|MB_ICONSTOP "Non è stato possibile preparare BimbaShell in $INSTDIR (spazio su disco esaurito?)."
    Quit
  FileOpen $0 "$INSTDIR\${MARKER}" w
  FileClose $0

  Call RemoveOtherBuilds
  Call Launch
SectionEnd

; Folders of other versions. Only ours (they contain the app's exe or the marker); one still in use stays and is
; removed at a later start.
Function RemoveOtherBuilds
  FindFirst $0 $1 "$Root\*"
  loop:
    StrCmp $1 "" done
    StrCmp $1 "." next
    StrCmp $1 ".." next
    StrCmp $1 "${DIR_NAME}" next
    IfFileExists "$Root\$1\${MARKER}" remove
    IfFileExists "$Root\$1\${APP_EXE}" remove next
    remove:
      RMDir /r "$Root\$1"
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
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_APP_FILENAME", t "BimbaShell")'
  ${GetParameters} $R0
  SetOutPath "$INSTDIR"
  Exec '"$INSTDIR\${APP_EXE}" $R0'
FunctionEnd
