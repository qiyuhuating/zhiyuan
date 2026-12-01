!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "Preparing the verified Zhiyuan runtime..."
  ; Match the native host: do not inherit arbitrary Node preload modules.
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0) i.r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_PATH", p 0) i.r0'
  nsExec::ExecToLog '"$INSTDIR\runtime\node.exe" "$INSTDIR\runtime\runtime.mjs" "$LOCALAPPDATA\io.github.qiyuhuating.zhiyuan" --prepare-runtime'
  Pop $0
  ${If} $0 != 0
    DetailPrint "Runtime preparation will be retried when Zhiyuan starts."
  ${EndIf}
!macroend
