# Security

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/azoff/imessage-server/security/advisories/new)
rather than in a public issue. Include what you found, how to reproduce it,
and the version or commit.

This server holds an iMessage registration and message history, so issues
that expose either, or let someone send as the account, matter most:
authentication bypasses, path traversal in attachments, and leaks of the
password, the relay code or Apple ID credentials.
