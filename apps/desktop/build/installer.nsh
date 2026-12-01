; Sochen Board's additions to electron-builder's assisted NSIS installer.
; electron-builder includes this file through nsis.include and inserts
; each macro at its hook.

; Always for the current user: no "all users" page, no administrator prompt.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; The Start menu shortcut is always made; the desktop one only when ticked.
!macro customPageAfterChangeDir
  Var sochenDesktopBox
  Var sochenDesktop

  Page custom sochenShortcutPage sochenShortcutLeave

  Function sochenShortcutPage
    ${if} ${isUpdated}
      Abort
    ${endif}
    !insertmacro MUI_HEADER_TEXT "Shortcuts" "Sochen Board goes in the Start menu."
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateCheckbox} 0 0 100% 12u "Also put a shortcut on the &desktop"
    Pop $sochenDesktopBox
    ${if} $sochenDesktop == ${BST_CHECKED}
      ${NSD_Check} $sochenDesktopBox
    ${endif}
    nsDialogs::Show
  FunctionEnd

  Function sochenShortcutLeave
    ${NSD_GetState} $sochenDesktopBox $sochenDesktop
  FunctionEnd
!macroend

; electron-builder makes the desktop shortcut; a fresh install without the
; tick takes it away again. An update keeps whatever the person has.
!macro customInstall
  ${ifNot} ${isUpdated}
    ${if} $sochenDesktop != ${BST_CHECKED}
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
    ${endif}
  ${endif}
!macroend

; Uninstalling asks whether to keep the person's data. An update, or a
; silent uninstall, always keeps it. Start at login goes either way: it
; would point at the program being removed (the value name is the app's
; id, as main/index.mjs registers it).
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Sochen Board's Claude Code hooks, if the person turned them on: the
    ; app takes out its own entries (JSON, backed up, written atomically),
    ; which NSIS cannot do soundly. It runs before the files are removed.
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --remove-claude-hooks'
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "dev.sochen.board"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "dev.sochen.board"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also remove your Sochen Board data?$\r$\n$\r$\nYes removes your settings, the local history of tasks and runs, connected-service tokens, team keys and session recordings from this computer.$\r$\n$\r$\nNo keeps them for a later install.$\r$\n$\r$\nTask worktrees in %LOCALAPPDATA%\sochen\wt stay either way: they may hold work you have not merged." /SD IDNO IDNO sochenKeepData
      SetShellVarContext current
      RMDir /r "$APPDATA\${PRODUCT_NAME}"
      RMDir /r "$PROFILE\.sochen"
    sochenKeepData:
  ${endif}
!macroend
