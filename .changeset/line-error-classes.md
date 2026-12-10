---
"chat-adapter-line": patch
---

Say what LINE rejected. A 400, 401, 403, or 404 from LINE used to reach your handler as the LINE SDK's `HTTPFetchError`, whose message was only `400 - Bad Request` with LINE's reason hidden in its body. These now throw the Chat SDK's shared `ValidationError`, `AuthenticationError`, `PermissionError`, and `ResourceNotFoundError`, whose message ends with LINE's reason and, for a 400, each field LINE flagged. `error.cause` keeps the original `HTTPFetchError`. Other statuses pass through unchanged, and an expired reply token still falls back to a push.
