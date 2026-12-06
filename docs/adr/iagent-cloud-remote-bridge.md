# ADR: iAgent cloud remote access through a local companion

- Status: Accepted
- Date: 2026-12-06

## Context

An iAgent account can use Coding from a browser or phone. PI-Desktop needs an
opt-in way to reach the same local sessions and projects while Desktop is
running. LAN WebUI and SSH-paired RACP keep their own identities and transport
policies.

## Decision

Electron Main supervises the versioned Go companion and owns the RPC allowlist.
The companion opens an outbound Relay connection. The Host remains the
authority for the local session catalog, SQLite and JSONL history, turn
admission, model credentials, and tool decisions. Workspace resolution starts
from a current, non-archived local project group and hands the companion a
canonical root. Catalog results use opaque project and root identifiers.

Enrollment is off by default and scoped to the signed-in iAgent account. Main
keeps settings, the companion's data directory, and pending revocation
separately under Electron user data. The companion receives a one-time device
key on enrollment stdin. The account bearer and refresh token stay in Main.
A pending unlink prevents restart with the old device identity and can be
retried with the device revocation secret after logout.

Each launch uses a private Unix socket or Windows loopback TCP, a fresh
256-bit bearer, and an owner, device, and generation check. Handshake and
frame sizes are bounded. Main stops request admission before requesting
shutdown and waits for the child's exit and closed pipes before an updater
install. Window close uses the tray on Windows and Linux while remote access
is enabled. Active remote turns share the system sleep blocker with the user's
keep-awake preference.

The iAgent binding owns its queued turn attribution and has an `ask`
permission ceiling. Steering requires the expected turn and a compatible
ceiling. Approvals follow turn provenance. The binding may always respond to
its own turns and may respond to Desktop turns while the user allows it.
Logout invalidates the current generation and cancels pending remote work.
Host history is projected before the companion computes digests. Generated
image links carry a binding-scoped media identifier and require an
authenticated Relay connection to retrieve image bytes.

## Consequences

Release builders can supply a verified companion artifact directory through
`PI_DESKTOP_IAGENT_BRIDGE_ARTIFACTS`. The input contains the canonical
`iagent-bridge-manifest.json` for the Desktop release tag and its listed
binaries. Packaging checks each executable header and source SHA-256. The
macOS hook signs the helper before the outer app signature and hashes the
resulting bytes into the bundled manifest. The final hook verifies the helper
signature, architecture and hash, and checks the Developer ID team on the
signed lane. Tagged release jobs merge the per-target manifests into the CNB
release asset. An installation without a bundled helper can fetch only the
manifest and helper from its own fixed PI-Desktop release tag.
