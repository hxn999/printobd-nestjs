[client 2026-08-10 19:00:12] DEBUG worker    poll — backend returned 10 order(s) in 92ms
[client 2026-08-10 19:00:12] DEBUG worker    [Order 62]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 60]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 59]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    poll — backend returned 10 order(s) in 92ms
[client 2026-08-10 19:00:12] DEBUG worker    [Order 62]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 58]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 60]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 59]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 58]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 57]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 57]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 56]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 56]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 55]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 55]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 54]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 54]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 53]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 53]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 9]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    [Order 9]   skip — already PRINTED on the server
[client 2026-08-10 19:00:12] DEBUG worker    poll — nothing to do (10 printed, 0 already handled, 0 taken by others)
[client 2026-08-10 19:00:12] DEBUG worker    poll — nothing to do (10 printed, 0 already handled, 0 taken by others)
[backend]backend sends already printed orders , it should only sent unprinted and paid status claiming orders
[backend]print client can only print pdf
[backend]jpeg , jpg printing not working


[frontend]add a refresh button in frontend my prints page
[frontend]show DD-XXX serialNo in my prints page
[backend]the put the right ratecard
[frontend]fetch the latest ratecard and show it to price list
[frontend]implement ratecard admin crud


The v1.3.5 release finished successfully — that part is done.

That log is a separate issue, unrelated to the banner tray fix — it's the updater's session/auth path, not printing. Reading the sequence:

- 00:07:40 refresh failed (401) → fell back to full login → succeeded (cycles ran clean at 00:07:55 and 00:22:25, confirmed healthy at 00:17:25)
- 00:37:25 check-in fails with HTTP 401: {"message":"Access token is missing"} — and note this is the error doJSON returns after it already tried reauth() once (per updater/session.go:559-566). If reauth had failed outright, the log would say "re-auth: ...", not a raw HTTP 401. So the sequence is: request 401s → reauth (refresh-or-login) reports success → the retried request still gets 401 with "access token missing" — meaning either the cookie never actually made it into the jar/request the second time, or the backend is revoking/rejecting the session near-immediately after issuing it.

That points at either a jar-scoping bug (cookie set but not sent) or a backend-side session problem (dev-api.printobd.com specifically — note this is the dev API, not the prod one the fielded device usually talks to) rather than anything I just touched.

Want me to dig into this as its own fix — checking whether it's a cookie-jar/domain-scoping bug in session.go versus a backend-side issue on the dev API? It's unrelated enough to the banner change that I'd treat it as a separate task rather than bundling it into what already shipped.
[client] tokens are not refreshing in print client

[backend]double sided odd page print page count + 1
[backend]printer available page count , dont receive orders when printer is out of pages
[backend]printer/device kill switch turn on and off


[client] i think the possible reason that cilent refreshing not working is i was using both account to use in admin panel and device which made it to race one another

[updater 2026-08-11 01:33:02] WARN  session   refresh failed (refresh HTTP 401) — falling back to a full login
[client] refresh fails does full login