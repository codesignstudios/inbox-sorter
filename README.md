# Inbox Sorter

A local Thunderbird extension for reviewing email retention. Requires Thunderbird 147 or newer. Version 3.1.0 has been tested with simulated mailboxes only.

## Install

Download Inbox-Sorter-3.1.0.xpi. In Thunderbird's Add-ons Manager, use the gear menu and choose Install Add-on From File. Open Inbox Sorter from the toolbar. Choose an account and scan scope, then select Save & scan mail.

## Review

The scan previews four recommendations. Must keep protects important records. Review before deletion requires a human decision. Unknown means there is insufficient evidence. Safe to delete is a low-risk suggestion for older read promotions. It can be wrong. Select messages, preview tags and confirm to write tags. The extension cannot delete or move messages. Tag sync depends on the mail provider.

## Configuration and privacy

The default settings in [cleanup.json](src/cleanup.json) can be imported and exported from the settings screen. Rules use English phrases by default. Settings and saved AI results persist locally in the Thunderbird profile. Keep personal config files and CSV exports out of version control.

Optional Ollama classification uses the local loopback service and defaults to qwen3:4b. It sends sender and subject, plus optional excerpts, only when requested. AI cannot recommend Safe to delete. After an interruption, scan the same mailbox and scope with the original rules and use Resume.

## Build

From the repository root, run `python -m zipfile -c build.xpi src/*` in a shell that expands wildcards. The manifest must be at the archive root.

## Progress

Each stage has a live counter, elapsed time and speed. Estimates appear once the stage total and processing rate are available. The AI counter advances after each saved result. After a restart, rescan to recover the AI queue. Scans and tag writes do not automatically resume.
