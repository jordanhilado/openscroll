# Security

Please report vulnerabilities privately, with **Report a vulnerability** on the repository's Security tab, not in
a public issue. You'll get an answer within a week. Only the latest release gets fixes.

## What OpenScroll promises

- The server listens on `127.0.0.1` only. Requests from other websites are refused (`Host`, `Origin` and
  `Sec-Fetch-Site` are checked), and a content security policy keeps the page from loading anything remote.
- Nothing outside the opened folder can be read or written. Media is looked up among scanned files, never by a
  path from a request.
- Source photos and videos are never changed or deleted.
- ffmpeg may only open local files.

A way around any of these is a vulnerability. Other programs running as the same user can reach the server, as
they can reach the files themselves; that is out of scope.
