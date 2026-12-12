---
"@protorip/registry-server": minor
---

Added Hono-native embedding and pluggable authorization for embedded registry servers. Standalone container deployments require no changes.

- **Embed directly in Hono apps:** Added `createRegistryMiddleware` to mount the registry on an existing Hono app alongside your own routes and health endpoint. Added `createRegistryApp` when you want a standalone Hono app with `/healthz` included.
- **Bring your own authorization:** Replaced the `auth` option with a required `authorize` callback that receives the Hono context and the requested registry action. Use it to enforce your own auth or RBAC (throwing `UnauthenticatedError` or `PermissionDeniedError` to deny requests), or pass the built-in `staticTokens()` or `allowAll()` helpers.
- **Breaking changes for embedded callers:** Moved `hono` (`^4.0.0`) to `peerDependencies`, removed `createRegistryHandler`, and moved `allowPublicModules` to the top level of `RegistryConfig`.
