# Agent Note: Cloudflare Access as a required network credential

Status: implemented

English | [中文](2026-12-12-access-cloudflare-ingress.zh.md)

## Problem

A remote deployment behind Cloudflare Access needs browser entry without a second login. Treating the assertion as just another [authentication provider](2026-11-07-browser-authentication-providers.md) lets a Cookie bypass the deployment requirement. Selecting the browser owner before Token checks an API Cookie loses the operator’s identity and interaction policy.

## Decision

WebServer awaits an optional network verifier before its synchronous authorization event. Connection checks the request source and verifies the signed assertion against the configured issuer, audience and expiry. The result belongs to the incoming request, not a browser session. A live provider Peer takes precedence over the Access browser identity. Token can claim a released API credential without reviving its Peer. Each upgraded socket closes at assertion expiry.

A deployment probe has no assertion. A trusted remote origin therefore returns a denied admission with a Cloudflare Access challenge, not an authorization exception. Remote Connection uses the challenge to offer the clean advertised address instead of issuing QR or Token credentials. The probe checks the upstream root even when a proxy publishes a path prefix.

A redirect from the identity provider can carry cross-site markers. Only a GET document navigation to the root or the resource identified as the application index may omit the same-origin markers after Host and assertion checks. Connection cleans root token links before Token can exchange them.

## Alternatives considered

**Make every provider asynchronous.** This would also change synchronous source probes and credential checks outside network dispatch, though only the network verifier needs to fetch signing keys.

**Check only the Gateway.** This leaves the index, launch-token exchanges and other registered channels outside the deployment policy.

## Consequences

The origin must sit behind a proxy that preserves the public Host and restricts direct access. Every accepted assertion can confer owner access. Verification failure blocks protected remote requests; loopback keeps its existing login methods. Integration tests exercise real signed assertions, durable writes, operator release and socket expiry.
