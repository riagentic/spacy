# Changelog

## Unreleased

- Say so when a folder can't be read, instead of showing it as empty, and log it
- List network shares whose name contains a space
- macOS: "File Manager" on an app bundle shows it instead of starting it
- The command-line client reports a failed connection and exits

## v0.1.2 (2026-12-22)

- Move to aio 1.0.28, with Electron 44.11.5
- Keep every window inside the work area; a negative window position could crash
  the X session with the NVIDIA driver

## v0.1.1 (2026-10-22)

- Add macOS and Windows support
- Download Electron on first start instead of packing it into the app
- Add an app icon
- Opening another folder, or Cancel, stops the running scan
- Stop waiting for a partition list after 10 s, so a dead network mount cannot
  block it
- Log every failure, not only show it

## v0.1.0 (2026-08-04)

- First release: partition usage, top 10 folders, drill in, open in the file
  manager
