# @protorip/registry-server

## 0.1.1

### Patch Changes

- 3ce7bae: Fixed `buf registry whoami` with Buf 1.74 and later by adding support for the stable current-user RPC. Kept the alpha RPC available for older Buf clients and `buf registry login`. Updated the Docker build to use Buf 1.75.0 for Protobuf code generation.
- 62dcee3: Updated the bundled Hono Node.js adapter to 2.1.11, bringing HTTP request handling fixes and performance improvements.

## 0.1.0

Initial release of Protorip Registry Server as an npm package and a Docker image.
