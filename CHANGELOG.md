# Changelog

All notable changes to this package are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0]

First release.

### Added

- `createServiceWorkerTransport()`: a Connect transport that calls services in
  an extension's service worker over a `chrome.runtime` port. Works from the
  extension's pages, its content scripts, and websites listed in
  `externally_connectable`.
- `serveServiceWorker()`: serves Connect services from the service worker.
  The extension's own pages and content scripts may always call; outside
  callers only when their origin is in `allowOrigins`.
- `callerKey`: the caller (extension page, content script or website, its
  origin and tab) for service code, interceptors and request gates.
- Unary and server-streaming methods. Client-streaming and bidirectional
  methods fail with `unimplemented`.
- Keep-alive pings while a call is open, so Chrome doesn't stop the service
  worker in the middle of a long call or stream.
- Raw bytes in messages for extensions that use structured clone
  (`"message_serialization": "structured_clone"`, Chrome 148+); base64 text
  otherwise.
- Peer dependencies: `@connectrpc/connect` ^2.3.0 and `@bufbuild/protobuf`
  ^2.7.0.

[Unreleased]: https://github.com/wargasipil/connectrpc-service-worker/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/wargasipil/connectrpc-service-worker/releases/tag/v0.1.0
