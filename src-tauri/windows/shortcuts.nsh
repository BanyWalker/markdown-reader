; Give Explorer a fresh icon source without changing the launch path or
; recreating shortcuts (which would lose arguments and working directories).
Var ReaderTarget
Var ReaderLink
Var ReaderDesktopLink
Var ReaderAppId

Function RefreshReaderIcon
  ${IfNot} ${FileExists} "$ReaderLink"
    Return
  ${EndIf}
  !insertmacro IsShortcutTarget "$ReaderLink" "$ReaderTarget"
  Pop $0
  ${If} $0 != 1
    Return
  ${EndIf}

  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("$ReaderLink", ${STGM_READWRITE}).r2'
      ${If} $2 = 0
        ${IShellLink::SetIconLocation} $0 '("$INSTDIR\md-reader-graphite.ico", 0).r2'
        ${If} $2 = 0
          ; Match the process ID before saving the shortcut. Keep Tauri's
          ; bundle ID unchanged for existing sessions and the uninstaller.
          ${IUnknown::QueryInterface} $0 '("${IID_IPropertyStore}",.r3)'
          ${If} $3 P<> 0
            System::Call 'oleaut32::SysAllocString(w "$ReaderAppId") p.r4'
            System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID}) p.r5'
            System::Call '*${SYSSTRUCT_PROPVARIANT}(${VT_BSTR},,&i4 $4) p.r6'
            ${IPropertyStore::SetValue} $3 '($5,$6)'
            ${IPropertyStore::Commit} $3 ""
            System::Free $6
            System::Free $5
            System::Call 'oleaut32::SysFreeString(p r4)'
            ${IUnknown::Release} $3 ""
          ${EndIf}
          ${IPersistFile::Save} $1 '("$ReaderLink", 1)'
        ${EndIf}
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x5, w "$ReaderLink", p 0)'
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  StrCpy $ReaderTarget "$INSTDIR\${MAINBINARYNAME}.exe"
  StrCpy $ReaderAppId "${BUNDLEID}.Desktop"
  StrCpy $ReaderLink "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  Call RefreshReaderIcon
  StrCpy $ReaderDesktopLink "$DESKTOP\${PRODUCTNAME}.lnk"
  StrCpy $ReaderLink "$ReaderDesktopLink"
  Call RefreshReaderIcon
!macroend

; In interactive installs the optional desktop shortcut is created on Finish,
; after POSTINSTALL. Respect the user's choice if no shortcut was requested.
Function .onGUIEnd
  ${If} $ReaderDesktopLink != ""
    StrCpy $ReaderLink "$ReaderDesktopLink"
    Call RefreshReaderIcon
  ${EndIf}
FunctionEnd
