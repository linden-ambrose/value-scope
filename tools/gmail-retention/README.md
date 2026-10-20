# Gmail contact retention (local, not deployed)

Apps Script that moves `ValueScope/Contact` threads to Trash three calendar months after the latest message,
skipping `ValueScope/Legal-Hold`. Files: `retention.js` (pure logic), `Code.gs` (adapter), `retention.test.js`.

Test: `node --test "tools/gmail-retention/*.test.js"`

Guide, setup and owner actions: `docs/m38-gmail-retention.md`.
