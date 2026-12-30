# Changelog

What changed for users of the Windows app, newest version first. `npm run desktop:release` publishes the part about the current version, and installed apps show it as plain text before they update.

## 0.1.1

- "Cancel" always stops everything that is waiting. Before, it could be missed while one ZIP archive or folder was finishing and the next one started, and the rest was cleaned anyway.

## 0.1.0

The first version for Windows.

- Finds and removes AI labels, location and other private metadata in photos, folders and ZIP archives. The originals stay as they are.
- "Clean with MetaForge" in the right-click menu of Explorer, and metaforge-cli for scripts.
- Looks for new versions once a day at most, and installs them when you click.
