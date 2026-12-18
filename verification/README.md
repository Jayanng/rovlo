# Rovlo verification

Operator-run proof: this script runs the full Rovlo product loop
against a live Fiber testnet mesh and LSP node under the
operator's control, and prints hashes that can be checked
independently. Visitors who want to try Rovlo itself should use
the live app path in the top-level README instead.

## What it proves

1. Backend health across the three Fiber nodes.
2. Merchant registration, a supplier-retailer relationship with
   per-sale terms, and a confirmed stock advance.
3. A sale paid over Fiber, confirmed on the recipient side.
4. The supplier settlement leg: exactly 60 percent of the sale,
   settled only on recipient-side confirmation, with a bound proof.
5. The receipt and the payments endpoint records.
6. App-held receiving: LSP tenant registration through the backend
   session flow, an app-held Rovlo Dollar channel, a first outgoing
   payment that creates receiving capacity, and a sale paid into
   the channel with an exact balance increase.

## Run it

Prerequisites: Node.js 24 or newer, the three-node mesh and the LSP
node running on CKB testnet, and the backend built.

```bash
# mesh and LSP node (from the mesh directory)
bash scripts/recover.sh

# backend (from backend/)
npm ci
npm run build

# verification (from verification/)
npm ci
node verify.mjs
```

Docker is not required. The script starts the backend itself on
port 28798 (override with ROVLO_VERIFY_PORT) and stops it at the
end.

Every run is fresh by default: a new tenant, wallet, and channel
in its own storage directory under storage/, so the proof covers
clean setup end to end. Pass --resume to reuse the previous
fresh run's tenant and channel (recorded in storage/latest) for
a faster repeat; the merchant sale loop still runs with fresh
accounts each time. An execution lock
prevents two runs from sharing one storage directory.

A fresh run opens the app-held channel and funds the demo wallet
from the testnet faucet plus a Rovlo Dollar transfer from the
testnet issuer. Expect about 3 to 5 minutes on testnet (channel
opening waits on testnet blocks). A --resume run finishes in
under a minute (45 seconds measured on 2026-12-07).

## Configuration

| Variable | Meaning | Default |
|---|---|---|
| ROVLO_BACKEND_DIR | Backend directory | ../backend relative to the repository layout |
| ROVLO_LSP_NODE_CONFIG | LSP node config.yml path | operator path |
| ROVLO_LSP_OPERATOR_TOKEN_FILE | File holding the LSP operator token | operator path |
| ROVLO_RVD_ISSUER | Rovlo Dollar issuer script for demo wallet funding | operator path |
| ROVLO_VERIFY_PORT | Backend port for the run | 28798 |

The operator token is read from its file at runtime and never
printed. Verification account passwords are generated per run
and kept in a mode 600 file inside the gitignored storage tree;
set ROVLO_VERIFY_PASSWORD to supply your own. Demo wallet keys are generated into storage/ on first
run and stay on the operator machine. Rovlo Dollar is a testnet
unit of account issued for this product; it carries no redemption,
reserve, or mainnet claim.

## Checking the output

The final block prints:

- Backend payment records: GET /payments/<paymentHash> on the
  running backend returns the stored record plus live node reads.
- The app sale payment hash and channel id, readable on the LSP
  node and the hub node.
- The Rovlo Dollar issuance transaction on the CKB testnet
  explorer: https://pudge.explorer.nervos.org/transaction/0x9f2c96b493a96ef601506d627a5782ff9838347fc3dfb0e6e63973809ed5325c
