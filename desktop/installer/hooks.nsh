; Adds "Clean with MetaForge" to the right-click menu of Explorer, for the current user only, and removes it again.

!macro METAFORGE_ADD CLASS
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\MetaForge" "" "Clean with MetaForge"
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\MetaForge" "Icon" "$INSTDIR\MetaForge.exe,0"
  ; Without this, Explorer hides the entry when more than 15 files are selected.
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\MetaForge" "MultiSelectModel" "Player"
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\MetaForge\command" "" '"$INSTDIR\MetaForge.exe" --clean "%1"'
!macroend

!macro METAFORGE_REMOVE CLASS
  DeleteRegKey HKCU "Software\Classes\${CLASS}\shell\MetaForge"
  ; Only when nothing else uses them.
  DeleteRegKey /ifempty HKCU "Software\Classes\${CLASS}\shell"
  DeleteRegKey /ifempty HKCU "Software\Classes\${CLASS}"
!macroend

!macro METAFORGE_EACH ACTION
  !insertmacro ${ACTION} "Directory"
  !insertmacro ${ACTION} "SystemFileAssociations\.zip"
  !insertmacro ${ACTION} "SystemFileAssociations\.jpg"
  !insertmacro ${ACTION} "SystemFileAssociations\.jpeg"
  !insertmacro ${ACTION} "SystemFileAssociations\.jfif"
  !insertmacro ${ACTION} "SystemFileAssociations\.png"
  !insertmacro ${ACTION} "SystemFileAssociations\.webp"
  !insertmacro ${ACTION} "SystemFileAssociations\.gif"
  !insertmacro ${ACTION} "SystemFileAssociations\.heic"
  !insertmacro ${ACTION} "SystemFileAssociations\.heif"
  !insertmacro ${ACTION} "SystemFileAssociations\.avif"
  !insertmacro ${ACTION} "SystemFileAssociations\.tif"
  !insertmacro ${ACTION} "SystemFileAssociations\.tiff"
  ; Explorer reads the menu again.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro METAFORGE_EACH METAFORGE_ADD
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; An update uninstalls the old version first. The entries and the saved key have to survive that.
  ${If} $UpdateMode <> 1
    !insertmacro METAFORGE_EACH METAFORGE_REMOVE
    ${If} $DeleteAppDataCheckboxState = 1
      ExecWait '"$INSTDIR\MetaForge.exe" --forget-key'
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; The folder and the language of the old installation. Without the app they are of no use.
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" ""
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}
!macroend
